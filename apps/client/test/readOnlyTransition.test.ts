import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * A live save conflict can turn a writable session read-only at any moment.
 *
 * This suite drives the real `BootScene` and the real `Hud` over a fake DOM and
 * a mocked Phaser base class, so the transition is exercised where it actually
 * happens. Phaser never draws here: the graphics layers are no-op proxies and
 * the only state under test is the scene's own.
 *
 * Two guarantees are pinned:
 *
 * 1. `enterReadOnly('conflict')` closes and *synchronously* retires an open
 *    Cancel confirmation and its target, then rebuilds the selected panel so
 *    both in-flight controls are disabled and untargeted.
 * 2. `speedUpBuildingUpgrade` and `cancelBuildingUpgrade` refuse before
 *    `reconcileForAction`, so a read-only session cannot mutate even in-memory
 *    state — even when the device clock is past the upgrade's finish time.
 */

vi.mock('phaser', () => ({
  default: {
    Scene: class {
      constructor(_config: unknown) {}
    },
  },
}));

import { GAME_CONFIG } from '@coc/game-data';
import { applyCommand, createNewPlayerState, type PlayerState } from '@coc/sim-core';
import { BootScene } from '../src/scenes/BootScene';
import { Hud } from '../src/hud';
import { listVillageEntities } from '../src/villageLayout';

const noop = new Proxy({}, { get: () => () => undefined }) as Record<
  string,
  (...args: unknown[]) => void
>;

interface Node {
  hidden: boolean;
  disabled: boolean;
  open: boolean;
  textContent: string;
  dataset: Record<string, string>;
  attributes: Record<string, string>;
  classList: { add: () => void; remove: () => void };
  setAttribute: (name: string, value: string) => void;
  getAttribute: (name: string) => string | null;
  removeAttribute: (name: string) => void;
  focus: () => void;
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
  showModal: () => void;
  close: () => void;
  replaceChildren: () => void;
  append: () => void;
  querySelector: () => null;
  style: Record<string, string>;
}

class FakeElement {
  constructor(public dataset: Record<string, string>) {}
  closest(): FakeElement {
    return this;
  }
}

const IDS = [
  'selection-panel',
  'selection-kind',
  'selection-title',
  'selection-meta',
  'selection-buffer',
  'selection-collect',
  'selection-move',
  'selection-remove',
  'selection-reward',
  'selection-upgrade',
  'selection-upgrade-title',
  'selection-upgrade-cost',
  'selection-upgrade-stats',
  'selection-upgrade-status',
  'selection-upgrade-button',
  'selection-speed-up',
  'selection-speed-up-note',
  'selection-cancel-upgrade',
  'cancel-upgrade-dialog',
  'cancel-upgrade-title',
  'cancel-upgrade-consequence',
  'cancel-upgrade-refund',
  'cancel-upgrade-dismiss',
  'cancel-upgrade-confirm',
  'placement-banner',
  'placement-title',
  'hud-hint',
  'save-status',
  'shop-panel',
  'shop-toggle',
  'shop-items',
] as const;

