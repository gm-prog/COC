import Phaser from 'phaser';
import { GAME_CONFIG } from '@coc/game-data';
import { CONFIG_VERSION } from '@coc/game-data/version';
import { PROTOCOL_VERSION } from '@coc/protocol';
import {
  catchUp,
  GRID,
  SIM_CORE_VERSION,
  storageCapacity,
  type BuildingCategory,
  type PlayerState,
  type ResourceId,
} from '@coc/sim-core';
import {
  centerOnWorld,
  clampPan,
  panBy,
  screenToWorld,
  zoomAt,
  worldSizeForGrid,
  type CameraTransform,
  type ViewBounds,
} from '../cameraTransform';
import { Hud } from '../hud';
import { t, type TranslationKey } from '../i18n';
import { buildVillageHudSnapshot } from '../villageHud';
import { previewBuildingPlacement } from '../villagePlacement';
import {
  beginMoveInteraction,
  cancelInteraction,
  IDLE_INTERACTION,
  placementInteraction,
  previewBuildingMove,
  resolveMoveAttempt,
  type MoveSession,
  type VillageInteraction,
} from '../villageMove';
import {
  hasCappedReward,
  obstacleRemovalFeedback,
  resolveObstacleRemoval,
} from '../villageObstacleRemoval';
import {
  extendWallPath,
  planWallStroke,
  wallPathsEqual,
  wallStrokeFeedback,
} from '../villageWallPlacement';
import { listBuildingShopItems } from '../villageShop';
import { getBuildingUpgradeSnapshot } from '../villageUpgrade';
import { getUpgradeCancel } from '../villageUpgradeControls';
import { readOnlyControlsNoteFor, readOnlyHintFor, saveIndicatorForProblem } from '../hud';
import { isReadOnlyVillage, runVillageAction } from '../villageActions';
import {
  collectCompletionNotices,
  isCompletionEvent,
  type CompletionSource,
} from '../villageCompletion';
import { workProgressFor } from '../villageProgress';
import type { VillageAutosave } from '../persistence/autosave';
import type { VillageBootstrap } from '../persistence/bootstrap';
import {
  findVillageEntityAtTile,
  listVillageEntities,
  type VillageEntity,
} from '../villageLayout';
import {
  screenToTileFloor,
  tileCenterToScreen,
  tileRectToScreenQuad,
  tileToScreen,
  TILE_HEIGHT,
  TILE_WIDTH,
} from '../iso';

/** Multiplier applied per wheel/pinch/keyboard zoom notch. */
const ZOOM_STEP = 1.12;

/** Screen-space size of the whole map at zoom 1 (see `iso.ts`). */
const WORLD = worldSizeForGrid(GRID.total, TILE_WIDTH, TILE_HEIGHT);

/**
 * The building type that is placed as a dragged line (spec §7.4, Gate C item 7).
 *
 * Named once: every wall-specific branch in this scene is a comparison against
 * this constant, so a future "place lines" building has one obvious seam rather
 * than a scattered literal.
 */
const WALL_BUILDING_TYPE = 'wall';

const COLORS = {
  backdrop: 0x151c2b,
  buildable: 0x24304a,
  gridLine: 0x3c4c6d,
  border: 0x6f86ad,
  origin: 0xf0a33c,
  hoverFill: 0xf0a33c,
  hoverLine: 0xffd79a,
  selectLine: 0x57d98a,
  marginLine: 0x8a5a2b,
};

interface EntityStyle {
  top: number;
  left: number;
  right: number;
  height: number;
}

const BUILDING_STYLES: Record<BuildingCategory, EntityStyle> = {
  hq: { top: 0xf6c76d, left: 0x99602e, right: 0xc58b3f, height: 24 },
  economy: { top: 0x78ca8a, left: 0x326b48, right: 0x4b9a64, height: 14 },
  storage: { top: 0x79bce5, left: 0x315c80, right: 0x427eaa, height: 15 },
  army: { top: 0xc3a0e8, left: 0x69478a, right: 0x8964ad, height: 16 },
  defense: { top: 0xe58b82, left: 0x8a3e3a, right: 0xb6554d, height: 17 },
  trap: { top: 0xd0a16b, left: 0x78502d, right: 0xa46d3c, height: 5 },
  wall: { top: 0xb5bdc9, left: 0x626d7c, right: 0x8792a1, height: 7 },
  misc: { top: 0xc1c7d0, left: 0x626975, right: 0x858c98, height: 10 },
};

const OBSTACLE_STYLES: Record<string, EntityStyle> = {
  tree: { top: 0x78b66c, left: 0x345a38, right: 0x4e8248, height: 12 },
  rock: { top: 0xb4bdc9, left: 0x596371, right: 0x7d8796, height: 5 },
};

const FALLBACK_OBSTACLE_STYLE: EntityStyle = {
  top: 0xb4bdc9,
  left: 0x596371,
  right: 0x7d8796,
  height: 6,
};

interface Tile {
  x: number;
  y: number;
}

/**
 * Phase 0 boot scene: renders the 48x48 map as an isometric grid and proves
 * out camera pan/zoom (mouse, wheel, touch, pinch) plus tile picking.
 *
 * No game rules live here — it only draws what sim-core describes.
 */
export class BootScene extends Phaser.Scene {
  static readonly KEY = 'Boot';

  private hud!: Hud;
  private world!: Phaser.GameObjects.Container;
  private staticLayer!: Phaser.GameObjects.Graphics;
  private entityLayer!: Phaser.GameObjects.Graphics;
  private hoverLayer!: Phaser.GameObjects.Graphics;
  private selectLayer!: Phaser.GameObjects.Graphics;
  private placementLayer!: Phaser.GameObjects.Graphics;

  private playerState!: PlayerState;
  private selectedEntity: VillageEntity | null = null;

  /**
   * What the map is currently doing: nothing, placing a new building, or moving
   * an existing one.
   *
   * One union rather than separate `placementType` / `moveTarget` fields, so the
   * two modes cannot both be active: assigning a variant replaces the previous
   * one, and every branch that leaves a mode goes through `cancelInteraction()`.
   */
  private interaction: VillageInteraction = IDLE_INTERACTION;

  /** The building type being placed, if any. Read-only view of `interaction`. */
  private get placementType(): string | null {
    return this.interaction.kind === 'placing' ? this.interaction.buildingType : null;
  }

  /** True while the open placement mode is the dragged wall line. */
  private get wallPlacement(): boolean {
    return this.interaction.kind === 'placing' && this.interaction.buildingType === WALL_BUILDING_TYPE;
  }

  /** The move session in progress, if any. Read-only view of `interaction`. */
  private get moveSession(): MoveSession | null {
    return this.interaction.kind === 'moving' ? this.interaction.session : null;
  }
  private transform: CameraTransform = { zoom: 1, panX: 0, panY: 0 };

  /**
   * The wall stroke being dragged, or `null` when no drag is in progress.
   *
   * Holds only the pointer that owns the stroke and the ordered, unique tiles
   * it has crossed. It is *not* game state: no command has run for these tiles
   * and nothing is saved until the pointer is released inside the canvas. A
   * second pointer, Escape, Cancel or a read-only transition simply drops it.
   */
  private wallStroke: { pointerId: number; path: Tile[] } | null = null;

  private panPointerId = -1;
  private panLastX = 0;
  private panLastY = 0;
  private panDistance = Number.POSITIVE_INFINITY;
  private panStartedAt = 0;
  private lastPinchDistance = 0;

  private hoverTile: Tile | null = null;
  private selectedTile: Tile | null = null;

  private fpsElapsed = 0;
  private fpsFrames = 0;
  private villageHudElapsed = 0;

  private readonly village: VillageBootstrap;
  private autosave: VillageAutosave | null = null;

  /**
   * True when saving is off because the device clock is behind the save.
   *
   * The village on screen is a real record that cannot be written back, so every
   * command is refused: anything the player did here would be silently lost on
   * reload. Viewing, selection, panning and zooming stay available.
   */
  private readOnly: boolean;

  /**
   * The hint that explains the current read-only state.
   *
   * A refused command must repeat the reason the session stopped saving, not a
   * fixed one: telling a player whose other tab won that their clock is behind
   * sends them to fix something that is not wrong, and hides the remedy that
   * would actually work (reload from the newer save).
   */
  private readOnlyHintKey: TranslationKey = readOnlyHintFor('clock_behind');

  /**
   * Best-effort flush when the page is being hidden.
   *
   * This is a belt to the autosave's braces, not the durability mechanism: a
   * mobile browser may kill a backgrounded page without ever firing these.
   * Progress is already written by the debounced autosave after each command.
   */
  private readonly flushOnHide = (): void => {
    void this.autosave?.flush();
  };

