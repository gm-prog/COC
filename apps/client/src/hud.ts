import { CompletionToasts } from './completionToasts';
import type { CompletionNotice } from './villageCompletion';
import {
  buildingLabelKey,
  progressLabelKey,
  workKindKey,
  type WorkProgress,
} from './villageProgress';
import { t, type TranslationKey, type TranslationParams } from './i18n';
import {
  formatRemainingDuration,
  type VillageHudSnapshot,
} from './villageHud';
import type { BuildingShopItem } from './villageShop';
import type { BuildingLevel, ResourceAmount, ResourceId } from '@coc/sim-core';
import type { BuildingUpgradeSnapshot } from './villageUpgrade';
import type { UpgradeCancelSnapshot } from './villageUpgradeControls';
import type { SaveProblemCode } from './persistence/villageSave';
import type { SaveStatus } from './persistence/autosave';
import { formatResourceAmount } from './villageObstacleRemoval';

/** Banner feedback shared by placement and move mode. */
export type BannerFeedback = 'none' | 'valid' | 'invalid' | 'outside';

/**
 * Everything the save indicator can show.
 *
 * The first five are the live autosave status (including a terminal write
 * conflict); the rest are the reasons saving is switched off for this session.
 */
export type SaveIndicator =
  | SaveStatus
  | 'unavailable'
  | 'unreadable'
  | 'incompatible'
  | 'clock_behind';

/** Translation key for each indicator state. */
const SAVE_INDICATOR_KEYS: Record<SaveIndicator, TranslationKey> = {
  idle: 'save.saved',
  saving: 'save.saving',
  saved: 'save.saved',
  blocked: 'save.blocked',
  unavailable: 'save.unavailable',
  unreadable: 'save.unreadable',
  incompatible: 'save.incompatible',
  clock_behind: 'save.clockBehind',
  conflict: 'save.conflict',
};

/**
 * The hint that explains *why* a session is read-only.
 *
 * The status line and the hint must never disagree: a conflict caused by
 * another tab has nothing to do with the device clock, and telling the player
 * to fix the clock hides the one action that recovers their progress — reload.
 */
const READ_ONLY_HINT_KEYS: Partial<Record<SaveIndicator, TranslationKey>> = {
  clock_behind: 'hud.readOnly',
  conflict: 'hud.conflict',
};

/** Hint key for a read-only session, keyed by the status it is showing. */
export function readOnlyHintFor(indicator: SaveIndicator): TranslationKey {
  return READ_ONLY_HINT_KEYS[indicator] ?? 'hud.readOnly';
}

/**
 * The panel's read-only explanation, matched to the standing hint.
 *
 * A conflict caused by another tab has nothing to do with the device clock; a
 * panel note that sent that player to fix their clock would hide the one action
 * that recovers their progress (reload). The note follows the same rule as
 * `readOnlyHintFor` so the two can never disagree.
 */
export function readOnlyControlsNoteFor(hint: TranslationKey): TranslationKey {
  return hint === 'hud.conflict' ? 'upgrade.readOnlyControlsConflict' : 'upgrade.readOnlyControls';
}

/**
 * Maps a load problem to the indicator that explains it.
 *
 * Exported so the scene does not have to know which codes mean "no store" and
 * which mean "there is a record we refused to touch".
 */
export function saveIndicatorForProblem(problem: SaveProblemCode): SaveIndicator {
  switch (problem) {
    case 'storage_unavailable':
      return 'unavailable';
    case 'incompatible_config':
      return 'incompatible';
    case 'malformed':
    case 'unsupported_schema':
      return 'unreadable';
    case 'clock_behind':
      return 'clock_behind';
  }
}

/**
 * Thin wrapper over the DOM debug HUD (index.html).
 *
 * Keeping the HUD in the DOM rather than in Phaser means crisp scalable text,
 * real accessibility semantics, and something Playwright can assert against in
 * Phase 3. Phase 3 swaps this for the production HUD; the pattern stays.
 */
export class Hud {
  private readonly root: HTMLElement;
  /** The modal confirmation for cancelling an upgrade, if the DOM has one. */
  private readonly cancelUpgradeDialog: HTMLDialogElement | null;
  private cancelDismissButton: HTMLButtonElement | null = null;
  private cancelConfirmButton: HTMLButtonElement | null = null;
  /** Building the open confirmation belongs to; `null` when it is closed. */
  private pendingCancelId: number | null = null;
  /**
   * Banner copy for the standing instruction of the open mode.
   *
   * Placement is usually "tap a tile", but wall placement is a drag, so the
   * scene overrides it when it enters that mode. Held here rather than passed
   * through every feedback call so the banner's `none` state always means
   * "what to do now".
   */
  private placementInstructionsKey: TranslationKey | null = null;
  private onSelectBuilding: ((buildingType: string) => void) | null = null;
  private onCancelPlacement: (() => void) | null = null;
  private onCollectResource: ((buildingId: number) => void) | null = null;
  private onStartUpgrade: ((buildingId: number) => void) | null = null;
  private onMoveBuilding: ((buildingId: number) => void) | null = null;
  private onRemoveObstacle: ((obstacleId: number) => void) | null = null;
  private onSpeedUp: ((buildingId: number) => void) | null = null;
  private onOpenCancelUpgrade: ((buildingId: number) => void) | null = null;
  private onCancelUpgrade: ((buildingId: number) => void) | null = null;

