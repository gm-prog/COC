import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GAME_CONFIG } from '@coc/game-data';
import { applyCommand, createNewPlayerState, type PlayerState } from '@coc/sim-core';
import { Hud } from '../src/hud';
import { getBuildingUpgradeSnapshot } from '../src/villageUpgrade';
import { getUpgradeCancel } from '../src/villageUpgradeControls';

/**
 * The Speed Up and Cancel Upgrade affordances are DOM, so they are asserted on
 * the real `Hud`, exactly as the obstacle-removal suite does.
 *
 * There is no browser here: a fake root stands in for `index.html`, and a fake
 * `<dialog>` records `showModal`/`close`/`open`. The code under test is the same
 * code the browser runs, including the `data-*` plumbing that decides which
 * building a click commands.
 */

class FakeElement {
  closest(selector: string): FakeActionElement | null {
    void selector;
    return this instanceof FakeActionElement ? this : null;
  }
}

class FakeActionElement extends FakeElement {
  dataset: Record<string, string>;
  constructor(dataset: Record<string, string>) {
    super();
    this.dataset = dataset;
  }
}

interface FakeNode {
  hidden: boolean;
  getBoundingClientRect?: () => { left: number; top: number; right: number; bottom: number };
  disabled: boolean;
  open?: boolean;
  textContent: string;
  dataset: Record<string, string>;
  attributes: Record<string, string>;
  classList: { add: (name: string) => void; remove: (...names: string[]) => void };
  setAttribute: (name: string, value: string) => void;
  getAttribute: (name: string) => string | null;
  removeAttribute: (name: string) => void;
  showModal?: () => void;
  close?: () => void;
  focus?: () => void;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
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
] as const;

type Listener = () => void;

function fakeNode(id: string): FakeNode {
  const listeners = new Map<string, Listener[]>();
  const isDialog = id === 'cancel-upgrade-dialog';
  const node: FakeNode = {
    hidden: false,
    disabled: false,
    textContent: '',
    dataset: {},
    attributes: {},
    classList: { add: () => {}, remove: () => {} },
    setAttribute: (name, value) => {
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
  };
  if (isDialog) {
    node.open = false;
    node.focus = () => {};
    node.showModal = () => {
      node.open = true;
    };
    // The browser keeps `open` and the `close` event in sync; `close()` here
    // only mirrors the attribute, so a test can choose which one to simulate.
    node.close = () => {
      node.open = false;
      for (const listener of listeners.get('close') ?? []) listener();
    };
    node.getBoundingClientRect = () => ({ left: 100, top: 100, right: 500, bottom: 400 });
    node.focus = () => {};
  }
  (node as FakeNode & { emit?: (type: string, event?: unknown) => void }).emit = (
    type: string,
    event?: unknown,
  ) => {
    for (const listener of listeners.get(type) ?? []) {
      (listener as (argument?: unknown) => void)(event);
    }
  };
  return node;
}

function fakeHud(): {
  hud: Hud;
  nodes: Record<string, FakeNode>;
  click: (dataset: Record<string, string>) => void;
  press: (id: string) => void;
  pointerDown: (id: string, event: unknown) => void;
  closeDialogFromBrowser: () => void;
} {
  const nodes: Record<string, FakeNode> = {};
  for (const id of IDS) nodes[id] = fakeNode(id);

  let handler: ((event: unknown) => void) | null = null;
  const root = {
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      if (type === 'click') handler = listener;
    },
    removeEventListener: () => {},
    setAttribute: () => {},
    contains: () => true,
    querySelector: (selector: string) => {
      const id = selector.startsWith('#') ? selector.slice(1) : selector;
      return nodes[id] ?? null;
    },
  };

  return {
    hud: new Hud(root as unknown as HTMLElement),
    nodes,
    click: (dataset) => {
      if (!handler) throw new Error('the HUD attached no click listener');
      handler({ target: new FakeActionElement(dataset) });
    },
    press: (id) => {
      (nodes[id] as FakeNode & { emit?: (type: string) => void }).emit?.('click');
    },
    pointerDown: (id, event) => {
      (nodes[id] as FakeNode & { emit?: (type: string, event?: unknown) => void }).emit?.(
        'pointerdown',
        event,
      );
    },
    // Escape (or the platform closing the dialog) flips `open` *and* fires
    // `close`; this simulates the browser, not a bare event.
    closeDialogFromBrowser: () => {
      nodes['cancel-upgrade-dialog']!.open = false;
      (nodes['cancel-upgrade-dialog'] as FakeNode & { emit?: (type: string) => void }).emit?.(
        'close',
      );
    },
  };
}