  private readonly onVisibilityChange = (): void => {
    if (document.visibilityState === 'hidden') this.flushOnHide();
  };

  private readonly deliveredCompletions = new Set<string>();

  private announceCompletions(events: readonly CompletionSource[]): void {
    if (this.readOnly || events.length === 0) return;
    const notices = collectCompletionNotices(events, this.deliveredCompletions);
    if (notices.length > 0) this.hud.showCompletionNotices(notices);
  }

  constructor(village: VillageBootstrap) {
    super({ key: BootScene.KEY });
    this.village = village;
    this.readOnly = isReadOnlyVillage(village.problem);
    if (this.readOnly && village.problem !== null) {
      this.readOnlyHintKey = readOnlyHintFor(saveIndicatorForProblem(village.problem.code));
    }
  }

  create(): void {
    const hudRoot = document.getElementById('hud');
    this.hud = new Hud(hudRoot ?? document.body);
    this.hud.setTitle();
    this.hud.setHint();
    this.hud.setVersions({
      protocol: PROTOCOL_VERSION,
      simCore: SIM_CORE_VERSION,
      config: CONFIG_VERSION,
    });
    this.hud.setShopHandlers({
      onSelectBuilding: (buildingType) => this.beginPlacement(buildingType),
      onCancelPlacement: () => this.cancelMode(),
      onCollectResource: (buildingId) => this.collectResourceFromBuilding(buildingId),
      onStartUpgrade: (buildingId) => this.startBuildingUpgrade(buildingId),
      onMoveBuilding: (buildingId) => this.beginMove(buildingId),
      onRemoveObstacle: (obstacleId) => this.removeObstacle(obstacleId),
      onSpeedUp: (buildingId) => this.speedUpBuildingUpgrade(buildingId),
      onOpenCancelUpgrade: (buildingId) => this.openCancelUpgrade(buildingId),
      onCancelUpgrade: (buildingId) => this.cancelBuildingUpgrade(buildingId),
    });

    this.world = this.add.container(0, 0);
    this.staticLayer = this.add.graphics();
    this.entityLayer = this.add.graphics();
    this.selectLayer = this.add.graphics();
    this.hoverLayer = this.add.graphics();
    this.placementLayer = this.add.graphics();
    this.world.add([
      this.staticLayer,
      this.entityLayer,
      this.selectLayer,
      this.hoverLayer,
      this.placementLayer,
    ]);

    // The village was resolved before the game was constructed (see
    // `persistence/bootstrap.ts`): either a save reconciled to now, or a fresh
    // configured starter. The scene never decides this itself.
    this.playerState = this.village.state;
    this.autosave = this.village.autosave;
    this.hud.setSaveIndicator(
      this.village.problem === null ? 'idle' : saveIndicatorForProblem(this.village.problem.code),
    );
    if (this.autosave) {
      this.autosave.setOnStatus((status) => {
        // A conflict is not a transient status: another tab owns a newer
        // record, so this session must stop pretending its changes are durable.
        if (status === 'conflict') {
          this.enterReadOnly('conflict');
          return;
        }
        this.hud.setSaveIndicator(status);
      });
      // A runtime write failure (quota, revoked permission) is surfaced here;
      // the game keeps running in memory either way.
      this.autosave.setOnError(() => this.hud.setSaveIndicator('blocked'));
      this.autosave.setOnConflict(() => this.enterReadOnly('conflict'));
      window.addEventListener('pagehide', this.flushOnHide);
      document.addEventListener('visibilitychange', this.onVisibilityChange);
      // A first-time player has a village worth keeping: persist the starter
      // immediately. Only reachable when the store was readable and empty.
      // Save restored completions through the normal CAS-protected queue so
      // a subsequent reload of the committed village cannot replay them.
      if (this.village.source === 'new' || this.village.events.some(isCompletionEvent)) {
        this.persist();
      }
    }

    this.hud.setVillageSnapshot(
      buildVillageHudSnapshot(this.playerState, GAME_CONFIG, this.getNow()),
    );
    this.hud.setShopCatalog(listBuildingShopItems(this.playerState, GAME_CONFIG));
    this.drawStaticGrid();
    this.drawVillageEntities();

    this.recenter();

    this.announceCompletions(this.village.events);
    this.setupInput();
    this.events.once(Phaser.Scenes.Events.SHUTDOWN, this.teardownInput, this);
    this.events.once(Phaser.Scenes.Events.SHUTDOWN, this.teardownPersistence, this);
  }

  /**
   * Switches the live session to read-only after it has already started.
   *
   * Used for a write conflict discovered mid-session: saving is refused from
   * that moment, so continuing to accept commands would manufacture progress
   * that can never be stored. Placement mode is cancelled and the hint explains
   * the remedy (reload), matching the startup read-only states.
   */
  private enterReadOnly(indicator: 'conflict'): void {
    const hintKey = readOnlyHintFor(indicator);
    if (this.readOnly) {
      const changed = this.readOnlyHintKey !== hintKey;
      this.readOnlyHintKey = hintKey;
      this.hud.setSaveIndicator(indicator);
      // The panel's explanation is chosen from the hint, so a repeat entry that
      // changes the reason must re-render it rather than leave the old wording.
      if (changed) this.refreshSelectionAfterCatchUp();
      return;
    }
    this.readOnly = true;
    this.readOnlyHintKey = hintKey;
    // Whichever mode is open, it has to close: a ghost left on the map would
    // suggest a drop is still possible in a session that can never save.
    this.cancelMode();
    // A confirmation opened while this tab could still save must not outlive
    // the moment it cannot. Retiring synchronously (rather than waiting for the
    // browser's queued `close` event) clears the confirm button's target now,
    // so a queued click cannot dispatch a command into a read-only session.
    this.hud.retireCancelUpgradeDialog();
    // Rebuild the panel from the same state at the frozen instant, so the two
    // in-flight controls become disabled and untargeted now instead of on the
    // next one-second tick.
    this.refreshSelectionAfterCatchUp();
    this.hud.setSaveIndicator(indicator);
    this.hud.setHint(hintKey);
  }

  private teardownPersistence(): void {
    window.removeEventListener('pagehide', this.flushOnHide);
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    this.autosave?.dispose();
  }

  /**
   * Queues the current village for saving.
   *
   * Called after accepted commands and after catch-up reports completions.
   * Production that merely accrues is *not* saved: `buffer.lastAccruedAt` plus
   * the exact remainder make it derivable, so a reload recomputes exactly the
   * gold the village earned — no duplicated reward, no lost one.
   */
  private persist(): void {
    // Belt to the braces: `autosave` is already `null` in a read-only session,
    // so this only documents the intent and survives a future refactor.
    if (this.readOnly) return;
    this.autosave?.schedule(this.playerState);
  }

  // ---------------------------------------------------------------- rendering

  private drawStaticGrid(): void {
    const g = this.staticLayer;
    g.clear();

    g.fillStyle(COLORS.backdrop, 1);
    g.fillPoints(tileRectToScreenQuad(0, 0, GRID.total, GRID.total), true);

    g.fillStyle(COLORS.buildable, 1);
    const buildable = tileRectToScreenQuad(
      GRID.margin,
      GRID.margin,
      GRID.buildable,
      GRID.buildable,
    );
    g.fillPoints(buildable, true);

    g.lineStyle(1, COLORS.gridLine, 0.55);
    for (let i = 0; i <= GRID.total; i += 1) {
      const verticalA = tileToScreen(i, 0);
      const verticalB = tileToScreen(i, GRID.total);
      g.lineBetween(verticalA.x, verticalA.y, verticalB.x, verticalB.y);

      const horizontalA = tileToScreen(0, i);
      const horizontalB = tileToScreen(GRID.total, i);
      g.lineBetween(horizontalA.x, horizontalA.y, horizontalB.x, horizontalB.y);
    }

    g.lineStyle(2, COLORS.border, 0.9);
    g.strokePoints(buildable, true);

    g.lineStyle(1, COLORS.marginLine, 0.5);
    g.strokePoints(tileRectToScreenQuad(0, 0, GRID.total, GRID.total), true);

    const origin = tileCenterToScreen(GRID.margin, GRID.margin);
    g.fillStyle(COLORS.origin, 1);
    g.fillCircle(origin.x, origin.y, 5);
    g.fillStyle(COLORS.origin, 0.35);
    g.fillCircle(origin.x, origin.y, 12);
  }

  /** Draws simple, data-driven placeholder blocks from the starter state. */
  private drawVillageEntities(): void {
    this.entityLayer.clear();
    for (const entity of listVillageEntities(this.playerState, GAME_CONFIG)) {
      this.drawEntityBlock(entity);
    }
  }