  private readonly handleHudClick = (event: MouseEvent): void => {
    if (!(event.target instanceof Element)) return;
    const actionElement = event.target.closest<HTMLElement>('[data-hud-action]');
    if (!actionElement || !this.root.contains(actionElement)) return;

    const action = actionElement.dataset.hudAction;
    if (action === 'toggle-shop') {
      this.setShopOpen(!this.isShopOpen());
    } else if (action === 'close-shop') {
      this.setShopOpen(false);
    } else if (action === 'select-building') {
      const buildingType = actionElement.dataset.buildingType;
      if (buildingType) {
        this.setShopOpen(false);
        this.onSelectBuilding?.(buildingType);
      }
    } else if (action === 'cancel-placement') {
      this.onCancelPlacement?.();
    } else if (action === 'collect-resource') {
      const buildingId = Number(actionElement.dataset.buildingId);
      if (Number.isInteger(buildingId) && buildingId > 0) {
        this.onCollectResource?.(buildingId);
      }
    } else if (action === 'start-upgrade') {
      const buildingId = Number(actionElement.dataset.buildingId);
      if (Number.isInteger(buildingId) && buildingId > 0) {
        this.onStartUpgrade?.(buildingId);
      }
    } else if (action === 'speed-up') {
      // A refused Speed Up is *not* retried by the HUD. The scene runs the
      // command and reports what the simulation said; the button merely names
      // the building whose upgrade the player wants to finish.
      const buildingId = Number(actionElement.dataset.buildingId);
      if (Number.isInteger(buildingId) && buildingId > 0) {
        this.onSpeedUp?.(buildingId);
      }
    } else if (action === 'open-cancel-upgrade') {
      // Opening the confirmation is not cancelling. Only the dialog's own
      // confirm button reaches `onCancelUpgrade`.
      const buildingId = Number(actionElement.dataset.buildingId);
      if (Number.isInteger(buildingId) && buildingId > 0) {
        this.onOpenCancelUpgrade?.(buildingId);
      }
    } else if (action === 'move-building') {
      const buildingId = Number(actionElement.dataset.buildingId);
      if (Number.isInteger(buildingId) && buildingId > 0) {
        this.onMoveBuilding?.(buildingId);
      }
    } else if (action === 'remove-obstacle') {
      // An obstacle id, not a building id: the two actions never share a target.
      const obstacleId = Number(actionElement.dataset.obstacleId);
      if (Number.isInteger(obstacleId) && obstacleId > 0) {
        this.onRemoveObstacle?.(obstacleId);
      }
    }
  };

  private readonly completionToasts: CompletionToasts;

  constructor(root: HTMLElement) {
    this.root = root;
    this.completionToasts = new CompletionToasts(this.el('completion-notices'));
    this.cancelUpgradeDialog = this.el('cancel-upgrade-dialog') as HTMLDialogElement | null;
    this.root.addEventListener('click', this.handleHudClick);
  }

  showCompletionNotices(notices: readonly CompletionNotice[]): void {
    for (const notice of notices) this.completionToasts.show(notice);
  }

  dispose(): void {
    this.completionToasts.dispose();
    this.root.removeEventListener('click', this.handleHudClick);
    this.cancelDismissButton?.removeEventListener('click', this.handleCancelDismiss);
    this.cancelConfirmButton?.removeEventListener('click', this.handleCancelConfirm);
    this.cancelUpgradeDialog?.removeEventListener('close', this.handleCancelClosed);
    this.cancelUpgradeDialog?.removeEventListener('pointerdown', this.handleCancelBackdrop);
    this.closeCancelUpgradeDialog();
  }

  setShopHandlers(handlers: {
    onSelectBuilding: (buildingType: string) => void;
    /**
     * Cancels whichever map mode is open. The banner is shared by placement and
     * move mode, so one hook covers both rather than leaving a stale target.
     */
    onCancelPlacement: () => void;
    onCollectResource: (buildingId: number) => void;
    onStartUpgrade: (buildingId: number) => void;
    onMoveBuilding: (buildingId: number) => void;
    onRemoveObstacle: (obstacleId: number) => void;
    onSpeedUp: (buildingId: number) => void;
    onOpenCancelUpgrade: (buildingId: number) => void;
    onCancelUpgrade: (buildingId: number) => void;
  }): void {
    this.onSelectBuilding = handlers.onSelectBuilding;
    this.onCancelPlacement = handlers.onCancelPlacement;
    this.onCollectResource = handlers.onCollectResource;
    this.onStartUpgrade = handlers.onStartUpgrade;
    this.onMoveBuilding = handlers.onMoveBuilding;
    this.onRemoveObstacle = handlers.onRemoveObstacle;
    this.onSpeedUp = handlers.onSpeedUp;
    this.onOpenCancelUpgrade = handlers.onOpenCancelUpgrade;
    this.onCancelUpgrade = handlers.onCancelUpgrade;
    this.bindCancelUpgradeDialog();
  }

  /**
   * Wires the Cancel Upgrade confirmation once.
   *
   * Both buttons are ordinary buttons inside a real `<dialog>`: dismissing is
   * the element's own `close()` and changes nothing, and only the confirm
   * button hands an id to the scene. The dialog carries the id it was opened
   * for, so a queued click can never cancel a different building than the one
   * whose consequences are on screen.
   */
  private bindCancelUpgradeDialog(): void {
    this.cancelDismissButton = this.el('cancel-upgrade-dismiss') as HTMLButtonElement | null;
    this.cancelConfirmButton = this.el('cancel-upgrade-confirm') as HTMLButtonElement | null;

    this.cancelDismissButton?.addEventListener('click', this.handleCancelDismiss);
    this.cancelConfirmButton?.addEventListener('click', this.handleCancelConfirm);
    this.cancelUpgradeDialog?.addEventListener('close', this.handleCancelClosed);
    this.cancelUpgradeDialog?.addEventListener('pointerdown', this.handleCancelBackdrop);
  }