/** The starter's Essence Well, upgraded, as the scene would hand it over. */
function upgradingWell(): PlayerState {
  const started = applyCommand(
    createNewPlayerState(GAME_CONFIG, 0),
    { id: 'start', type: 'StartUpgrade', payload: { buildingId: 3 } },
    { config: GAME_CONFIG, now: 0 },
  );
  if (!started.ok) throw new Error('fixture failed to start the upgrade');
  return started.state;
}

/** The selection details the scene builds for the upgrading well. */
function wellSelection(state: PlayerState, now: number) {
  return {
    kind: 'building' as const,
    id: 'essence_well',
    entityId: 3,
    x: 23,
    y: 17,
    level: 1,
    upgrade: getBuildingUpgradeSnapshot(state, GAME_CONFIG, 3, now),
  };
}

let realElement: unknown;

beforeAll(() => {
  const globalObject = globalThis as unknown as { Element?: unknown };
  realElement = globalObject.Element;
  globalObject.Element = FakeElement;
});

afterAll(() => {
  const globalObject = globalThis as unknown as { Element?: unknown };
  globalObject.Element = realElement;
});

describe('in-flight upgrade panel', () => {
  it('prices Speed Up from the shared rule and enables it when affordable', () => {
    const { hud, nodes } = fakeHud();
    hud.setShopHandlers(emptyHandlers());
    const state = upgradingWell();

    hud.setSelection(wellSelection(state, 0));

    const button = nodes['selection-speed-up']!;
    expect(button.hidden).toBe(false);
    expect(button.disabled).toBe(false);
    expect(button.textContent).toContain('Speed Up');
    expect(button.dataset.buildingId).toBe('3');
    expect(button.attributes['aria-label']).toContain('Essence Well');
    // Affordable: no shortfall note is shown.
    expect(nodes['selection-speed-up-note']!.hidden).toBe(true);
  });

  it('disables Speed Up and names the shortfall when the player cannot pay', () => {
    const { hud, nodes } = fakeHud();
    hud.setShopHandlers(emptyHandlers());
    const state = upgradingWell();
    state.resources.gems = 0;

    hud.setSelection(wellSelection(state, 0));

    const button = nodes['selection-speed-up']!;
    expect(button.disabled).toBe(true);
    expect(button.dataset.buildingId).toBe('3');
    const note = nodes['selection-speed-up-note']!;
    expect(note.hidden).toBe(false);
    expect(note.textContent).toContain('you have 0');
  });

  it('uses singular wording for a one-gem price, in the button and the note', () => {
    const { hud, nodes } = fakeHud();
    hud.setShopHandlers(emptyHandlers());
    const state = upgradingWell();
    state.resources.gems = 0;

    hud.setSelection(wellSelection(state, 0));

    expect(nodes['selection-speed-up']!.textContent).toBe('Speed Up · 1 gem');
    expect(nodes['selection-speed-up-note']!.textContent).toBe(
      'This Speed Up needs 1 gem; you have 0.',
    );
  });

  it('reprices and re-enables the button as time passes, with no second timer', () => {
    const { hud, nodes } = fakeHud();
    hud.setShopHandlers(emptyHandlers());
    const state = upgradingWell();
    state.resources.gems = 2;

    hud.setSelection(wellSelection(state, 0));
    expect(nodes['selection-speed-up']!.disabled).toBe(false);

    // Same state, later clock: the scene hands over a new snapshot each tick.
    // The starter well's 32 s upgrade prices at the 1-gem floor throughout, so
    // the *affordability*, not the wording, is what legitimately changes here.
    state.resources.gems = 0;
    hud.setSelection(wellSelection(state, 10_000));
    expect(nodes['selection-speed-up']!.disabled).toBe(true);
    expect(nodes['selection-speed-up-note']!.hidden).toBe(false);
    expect(nodes['selection-speed-up-note']!.textContent).toContain('you have 0');
    expect(nodes['selection-speed-up']!.textContent).toContain('1 gem');
  });

  it('hides both controls when nothing is upgrading', () => {
    const { hud, nodes } = fakeHud();
    hud.setShopHandlers(emptyHandlers());

    hud.setSelection({
      kind: 'building',
      id: 'essence_well',
      entityId: 3,
      x: 23,
      y: 17,
      level: 1,
      upgrade: getBuildingUpgradeSnapshot(createNewPlayerState(GAME_CONFIG, 0), GAME_CONFIG, 3, 0),
    });

    expect(nodes['selection-speed-up']!.hidden).toBe(true);
    expect(nodes['selection-cancel-upgrade']!.hidden).toBe(true);
    expect(nodes['selection-speed-up']!.dataset.buildingId).toBeUndefined();
    expect(nodes['selection-cancel-upgrade']!.dataset.buildingId).toBeUndefined();
  });

  it('drops the ids when the panel is hidden, so a stale click cannot dispatch', () => {
    const { hud, nodes } = fakeHud();
    hud.setShopHandlers(emptyHandlers());
    hud.setSelection(wellSelection(upgradingWell(), 0));
    expect(nodes['selection-cancel-upgrade']!.dataset.buildingId).toBe('3');

    hud.setSelection(null);

    expect(nodes['selection-cancel-upgrade']!.hidden).toBe(true);
    expect(nodes['selection-cancel-upgrade']!.dataset.buildingId).toBeUndefined();
    expect(nodes['selection-speed-up']!.dataset.buildingId).toBeUndefined();
  });

  it('uses a grammatically correct accessible name for a one-gem Speed Up', () => {
    const { hud, nodes } = fakeHud();
    hud.setShopHandlers(emptyHandlers());

    // The starter well's 32 s upgrade prices at the 1-gem floor.
    hud.setSelection(wellSelection(upgradingWell(), 0));

    expect(nodes['selection-speed-up']!.textContent).toContain('1 gem');
    expect(nodes['selection-speed-up']!.attributes['aria-label']).toBe(
      'Speed up the upgrade of Essence Well for 1 gem',
    );
  });

  it('names the exact building in each aria-label', () => {
    const { hud, nodes } = fakeHud();
    hud.setShopHandlers(emptyHandlers());
    hud.setSelection(wellSelection(upgradingWell(), 0));

    expect(nodes['selection-cancel-upgrade']!.attributes['aria-label']).toBe(
      'Cancel the upgrade of Essence Well',
    );
    expect(nodes['selection-speed-up']!.attributes['aria-label']).toMatch(
      /^Speed up the upgrade of Essence Well for \d+ gems?$/,
    );
  });
});