  private drawEntityBlock(entity: VillageEntity): void {
    const instance = entity.instance;
    const size = entity.definition.size;
    const style =
      entity.kind === 'building'
        ? BUILDING_STYLES[entity.definition.category]
        : (OBSTACLE_STYLES[entity.definition.id] ?? FALLBACK_OBSTACLE_STYLE);

    const base = tileRectToScreenQuad(instance.x, instance.y, size.w, size.h);
    const top = base.map((point) => ({ x: point.x, y: point.y - style.height }));
    const b1 = base[1]!;
    const b2 = base[2]!;
    const b3 = base[3]!;
    const t0 = top[0]!;
    const t1 = top[1]!;
    const t2 = top[2]!;
    const t3 = top[3]!;
    const g = this.entityLayer;

    // A subtle ground footprint anchors each raised block to its tiles.
    g.fillStyle(0x080c12, 0.28);
    g.fillPoints(base, true);

    g.fillStyle(style.left, 1);
    g.fillPoints([b3, b2, t2, t3], true);
    g.fillStyle(style.right, 1);
    g.fillPoints([b1, b2, t2, t1], true);
    g.fillStyle(style.top, 1);
    g.fillPoints(top, true);
    g.lineStyle(1, 0x0d1117, 0.85);
    g.strokePoints(top, true);
    g.lineStyle(1, 0xffffff, 0.18);
    g.lineBetween(t0.x, t0.y, t1.x, t1.y);
  }

  private drawTileOverlay(
    g: Phaser.GameObjects.Graphics,
    tile: Tile,
    fill: number,
    fillAlpha: number,
    lineColor: number,
    lineWidth: number,
  ): void {
    const quad = tileRectToScreenQuad(tile.x, tile.y, 1, 1);
    if (fillAlpha > 0) {
      g.fillStyle(fill, fillAlpha);
      g.fillPoints(quad, true);
    }
    g.lineStyle(lineWidth, lineColor, 1);
    g.strokePoints(quad, true);
  }

  private redrawHover(): void {
    this.hoverLayer.clear();
    if (this.hoverTile) {
      this.drawTileOverlay(
        this.hoverLayer,
        this.hoverTile,
        COLORS.hoverFill,
        0.18,
        COLORS.hoverLine,
        2,
      );
    }
  }

  private redrawSelection(): void {
    this.selectLayer.clear();
    if (this.selectedEntity) {
      const instance = this.selectedEntity.instance;
      const size = this.selectedEntity.definition.size;
      const footprint = tileRectToScreenQuad(instance.x, instance.y, size.w, size.h);
      this.selectLayer.lineStyle(3, COLORS.selectLine, 1);
      this.selectLayer.strokePoints(footprint, true);
      return;
    }
    if (this.selectedTile) {
      this.drawTileOverlay(this.selectLayer, this.selectedTile, 0x000000, 0, COLORS.selectLine, 3);
    }
  }

  // ------------------------------------------------------------- transforms

  /** Viewport size expressed in the same terms the pure camera maths expects. */
  private get bounds(): ViewBounds {
    return {
      viewWidth: this.scale.width,
      viewHeight: this.scale.height,
      worldWidth: WORLD.worldWidth,
      worldHeight: WORLD.worldHeight,
    };
  }

  private applyTransform(): void {
    this.world.setScale(this.transform.zoom);
    this.world.setPosition(this.transform.panX, this.transform.panY);
    this.hud.setZoom(this.transform.zoom);
  }

  private recenter(): void {
    this.transform = centerOnWorld(this.bounds);
    this.applyTransform();
  }

  /** Zooms while keeping the world point under (screenX, screenY) stationary. */
  private zoomAtScreen(screenX: number, screenY: number, factor: number): void {
    this.transform = zoomAt(this.transform, screenX, screenY, factor, this.bounds);
    this.applyTransform();
  }

  private panByScreen(dx: number, dy: number): void {
    this.transform = panBy(this.transform, dx, dy, this.bounds);
    this.applyTransform();
  }

  // ------------------------------------------------------------------ input

  private setupInput(): void {
    // Allow a third pointer so pinch + a stray touch never breaks input.
    this.input.addPointer(2);

    this.input.on('pointerdown', this.onPointerDown, this);
    this.input.on('pointermove', this.onPointerMove, this);
    this.input.on('pointerup', this.onPointerUp, this);
    this.input.on('pointerupoutside', this.onPointerUpOutside, this);
    this.input.on('wheel', this.onWheel, this);

    this.input.keyboard?.on('keydown', this.onKeyDown, this);
    this.scale.on(Phaser.Scale.Events.RESIZE, this.onResize, this);
  }

  private teardownInput(): void {
    this.input.off('pointerdown', this.onPointerDown, this);
    this.input.off('pointermove', this.onPointerMove, this);
    this.input.off('pointerup', this.onPointerUp, this);
    this.input.off('pointerupoutside', this.onPointerUpOutside, this);
    this.input.off('wheel', this.onWheel, this);
    this.input.keyboard?.off('keydown', this.onKeyDown, this);
    this.scale.off(Phaser.Scale.Events.RESIZE, this.onResize, this);
    this.hud.dispose();
  }

  private onPointerDown(pointer: Phaser.Input.Pointer): void {
    if (this.wallPlacement) {
      if (this.wallStroke !== null) {
        // A second pointer means pinch or an accidental second touch. Drop the
        // draft now: whichever finger lifts first must not commit it.
        this.abortWallStroke();
        return;
      }
      // Only the primary button draws a line; a right/middle press must never
      // start one. Touch reports button 0, same as the left mouse button.
      if (pointer.button !== 0) return;
      this.wallStroke = { pointerId: pointer.id, path: [] };
      this.extendWallStroke(pointer);
      return;
    }

    if (this.panPointerId === -1) {
      this.panPointerId = pointer.id;
      this.panLastX = pointer.x;
      this.panLastY = pointer.y;
      this.panDistance = 0;
      this.panStartedAt = this.time.now;
    }
  }

  private onPointerMove(pointer: Phaser.Input.Pointer): void {
    const p1 = this.input.pointer1;
    const p2 = this.input.pointer2;

    if (p1.isDown && p2.isDown) {
      // Two fingers are a camera gesture, never a wall stroke.
      if (this.wallStroke !== null) this.abortWallStroke();
      const distance = Phaser.Math.Distance.Between(p1.x, p1.y, p2.x, p2.y);
      if (this.lastPinchDistance > 0 && distance > 0) {
        this.zoomAtScreen((p1.x + p2.x) / 2, (p1.y + p2.y) / 2, distance / this.lastPinchDistance);
      }
      this.lastPinchDistance = distance;
      this.panPointerId = -1;
      return;
    }

    if (this.wallPlacement) {
      // Wall mode owns the primary pointer: a drag grows the stroke instead of
      // panning. Hover still updates, so the 1x1 fallback ghost follows the
      // pointer before the first press. Cancel is the documented way to get
      // one-finger camera panning back while the mode is open; wheel and the
      // arrow keys keep working throughout.
      if (
        this.wallStroke !== null &&
        pointer.id === this.wallStroke.pointerId &&
        pointer.isDown
      ) {
        this.extendWallStroke(pointer);
      }
      this.updateHover(pointer);
      return;
    }

    if (this.panPointerId === -1 && pointer.isDown) {
      this.panPointerId = pointer.id;
      this.panLastX = pointer.x;
      this.panLastY = pointer.y;
      this.panDistance = Number.POSITIVE_INFINITY;
    }

    if (pointer.id === this.panPointerId && pointer.isDown) {
      const dx = pointer.x - this.panLastX;
      const dy = pointer.y - this.panLastY;
      this.panLastX = pointer.x;
      this.panLastY = pointer.y;
      this.panDistance += Math.hypot(dx, dy);
      this.panByScreen(dx, dy);
    }

    this.updateHover(pointer);
  }

  private onPointerUp(pointer: Phaser.Input.Pointer): void {
    if (!(this.input.pointer1.isDown && this.input.pointer2.isDown)) {
      this.lastPinchDistance = 0;
    }

    if (this.wallPlacement) {
      // Wall mode never taps for selection and never ends a pan: the release
      // either commits the draft or ends an empty stroke.
      if (this.wallStroke !== null && pointer.id === this.wallStroke.pointerId) {
        if (pointer.wasCanceled) {
          // Phaser reports a `touchcancel` as an up with `wasCanceled` set. The
          // browser took the touch away — the home gesture, a scroll, an
          // incoming call — so this is not an intentional drop.
          this.abortWallStroke();
        } else {
          this.finishWallStroke();
        }
      }
      if (this.panPointerId === pointer.id) this.panPointerId = -1;
      return;
    }

    if (this.panPointerId === pointer.id) {
      const isTap = this.panDistance < 8 && this.time.now - this.panStartedAt < 600;
      this.panPointerId = -1;
      if (isTap) this.selectTileAt(pointer);
    }
  }