  /**
   * Treats a press on the dialog element itself as a backdrop press.
   *
   * A `<dialog>` draws its backdrop in the top layer, so the backdrop is not a
   * node that can be listened to: a press outside the panel is dispatched with
   * the dialog element as `target` and coordinates outside its content box.
   * A press on any child (the buttons, the title, the paragraphs) targets that
   * child, which is how "inside" is distinguished. `pointerdown` is used rather
   * than `click` so a press that starts outside and releases inside — a drag,
   * not a dismissal — does not close it.
   */
  private readonly handleCancelBackdrop = (event: PointerEvent): void => {
    if (event.target !== this.cancelUpgradeDialog) return;
    const dialog = this.cancelUpgradeDialog;
    if (!dialog) return;
    const box = dialog.getBoundingClientRect();
    const inside =
      event.clientX >= box.left &&
      event.clientX <= box.right &&
      event.clientY >= box.top &&
      event.clientY <= box.bottom;
    if (inside) return;
    this.retireCancelUpgradeDialog();
  };

  private readonly handleCancelDismiss = (): void => {
    this.retireCancelUpgradeDialog();
  };

  private readonly handleCancelConfirm = (): void => {
    const buildingId = Number(this.cancelConfirmButton?.dataset.buildingId);
    // Retire the dialog before the scene runs the command: the panel behind it
    // is about to be rebuilt, and a dialog left open over a completed upgrade
    // would describe work that no longer exists.
    this.retireCancelUpgradeDialog();
    if (Number.isInteger(buildingId) && buildingId > 0) {
      this.onCancelUpgrade?.(buildingId);
    }
  };

  /** Escape, the backdrop, or `close()` all arrive here; all mean "do nothing". */
  private readonly handleCancelClosed = (): void => {
    this.pendingCancelId = null;
    delete this.cancelConfirmButton?.dataset.buildingId;
  };

  isShopOpen(): boolean {
    const panel = this.el('shop-panel');
    return panel !== null && !panel.hidden;
  }

  setShopOpen(open: boolean): void {
    const panel = this.el('shop-panel');
    if (panel) panel.hidden = !open;
    this.el('shop-toggle')?.setAttribute('aria-expanded', String(open));
  }

  setShopCatalog(items: BuildingShopItem[]): void {
    const container = this.el('shop-items');
    if (!container) return;
    container.replaceChildren();

    for (const item of items) {
      const card = document.createElement('article');
      card.className = 'shop-item';
      card.dataset.testid = 'shop-item-' + item.id;

      const heading = document.createElement('div');
      heading.className = 'shop-item__heading';
      const title = document.createElement('strong');
      title.textContent = t(('building.' + item.id) as TranslationKey);
      const size = document.createElement('span');
      size.textContent = t('shop.size', { width: item.size.w, height: item.size.h });
      heading.append(title, size);

      const costParts = Object.entries(item.cost)
        .filter((entry): entry is [string, number] => entry[1] !== undefined && entry[1] > 0)
        .map((entry) => entry[1] + ' ' + t(('resource.' + entry[0]) as TranslationKey));
      const cost = costParts.length > 0 ? costParts.join(' · ') : t('shop.free');
      const duration =
        item.buildSeconds === 0
          ? t('shop.instant')
          : t('shop.seconds', { seconds: item.buildSeconds });
      const details = document.createElement('p');
      details.className = 'shop-item__details';
      details.textContent = t('shop.details', { cost, duration });

      const reason = document.createElement('p');
      reason.className = 'shop-item__reason';
      reason.hidden = item.reason === null;
      reason.textContent = this.shopReason(item);

      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'shop-item__button';
      button.dataset.hudAction = 'select-building';
      button.dataset.buildingType = item.id;
      button.disabled = item.reason !== null;
      button.textContent = t('shop.select');
      button.setAttribute(
        'aria-label',
        t('shop.selectNamed', { building: title.textContent ?? item.id }),
      );

      card.append(heading, details, reason, button);
      container.append(card);
    }
  }

  private shopReason(item: BuildingShopItem): string {
    switch (item.reason) {
      case 'keep_level':
        return t('shop.requiredKeep', { level: item.requiredKeep });
      case 'limit':
        return t('shop.limitReached', {
          count: item.count,
          limit: item.limit ?? item.count,
        });
      case 'no_builder':
        return t('shop.buildersBusy');
      case 'resources':
        return t('shop.insufficient');
      case 'unavailable':
        return t('shop.unavailable');
      default:
        return '';
    }
  }

  setPlacementMode(
    buildingType: string | null,
    options?: { instructionsKey?: TranslationKey },
  ): void {
    // Reset before the null branch, so a cancelled wall mode cannot leave its
    // drag copy behind for the next building.
    this.placementInstructionsKey = options?.instructionsKey ?? null;
    this.showBanner(
      buildingType === null
        ? null
        : t('placement.title', { building: t(('building.' + buildingType) as TranslationKey) }),
    );
    if (buildingType !== null) this.setPlacementFeedback('none');
  }

  /**
   * Shows the same banner for Move Mode, with the selected building named and
   * the shared Cancel button cancelling whichever mode is open.
   */
  setMoveMode(buildingType: string | null): void {
    this.showBanner(
      buildingType === null
        ? null
        : t('move.title', { building: t(('building.' + buildingType) as TranslationKey) }),
    );
    if (buildingType !== null) this.setMoveFeedback('none');
  }

  setPlacementFeedback(state: BannerFeedback): void {
    this.setBannerFeedback('placement', state);
  }

  setMoveFeedback(state: BannerFeedback): void {
    this.setBannerFeedback('move', state);
  }

  private showBanner(title: string | null): void {
    const banner = this.el('placement-banner');
    if (!banner) return;
    banner.hidden = title === null;
    this.text('hud-hint', title === null ? t('hud.hint') : '');
    if (title !== null) this.text('placement-title', title);
  }