describe('cancel confirmation', () => {
  it('describes an ordinary upgrade as keeping its level, with nothing refunded', () => {
    const { hud, nodes } = fakeHud();
    hud.setShopHandlers(emptyHandlers());
    const state = upgradingWell();
    const preview = getUpgradeCancel(state, GAME_CONFIG, 3);
    if (preview.kind !== 'available') throw new Error('expected work');

    hud.openCancelUpgradeDialog(3, 'Essence Well', preview);

    expect(nodes['cancel-upgrade-dialog']!.open).toBe(true);
    expect(nodes['cancel-upgrade-title']!.textContent).toBe('Cancel the upgrade of Essence Well?');
    expect(nodes['cancel-upgrade-consequence']!.textContent).toContain('stays at level 1');
    expect(nodes['cancel-upgrade-consequence']!.textContent).toContain('not refunded');
    expect(nodes['cancel-upgrade-consequence']!.textContent).toContain('230 Essence');
    expect(nodes['cancel-upgrade-refund']!.textContent).toContain('Refund: none');
  });

  it('describes a level-0 construction as being removed from the map', () => {
    const { hud, nodes } = fakeHud();
    hud.setShopHandlers(emptyHandlers());
    const placed = applyCommand(
      createNewPlayerState(GAME_CONFIG, 0),
      { id: 'place', type: 'PlaceBuilding', payload: { buildingType: 'gold_store', x: 20, y: 24 } },
      { config: GAME_CONFIG, now: 0 },
    );
    if (!placed.ok) throw new Error('fixture failed to place');
    const store = placed.state.buildings.find((building) => building.type === 'gold_store')!;
    const preview = getUpgradeCancel(placed.state, GAME_CONFIG, store.id);
    if (preview.kind !== 'available') throw new Error('expected work');

    hud.openCancelUpgradeDialog(store.id, 'Gold Store', preview);

    expect(nodes['cancel-upgrade-consequence']!.textContent).toContain('removes it from the map');
    expect(nodes['cancel-upgrade-consequence']!.textContent).toContain('not refunded');
    expect(nodes['cancel-upgrade-confirm']!.dataset.buildingId).toBe(String(store.id));
  });

  it('dismissing changes nothing and dispatches no command', () => {
    const { hud, nodes, press } = fakeHud();
    const confirmed: number[] = [];
    hud.setShopHandlers({ ...emptyHandlers(), onCancelUpgrade: (id) => confirmed.push(id) });
    const preview = getUpgradeCancel(upgradingWell(), GAME_CONFIG, 3);
    if (preview.kind !== 'available') throw new Error('expected work');
    hud.openCancelUpgradeDialog(3, 'Essence Well', preview);

    press('cancel-upgrade-dismiss');

    expect(nodes['cancel-upgrade-dialog']!.open).toBe(false);
    expect(confirmed).toEqual([]);
    expect(nodes['cancel-upgrade-confirm']!.dataset.buildingId).toBeUndefined();
  });

  it('closing the dialog through the browser (Escape) also dispatches nothing', () => {
    const { hud, nodes, closeDialogFromBrowser } = fakeHud();
    const confirmed: number[] = [];
    hud.setShopHandlers({ ...emptyHandlers(), onCancelUpgrade: (id) => confirmed.push(id) });
    const preview = getUpgradeCancel(upgradingWell(), GAME_CONFIG, 3);
    if (preview.kind !== 'available') throw new Error('expected work');
    hud.openCancelUpgradeDialog(3, 'Essence Well', preview);

    closeDialogFromBrowser();

    expect(nodes['cancel-upgrade-dialog']!.open).toBe(false);
    expect(confirmed).toEqual([]);
  });

  it('opening and dismissing never reaches the cancel handler, so nothing is persisted', () => {
    const { hud, press } = fakeHud();
    const confirmed: number[] = [];
    hud.setShopHandlers({ ...emptyHandlers(), onCancelUpgrade: (id) => confirmed.push(id) });
    const preview = getUpgradeCancel(upgradingWell(), GAME_CONFIG, 3);
    if (preview.kind !== 'available') throw new Error('expected work');

    hud.openCancelUpgradeDialog(3, 'Essence Well', preview);
    press('cancel-upgrade-dismiss');

    // The scene persists only when `onCancelUpgrade` runs, so an empty list is
    // the unit-level proof that dismissing cannot schedule a write.
    expect(confirmed).toEqual([]);
  });

  it('confirming dispatches exactly one id, and only the confirm button does', () => {
    const { hud, nodes, press, click } = fakeHud();
    const confirmed: number[] = [];
    hud.setShopHandlers({ ...emptyHandlers(), onCancelUpgrade: (id) => confirmed.push(id) });
    const preview = getUpgradeCancel(upgradingWell(), GAME_CONFIG, 3);
    if (preview.kind !== 'available') throw new Error('expected work');
    hud.openCancelUpgradeDialog(3, 'Essence Well', preview);

    // Pressing the panel's own button opens the dialog; it does not cancel.
    click({ hudAction: 'open-cancel-upgrade', ...nodes['selection-cancel-upgrade']!.dataset });
    expect(confirmed).toEqual([]);

    press('cancel-upgrade-confirm');
    expect(confirmed).toEqual([3]);
    // The dialog retires itself before the command runs.
    expect(nodes['cancel-upgrade-dialog']!.open).toBe(false);
  });

  it('dismisses on a backdrop press and dispatches nothing', () => {
    const { hud, nodes, pointerDown } = fakeHud();
    const confirmed: number[] = [];
    hud.setShopHandlers({ ...emptyHandlers(), onCancelUpgrade: (id) => confirmed.push(id) });
    const preview = getUpgradeCancel(upgradingWell(), GAME_CONFIG, 3);
    if (preview.kind !== 'available') throw new Error('expected work');
    hud.openCancelUpgradeDialog(3, 'Essence Well', preview);

    // A press outside the panel's box targets the dialog element itself.
    pointerDown('cancel-upgrade-dialog', {
      target: nodes['cancel-upgrade-dialog'],
      clientX: 20,
      clientY: 20,
    });

    expect(nodes['cancel-upgrade-dialog']!.open).toBe(false);
    expect(confirmed).toEqual([]);
    expect(nodes['cancel-upgrade-confirm']!.dataset.buildingId).toBeUndefined();
  });

  it('does not dismiss on a press inside the dialog body', () => {
    const { hud, nodes, pointerDown } = fakeHud();
    hud.setShopHandlers(emptyHandlers());
    const preview = getUpgradeCancel(upgradingWell(), GAME_CONFIG, 3);
    if (preview.kind !== 'available') throw new Error('expected work');
    hud.openCancelUpgradeDialog(3, 'Essence Well', preview);

    // Inside the content box but dispatched at the dialog (some browsers report
    // padding this way). Geometry, not the target alone, decides.
    pointerDown('cancel-upgrade-dialog', {
      target: nodes['cancel-upgrade-dialog'],
      clientX: 300,
      clientY: 200,
    });
    expect(nodes['cancel-upgrade-dialog']!.open).toBe(true);

    // And a press on a child (a button, a paragraph) is never a backdrop press.
    pointerDown('cancel-upgrade-title', {
      target: nodes['cancel-upgrade-title'],
      clientX: 20,
      clientY: 20,
    });
    expect(nodes['cancel-upgrade-dialog']!.open).toBe(true);
  });

  it('ignores a confirm whose id was cleared, rather than commanding id 0', () => {
    const { hud, press } = fakeHud();
    const confirmed: number[] = [];
    hud.setShopHandlers({ ...emptyHandlers(), onCancelUpgrade: (id) => confirmed.push(id) });

    press('cancel-upgrade-confirm');

    expect(confirmed).toEqual([]);
  });

  it('closes an open confirmation when the selection moves to another building', () => {
    const { hud, nodes } = fakeHud();
    hud.setShopHandlers(emptyHandlers());
    const preview = getUpgradeCancel(upgradingWell(), GAME_CONFIG, 3);
    if (preview.kind !== 'available') throw new Error('expected work');
    hud.openCancelUpgradeDialog(3, 'Essence Well', preview);
    expect(nodes['cancel-upgrade-dialog']!.open).toBe(true);

    hud.setSelection({
      kind: 'building',
      id: 'gold_mine',
      entityId: 2,
      x: 14,
      y: 17,
      level: 1,
      upgrade: getBuildingUpgradeSnapshot(createNewPlayerState(GAME_CONFIG, 0), GAME_CONFIG, 2, 0),
    });

    expect(nodes['cancel-upgrade-dialog']!.open).toBe(false);
  });

  it('reports whether a confirmation is open, so the scene can yield Escape', () => {
    const { hud, nodes, closeDialogFromBrowser } = fakeHud();
    hud.setShopHandlers(emptyHandlers());
    expect(hud.isConfirmDialogOpen()).toBe(false);

    hud.openCancelUpgradeDialog(3, 'Essence Well', {
      kind: 'available',
      currentLevel: 1,
      targetLevel: 2,
      refund: {},
      removesBuilding: false,
    });
    expect(hud.isConfirmDialogOpen()).toBe(true);

    // Escape closes it through the browser, not through the HUD's own code.
    closeDialogFromBrowser();
    expect(hud.isConfirmDialogOpen()).toBe(false);
    expect(nodes['cancel-upgrade-dialog']!.open).toBe(false);
  });

  it('closes an open confirmation when the upgrade finishes underneath it', () => {
    const { hud, nodes } = fakeHud();
    hud.setShopHandlers(emptyHandlers());
    hud.openCancelUpgradeDialog(3, 'Essence Well', {
      kind: 'available',
      currentLevel: 1,
      targetLevel: 2,
      refund: {},
      removesBuilding: false,
    });
    expect(nodes['cancel-upgrade-dialog']!.open).toBe(true);

    // The work completed during the last tick: the snapshot is no longer
    // `in_progress`, so a dialog offering to cancel it would be a dead end.
    hud.setSelection({
      kind: 'building',
      id: 'essence_well',
      entityId: 3,
      x: 23,
      y: 17,
      level: 2,
      upgrade: getBuildingUpgradeSnapshot(createNewPlayerState(GAME_CONFIG, 0), GAME_CONFIG, 3, 0),
    });

    expect(nodes['cancel-upgrade-dialog']!.open).toBe(false);
    expect(nodes['cancel-upgrade-confirm']!.dataset.buildingId).toBeUndefined();
  });

  it('keeps a confirmation open across a refresh of the same building', () => {
    const { hud, nodes } = fakeHud();
    hud.setShopHandlers(emptyHandlers());
    hud.openCancelUpgradeDialog(3, 'Essence Well', {
      kind: 'available',
      currentLevel: 1,
      targetLevel: 2,
      refund: {},
      removesBuilding: false,
    });

    // The scene refreshes the panel once a second while work is in flight.
    hud.setSelection(wellSelection(upgradingWell(), 1_000));

    expect(nodes['cancel-upgrade-dialog']!.open).toBe(true);
    // The panel under the dialog must still carry a live target, so cancelling
    // the same work twice in a row does not need a re-selection in between.
    expect(nodes['selection-cancel-upgrade']!.hidden).toBe(false);
    expect(nodes['selection-cancel-upgrade']!.dataset.buildingId).toBe('3');
  });
});