  /**
   * A pointer that was released somewhere other than the canvas.
   *
   * Outside wall mode this is still treated as a release (so the previous tap
   * behaviour survives). During a wall stroke it is not an intentional drop on
   * the village: the draft is discarded and nothing is placed or saved.
   */
  private onPointerUpOutside(pointer: Phaser.Input.Pointer): void {
    if (this.wallPlacement) {
      this.abortWallStroke();
      if (this.panPointerId === pointer.id) this.panPointerId = -1;
      return;
    }
    this.onPointerUp(pointer);
  }

  private onWheel(
    pointer: Phaser.Input.Pointer,
    _over: Phaser.GameObjects.GameObject[],
    _dx: number,
    dy: number,
  ): void {
    this.zoomAtScreen(pointer.x, pointer.y, dy > 0 ? 1 / ZOOM_STEP : ZOOM_STEP);
  }

  private onKeyDown(event: KeyboardEvent): void {
    const panStep = 48;
    switch (event.key) {
      case '+':
      case '=':
        this.zoomAtScreen(this.scale.width / 2, this.scale.height / 2, ZOOM_STEP);
        break;
      case '-':
      case '_':
        this.zoomAtScreen(this.scale.width / 2, this.scale.height / 2, 1 / ZOOM_STEP);
        break;
      case '0':
        this.recenter();
        break;
      case 'Escape':
        // An open confirmation owns Escape. The browser closes the top-layer
        // dialog and fires `close`; the scene must not also leave a mode or shut
        // the shop, and it must not `preventDefault`, which would stop the
        // dialog from ever seeing the key.
        if (this.hud.isConfirmDialogOpen()) break;
        if (this.interaction.kind !== 'idle') this.cancelMode();
        else this.hud.setShopOpen(false);
        break;
      case 'ArrowLeft':
        this.panByScreen(panStep, 0);
        break;
      case 'ArrowRight':
        this.panByScreen(-panStep, 0);
        break;
      case 'ArrowUp':
        this.panByScreen(0, panStep);
        break;
      case 'ArrowDown':
        this.panByScreen(0, -panStep);
        break;
      default:
        break;
    }
    // `Escape` is only swallowed when no confirmation is open: a modal dialog
    // must receive the key so dismissing it stays the browser's own behaviour.
    if (
      (event.key.startsWith('Arrow') ||
        event.key === '+' ||
        event.key === '-' ||
        event.key === 'Escape') &&
      !(event.key === 'Escape' && this.hud.isConfirmDialogOpen())
    ) {
      event.preventDefault();
    }
  }

  private onResize(): void {
    this.transform = clampPan(this.transform, this.bounds);
    this.applyTransform();
    this.redrawHover();
  }

  // ------------------------------------------------------------ tile picking

  /** Converts a screen-space pointer position into world (unzoomed) space. */
  private pointerToWorld(pointer: Phaser.Input.Pointer): { x: number; y: number } {
    return screenToWorld(this.transform, pointer.x, pointer.y);
  }

  private isInsideMap(tile: Tile): boolean {
    return tile.x >= 0 && tile.y >= 0 && tile.x < GRID.total && tile.y < GRID.total;
  }

  private updateHover(pointer: Phaser.Input.Pointer): void {
    const world = this.pointerToWorld(pointer);
    const tile = screenToTileFloor(world.x, world.y);
    if (!this.isInsideMap(tile)) {
      if (this.hoverTile !== null) {
        this.hoverTile = null;
        this.redrawHover();
        this.hud.clearTile();
        this.hud.clearZone();
      }
      this.redrawGhost(null);
      return;
    }
    const changed = !this.hoverTile || this.hoverTile.x !== tile.x || this.hoverTile.y !== tile.y;
    this.hoverTile = tile;
    if (changed) {
      this.redrawHover();
      this.hud.setTile(tile.x, tile.y);
      this.hud.setZone(this.isBuildable(tile));
      this.redrawGhost(tile);
    }
  }

  private isBuildable(tile: Tile): boolean {
    return (
      tile.x >= GRID.margin &&
      tile.y >= GRID.margin &&
      tile.x < GRID.margin + GRID.buildable &&
      tile.y < GRID.margin + GRID.buildable
    );
  }

  private selectTileAt(pointer: Phaser.Input.Pointer): void {
    if (this.interaction.kind === 'placing') {
      this.tryPlaceBuildingAt(pointer);
      return;
    }
    if (this.interaction.kind === 'moving') {
      this.tryMoveAt(pointer);
      return;
    }

    const world = this.pointerToWorld(pointer);
    const tile = screenToTileFloor(world.x, world.y);
    if (!this.isInsideMap(tile)) {
      this.selectedTile = null;
      this.selectedEntity = null;
      this.redrawSelection();
      this.hud.clearTile();
      this.hud.clearZone();
      this.hud.setSelection(null);
      return;
    }

    this.selectedEntity = findVillageEntityAtTile(
      this.playerState,
      GAME_CONFIG,
      tile.x,
      tile.y,
    );
    this.selectedTile = this.selectedEntity ? null : tile;
    this.redrawSelection();
    this.hud.setTile(tile.x, tile.y);
    this.hud.setZone(this.isBuildable(tile));
    const entity = this.selectedEntity;
    // A tap on a producing building collects. Read-only sessions still select
    // it — viewing is allowed — but the click must not mutate anything.
    if (
      !this.readOnly &&
      entity?.kind === 'building' &&
      (entity.instance.buffer?.amount ?? 0) > 0
    ) {
      this.collectResourceFromBuilding(entity.instance.id);
      return;
    }
    this.updateSelectionPanel(entity);
  }

  private getNow(): number {
    return Math.max(Date.now(), this.playerState.lastSyncAt);
  }

  private updateSelectionPanel(entity: VillageEntity | null): void {
    if (!entity) {
      this.hud.setSelection(null);
      return;
    }

    if (entity.kind === 'building') {
      const level = entity.definition.levels.find(
        (candidate) => candidate.level === entity.instance.level,
      );
      const now = this.getNow();
      const assignment = this.playerState.builders.busy.find(
        (job) => job.buildingId === entity.instance.id,
      );
      this.hud.setSelection({
        kind: 'building',
        id: entity.definition.id,
        entityId: entity.instance.id,
        x: entity.instance.x,
        y: entity.instance.y,
        level: entity.instance.level,
        upgrade: getBuildingUpgradeSnapshot(
          this.playerState,
          GAME_CONFIG,
          entity.instance.id,
          now,
        ),
        progress: assignment
          ? workProgressFor(
              entity.instance,
              GAME_CONFIG,
              assignment.toLevel,
              assignment.finishAt,
              now,
            )
          : null,
        // The panel must know the session cannot act, or a restored read-only
        // record with work in flight would show controls that cannot succeed.
        // The explanation follows the standing hint, so a live conflict never
        // tells the player to fix a clock that is fine.
        readOnly: this.readOnly,
        readOnlyNoteKey: readOnlyControlsNoteFor(this.readOnlyHintKey),
        ...(level?.produces
          ? {
              collection: {
                resource: level.produces,
                amount: entity.instance.buffer?.amount ?? 0,
              },
            }
          : {}),
      });
      return;
    }

    this.hud.setSelection({
      kind: 'obstacle',
      id: entity.definition.id,
      // The instance id, not the type: the village holds several trees and
      // rocks, and the command addresses one of them.
      entityId: entity.instance.id,
      x: entity.instance.x,
      y: entity.instance.y,
      // The configured reward, shown as a preview. What is actually credited
      // depends on storage room at the moment of removal and is reported
      // afterwards from the command's own event.
      reward: entity.definition.reward,
      rewardCapped: hasCappedReward(
        entity.definition.reward,
        storageCapacity(this.playerState, GAME_CONFIG),
      ),
    });
  }