  private setBannerFeedback(kind: 'placement' | 'move', state: BannerFeedback): void {
    const banner = this.el('placement-banner');
    if (banner) {
      banner.classList.remove('placement-banner--valid', 'placement-banner--invalid');
      if (state === 'valid') banner.classList.add('placement-banner--valid');
      if (state === 'invalid') banner.classList.add('placement-banner--invalid');
    }
    // `none` is the standing instruction for the mode; the others are results.
    // A mode that replaces that instruction (wall placement is a drag, not a
    // tap) keeps it while the pointer is off the village too: "move over the
    // village to preview placement" would never mention the drag.
    if (
      kind === 'placement' &&
      (state === 'none' || (state === 'outside' && this.placementInstructionsKey !== null))
    ) {
      this.text('placement-feedback', t(this.placementInstructionsKey ?? 'placement.instructions'));
      return;
    }
    const suffix = state === 'none' ? 'instructions' : state;
    this.text('placement-feedback', t(`${kind}.${suffix}` as TranslationKey));
  }

  private el(id: string): HTMLElement | null {
    return this.root.querySelector<HTMLElement>(`#${id}`);
  }

  private text(id: string, value: string): void {
    const node = this.el(id);
    if (node) node.textContent = value;
  }

  setTitle(): void {
    this.text('hud-title', t('app.title'));
    this.root.setAttribute('aria-label', t('app.hudAriaLabel'));
    this.text('label-fps', t('hud.fps'));
    this.text('label-zoom', t('hud.zoom'));
    this.text('label-tile', t('hud.tile'));
    this.text('label-zone', t('hud.zone'));
    this.text('shop-toggle', t('shop.title'));
    this.text('shop-title', t('shop.title'));
    this.text('shop-description', t('shop.description'));
    this.text('placement-cancel', t('placement.cancel'));
    this.el('shop-close')?.setAttribute('aria-label', t('shop.close'));
  }

  /**
   * Sets the hint line.
   *
   * Defaults to the standing hint; a caller that just refused an action passes
   * the reason so the refusal is explained where the player is looking.
   */
  setHint(key: TranslationKey = 'hud.hint', params?: TranslationParams): void {
    this.text('hud-hint', t(key, params));
  }

  setFps(fps: number): void {
    this.text('hud-fps', fps > 0 ? String(Math.round(fps)) : t('hud.tileNone'));
  }

  setZoom(zoom: number): void {
    this.text('hud-zoom', `${Math.round(zoom * 100)}%`);
  }

  setTile(tileX: number, tileY: number): void {
    this.text('hud-tile', `${tileX}, ${tileY}`);
  }

  clearTile(): void {
    this.text('hud-tile', t('hud.tileNone'));
  }

  setZone(buildable: boolean): void {
    this.text('hud-zone', buildable ? t('hud.zoneBuildable') : t('hud.zoneMargin'));
  }

  clearZone(): void {
    this.text('hud-zone', t('hud.tileNone'));
  }

  setVersions(versions: { protocol: string; simCore: string; config: string }): void {
    this.text('hud-versions', t('hud.versions', versions));
  }

  /**
   * Shows the persistence indicator.
   *
   * `idle` hides it: a brand-new session with nothing worth saving should not
   * announce anything. Every other state is real information, so it stays on
   * screen rather than flashing past.
   *
   * Called only when the state actually changes (see `VillageAutosave`), so this
   * never runs once per frame.
   */
  setSaveIndicator(state: SaveIndicator): void {
    const node = this.el('save-status');
    if (!node) return;
    node.dataset.saveState = state;
    if (state === 'idle') {
      node.hidden = true;
      node.textContent = '';
      return;
    }
    node.textContent = t(SAVE_INDICATOR_KEYS[state]);
    node.hidden = false;
  }

  setVillageSnapshot(snapshot: VillageHudSnapshot): void {
    this.el('village-hud')?.setAttribute('aria-label', t('village.status'));
    this.el('village-hud-resources')?.setAttribute('aria-label', t('village.resources'));
    this.el('builder-card')?.setAttribute('aria-label', t('builders.title'));

    for (const resource of snapshot.resources) {
      const prefix = 'resource-' + resource.id;
      const label = t(('resource.' + resource.id) as TranslationKey);
      this.text(prefix + '-label', label);
      this.text(
        prefix + '-value',
        resource.capacity === undefined
          ? t('resource.amount', { amount: resource.amount })
          : t('resource.amountCapacity', {
              amount: resource.amount,
              capacity: resource.capacity,
            }),
      );

      const track = this.el(prefix + '-track');
      const fill = this.el(prefix + '-fill');
      if (!track || !fill) continue;

      const capacity = resource.capacity;
      const hasCapacity = capacity !== undefined && capacity > 0;
      track.hidden = !hasCapacity;
      fill.style.width =
        hasCapacity && capacity !== undefined
          ? Math.min(100, Math.max(0, (resource.amount / capacity) * 100)) + '%'
          : '0%';

      if (hasCapacity && capacity !== undefined) {
        track.setAttribute('aria-label', t('resource.storageLabel', { resource: label }));
        track.setAttribute('aria-valuemin', '0');
        track.setAttribute('aria-valuemax', String(capacity));
        track.setAttribute('aria-valuenow', String(Math.min(resource.amount, capacity)));
      }
    }

    this.text('builders-title', t('builders.title'));
    this.text(
      'builders-count',
      t('builders.available', {
        available: snapshot.builders.available,
        total: snapshot.builders.total,
      }),
    );

    const indicators = this.el('builder-indicators');
    if (indicators) {
      indicators.setAttribute('aria-label', t('builders.status'));
      indicators.replaceChildren();
      for (let index = 0; index < snapshot.builders.total; index += 1) {
        const busy = index >= snapshot.builders.available;
        const icon = document.createElement('span');
        icon.className = busy ? 'builder-icon builder-icon--busy' : 'builder-icon';
        icon.textContent = '⚒';
        icon.setAttribute('role', 'img');
        icon.setAttribute(
          'aria-label',
          busy
            ? t('builders.busyIcon', { number: index + 1 })
            : t('builders.availableIcon', { number: index + 1 }),
        );
        indicators.append(icon);
      }
    }

    const countdowns = this.el('builder-countdowns');
    if (countdowns) {
      countdowns.replaceChildren();
      countdowns.hidden = snapshot.builders.busy.length === 0;
      for (const builder of snapshot.builders.busy) {
        const item = document.createElement('li');
        const building = t(buildingLabelKey(builder.buildingType));
        const remaining = formatRemainingDuration(builder.remainingMs);
        const progress = builder.progress;
        item.textContent = progress
          ? t('builders.busyItemProgress', {
              building,
              kind: t(workKindKey(progress.kind)),
              percent: progress.percent,
              remaining,
            })
          : t('builders.busyItem', { building, remaining });
        if (progress) item.append(this.createWorkBar(building, progress));
        countdowns.append(item);
      }
    }
  }