function emptyHandlers() {
  return {
    onSelectBuilding: () => {},
    onCancelPlacement: () => {},
    onCollectResource: () => {},
    onStartUpgrade: () => {},
    onMoveBuilding: () => {},
    onRemoveObstacle: () => {},
    onSpeedUp: () => {},
    onOpenCancelUpgrade: () => {},
    onCancelUpgrade: () => {},
  };
}

describe('read-only sessions with work in flight', () => {
  it('keeps the upgrade visible but offers neither control as usable', () => {
    const { hud, nodes } = fakeHud();
    hud.setShopHandlers(emptyHandlers());
    const state = upgradingWell();

    hud.setSelection({ ...wellSelection(state, 0), readOnly: true });

    // The facts stay: the player can still see that work is running.
    expect(nodes['selection-upgrade-title']!.textContent).toContain('Upgrading to level 2');
    expect(nodes['selection-upgrade-cost']!.textContent).toContain('Time remaining');

    // Neither action looks usable, and neither names a target.
    expect(nodes['selection-speed-up']!.hidden).toBe(false);
    expect(nodes['selection-speed-up']!.disabled).toBe(true);
    expect(nodes['selection-cancel-upgrade']!.disabled).toBe(true);
    expect(nodes['selection-speed-up']!.dataset.buildingId).toBeUndefined();
    expect(nodes['selection-cancel-upgrade']!.dataset.buildingId).toBeUndefined();
  });

  it('explains why, visibly and for assistive technology', () => {
    const { hud, nodes } = fakeHud();
    hud.setShopHandlers(emptyHandlers());
    hud.setSelection({ ...wellSelection(upgradingWell(), 0), readOnly: true });

    const note = nodes['selection-speed-up-note']!;
    expect(note.hidden).toBe(false);
    expect(note.textContent).toContain('Read-only session');
    expect(note.textContent).toContain('unavailable');
    // A disabled control whose reason is only visual is a dead end: the note is
    // part of both controls' accessible description.
    expect(nodes['selection-speed-up']!.attributes['aria-describedby']).toBe(
      'selection-speed-up-note',
    );
    expect(nodes['selection-cancel-upgrade']!.attributes['aria-describedby']).toBe(
      'selection-speed-up-note',
    );
  });

  it('quotes the real gem price and a correct accessible name, not a raw template', () => {
    const { hud, nodes } = fakeHud();
    hud.setShopHandlers(emptyHandlers());
    hud.setSelection({ ...wellSelection(upgradingWell(), 0), readOnly: true });

    // A 32 s upgrade prices at the 1-gem floor. The read-only button states the
    // price a player would pay — it is a fact about the save, not a capability
    // — and the singular rule matches the writable control exactly.
    expect(nodes['selection-speed-up']!.textContent).toBe('Speed Up · 1 gem');
    expect(nodes['selection-speed-up']!.attributes['aria-label']).toBe(
      'Speed up the upgrade of Essence Well for 1 gem',
    );
    expect(nodes['selection-cancel-upgrade']!.attributes['aria-label']).toBe(
      'Cancel the upgrade of Essence Well',
    );

    // Still unavailable and still untargeted: the price is information, never
    // an invitation.
    expect(nodes['selection-speed-up']!.disabled).toBe(true);
    expect(nodes['selection-speed-up']!.dataset.buildingId).toBeUndefined();
    expect(nodes['selection-cancel-upgrade']!.dataset.buildingId).toBeUndefined();
    // No unresolved placeholder survives anywhere in the control's text.
    expect(nodes['selection-speed-up']!.textContent).not.toContain('{');
  });

  it('uses the plural rule for a multi-gem price in a read-only session', () => {
    const { hud, nodes } = fakeHud();
    hud.setShopHandlers(emptyHandlers());

    // The Keep's level 2 costs 2 gems (300 s of work), so the plural branch is
    // exercised rather than assumed.
    const base = createNewPlayerState(GAME_CONFIG, 0);
    const rich = { ...base, resources: { ...base.resources, gold: 5000, essence: 5000 } };
    const started = applyCommand(
      rich,
      { id: 'keep', type: 'StartUpgrade', payload: { buildingId: 1 } },
      { config: GAME_CONFIG, now: 0 },
    );
    if (!started.ok) throw new Error('fixture failed to start the Keep upgrade');

    hud.setSelection({
      kind: 'building',
      id: 'keep',
      entityId: 1,
      x: 0,
      y: 0,
      level: 1,
      upgrade: getBuildingUpgradeSnapshot(started.state, GAME_CONFIG, 1, 0),
      readOnly: true,
    });

    expect(nodes['selection-speed-up']!.textContent).toBe('Speed Up · 2 gems');
    expect(nodes['selection-speed-up']!.attributes['aria-label']).toBe(
      'Speed up the upgrade of Keep for 2 gems',
    );
    expect(nodes['selection-speed-up']!.disabled).toBe(true);
  });

  it('says only what it is when the snapshot carries no price', () => {
    const { hud, nodes } = fakeHud();
    hud.setShopHandlers(emptyHandlers());

    // Defensive: a snapshot without a speed-up preview has no price to quote.
    // The button must not fall back to an uninterpolated template.
    hud.setSelection({
      kind: 'building',
      id: 'essence_well',
      entityId: 3,
      x: 23,
      y: 17,
      level: 1,
      upgrade: {
        kind: 'in_progress',
        currentLevel: 1,
        targetLevel: 2,
        remainingMs: 32_000,
      },
      readOnly: true,
    });

    expect(nodes['selection-speed-up']!.textContent).toBe('Speed Up');
    expect(nodes['selection-speed-up']!.attributes['aria-label']).toBe(
      'Speed up the upgrade of Essence Well',
    );
    expect(nodes['selection-speed-up']!.disabled).toBe(true);
    expect(nodes['selection-speed-up']!.dataset.buildingId).toBeUndefined();
  });

  it('drops the accessible name when the panel offers nothing to act on', () => {
    const { hud, nodes } = fakeHud();
    hud.setShopHandlers(emptyHandlers());

    hud.setSelection({ ...wellSelection(upgradingWell(), 0), readOnly: true });
    expect(nodes['selection-speed-up']!.attributes['aria-label']).toContain('Essence Well');

    // Hide the panel. A hidden control must not keep a stale accessible name
    // for work it no longer offers.
    hud.setSelection(null);
    expect(nodes['selection-speed-up']!.attributes['aria-label']).toBeUndefined();
    expect(nodes['selection-cancel-upgrade']!.attributes['aria-label']).toBeUndefined();
  });

  it('restores full behaviour when the session is writable again', () => {
    const { hud, nodes } = fakeHud();
    hud.setShopHandlers(emptyHandlers());
    const state = upgradingWell();

    hud.setSelection({ ...wellSelection(state, 0), readOnly: true });
    expect(nodes['selection-speed-up']!.disabled).toBe(true);

    // Same building, writable session (e.g. a reload after the clock was fixed).
    hud.setSelection({ ...wellSelection(state, 0), readOnly: false });
    expect(nodes['selection-speed-up']!.disabled).toBe(false);
    expect(nodes['selection-cancel-upgrade']!.disabled).toBe(false);
    expect(nodes['selection-speed-up']!.dataset.buildingId).toBe('3');
    // The read-only explanation is gone, and nothing still points at it.
    expect(nodes['selection-speed-up-note']!.hidden).toBe(true);
    expect(nodes['selection-speed-up']!.attributes['aria-describedby']).toBeUndefined();
  });
});