  private collectResourceFromBuilding(buildingId: number): void {
    const entity = listVillageEntities(this.playerState, GAME_CONFIG).find(
      (candidate) => candidate.kind === 'building' && candidate.instance.id === buildingId,
    );
    if (!entity || entity.kind !== 'building') return;

    const now = this.getNow();
    const result = runVillageAction(
      this.playerState,
      {
        id: 'collect-' + now + '-' + buildingId,
        type: 'CollectResource',
        payload: { buildingId },
      },
      { config: GAME_CONFIG, now, readOnly: this.readOnly },
    );
    if (!result.ok) {
      if (result.reason === 'read_only') this.hud.setHint(this.readOnlyHintKey);
      return;
    }

    const collection = result.events.find((event) => event.type === 'ResourceCollected');
    this.playerState = result.state;
    this.announceCompletions(result.events);
    this.persist();
    this.hud.setVillageSnapshot(
      buildVillageHudSnapshot(this.playerState, GAME_CONFIG, now),
    );
    this.hud.setShopCatalog(listBuildingShopItems(this.playerState, GAME_CONFIG));
    this.refreshSelectionAfterCatchUp();

    if (collection?.type === 'ResourceCollected') {
      const updated = listVillageEntities(this.playerState, GAME_CONFIG).find(
        (candidate) => candidate.kind === 'building' && candidate.instance.id === buildingId,
      );
      if (updated?.kind === 'building') {
        this.showCollectionFeedback(updated, collection.accepted, collection.overflow, collection.resource);
      }
    }
  }

  /**
   * Clears one obstacle through the authoritative command.
   *
   * The obstacle id comes from the selection panel's own dataset, so it is
   * always the instance the player pointed at. Nothing is edited locally: the
   * command removes the obstacle from the state, frees its tiles and decides
   * how much of the configured reward fits into storage. A refusal leaves the
   * selection, the village and the save exactly as they were.
   */
  private removeObstacle(obstacleId: number): void {
    if (this.readOnly) {
      this.hud.setHint(this.readOnlyHintKey);
      return;
    }

    const entity = listVillageEntities(this.playerState, GAME_CONFIG).find(
      (candidate) => candidate.instance.id === obstacleId,
    );
    // A stale id can only come from a panel that outlived its obstacle; the
    // command would reject it anyway, but there would be no tile to point at.
    if (!entity || entity.kind !== 'obstacle') {
      this.hud.setSelection(null);
      this.hud.setHint('obstacle.removeFailed');
      return;
    }

    const point = tileCenterToScreen(
      entity.instance.x + entity.definition.size.w / 2,
      entity.instance.y + entity.definition.size.h / 2,
    );

    const now = this.getNow();
    const attempt = resolveObstacleRemoval({
      state: this.playerState,
      config: GAME_CONFIG,
      obstacleId,
      now,
      readOnly: this.readOnly,
    });

    if (attempt.kind === 'refused') {
      // Saving was switched off underneath us; the session warning explains it.
      this.hud.setHint(this.readOnlyHintKey);
      return;
    }
    if (attempt.kind === 'rejected') {
      // The obstacle stays rendered and selected so the player can retry.
      this.hud.setHint('obstacle.removeFailed');
      return;
    }

    this.playerState = attempt.state;
    this.announceCompletions(attempt.events);
    this.persist();

    // The obstacle no longer exists, so its selection target must go with it.
    this.cancelMode();
    this.selectedEntity = null;
    this.selectedTile = null;
    this.redrawSelection();
    this.hud.setSelection(null);

    this.drawVillageEntities();
    this.hud.setVillageSnapshot(buildVillageHudSnapshot(this.playerState, GAME_CONFIG, now));
    this.hud.setShopCatalog(listBuildingShopItems(this.playerState, GAME_CONFIG));

    if (attempt.removed) {
      const feedback = obstacleRemovalFeedback(attempt.removed);
      this.hud.setHint(feedback.key, feedback.params);
      this.showFloatingMessage(point, t(feedback.key, feedback.params), '#f4d28a');
    }
  }

  private showCollectionFeedback(
    entity: Extract<VillageEntity, { kind: 'building' }>,
    accepted: number,
    overflow: number,
    resource: ResourceId,
  ): void {
    const point = tileCenterToScreen(
      entity.instance.x + entity.definition.size.w / 2,
      entity.instance.y + entity.definition.size.h / 2,
    );
    const resourceName = t(('resource.' + resource) as TranslationKey);
    let message: string;
    if (accepted <= 0) {
      message = t('collection.storageFull');
    } else if (overflow > 0) {
      message = t('collection.floatingOverflow', {
        amount: accepted,
        resource: resourceName,
        overflow,
      });
    } else {
      message = t('collection.floating', { amount: accepted, resource: resourceName });
    }

    this.showFloatingMessage(point, message, accepted > 0 ? '#f4d28a' : '#ef6a6a');
  }

  /**
   * A short-lived number or message above a tile.
   *
   * Placement and collection feedback stays separate from completion notices.
   */
  private showFloatingMessage(
    point: { x: number; y: number },
    message: string,
    color: string,
  ): void {
    const floating = this.add
      .text(point.x, point.y - 20, message, {
        fontFamily: 'system-ui, sans-serif',
        fontSize: '16px',
        fontStyle: 'bold',
        color,
        stroke: '#0d1117',
        strokeThickness: 4,
        align: 'center',
      })
      .setOrigin(0.5);
    this.world.add(floating);
    this.tweens.add({
      targets: floating,
      y: floating.y - 30,
      alpha: 0,
      duration: 900,
      ease: 'Cubic.Out',
      onComplete: () => floating.destroy(),
    });
  }

  private startBuildingUpgrade(buildingId: number): void {
    const now = this.getNow();
    const result = runVillageAction(
      this.playerState,
      {
        id: 'upgrade-' + now + '-' + buildingId,
        type: 'StartUpgrade',
        payload: { buildingId },
      },
      { config: GAME_CONFIG, now, readOnly: this.readOnly },
    );

    if (!result.ok) {
      if (result.reason === 'read_only') this.hud.setHint(this.readOnlyHintKey);
      this.refreshSelectionAfterCatchUp();
      this.hud.setVillageSnapshot(
        buildVillageHudSnapshot(this.playerState, GAME_CONFIG, now),
      );
      return;
    }

    this.playerState = result.state;
    this.announceCompletions(result.events);
    this.persist();
    this.hud.setVillageSnapshot(
      buildVillageHudSnapshot(this.playerState, GAME_CONFIG, now),
    );
    this.hud.setShopCatalog(listBuildingShopItems(this.playerState, GAME_CONFIG));
    this.refreshSelectionAfterCatchUp();
  }

  /**
   * Finishes an upgrade immediately, at the price the simulation quotes.
   *
   * The panel's number is a preview. The `SpeedUp` command recomputes it from
   * the state it is handed and from `now`, so a price that moved between the
   * last tick and this click is charged correctly, and a player who can no
   * longer afford it gets a refusal instead of a free upgrade. On success the
   * returned state is adopted wholesale: level, gems, builder and Keep level all
   * come from the command, never from the button.
   */
  private speedUpBuildingUpgrade(buildingId: number): void {
    // Checked before anything can reconcile. `catchUp` is an in-memory
    // mutation, and a read-only session must not perform one on a click —
    // even one that could never be saved.
    if (this.readOnly) {
      this.hud.setHint(this.readOnlyHintKey);
      return;
    }

    const now = this.getNow();
    const buildingName = this.buildingName(buildingId);

    // Reconcile first, so the panel's price and the simulation agree.
    const ca = this.reconcileForAction(now);
    if (this.finishedIn(ca, buildingId)) {
      this.announceNaturalCompletion(buildingId, ca.completedFrom(buildingId) ?? 0);
      return;
    }

    const result = runVillageAction(
      ca.state,
      {
        id: 'speed-up-' + now + '-' + buildingId,
        type: 'SpeedUp',
        payload: { buildingId },
      },
      { config: GAME_CONFIG, now, readOnly: this.readOnly },
    );

    if (!result.ok) {
      this.reportActionRefusal(now);
      this.hud.setHint(
        result.reason === 'read_only' ? this.readOnlyHintKey : 'upgrade.speedUpRejected',
        result.reason === 'read_only' ? {} : { reason: result.error.message },
      );
      return;
    }

    // The gems the command actually charged, not the button's preview. Reading
    // it from the event keeps the feedback honest even if the price changed.
    const spent = result.events.find(
      (event): event is Extract<typeof event, { type: 'SpeedUpUsed' }> =>
        event.type === 'SpeedUpUsed',
    );
    this.adoptActionState(result.state, now);
    this.announceCompletions(result.events);
    this.hud.setHint(spent?.gemsSpent === 1 ? 'upgrade.speedUpHintOneGem' : 'upgrade.speedUpHint', {
      gems: spent?.gemsSpent ?? 0,
      building: buildingName,
    });
  }

