import { describe, expect, it } from 'vitest';
import { GAME_CONFIG } from '@coc/game-data';
import {
  applyCommand,
  catchUp,
  createNewPlayerState,
  type CatchUpEvent,
  type PlayerState,
} from '@coc/sim-core';

/**
 * Timer-boundary safety for the two in-flight controls.
 *
 * The scene reconciles with `catchUp` before every action (see
 * `BootScene.reconcileForAction`). These tests reproduce that sequence directly —
 * **without** the once-a-second HUD tick and without a browser — so the race is
 * pinned at the boundary rather than at whatever the display happened to show.
 *
 * They are deliberately written against the real simulation:
 *
 * - `applyCommand` already reconciles internally, so an overdue `SpeedUp` or
 *   `CancelUpgrade` is *rejected* rather than charged or applied. That is the
 *   backstop, and it is asserted here.
 * - The player-facing defect was the client's: a rejection left `playerState`
 *   stale, so the panel kept claiming the work was still running. The
 *   reconciliation step is what makes the outcome visible and persisted.
 *
 * No rule is restated: every expected value comes from the same `catchUp`,
 * `applyCommand` and config the client uses.
 */

const WELL_ID = 3;
const MINE_ID = 2;

/** A starter village with the well upgrading from level 1 → 2. */
function upgradingWell(startAt = 0): PlayerState {
  const started = applyCommand(
    createNewPlayerState(GAME_CONFIG, startAt),
    { id: 'start', type: 'StartUpgrade', payload: { buildingId: WELL_ID } },
    { config: GAME_CONFIG, now: startAt },
  );
  if (!started.ok) throw new Error('fixture failed to start the upgrade');
  return started.state;
}

/** A starter village with a level-0 Gold Store under construction. */
function constructingStore(startAt = 0): PlayerState {
  const placed = applyCommand(
    createNewPlayerState(GAME_CONFIG, startAt),
    { id: 'place', type: 'PlaceBuilding', payload: { buildingType: 'gold_store', x: 24, y: 24 } },
    { config: GAME_CONFIG, now: startAt },
  );
  if (!placed.ok) throw new Error('fixture failed to place the store');
  return placed.state;
}

function finishAt(state: PlayerState, buildingId: number): number {
  const finish = state.buildings.find((b) => b.id === buildingId)?.upgrade?.finishAt;
  if (finish === undefined) throw new Error('fixture has no upgrade in flight');
  return finish;
}

/** What the scene does before an action: reconcile, then report what finished. */
function reconcile(
  state: PlayerState,
  now: number,
): {
  state: PlayerState;
  events: CatchUpEvent[];
  completedFrom: (buildingId: number) => number | undefined;
} {
  const caught = catchUp(state, now, GAME_CONFIG);
  if (!caught.ok) throw new Error('catchUp refused the fixture clock');
  const completed = new Map<number, number>();
  for (const event of caught.events) {
    if (event.type === 'UpgradeFinished') completed.set(event.buildingId, event.fromLevel);
  }
  return { state: caught.state, events: caught.events, completedFrom: (id) => completed.get(id) };
}

function speedUp(state: PlayerState, now: number, buildingId = WELL_ID) {
  return applyCommand(
    state,
    { id: 'speed', type: 'SpeedUp', payload: { buildingId } },
    { config: GAME_CONFIG, now },
  );
}

function cancel(state: PlayerState, now: number, buildingId = WELL_ID) {
  return applyCommand(
    state,
    { id: 'cancel', type: 'CancelUpgrade', payload: { buildingId } },
    { config: GAME_CONFIG, now },
  );
}