  private createWorkBar(building: string, progress: WorkProgress): HTMLElement {
    const bar = document.createElement('div');
    bar.className = 'work-progress';
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-label', t(progressLabelKey(progress.kind), { building }));
    bar.setAttribute('aria-valuemin', '0');
    bar.setAttribute('aria-valuemax', '100');
    bar.setAttribute('aria-valuenow', String(progress.percent));
    const fill = document.createElement('div');
    fill.className = 'work-progress__fill';
    fill.style.width = `${progress.percent}%`;
    bar.append(fill);
    return bar;
  }

  setSelection(
    details: {
      kind: 'building' | 'obstacle';
      id: string;
      x: number;
      y: number;
      level?: number;
      entityId?: number;
      collection?: { resource: ResourceId; amount: number };
      upgrade?: BuildingUpgradeSnapshot;
      progress?: WorkProgress | null;
      /** Configured reward an obstacle would grant if removed. */
      reward?: ResourceAmount;
      /** True when part of that reward is subject to a storage cap. */
      rewardCapped?: boolean;
      /**
       * True when the session cannot mutate the village.
       *
       * The upgrade panel needs it: an in-flight upgrade can exist in a restored
       * read-only record, and its controls must not look usable when the
       * command behind them is forbidden. Passed in rather than read from a
       * global so the HUD stays a display of what the scene knows.
       */
      readOnly?: boolean;
      /** Explanation shown under the in-flight controls of a read-only panel. */
      readOnlyNoteKey?: TranslationKey;
    } | null,
  ): void {
    const panel = this.el('selection-panel');
    if (!panel) return;

    // Updated before the early return, so hiding the panel also retires the
    // actions: a hidden button must not keep a stale id that a stray click
    // could still dispatch. Each action only ever holds its own kind of id.
    this.setMoveAction(details);
    this.setRemoveAction(details);
    const work = this.el('selection-work-progress');
    if (work) {
      const progress = details?.kind === 'building' ? details.progress : null;
      work.replaceChildren();
      work.hidden = !progress;
      if (details && progress) {
        work.textContent = t('builders.progressMeta', {
          kind: t(workKindKey(progress.kind)),
          percent: progress.percent,
        });
        work.append(this.createWorkBar(t(buildingLabelKey(details.id)), progress));
      }
    }


    if (!details) {
      panel.hidden = true;
      // The upgrade panel lives inside this one, so hiding the panel must also
      // retire its controls: a hidden button that still carries an id is a
      // target a stray click could dispatch.
      this.clearUpgradeActions();
      this.closeCancelUpgradeDialog();
      return;
    }

    panel.hidden = false;
    this.text(
      'selection-kind',
      t(details.kind === 'building' ? 'selection.kind.building' : 'selection.kind.obstacle'),
    );
    this.text('selection-title', t(`${details.kind}.${details.id}` as TranslationKey));
    this.text(
      'selection-meta',
      details.kind === 'building' && details.level !== undefined
        ? t('selection.meta.building', {
            level: details.level,
            x: details.x,
            y: details.y,
          })
        : t('selection.meta.obstacle', { x: details.x, y: details.y }),
    );

    const buffer = this.el('selection-buffer');
    const collectButton = this.el('selection-collect') as HTMLButtonElement | null;
    const collection = details.kind === 'building' ? details.collection : undefined;
    if (buffer) {
      buffer.hidden = collection === undefined;
      buffer.textContent = collection
        ? t('selection.buffer', {
            amount: collection.amount,
            resource: t(('resource.' + collection.resource) as TranslationKey),
          })
        : '';
    }
    if (collectButton) {
      collectButton.hidden = collection === undefined;
      collectButton.disabled = collection === undefined || collection.amount <= 0;
      if (collection && details.entityId !== undefined) {
        const resourceName = t(('resource.' + collection.resource) as TranslationKey);
        collectButton.dataset.buildingId = String(details.entityId);
        collectButton.textContent = t('selection.collect');
        collectButton.setAttribute(
          'aria-label',
          t('selection.collectNamed', { amount: collection.amount, resource: resourceName }),
        );
      } else {
        delete collectButton.dataset.buildingId;
      }
    }

    this.setUpgradePanel(
      details.kind === 'building' ? details.upgrade : undefined,
      details.entityId,
      t(`${details.kind}.${details.id}` as TranslationKey),
      details.readOnly === true,
      details.readOnlyNoteKey,
    );
  }

  /**
   * Shows the Move action for a building, and only for a building.
   *
   * Obstacles have no move command in the spec, so the button is hidden rather
   * than disabled into a dead end. The entity id is dropped whenever the action
   * is hidden, so the DOM can never carry a target the player cannot see.
   */
  private setMoveAction(
    details: {
      kind: 'building' | 'obstacle';
      id: string;
      entityId?: number;
    } | null,
  ): void {
    const moveButton = this.el('selection-move') as HTMLButtonElement | null;
    if (!moveButton) return;

    const movable = details?.kind === 'building' && details.entityId !== undefined;
    moveButton.hidden = !movable;
    moveButton.disabled = !movable;

    if (!movable || details === null || details.entityId === undefined) {
      delete moveButton.dataset.buildingId;
      return;
    }

    const buildingName = t(`${details.kind}.${details.id}` as TranslationKey);
    moveButton.dataset.buildingId = String(details.entityId);
    moveButton.textContent = t('selection.move');
    moveButton.setAttribute('aria-label', t('selection.moveNamed', { building: buildingName }));
  }