  /**
   * Opens the confirmation for cancelling; the HUD's own confirm button runs
   * the command through {@link cancelBuildingUpgrade}.
   *
   * Looking at the consequences is free: nothing here mutates, persists, or
   * even reads past the building. It is the same preview the dialog prints, so
   * the sentence on screen and the command that follows cannot disagree about
   * which kind of cancellation this is.
   */
  private openCancelUpgrade(buildingId: number): void {
    // Deciding to look at a confirmation is not a mutation, but on a read-only
    // session the confirm could never succeed. Say why instead of opening a
    // dialog whose only possible outcome is a refusal.
    if (this.readOnly) {
      this.hud.setHint(this.readOnlyHintKey);
      return;
    }

    // Reconcile before describing the consequences. A preview built from a
    // stale state could promise a level that has already changed, or offer to
    // cancel work that has already finished.
    const now = this.getNow();
    const ca = this.reconcileForAction(now);
    if (this.finishedIn(ca, buildingId)) {
      this.announceNaturalCompletion(buildingId, ca.completedFrom(buildingId) ?? 0);
      return;
    }

    const preview = getUpgradeCancel(ca.state, GAME_CONFIG, buildingId);
    const building = ca.state.buildings.find((candidate) => candidate.id === buildingId);
    if (preview.kind === 'none' || !building) {
      // The work finished (or the building went away) between the panel's last
      // tick and this press. Refresh so the panel stops offering a dead action.
      this.refreshSelectionAfterCatchUp();
      return;
    }

    this.hud.openCancelUpgradeDialog(
      buildingId,
      t(('building.' + building.type) as TranslationKey),
      preview,
    );
  }

  /**
   * Runs the single `CancelUpgrade` the confirmation authorised.
   *
   * As with StartUpgrade, the simulation decides what cancelling means: it
   * drops the builder reservation, returns the configured refund, and removes a
   * level-0 construction outright. The scene adopts that result and then makes
   * the screen agree with it — including clearing the selection when the
   * selected building no longer exists.
   */
  private cancelBuildingUpgrade(buildingId: number): void {
    // Same rule as Speed Up: no reconciliation, no adoption, no command. A
    // read-only session must leave memory exactly as it found it.
    if (this.readOnly) {
      this.hud.setHint(this.readOnlyHintKey);
      return;
    }

    const now = this.getNow();
    const buildingName = this.buildingName(buildingId);

    // The dialog may have been opened before the deadline and confirmed after
    // it. A dialog still being open is not evidence that the work is still
    // running, so this re-asks the state at the moment of confirmation. Natural
    // completion wins: a finished upgrade is never cancelled, and a finished
    // level-0 construction is never removed.
    const ca = this.reconcileForAction(now);
    if (this.finishedIn(ca, buildingId)) {
      this.announceNaturalCompletion(buildingId, ca.completedFrom(buildingId) ?? 0);
      return;
    }

    const result = runVillageAction(
      ca.state,
      {
        id: 'cancel-upgrade-' + now + '-' + buildingId,
        type: 'CancelUpgrade',
        payload: { buildingId },
      },
      { config: GAME_CONFIG, now, readOnly: this.readOnly },
    );

    if (!result.ok) {
      this.reportActionRefusal(now);
      this.hud.setHint(
        result.reason === 'read_only' ? this.readOnlyHintKey : 'upgrade.cancelRejected',
        result.reason === 'read_only' ? {} : { reason: result.error.message },
      );
      return;
    }

    const removed = result.events.some(
      (event) => event.type === 'BuildingRemoved' && event.buildingId === buildingId,
    );
    this.adoptActionState(result.state, now);
    this.announceCompletions(result.events);
    this.hud.setHint(removed ? 'upgrade.cancelHintRemoved' : 'upgrade.cancelHint', {
      building: buildingName,
    });
  }

  /**
   * Adopts a command's state and brings every dependent view back in sync.
   *
   * One path for Speed Up and Cancel so neither can forget a step: the state is
   * authoritative, the save is scheduled by the same debounced autosave as any
   * other change, and the builders, shop and selection panel are rebuilt from
   * the new state rather than patched by hand.
   */
  private adoptActionState(state: PlayerState, now: number): void {
    this.playerState = state;
    this.persist();
    this.hud.setVillageSnapshot(buildVillageHudSnapshot(this.playerState, GAME_CONFIG, now));
    this.hud.setShopCatalog(listBuildingShopItems(this.playerState, GAME_CONFIG));
    this.drawVillageEntities();
    this.refreshSelectionAfterCatchUp();
  }

  /**
   * Brings the village up to the action's timestamp before the action runs.
   *
   * This is the "natural completion wins" rule. The once-a-second HUD tick is a
   * display convenience; it must never be what decides whether a building is
   * still upgrading. Every action therefore reconciles through the same
   * `catchUp` the tick uses, at the same clamped `getNow()` instant, before it
   * asks the simulation anything.
   *
   * Reconciliation is a *state change* the player could not see yet: work that
   * finished in the gap has to become visible, and it has to be saved, exactly
   * as the tick would have done a fraction of a second later. The returned
   * state is adopted here (and persisted when completions produced events) so a
   * caller cannot forget to. When nothing was due, this is the identity: the
   * same state object, no write, no redraw.
   *
   * A failed `catchUp` (time went backwards, which `getNow()` already clamps
   * away) leaves the state untouched and reports "nothing completed", so the
   * command that follows is still refused by its own time guard rather than by
   * this helper.
   */
  private reconcileForAction(now: number): {
    state: PlayerState;
    /**
     * The level this building was at when its upgrade finished at or before
     * `now`, or `undefined` when its work is still running. `0` distinguishes a
     * finished construction from a finished upgrade.
     */
    completedFrom: (buildingId: number) => number | undefined;
  } {
    const nothing = () => undefined;

    // No window, no work. This is the read-only case (`getNow` clamps to the
    // saved watermark) and the same-instant case: nothing can have completed, so
    // the state is not touched at all rather than cloned and re-adopted.
    if (now <= this.playerState.lastSyncAt) {
      return { state: this.playerState, completedFrom: nothing };
    }

    const caught = catchUp(this.playerState, now, GAME_CONFIG);
    if (!caught.ok) return { state: this.playerState, completedFrom: nothing };

    const completed = new Map<number, number>();
    for (const event of caught.events) {
      if (event.type === 'UpgradeFinished') completed.set(event.buildingId, event.fromLevel);
    }

    this.playerState = caught.state;
    this.announceCompletions(caught.events);
    if (caught.events.length > 0) {
      // Same rule as the tick: completions are worth writing, pure accrual is
      // not (`lastAccruedAt` reproduces it after a reload).
      this.persist();
      this.drawVillageEntities();
      this.hud.setShopCatalog(listBuildingShopItems(this.playerState, GAME_CONFIG));
    }
    this.hud.setVillageSnapshot(buildVillageHudSnapshot(this.playerState, GAME_CONFIG, now));
    this.refreshSelectionAfterCatchUp();

    return { state: this.playerState, completedFrom: (id) => completed.get(id) };
  }

  /** True when the reconciliation just finished this building's work. */
  private finishedIn(
    ca: { completedFrom: (buildingId: number) => number | undefined },
    buildingId: number,
  ): boolean {
    return ca.completedFrom(buildingId) !== undefined;
  }

  /** Translated name of a building, for hints and confirmations. */
  private buildingName(buildingId: number): string {
    const type = this.playerState.buildings.find((b) => b.id === buildingId)?.type ?? '';
    return t(('building.' + type) as TranslationKey);
  }

  /**
   * Reports work that finished before the player's action could run, and leaves
   * the rest of the screen agreeing with it.
   *
   * Reached only after {@link reconcileForAction} has already adopted, saved and
   * re-rendered the completion; this adds the sentence that explains why the
   * action the player just pressed did nothing.
   */
  private announceNaturalCompletion(buildingId: number, fromLevel: number): void {
    this.hud.setHint(
      fromLevel === 0 ? 'upgrade.completedNaturallyConstruction' : 'upgrade.completedNaturally',
      { building: this.buildingName(buildingId) },
    );
  }

  /**
   * Refreshes what the screen shows after a command was refused.
   *
   * `reconciled` says whether {@link reconcileForAction} already adopted a
   * catch-up for this press. When it did, that work is real and may include
   * completions — so the caller adopts it exactly as the tick would have. When
   * it did not, nothing changed and nothing is written: a refusal on an
   * unchanged village must not schedule a save.
   */
  private reportActionRefusal(now: number): void {
    this.refreshSelectionAfterCatchUp();
    this.hud.setVillageSnapshot(buildVillageHudSnapshot(this.playerState, GAME_CONFIG, now));
  }