describe('Speed Up at the finish boundary', () => {
  it('runs when the action lands one millisecond before finishAt', () => {
    const state = upgradingWell();
    const deadline = finishAt(state, WELL_ID);

    const ca = reconcile(state, deadline - 1);
    expect(ca.completedFrom(WELL_ID)).toBeUndefined();

    const spentBefore = ca.state.resources.gems;
    const result = speedUp(ca.state, deadline - 1);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.resources.gems).toBeLessThan(spentBefore ?? 0);
    expect(result.state.buildings.find((b) => b.id === WELL_ID)?.level).toBe(2);
  });

  it('is never reached at exactly finishAt: natural completion wins there', () => {
    const state = upgradingWell();
    const deadline = finishAt(state, WELL_ID);

    const ca = reconcile(state, deadline);
    // The reconciliation already finished it — the action handler stops here
    // and never dispatches `SpeedUp`.
    expect(ca.completedFrom(WELL_ID)).toBe(1); // fromLevel: the well was level 1
    expect(ca.state.buildings.find((b) => b.id === WELL_ID)?.upgrade).toBeUndefined();

    // The backstop agrees: even if a caller ignored the reconciliation, the
    // command refuses because the internal catch-up has completed the work.
    const result = speedUp(state, deadline);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('not_upgrading');
  });

  it('is never charged after finishAt, and the completed level is kept', () => {
    const state = upgradingWell();
    const deadline = finishAt(state, WELL_ID);
    const after = deadline + 30_000;

    const ca = reconcile(state, after);
    expect(ca.completedFrom(WELL_ID)).toBe(1);
    expect(ca.state.buildings.find((b) => b.id === WELL_ID)?.level).toBe(2);
    expect(ca.state.builders.busy).toHaveLength(0);

    // No gems are taken by the reconciliation or by the refused command.
    expect(ca.state.resources.gems).toBe(state.resources.gems);
    const result = speedUp(state, after);
    expect(result.ok).toBe(false);
    expect((result as { state?: PlayerState }).state).toBeUndefined();
  });

  it('releases the builder when the completion is caught up', () => {
    const state = upgradingWell();
    expect(state.builders.busy).toHaveLength(1);

    const ca = reconcile(state, finishAt(state, WELL_ID));
    expect(ca.state.builders.busy).toHaveLength(0);
    expect(ca.events.some((event) => event.type === 'UpgradeFinished')).toBe(true);
  });
});

describe('Cancel at the finish boundary', () => {
  it('cancels when opened and confirmed before finishAt', () => {
    const state = upgradingWell();
    const deadline = finishAt(state, WELL_ID);

    // Opened here (nothing runs), confirmed one millisecond later.
    const openedAt = deadline - 500;
    const caOpen = reconcile(state, openedAt);
    expect(caOpen.completedFrom(WELL_ID)).toBeUndefined();

    const confirmedAt = deadline - 1;
    const caConfirm = reconcile(caOpen.state, confirmedAt);
    expect(caConfirm.completedFrom(WELL_ID)).toBeUndefined();

    const result = cancel(caConfirm.state, confirmedAt);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const well = result.state.buildings.find((b) => b.id === WELL_ID);
    // Cancelled: still level 1, no upgrade, builder free.
    expect(well?.level).toBe(1);
    expect(well?.upgrade).toBeUndefined();
    expect(result.state.builders.busy).toHaveLength(0);
    expect(result.events.map((event) => event.type)).toContain('UpgradeCancelled');
  });

  it('is refused when opened before and confirmed exactly at finishAt', () => {
    const state = upgradingWell();
    const deadline = finishAt(state, WELL_ID);

    const caOpen = reconcile(state, deadline - 1_000);
    expect(caOpen.completedFrom(WELL_ID)).toBeUndefined();

    // The dialog was opened in time; the confirmation arrives exactly on the
    // deadline. The re-check at confirmation time wins.
    const caConfirm = reconcile(caOpen.state, deadline);
    expect(caConfirm.completedFrom(WELL_ID)).toBe(1);
    expect(caConfirm.state.buildings.find((b) => b.id === WELL_ID)?.level).toBe(2);

    const result = cancel(caOpen.state, deadline);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('not_upgrading');
  });

  it('is refused when opened before and confirmed after finishAt, keeping the new level', () => {
    const state = upgradingWell();
    const deadline = finishAt(state, WELL_ID);
    const late = deadline + 5_000;

    const caOpen = reconcile(state, deadline - 1_000);
    const caConfirm = reconcile(caOpen.state, late);
    expect(caConfirm.completedFrom(WELL_ID)).toBe(1);
    // Catch-up only ever reports completions; removing a building is a command
    // effect, so no cancellation happened here at all.
    expect(caConfirm.events.every((event) => event.type === 'UpgradeFinished')).toBe(true);

    const well = caConfirm.state.buildings.find((b) => b.id === WELL_ID);
    expect(well?.level).toBe(2);
    expect(well?.upgrade).toBeUndefined();

    const result = cancel(state, late);
    expect(result.ok).toBe(false);
  });

  it('never removes a level-0 construction that finished construction', () => {
    const state = constructingStore();
    const store = state.buildings.find((building) => building.type === 'gold_store');
    if (!store) throw new Error('fixture has no store');
    const deadline = finishAt(state, store.id);

    // Opened while it was still being built…
    const caOpen = reconcile(state, deadline - 1_000);
    expect(caOpen.completedFrom(store.id)).toBeUndefined();

    // …confirmed exactly when construction completed.
    const caConfirm = reconcile(caOpen.state, deadline);
    expect(caConfirm.completedFrom(store.id)).toBe(0);
    const finished = caConfirm.state.buildings.find((building) => building.id === store.id);
    expect(finished).toBeDefined();
    expect(finished?.level).toBe(1);
    expect(finished?.upgrade).toBeUndefined();
    expect(caConfirm.events.every((event) => event.type === 'UpgradeFinished')).toBe(true);

    // And the command behind it refuses, so no refund/removal is applied.
    const result = cancel(caOpen.state, deadline, store.id);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('not_upgrading');
    expect(caOpen.state.buildings.some((building) => building.id === store.id)).toBe(true);
  });
});