  /**
   * Shows the Remove action — and the configured reward — for an obstacle only.
   *
   * Buildings keep their own actions (Collect, Upgrade, Move); obstacles never
   * show those, and buildings never show this. The reward shown is the
   * *potential* reward from the config; the actual credited amount depends on
   * storage room at the moment of removal and is reported afterwards.
   */
  private setRemoveAction(
    details: {
      kind: 'building' | 'obstacle';
      id: string;
      entityId?: number;
      reward?: ResourceAmount;
      rewardCapped?: boolean;
    } | null,
  ): void {
    const removeButton = this.el('selection-remove') as HTMLButtonElement | null;
    const rewardLine = this.el('selection-reward');
    const removable = details?.kind === 'obstacle' && details.entityId !== undefined;

    if (removeButton) {
      removeButton.hidden = !removable;
      removeButton.disabled = !removable;
      if (removable && details !== null && details.entityId !== undefined) {
        const obstacleName = t(('obstacle.' + details.id) as TranslationKey);
        removeButton.dataset.obstacleId = String(details.entityId);
        removeButton.textContent = t('selection.remove');
        removeButton.setAttribute(
          'aria-label',
          t('selection.removeNamed', { obstacle: obstacleName }),
        );
      } else {
        delete removeButton.dataset.obstacleId;
      }
    }

    if (rewardLine) {
      const reward = removable ? details?.reward : undefined;
      const text = reward === undefined ? '' : formatResourceAmount(reward);
      rewardLine.hidden = text === '';
      rewardLine.textContent =
        text === ''
          ? ''
          : t(details?.rewardCapped ? 'obstacle.rewardCapped' : 'obstacle.reward', {
              reward: text,
            });
    }
  }

  private setUpgradePanel(
    snapshot: BuildingUpgradeSnapshot | undefined,
    buildingId?: number,
    buildingName?: string,
    readOnly = false,
    readOnlyNoteKey: TranslationKey = 'upgrade.readOnlyControls',
  ): void {
    const panel = this.el('selection-upgrade');
    const title = this.el('selection-upgrade-title');
    const cost = this.el('selection-upgrade-cost');
    const stats = this.el('selection-upgrade-stats');
    const status = this.el('selection-upgrade-status');
    const button = this.el('selection-upgrade-button') as HTMLButtonElement | null;
    if (!panel || !title || !cost || !stats || !status || !button) return;

    // A confirmation may only stand over work that is still running on the very
    // building it names. It is retired when the selection moves elsewhere *and*
    // when the work ends by itself — a dialog left open over a finished upgrade
    // would offer to cancel something that no longer exists.
    //
    // This is checked *before* the controls are reset: `clearUpgradeActions`
    // un-targets the Cancel button, and the panel that the open dialog covers
    // must still show a live target underneath it.
    const upgrading = snapshot?.kind === 'in_progress';
    if (this.pendingCancelId !== null && !(upgrading && this.pendingCancelId === buildingId)) {
      this.closeCancelUpgradeDialog();
    }

    // Then retire every action before deciding which one applies, so the ids
    // are re-attached only for the branch that shows a control.
    this.clearUpgradeActions();

    if (!snapshot || snapshot.kind === 'missing') {
      panel.hidden = true;
      this.closeCancelUpgradeDialog();
      return;
    }

    panel.hidden = false;
    cost.textContent = '';
    stats.textContent = '';

    if (snapshot.kind === 'max_level') {
      title.textContent = t('upgrade.maxLevel');
      status.textContent = t('upgrade.maxLevel');
      return;
    }

    if (snapshot.kind === 'in_progress') {
      title.textContent = t('upgrade.inProgress', { level: snapshot.targetLevel });
      cost.textContent = t('upgrade.remaining', {
        duration: formatRemainingDuration(snapshot.remainingMs),
      });
      stats.textContent = snapshot.target ? this.formatUpgradeStats(snapshot.target) : '';
      status.textContent = t('upgrade.working');
      if (readOnly) {
        this.showReadOnlyControls(snapshot.speedUp, buildingName, readOnlyNoteKey);
        return;
      }
      this.setSpeedUpAction(snapshot.speedUp, buildingId, buildingName);
      this.setCancelUpgradeAction(buildingId, buildingName);
      return;
    }

    title.textContent = t('upgrade.nextLevel', { level: snapshot.target.level });
    cost.textContent = t('upgrade.costAndTime', {
      cost: this.formatUpgradeResources(snapshot.target.cost),
      duration: formatRemainingDuration(snapshot.durationMs),
    });
    stats.textContent = this.formatUpgradeStats(snapshot.target);

    if (snapshot.kind === 'available') {
      status.textContent = t('upgrade.available');
      button.hidden = false;
      button.disabled = false;
    } else {
      status.textContent = this.upgradeBlockReason(snapshot);
      button.hidden = false;
      button.disabled = true;
    }

    if (buildingId !== undefined) {
      button.dataset.buildingId = String(buildingId);
      button.setAttribute(
        'aria-label',
        t('upgrade.startNamed', { level: snapshot.target.level }),
      );
    }
    button.textContent = t('upgrade.start');
  }