  private beginPlacement(buildingType: string): void {
    // Entering placement mode is harmless on its own, but the ghost would imply
    // a drop is possible. Refuse up front and say why.
    if (this.readOnly) {
      this.hud.setHint(this.readOnlyHintKey);
      return;
    }

    const item = listBuildingShopItems(this.playerState, GAME_CONFIG).find(
      (candidate) => candidate.id === buildingType,
    );
    if (!item || item.reason !== null) {
      this.hud.setShopCatalog(listBuildingShopItems(this.playerState, GAME_CONFIG));
      return;
    }

    // Replacing the whole interaction also drops any move session in progress,
    // so a shop click can never leave a ghost behind.
    this.interaction = placementInteraction(buildingType);
    this.wallStroke = null;
    this.selectedEntity = null;
    this.selectedTile = null;
    this.redrawSelection();
    this.hud.setSelection(null);
    this.hud.setPlacementMode(
      buildingType,
      buildingType === WALL_BUILDING_TYPE
        ? { instructionsKey: 'placement.wallInstructions' }
        : undefined,
    );
    this.redrawPlacementGhost(this.hoverTile);
  }

  /**
   * Leaves placement or move mode and clears the ghost.
   *
   * The banner's Cancel button and the Escape key both land here, so a stale
   * target cannot outlive the panel that created it.
   */
  private cancelMode(): void {
    this.interaction = cancelInteraction();
    // An uncommitted stroke has no state and no save behind it, so cancelling
    // is complete the moment the draft is dropped.
    this.wallStroke = null;
    this.placementLayer.clear();
    this.hud.setPlacementMode(null);
    this.hud.setHint();
  }

  /** Draws the ghost that belongs to the current mode, if any. */
  private redrawGhost(tile: Tile | null): void {
    if (this.interaction.kind === 'moving') {
      this.redrawMoveGhost(tile);
    } else if (this.interaction.kind === 'placing') {
      if (this.wallPlacement && this.wallStroke !== null) this.redrawWallStroke();
      else this.redrawPlacementGhost(tile);
    } else {
      this.placementLayer.clear();
    }
  }

  private redrawPlacementGhost(tile: Tile | null): void {
    this.placementLayer.clear();
    const buildingType = this.placementType;
    if (buildingType === null) return;
    if (tile === null) {
      this.hud.setPlacementFeedback('outside');
      return;
    }

    const definition = GAME_CONFIG.buildings.find((candidate) => candidate.id === buildingType);
    if (!definition) {
      this.hud.setPlacementFeedback('invalid');
      return;
    }

    const now = this.getNow();
    const preview = previewBuildingPlacement(
      this.playerState,
      GAME_CONFIG,
      buildingType,
      tile.x,
      tile.y,
      now,
    );
    const color = preview.valid ? 0x57d98a : 0xef6a6a;
    const footprint = tileRectToScreenQuad(
      tile.x,
      tile.y,
      definition.size.w,
      definition.size.h,
    );
    this.placementLayer.fillStyle(color, 0.2);
    this.placementLayer.fillPoints(footprint, true);
    this.placementLayer.lineStyle(3, color, 1);
    this.placementLayer.strokePoints(footprint, true);
    this.hud.setPlacementFeedback(preview.valid ? 'valid' : 'invalid');
  }

  // ------------------------------------------------------------- wall strokes

  /**
   * Grows the wall stroke to the tile under `pointer`.
   *
   * The pointer is sampled, not streamed: `extendWallPath` interpolates every
   * cell between the last sample and this one, so a fast drag cannot leave
   * holes, and it erases the trail when the pointer retraces it, so the stroke
   * never branches or jumps a corner. Nothing is executed here — the preview
   * re-plans against the command, and no save is written until the pointer is
   * released.
   */
  private extendWallStroke(pointer: Phaser.Input.Pointer): void {
    const stroke = this.wallStroke;
    if (stroke === null) return;

    const world = this.pointerToWorld(pointer);
    const tile = screenToTileFloor(world.x, world.y);
    // Outside the map there is no cell to add; the trail so far is kept so the
    // player can drag back in without starting over.
    if (!this.isInsideMap(tile)) return;

    const extended = extendWallPath(stroke.path, tile);
    // Length is not enough: a retrace that turns again replaces the tail and
    // keeps the count, and that gesture must still redraw.
    if (wallPathsEqual(extended, stroke.path)) return;

    stroke.path = extended;
    this.redrawWallStroke();
  }

  /**
   * Draws the stroke as the command would accept it.
   *
   * Accepted cells are green, the first refused cell is red, and nothing after
   * it is drawn as possible: the stroke really does stop there. The plan is a
   * prediction, so it is thrown away — the release re-plans from scratch.
   */
  private redrawWallStroke(): void {
    this.placementLayer.clear();
    const stroke = this.wallStroke;
    const buildingType = this.placementType;
    if (stroke === null || buildingType === null) return;

    if (stroke.path.length === 0) {
      this.hud.setPlacementFeedback('outside');
      return;
    }

    const plan = planWallStroke({
      state: this.playerState,
      config: GAME_CONFIG,
      buildingType,
      path: stroke.path,
      now: this.getNow(),
      readOnly: this.readOnly,
    });

    if (plan.kind === 'refused') {
      this.abortWallStroke();
      this.hud.setHint(this.readOnlyHintKey);
      return;
    }

    for (const tile of plan.accepted) {
      this.drawTileOverlay(this.placementLayer, tile, 0x57d98a, 0.28, 0x57d98a, 2);
    }
    if (plan.rejected !== null) {
      this.drawTileOverlay(this.placementLayer, plan.rejected.tile, 0xef6a6a, 0.28, 0xef6a6a, 3);
    }

    // A partially accepted stroke is still a viable one: the release will place
    // the prefix and explain where it stopped.
    this.hud.setPlacementFeedback(
      plan.rejected !== null && plan.accepted.length === 0 ? 'invalid' : 'valid',
    );
  }

  /**
   * Releases the stroke: commits the accepted prefix, or explains why none.
   *
   * The plan is recomputed here rather than reused from the last pointer move,
   * because the village can change during a drag (a builder may finish, and the
   * simulation's clock advances). A stroke of zero segments touches neither the
   * state nor the save, and wall mode stays open either way so the player can
   * draw the next line without going back to the shop.
   */
  private finishWallStroke(): void {
    const stroke = this.wallStroke;
    this.wallStroke = null;
    this.placementLayer.clear();
    if (stroke === null) return;

    const buildingType = this.placementType;
    if (buildingType === null) return;

    if (stroke.path.length === 0) {
      this.hud.setPlacementFeedback('outside');
      return;
    }

    const now = this.getNow();
    const plan = planWallStroke({
      state: this.playerState,
      config: GAME_CONFIG,
      buildingType,
      path: stroke.path,
      now,
      readOnly: this.readOnly,
    });

    if (plan.kind === 'refused') {
      this.cancelMode();
      this.hud.setHint(this.readOnlyHintKey);
      return;
    }

    const feedback = wallStrokeFeedback(plan);

    if (!plan.changed) {
      // Nothing was accepted: the state, the save and the mode are all
      // untouched, so the player can simply try another line.
      this.redrawGhost(this.hoverTile);
      this.hud.setPlacementFeedback('invalid');
      if (feedback) this.hud.setHint(feedback.key, feedback.params);
      return;
    }

    this.playerState = plan.state;
    this.announceCompletions(plan.events);
    this.persist();

    this.drawVillageEntities();
    this.hud.setVillageSnapshot(buildVillageHudSnapshot(this.playerState, GAME_CONFIG, now));
    this.hud.setShopCatalog(listBuildingShopItems(this.playerState, GAME_CONFIG));
    // Hover preview from the new state, so the cells just filled stop being
    // advertised as free.
    this.redrawGhost(this.hoverTile);
    this.hud.setPlacementFeedback('none');
    if (feedback) this.hud.setHint(feedback.key, feedback.params);
  }

  /**
   * Drops an uncommitted stroke.
   *
   * Used by Escape/Cancel, a pinch, a second pointer and a read-only
   * transition. No command has run for the draft, so there is nothing to undo.
   */
  private abortWallStroke(): void {
    if (this.wallStroke === null) return;
    this.wallStroke = null;
    this.placementLayer.clear();
    if (this.wallPlacement) this.hud.setPlacementFeedback('none');
  }