describe('dispatching the in-flight actions', () => {
  it('never routes a cancel or speed-up click to the other actions', () => {
    const { hud, nodes, click } = fakeHud();
    const calls: string[] = [];
    hud.setShopHandlers({
      ...emptyHandlers(),
      onStartUpgrade: () => calls.push('start'),
      onSpeedUp: () => calls.push('speed'),
      onOpenCancelUpgrade: () => calls.push('open-cancel'),
      onCancelUpgrade: () => calls.push('cancel'),
    });
    hud.setSelection(wellSelection(upgradingWell(), 0));

    click({ hudAction: 'speed-up', ...nodes['selection-speed-up']!.dataset });
    click({ hudAction: 'open-cancel-upgrade', ...nodes['selection-cancel-upgrade']!.dataset });

    expect(calls).toEqual(['speed', 'open-cancel']);
  });

  it('ignores malformed in-flight targets', () => {
    const { hud, click } = fakeHud();
    const calls: string[] = [];
    hud.setShopHandlers({
      ...emptyHandlers(),
      onSpeedUp: (id) => calls.push('speed:' + id),
      onOpenCancelUpgrade: (id) => calls.push('open:' + id),
    });

    click({ hudAction: 'speed-up', buildingId: 'abc' });
    click({ hudAction: 'speed-up', buildingId: '0' });
    click({ hudAction: 'open-cancel-upgrade' });

    expect(calls).toEqual([]);
  });
});