  /**
   * Hides every in-flight upgrade control and forgets its target.
   *
   * Called for *every* state the panel can be in before the applicable branch
   * re-shows one, so no button can outlive the work it names. Clearing the id
   * is the part that matters: `hidden` is presentation, the dataset is what a
   * click would dispatch.
   */
  private clearUpgradeActions(): void {
    for (const id of [
      'selection-upgrade-button',
      'selection-speed-up',
      'selection-cancel-upgrade',
    ]) {
      const control = this.el(id) as HTMLButtonElement | null;
      if (!control) continue;
      control.hidden = true;
      control.disabled = true;
      delete control.dataset.buildingId;
    }
    const speedUpNote = this.el('selection-speed-up-note');
    if (speedUpNote) {
      speedUpNote.hidden = true;
      speedUpNote.textContent = '';
    }
    for (const id of ['selection-speed-up', 'selection-cancel-upgrade']) {
      this.el(id)?.removeAttribute('aria-describedby');
      // A hidden control must not keep an accessible name for work it no
      // longer offers.
      this.el(id)?.removeAttribute('aria-label');
    }
  }

  /**
   * Shows the in-flight state of a read-only session.
   *
   * The upgrade itself stays on screen — the countdown and the target level are
   * facts about the save, and hiding them would make the village look idle. What
   * changes is that neither control is offered as usable: both are disabled, and
   * one sentence under them says why. A disabled control with no explanation is
   * a dead end, which is why the reason is a visible, `aria-describedby`-linked
   * paragraph rather than a tooltip.
   *
   * This is presentation, never protection. `runVillageAction` refuses the
   * command in a read-only session regardless of what the DOM shows.
   */
  private showReadOnlyControls(
    speedUpPreview?: Extract<BuildingUpgradeSnapshot, { kind: 'in_progress' }>['speedUp'],
    buildingName?: string,
    noteKey: TranslationKey = 'upgrade.readOnlyControls',
  ): void {
    const speedUp = this.el('selection-speed-up') as HTMLButtonElement | null;
    const cancel = this.el('selection-cancel-upgrade') as HTMLButtonElement | null;
    const note = this.el('selection-speed-up-note');
    if (!speedUp || !cancel) return;

    // `clearUpgradeActions` hid them; a read-only panel still shows the work,
    // so the two controls are shown too — visible, and visibly unavailable.
    speedUp.hidden = false;
    cancel.hidden = false;
    speedUp.disabled = true;
    cancel.disabled = true;
    // No ids: nothing on screen may name a target the player cannot act on.
    delete speedUp.dataset.buildingId;
    delete cancel.dataset.buildingId;

    // The price is a fact about the save, not a capability: a read-only panel
    // still quotes what the Speed Up would cost, with the same plural rule and
    // the same accessible name as the writable control. A disabled button whose
    // text is a bare template and whose name is missing tells a screen-reader
    // user nothing about what is unavailable.
    if (speedUpPreview === undefined) {
      speedUp.textContent = t('upgrade.speedUpUnpriced');
      speedUp.setAttribute(
        'aria-label',
        t('upgrade.speedUpUnpricedNamed', { building: buildingName ?? '' }),
      );
    } else {
      const { costGems } = speedUpPreview;
      speedUp.textContent = t(costGems === 1 ? 'upgrade.speedUpOneGem' : 'upgrade.speedUp', {
        gems: costGems,
      });
      speedUp.setAttribute(
        'aria-label',
        t(costGems === 1 ? 'upgrade.speedUpNamedOneGem' : 'upgrade.speedUpNamed', {
          building: buildingName ?? '',
          gems: costGems,
        }),
      );
    }
    cancel.setAttribute('aria-label', t('upgrade.cancelNamed', { building: buildingName ?? '' }));

    if (note) {
      note.hidden = false;
      note.textContent = t(noteKey);
      speedUp.setAttribute('aria-describedby', 'selection-speed-up-note');
      cancel.setAttribute('aria-describedby', 'selection-speed-up-note');
    }
  }

  /**
   * Shows the Speed Up control while work is in flight.
   *
   * The price comes from the snapshot, which derived it from `speedUpCost` at
   * the same instant as the countdown above it. An unaffordable price is still
   * shown — the player needs to know *what* they are short of — with the
   * shortfall spelled out underneath and the button disabled. The simulation
   * refuses such a command too; this is the explanation, not the guard.
   */
  private setSpeedUpAction(
    speedUp: Extract<BuildingUpgradeSnapshot, { kind: 'in_progress' }>['speedUp'],
    buildingId: number | undefined,
    buildingName: string | undefined,
  ): void {
    const button = this.el('selection-speed-up') as HTMLButtonElement | null;
    const note = this.el('selection-speed-up-note');
    if (!button || speedUp === undefined || buildingId === undefined) return;

    const gemWord = speedUp.costGems === 1 ? 'upgrade.speedUpOneGem' : 'upgrade.speedUp';
    button.hidden = false;
    button.textContent = t(gemWord, { gems: speedUp.costGems });
    button.disabled = !speedUp.affordable;
    button.dataset.buildingId = String(buildingId);
    button.setAttribute(
      'aria-label',
      t(speedUp.costGems === 1 ? 'upgrade.speedUpNamedOneGem' : 'upgrade.speedUpNamed', {
        building: buildingName ?? '',
        gems: speedUp.costGems,
      }),
    );

    if (note) {
      note.hidden = speedUp.affordable;
      // Same plural rule as the button above it: "1 gems" in a sentence that
      // exists to be precise is exactly the kind of copy players distrust.
      note.textContent = speedUp.affordable
        ? ''
        : t(
            speedUp.costGems === 1
              ? 'upgrade.speedUpUnaffordableOneGem'
              : 'upgrade.speedUpUnaffordable',
            { gems: speedUp.costGems, have: speedUp.gems },
          );
    }
  }