  private tryPlaceBuildingAt(pointer: Phaser.Input.Pointer): void {
    // Unreachable while `beginPlacement` refuses, kept as the second gate in
    // case placement mode is ever entered by another route.
    if (this.readOnly) return;

    const world = this.pointerToWorld(pointer);
    const tile = screenToTileFloor(world.x, world.y);
    if (!this.isInsideMap(tile)) {
      this.hud.setPlacementFeedback('outside');
      return;
    }

    this.hoverTile = tile;
    this.redrawHover();
    this.hud.setTile(tile.x, tile.y);
    this.hud.setZone(this.isBuildable(tile));
    this.redrawPlacementGhost(tile);

    const buildingType = this.placementType;
    if (buildingType === null) return;

    const now = this.getNow();
    const result = runVillageAction(
      this.playerState,
      {
        id: 'place-' + now + '-' + buildingType + '-' + tile.x + '-' + tile.y,
        type: 'PlaceBuilding',
        payload: { buildingType, x: tile.x, y: tile.y },
      },
      { config: GAME_CONFIG, now, readOnly: this.readOnly },
    );
    if (!result.ok) {
      if (result.reason === 'read_only') this.hud.setHint(this.readOnlyHintKey);
      else this.hud.setPlacementFeedback('invalid');
      return;
    }

    this.playerState = result.state;
    this.announceCompletions(result.events);
    this.persist();
    this.selectedEntity = null;
    this.selectedTile = null;
    this.redrawSelection();
    this.hud.setSelection(null);
    this.cancelMode();
    this.drawVillageEntities();
    this.hud.setVillageSnapshot(
      buildVillageHudSnapshot(this.playerState, GAME_CONFIG, now),
    );
    this.hud.setShopCatalog(listBuildingShopItems(this.playerState, GAME_CONFIG));
  }

  // ---------------------------------------------------------------- move mode

  /**
   * Enters Move Mode for the building the player selected.
   *
   * Nothing about the village changes here: no command runs, no resource moves,
   * no save is queued. Only the interaction and the banner change, so an
   * abandoned move is indistinguishable from never having started one.
   */
  private beginMove(buildingId: number): void {
    // Refused up front rather than at the drop: a ghost would imply the move can
    // be committed, and in a read-only session it never can.
    if (this.readOnly) {
      this.hud.setHint(this.readOnlyHintKey);
      return;
    }

    const entity =
      listVillageEntities(this.playerState, GAME_CONFIG).find(
        (candidate) => candidate.instance.id === buildingId,
      ) ?? null;
    const started = beginMoveInteraction(this.playerState, entity);
    if (!started.ok) {
      // Not reachable from the rendered panel — the button only exists for a
      // building that is in the village — but a stale panel must not start a
      // mode with no target. Leave the map untouched and drop any stale hint.
      this.hud.setHint();
      return;
    }

    this.interaction = started.interaction;
    this.wallStroke = null;
    // The selection panel stays open: it carries the building's details and its
    // original coordinates, which is the reference point for the move.
    this.hud.setMoveMode(started.interaction.session.buildingType);
    // No ghost until the player points somewhere: the banner asks for a
    // destination, and assuming one (the last hovered tile) would preview a
    // move the player has not chosen.
    this.placementLayer.clear();
  }

  /**
   * Draws the destination preview for the move in progress.
   *
   * The candidate footprint is coloured by asking the real command, and the
   * building itself stays drawn at its original position: the village is only
   * changed when a click commits, never while hovering.
   */
  private redrawMoveGhost(tile: Tile | null): void {
    this.placementLayer.clear();
    const session = this.moveSession;
    if (session === null) return;
    if (tile === null) {
      this.hud.setMoveFeedback('outside');
      return;
    }

    const definition = GAME_CONFIG.buildings.find(
      (candidate) => candidate.id === session.buildingType,
    );
    if (!definition) {
      this.hud.setMoveFeedback('invalid');
      return;
    }

    const preview = previewBuildingMove(
      this.playerState,
      GAME_CONFIG,
      session.buildingId,
      tile.x,
      tile.y,
      this.getNow(),
    );
    const color = preview.valid ? 0x57d98a : 0xef6a6a;
    const footprint = tileRectToScreenQuad(
      tile.x,
      tile.y,
      definition.size.w,
      definition.size.h,
    );
    this.placementLayer.fillStyle(color, 0.2);
    this.placementLayer.fillPoints(footprint, true);
    this.placementLayer.lineStyle(3, color, 1);
    this.placementLayer.strokePoints(footprint, true);
    this.hud.setMoveFeedback(preview.valid ? 'valid' : 'invalid');
  }

  /**
   * Commits the move at the tapped tile, or reports why it cannot.
   *
   * The decision comes from `resolveMoveAttempt`, which runs the authoritative
   * command through the read-only gate; the scene only adopts a state that came
   * back as `moved`. A rejected destination leaves the village, the save and
   * the mode untouched so the player can simply pick another tile.
   */
  private tryMoveAt(pointer: Phaser.Input.Pointer): void {
    const session = this.moveSession;
    if (session === null) return;

    if (this.readOnly) {
      this.cancelMode();
      this.hud.setHint(this.readOnlyHintKey);
      return;
    }

    const world = this.pointerToWorld(pointer);
    const tile = screenToTileFloor(world.x, world.y);
    if (!this.isInsideMap(tile)) {
      this.hud.setMoveFeedback('outside');
      return;
    }

    this.hoverTile = tile;
    this.redrawHover();
    this.hud.setTile(tile.x, tile.y);
    this.hud.setZone(this.isBuildable(tile));
    this.redrawMoveGhost(tile);

    const now = this.getNow();
    const attempt = resolveMoveAttempt({
      state: this.playerState,
      config: GAME_CONFIG,
      session,
      x: tile.x,
      y: tile.y,
      now,
      readOnly: this.readOnly,
    });

    if (attempt.kind === 'refused') {
      // Saving was switched off underneath us (a conflict can land at any
      // time). Close the mode; the session's own warning explains why.
      this.cancelMode();
      this.hud.setHint(this.readOnlyHintKey);
      return;
    }
    if (attempt.kind === 'noop') {
      // Tapping the building's own tiles means "I am done", not "re-place it
      // here": no command, no event, no save.
      this.cancelMode();
      this.hud.setHint('move.noop');
      return;
    }
    if (attempt.kind === 'rejected') {
      this.hud.setMoveFeedback('invalid');
      return;
    }

    this.playerState = attempt.state;
    this.announceCompletions(attempt.events);
    this.persist();
    this.cancelMode();
    // Redraw from the authoritative state, then re-derive the selected entity so
    // the panel shows the new coordinates.
    this.drawVillageEntities();
    this.refreshSelectionAfterCatchUp();
    this.hud.setVillageSnapshot(
      buildVillageHudSnapshot(this.playerState, GAME_CONFIG, now),
    );
    this.hud.setShopCatalog(listBuildingShopItems(this.playerState, GAME_CONFIG));
    this.hud.setHint('move.done', {
      building: t(('building.' + session.buildingType) as TranslationKey),
      x: tile.x,
      y: tile.y,
    });
  }

  private refreshSelectionAfterCatchUp(): void {
    const selected = this.selectedEntity;
    if (!selected) return;
    const updated = listVillageEntities(this.playerState, GAME_CONFIG).find(
      (entity) =>
        entity.kind === selected.kind && entity.instance.id === selected.instance.id,
    );
    this.selectedEntity = updated ?? null;
    this.redrawSelection();
    this.updateSelectionPanel(this.selectedEntity);
  }

  // ----------------------------------------------------------------- update

  override update(_time: number, delta: number): void {
    this.fpsElapsed += delta;
    this.fpsFrames += 1;
    this.villageHudElapsed += delta;

    if (this.fpsElapsed >= 250) {
      this.hud.setFps((this.fpsFrames * 1000) / this.fpsElapsed);
      this.fpsElapsed = 0;
      this.fpsFrames = 0;
    }

    // Countdown text is presentation-only; simulation rules still receive an
    // explicit timestamp and never read the wall clock themselves.
    if (this.villageHudElapsed >= 1000) {
      const now = this.getNow();
      if (this.readOnly) {
        // Time is frozen at the saved watermark. Rebuilding the snapshot keeps
        // countdowns honest at that instant; running `catchUp` here would be a
        // mutation the session could never save.
        this.hud.setVillageSnapshot(
          buildVillageHudSnapshot(this.playerState, GAME_CONFIG, now),
        );
        this.villageHudElapsed = 0;
        return;
      }

      const caught = catchUp(this.playerState, now, GAME_CONFIG);
      if (caught.ok) {
        this.playerState = caught.state;
        this.announceCompletions(caught.events);
        this.hud.setVillageSnapshot(
          buildVillageHudSnapshot(this.playerState, GAME_CONFIG, now),
        );

        if (caught.events.length > 0) {
          // Constructions and upgrades completed during this window. The
          // accrual that produced no event is deliberately not saved;
          // `lastAccruedAt` reproduces it after a reload.
          this.persist();
          this.drawVillageEntities();
          this.hud.setShopCatalog(listBuildingShopItems(this.playerState, GAME_CONFIG));
        }
        // Collector buffers can grow without completion events, so keep the
        // selected building's buffered amount in sync with the HUD.
        this.refreshSelectionAfterCatchUp();
        this.redrawGhost(this.hoverTile);
      }
      this.villageHudElapsed = 0;
    }
  }
}