function makeNode(id: string): Node {
  const listeners = new Map<string, Array<() => void>>();
  const node: Node = {
    hidden: false,
    disabled: false,
    open: false,
    textContent: '',
    dataset: {},
    attributes: {},
    classList: { add: () => {}, remove: () => {} },
    style: {},
    setAttribute(name, value) {
      node.attributes[name] = value;
    },
    getAttribute: (name) => node.attributes[name] ?? null,
    removeAttribute: (name) => {
      delete node.attributes[name];
    },
    focus: () => {},
    addEventListener: (type, listener) => {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
    removeEventListener: (type, listener) => {
      listeners.set(
        type,
        (listeners.get(type) ?? []).filter((candidate) => candidate !== listener),
      );
    },
    showModal: () => {
      node.open = true;
    },
    close: () => {
      node.open = false;
      for (const listener of listeners.get('close') ?? []) listener();
    },
    replaceChildren: () => {},
    append: () => {},
    querySelector: () => null,
  };
  void id;
  return node;
}

interface Harness {
  scene: BootScene;
  nodes: Record<string, Node>;
  scheduled: PlayerState[];
  clickNode: (id: string) => void;
}

/**
 * A real scene + real HUD over a fake DOM.
 *
 * `readOnly` starts writable, as it is before a conflict is detected.
 */
function harness(state: PlayerState): Harness {
  const nodes: Record<string, Node> = {};
  for (const id of IDS) nodes[id] = makeNode(id);

  let rootClick: ((event: { target: unknown }) => void) | null = null;
  const root = {
    addEventListener: (type: string, listener: (event: { target: unknown }) => void) => {
      if (type === 'click') rootClick = listener;
    },
    removeEventListener: () => {},
    setAttribute: () => {},
    contains: () => true,
    querySelector: (selector: string) =>
      nodes[selector.startsWith('#') ? selector.slice(1) : selector] ?? null,
  };

  const hud = new Hud(root as unknown as HTMLElement);
  const scheduled: PlayerState[] = [];
  hud.setShopHandlers({
    onSelectBuilding: () => {},
    onCancelPlacement: () => {},
    onCollectResource: () => {},
    onStartUpgrade: () => {},
    onMoveBuilding: () => {},
    onRemoveObstacle: () => {},
    onSpeedUp: () => {},
    onOpenCancelUpgrade: () => {},
    onCancelUpgrade: () => {},
  });

  const scene = new BootScene({
    state,
    autosave: {
      schedule: (next: PlayerState) => scheduled.push(next),
      flush: () => Promise.resolve(),
      dispose: () => {},
      setOnStatus: () => {},
      setOnError: () => {},
      setOnConflict: () => {},
      currentStatus: 'idle',
      currentConflict: undefined,
    } as never,
    source: 'restored',
    events: [],
    reconciled: false,
    problem: null,
    revision: 1,
  });

  const internal = scene as unknown as Record<string, unknown>;
  internal.hud = hud;
  internal.playerState = state;
  internal.readOnly = false;
  internal.selectLayer = noop;
  internal.placementLayer = noop;
  internal.entityLayer = noop;
  internal.selectedTile = null;

  const selectWell = (): void => {
    const entity = listVillageEntities(state, GAME_CONFIG).find(
      (candidate) => candidate.kind === 'building' && candidate.instance.id === 3,
    );
    internal.selectedEntity = entity ?? null;
    (internal.updateSelectionPanel as (entity: unknown) => void).call(scene, entity);
  };
  selectWell();

  return {
    scene,
    nodes,
    scheduled,
    clickNode: (id) => {
      if (!rootClick) throw new Error('the HUD attached no click listener');
      rootClick({ target: new FakeElement(nodes[id]!.dataset) });
    },
  };
}

/** The starter Essence Well, upgrading from level 1 → 2 at `startAt`. */
function upgradingWell(startAt: number): PlayerState {
  const started = applyCommand(
    createNewPlayerState(GAME_CONFIG, startAt),
    { id: 'start', type: 'StartUpgrade', payload: { buildingId: 3 } },
    { config: GAME_CONFIG, now: startAt },
  );
  if (!started.ok) throw new Error('fixture failed to start the upgrade');
  return started.state;
}

let realElement: unknown;

beforeAll(() => {
  const globals = globalThis as unknown as {
    Element?: unknown;
    window?: unknown;
    document?: unknown;
  };
  realElement = globals.Element;
  globals.Element = FakeElement;
  globals.window ??= { addEventListener: () => {}, removeEventListener: () => {} };
  globals.document ??= {
    addEventListener: () => {},
    removeEventListener: () => {},
    createElement: () => makeNode('created'),
    visibilityState: 'visible',
  };
});

afterAll(() => {
  (globalThis as unknown as { Element?: unknown }).Element = realElement;
});

describe('a live save conflict while an upgrade and its Cancel dialog are active', () => {
  it('closes the dialog, retires its target, and disables both controls', () => {
    // A watermark in the future keeps `getNow()` frozen at the saved instant, so
    // nothing catches up while the session is still writable.
    const startAt = Date.now() + 600_000;
    const state = upgradingWell(startAt);
    const { scene, nodes, scheduled } = harness(state);

    // Writable: the panel offers both controls, each carrying its target.
    expect(nodes['selection-speed-up']!.hidden).toBe(false);
    expect(nodes['selection-speed-up']!.disabled).toBe(false);
    expect(nodes['selection-speed-up']!.dataset.buildingId).toBe('3');
    expect(nodes['selection-cancel-upgrade']!.disabled).toBe(false);
    expect(nodes['selection-cancel-upgrade']!.dataset.buildingId).toBe('3');

    // The confirmation is open with the confirm button targeting the building.
    (scene as unknown as { openCancelUpgrade: (id: number) => void }).openCancelUpgrade(3);
    expect(nodes['cancel-upgrade-dialog']!.open).toBe(true);
    expect(nodes['cancel-upgrade-confirm']!.dataset.buildingId).toBe('3');

    // The conflict arrives while the dialog is up.
    (scene as unknown as { enterReadOnly: (why: string) => void }).enterReadOnly('conflict');

    // The dialog is closed and its target retired synchronously — not left to
    // the browser's queued `close` event.
    expect(nodes['cancel-upgrade-dialog']!.open).toBe(false);
    expect(nodes['cancel-upgrade-confirm']!.dataset.buildingId).toBeUndefined();

    // Both controls are disabled and untargeted.
    expect(nodes['selection-speed-up']!.disabled).toBe(true);
    expect(nodes['selection-cancel-upgrade']!.disabled).toBe(true);
    expect(nodes['selection-speed-up']!.dataset.buildingId).toBeUndefined();
    expect(nodes['selection-cancel-upgrade']!.dataset.buildingId).toBeUndefined();

    // The explanation names the conflict, not the clock, and says read-only.
    // The panel's note must agree with the standing hint: sending a player whose
    // other tab won to fix their clock hides the one action that recovers their
    // progress (reload).
    expect(nodes['hud-hint']!.textContent).toContain('another tab saved a newer village');
    expect(nodes['hud-hint']!.textContent).toContain('Read-only');
    expect(nodes['selection-speed-up-note']!.textContent).toContain('another tab saved a newer');
    expect(nodes['selection-speed-up-note']!.textContent).toContain('reloaded');
    expect(nodes['selection-speed-up-note']!.textContent).not.toContain('clock');

    // Nothing was written and the state was not touched.
    expect(scheduled).toHaveLength(0);
    expect((scene as unknown as { playerState: PlayerState }).playerState).toBe(state);
  });

  it('leaves no control that can dispatch a command after the conflict', () => {
    const startAt = Date.now() + 600_000;
    const state = upgradingWell(startAt);
    const { scene, nodes, clickNode } = harness(state);

    (scene as unknown as { openCancelUpgrade: (id: number) => void }).openCancelUpgrade(3);
    (scene as unknown as { enterReadOnly: (why: string) => void }).enterReadOnly('conflict');

    const playerState = (scene as unknown as { playerState: PlayerState }).playerState;
    const before = JSON.stringify(playerState);

    // A stray press on either control — or a queued press on the retired confirm
    // — has no target to dispatch, so nothing changes.
    clickNode('selection-speed-up');
    clickNode('selection-cancel-upgrade');
    clickNode('cancel-upgrade-confirm');

    expect(JSON.stringify((scene as unknown as { playerState: PlayerState }).playerState)).toBe(
      before,
    );
    expect(nodes['cancel-upgrade-dialog']!.open).toBe(false);
  });

  it('keeps the clock wording for a clock_behind session', () => {
    const startAt = Date.now() + 600_000;
    const state = upgradingWell(startAt);
    const { scene, nodes } = harness(state);

    (scene as unknown as { enterReadOnly: (why: string) => void }).enterReadOnly('clock_behind');

    expect(nodes['hud-hint']!.textContent).toContain('clock');
    expect(nodes['selection-speed-up-note']!.textContent).toContain('clock is corrected');
  });

  it('re-renders the panel explanation when the read-only reason changes', () => {
    const startAt = Date.now() + 600_000;
    const state = upgradingWell(startAt);
    const { scene, nodes } = harness(state);
    const enter = (why: string): void =>
      (scene as unknown as { enterReadOnly: (why: string) => void }).enterReadOnly(why);

    enter('clock_behind');
    expect(nodes['selection-speed-up-note']!.textContent).toContain('clock is corrected');

    // A later entry with a different reason must not leave the old wording on
    // screen: the note is chosen from the hint, so it has to be rebuilt.
    enter('conflict');
    expect(nodes['selection-speed-up-note']!.textContent).toContain('another tab saved a newer');
    expect(nodes['selection-speed-up-note']!.textContent).not.toContain('clock');
  });

  it('keeps an upgrade that is still running when the conflict lands', () => {
    const startAt = Date.now() + 600_000;
    const state = upgradingWell(startAt);
    const { scene } = harness(state);

    (scene as unknown as { enterReadOnly: (why: string) => void }).enterReadOnly('conflict');

    const after = (scene as unknown as { playerState: PlayerState }).playerState;
    expect(after).toBe(state);
    const well = after.buildings.find((building) => building.id === 3);
    expect(well?.level).toBe(1);
    expect(well?.upgrade).toBeDefined();
  });
});

describe('early read-only guards in the in-flight handlers', () => {
  it('Speed Up does not reconcile or adopt even when the clock is past finishAt', () => {
    // The device clock is far past the upgrade's finish time, so `catchUp` would
    // complete it if the handler reconciled. Read-only must not get that far.
    const startAt = Date.now() - 120_000;
    const state = upgradingWell(startAt);
    const finishAt = state.buildings.find((building) => building.id === 3)?.upgrade?.finishAt;
    expect(finishAt).toBeLessThan(Date.now());

    const { scene, nodes, scheduled } = harness(state);
    (scene as unknown as { enterReadOnly: (why: string) => void }).enterReadOnly('clock_behind');

    // Even if a target somehow remained, the handler must refuse before any
    // reconciliation. `speedUpBuildingUpgrade` is private; call it directly.
    (scene as unknown as { speedUpBuildingUpgrade: (id: number) => void }).speedUpBuildingUpgrade(
      3,
    );

    const after = (scene as unknown as { playerState: PlayerState }).playerState;
    // The very same object, not a caught-up clone.
    expect(after).toBe(state);
    expect(after.buildings.find((building) => building.id === 3)?.level).toBe(1);
    expect(after.buildings.find((building) => building.id === 3)?.upgrade).toBeDefined();
    expect(after.builders.busy).toHaveLength(1);
    expect(scheduled).toHaveLength(0);
    expect(nodes['hud-hint']!.textContent).toContain('Read-only');
  });

  it('Cancel does not reconcile or adopt even when the clock is past finishAt', () => {
    const startAt = Date.now() - 120_000;
    const state = upgradingWell(startAt);
    const { scene, nodes, scheduled } = harness(state);
    (scene as unknown as { enterReadOnly: (why: string) => void }).enterReadOnly('clock_behind');

    (scene as unknown as { cancelBuildingUpgrade: (id: number) => void }).cancelBuildingUpgrade(3);

    const after = (scene as unknown as { playerState: PlayerState }).playerState;
    expect(after).toBe(state);
    const well = after.buildings.find((building) => building.id === 3);
    // Not cancelled and not completed: level 1, still upgrading, builder held.
    expect(well?.level).toBe(1);
    expect(well?.upgrade).toBeDefined();
    expect(after.builders.busy).toHaveLength(1);
    expect(scheduled).toHaveLength(0);
    expect(nodes['cancel-upgrade-dialog']!.open).toBe(false);
    expect(nodes['hud-hint']!.textContent).toContain('Read-only');
  });
});