  /**
   * Shows the Cancel Upgrade control while work is in flight.
   *
   * Cancelling is always available — the simulation accepts it for any running
   * upgrade — but it is not free, which is why it opens a confirmation rather
   * than acting on the first press.
   */
  private setCancelUpgradeAction(
    buildingId: number | undefined,
    buildingName: string | undefined,
  ): void {
    const button = this.el('selection-cancel-upgrade') as HTMLButtonElement | null;
    if (!button || buildingId === undefined) return;

    button.hidden = false;
    button.textContent = t('upgrade.cancel');
    button.disabled = false;
    button.dataset.buildingId = String(buildingId);
    button.setAttribute('aria-label', t('upgrade.cancelNamed', { building: buildingName ?? '' }));
  }

  /**
   * Opens the confirmation with the consequences of *this* cancellation.
   *
   * The body is generated from the preview, never from a template: an ordinary
   * upgrade keeps its completed level, while a level-0 construction was never a
   * building and confirming removes it. Both sentences state that the resources
   * already spent are not returned, because the configured refund for begun
   * work is zero and a cheerful "are you sure?" would be a lie.
   */
  openCancelUpgradeDialog(
    buildingId: number,
    buildingName: string,
    preview: Extract<UpgradeCancelSnapshot, { kind: 'available' }>,
  ): void {
    const dialog = this.cancelUpgradeDialog;
    if (!dialog || !this.cancelConfirmButton) return;

    const title = this.el('cancel-upgrade-title');
    const consequence = this.el('cancel-upgrade-consequence');
    const refund = this.el('cancel-upgrade-refund');
    if (title) title.textContent = t('upgrade.cancelDialogTitle', { building: buildingName });

    if (consequence) {
      const paid =
        preview.paidCost === undefined ? '' : this.formatUpgradeResources(preview.paidCost);
      const base = preview.removesBuilding
        ? paid === ''
          ? 'upgrade.cancelNoPaidCostRemoves'
          : 'upgrade.cancelRemovesBuilding'
        : paid === ''
          ? 'upgrade.cancelNoPaidCost'
          : 'upgrade.cancelKeepsLevel';
      consequence.textContent = t(base, {
        level: preview.currentLevel,
        paid,
      });
    }

    if (refund) {
      // `formatUpgradeResources` renders an empty amount as "Free", which is
      // right for a price and wrong for a refund. An empty refund is *nothing
      // comes back*, so it gets its own sentence.
      const returned = formatResourceAmount(preview.refund);
      refund.textContent =
        returned === ''
          ? t('upgrade.cancelRefundNone')
          : t('upgrade.cancelRefund', { refund: returned });
    }

    this.pendingCancelId = buildingId;
    this.cancelConfirmButton.dataset.buildingId = String(buildingId);
    this.cancelConfirmButton.textContent = t('upgrade.cancelConfirm');
    this.cancelConfirmButton.setAttribute(
      'aria-label',
      t('upgrade.cancelNamed', { building: buildingName }),
    );
    if (this.cancelDismissButton) {
      this.cancelDismissButton.textContent = t('upgrade.cancelDismiss');
    }

    if (!dialog.open) dialog.showModal();
    // The safe choice takes focus. A reflexive Enter or Space after opening
    // must keep the village, not destroy the work.
    this.cancelDismissButton?.focus();
  }

  /** True while the Cancel Upgrade confirmation is on screen. */
  isConfirmDialogOpen(): boolean {
    return this.cancelUpgradeDialog?.open === true;
  }

  closeCancelUpgradeDialog(): void {
    if (this.cancelUpgradeDialog?.open) this.cancelUpgradeDialog.close();
    this.pendingCancelId = null;
  }

  /**
   * Closes the dialog **and** forgets its target.
   *
   * `close()` alone only clears `pendingCancelId` when the browser then fires
   * `close`; this does not depend on that event arriving, so a confirm button
   * left holding a stale id can never dispatch a second cancellation. Escape and
   * the backdrop still take the browser's own path and land in
   * `handleCancelClosed`, which is why that handler also retires the id.
   *
   * Public because the scene needs the synchronous guarantee: when a live
   * save conflict turns the session read-only, the browser's queued `close`
   * event is too late to stop a confirm button that still carries a target.
   */
  retireCancelUpgradeDialog(): void {
    this.closeCancelUpgradeDialog();
    this.handleCancelClosed();
  }

  private upgradeBlockReason(
    snapshot: Extract<BuildingUpgradeSnapshot, { kind: 'blocked' }>,
  ): string {
    switch (snapshot.reason) {
      case 'keep_level_too_low':
        return t('upgrade.keepLevel', { level: snapshot.requiredKeep });
      case 'insufficient_resources':
        return t('upgrade.insufficient');
      case 'no_builder':
        return t('upgrade.buildersBusy');
      case 'already_upgrading':
        return t('upgrade.alreadyUpgrading');
      default:
        return t('upgrade.unavailable');
    }
  }

  private formatUpgradeResources(resources: object): string {
    const text = formatResourceAmount(resources as ResourceAmount);
    return text === '' ? t('shop.free') : text;
  }

  private formatUpgradeStats(target: BuildingLevel): string {
    const parts = [t('upgrade.hp', { amount: target.hp })];
    if (target.produces && target.productionPerHour !== undefined) {
      parts.push(
        t('upgrade.production', {
          amount: target.productionPerHour,
          resource: t(('resource.' + target.produces) as TranslationKey),
        }),
      );
    }
    if (target.storageCap) {
      parts.push(t('upgrade.storage', { amount: this.formatUpgradeResources(target.storageCap) }));
    }
    if (target.bufferCap !== undefined) {
      parts.push(t('upgrade.buffer', { amount: target.bufferCap }));
    }
    if (target.housing !== undefined) parts.push(t('upgrade.housing', { amount: target.housing }));
    if (target.queueSlots !== undefined) {
      parts.push(t('upgrade.queueSlots', { amount: target.queueSlots }));
    }
    if (target.dps !== undefined) parts.push(t('upgrade.dps', { amount: target.dps }));
    return parts.join(' · ');
  }
}