describe('another building completing during reconciliation', () => {
  it('does not stop action on a target that is still running', () => {
    // Two builders, two upgrades: the mine finishes early, the well does not.
    let state = upgradingWell();
    const second = applyCommand(
      state,
      { id: 'start-mine', type: 'StartUpgrade', payload: { buildingId: MINE_ID } },
      { config: GAME_CONFIG, now: 0 },
    );
    if (!second.ok) throw new Error('fixture failed to start the second upgrade');
    state = second.state;

    const wellDeadline = finishAt(state, WELL_ID);
    const mineDeadline = finishAt(state, MINE_ID);
    expect(mineDeadline).toBe(wellDeadline); // same type, same level → same duration

    // Shorten the mine's work directly in the fixture so this test is about an
    // *earlier* completion, not about timing coincidences.
    const shortened: PlayerState = {
      ...state,
      buildings: state.buildings.map((building) =>
        building.id === MINE_ID && building.upgrade
          ? { ...building, upgrade: { ...building.upgrade, finishAt: 10_000 } }
          : building,
      ),
      builders: {
        ...state.builders,
        busy: state.builders.busy.map((job) =>
          job.buildingId === MINE_ID ? { ...job, finishAt: 10_000 } : job,
        ),
      },
    };

    // The well is still at 32 s; the mine lands at 10 s.
    const ca = reconcile(shortened, 15_000);
    expect(ca.completedFrom(MINE_ID)).toBe(1);
    expect(ca.completedFrom(WELL_ID)).toBeUndefined();

    // The target survives the unrelated completion and can still be sped up.
    const result = speedUp(ca.state, 15_000, WELL_ID);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.buildings.find((b) => b.id === WELL_ID)?.level).toBe(2);
    // The mine's completed level is untouched by the well's speed-up.
    expect(result.state.buildings.find((b) => b.id === MINE_ID)?.level).toBe(2);
    expect(result.state.builders.busy).toHaveLength(0);
  });

  it('reports only the target as completed, never a blanket stop', () => {
    const state = upgradingWell();
    const deadline = finishAt(state, WELL_ID);

    const ca = reconcile(state, deadline);
    expect(ca.completedFrom(WELL_ID)).toBe(1);
    // A building that was never upgrading is not "completed".
    expect(ca.completedFrom(MINE_ID)).toBeUndefined();
    expect(ca.completedFrom(9_999)).toBeUndefined();
  });
});
