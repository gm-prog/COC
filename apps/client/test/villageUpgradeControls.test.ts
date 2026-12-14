import { describe, expect, it } from 'vitest';
import { GAME_CONFIG } from '@coc/game-data';
import {
  applyCommand,
  createNewPlayerState,
  speedUpCost,
  type GameCommand,
  type PlayerState,
} from '@coc/sim-core';
import { getUpgradeCancel, getUpgradeSpeedUp } from '../src/villageUpgradeControls';

/**
 * The previews are thin, and that is the point: they may not own a rule.
 *
 * Every expectation below is therefore computed from the same shared functions
 * the commands use (`speedUpCost`, `refundFor`, `applyCommand`), never from a
 * copied number. If a balance change moves a price, these tests move with it
 * instead of pinning the old one.
 */

/** The starter's Essence Well — instance 3 — upgraded to level 2. */
const WELL_ID = 3;

function starterAt(now = 0): PlayerState {
  return createNewPlayerState(GAME_CONFIG, now);
}

/** Runs the real `StartUpgrade` so the fixture is a state the rules accept. */
function upgradingWell(now = 0): PlayerState {
  const result = applyCommand(
    starterAt(now),
    { id: 'start', type: 'StartUpgrade', payload: { buildingId: WELL_ID } },
    { config: GAME_CONFIG, now },
  );
  if (!result.ok) throw new Error('fixture failed to start the upgrade');
  return result.state;
}

function run(state: PlayerState, command: GameCommand, now: number) {
  return applyCommand(state, command, { config: GAME_CONFIG, now });
}

describe('speed-up preview', () => {
  it('quotes the same gems the SpeedUp command would charge', () => {
    const state = upgradingWell(0);
    const finishAt = state.buildings.find((b) => b.id === WELL_ID)!.upgrade!.finishAt;
    const preview = getUpgradeSpeedUp(state, GAME_CONFIG, WELL_ID, 12_000);

    expect(preview.kind).toBe('available');
    if (preview.kind !== 'available') return;

    // 20 s left of 32 s; the command is then run at the *same* instant.
    expect(preview.remainingMs).toBe(finishAt - 12_000);
    expect(preview.costGems).toBe(speedUpCost(finishAt - 12_000, GAME_CONFIG));

    const sped = run(
      state,
      { id: 'speed', type: 'SpeedUp', payload: { buildingId: WELL_ID } },
      12_000,
    );
    expect(sped.ok).toBe(true);
    if (!sped.ok) return;
    expect(sped.events.find((event) => event.type === 'SpeedUpUsed')).toMatchObject({
      gemsSpent: preview.costGems,
      remainingMs: preview.remainingMs,
    });
  });

  it('gets cheaper as the clock advances, and never drops below the configured floor', () => {
    const state = upgradingWell(0);
    const early = getUpgradeSpeedUp(state, GAME_CONFIG, WELL_ID, 0);
    const later = getUpgradeSpeedUp(state, GAME_CONFIG, WELL_ID, 20_000);
    const atFinish = getUpgradeSpeedUp(state, GAME_CONFIG, WELL_ID, 32_000);
    const pastFinish = getUpgradeSpeedUp(state, GAME_CONFIG, WELL_ID, 90_000);
    if (early.kind !== 'available' || later.kind !== 'available') throw new Error('expected work');
    if (atFinish.kind !== 'available' || pastFinish.kind !== 'available') {
      throw new Error('expected work');
    }

    expect(later.costGems).toBeLessThanOrEqual(early.costGems);
    // Time is clamped at zero, so an overdue-but-uncaught building quotes the
    // minimum instead of a negative price. The command charges the same floor.
    expect(atFinish.remainingMs).toBe(0);
    expect(pastFinish.remainingMs).toBe(0);
    expect(atFinish.costGems).toBe(GAME_CONFIG.economy.speedUp.minimumGems);
    expect(pastFinish.costGems).toBe(atFinish.costGems);
  });

  it('reports affordability from the balance, including the exact-balance case', () => {
    const state = upgradingWell(0);
    const preview = getUpgradeSpeedUp(state, GAME_CONFIG, WELL_ID, 0);
    if (preview.kind !== 'available') throw new Error('expected work');

    expect(preview.gems).toBe(50);
    expect(preview.affordable).toBe(true);

    const exactly = { ...state, resources: { ...state.resources, gems: preview.costGems } };
    expect(getUpgradeSpeedUp(exactly, GAME_CONFIG, WELL_ID, 0)).toMatchObject({
      affordable: true,
    });

    const short = { ...state, resources: { ...state.resources, gems: preview.costGems - 1 } };
    expect(getUpgradeSpeedUp(short, GAME_CONFIG, WELL_ID, 0)).toMatchObject({
      affordable: false,
      gems: preview.costGems - 1,
    });
  });

  it('offers nothing when no upgrade is running, or the building is gone', () => {
    expect(getUpgradeSpeedUp(starterAt(), GAME_CONFIG, WELL_ID, 0)).toEqual({ kind: 'none' });
    expect(getUpgradeSpeedUp(starterAt(), GAME_CONFIG, 999, 0)).toEqual({ kind: 'none' });
  });

  it('does not mutate the state it is asked about', () => {
    const state = upgradingWell(0);
    const before = JSON.stringify(state);

    getUpgradeSpeedUp(state, GAME_CONFIG, WELL_ID, 5_000);

    expect(JSON.stringify(state)).toBe(before);
  });
});

describe('cancel preview', () => {
  it('promises no refund for work a builder has begun, matching the command', () => {
    const state = upgradingWell(0);
    const preview = getUpgradeCancel(state, GAME_CONFIG, WELL_ID);

    expect(preview.kind).toBe('available');
    if (preview.kind !== 'available') return;
    expect(preview.refund).toEqual({});
    expect(preview.removesBuilding).toBe(false);
    expect(preview.currentLevel).toBe(1);
    expect(preview.targetLevel).toBe(2);

    const cancelled = run(
      state,
      { id: 'cancel', type: 'CancelUpgrade', payload: { buildingId: WELL_ID } },
      1_000,
    );
    expect(cancelled.ok).toBe(true);
    if (!cancelled.ok) return;
    expect(cancelled.events.find((event) => event.type === 'UpgradeCancelled')).toMatchObject({
      refund: preview.refund,
      fromLevel: preview.currentLevel,
      toLevel: preview.targetLevel,
    });
  });

  it('reports the price that was paid, so the dialog can name what is lost', () => {
    const state = upgradingWell(0);
    const preview = getUpgradeCancel(state, GAME_CONFIG, WELL_ID);
    if (preview.kind !== 'available') throw new Error('expected work');

    const expected = GAME_CONFIG.buildings
      .find((building) => building.id === 'essence_well')!
      .levels.find((level) => level.level === 2)!.cost;
    expect(preview.paidCost).toEqual(expected);
  });

  it('follows the shared refund rule when no builder has begun the work', () => {
    // The queued-item branch is unreachable through the commands today (there
    // is no builder queue), but the preview must not hard-code "nothing back":
    // it asks the same `refundFor` the command asks, so a state the rules could
    // one day produce is described correctly rather than guessed at.
    const state = upgradingWell(0);
    state.builders.busy = [];

    const preview = getUpgradeCancel(state, GAME_CONFIG, WELL_ID);
    if (preview.kind !== 'available') throw new Error('expected work');

    const cancelled = run(
      state,
      { id: 'cancel', type: 'CancelUpgrade', payload: { buildingId: WELL_ID } },
      1_000,
    );
    expect(cancelled.ok).toBe(true);
    if (!cancelled.ok) return;
    const event = cancelled.events.find((entry) => entry.type === 'UpgradeCancelled');
    expect(event).toMatchObject({ refund: preview.refund });
    // The configured fraction for unstarted work is a real number, so this is
    // not the "none" case the dialog shows for begun work.
    expect(Object.keys(preview.refund).length).toBeGreaterThan(0);
    expect(cancelled.state.resources.essence).toBeGreaterThan(state.resources.essence!);
  });

  it('flags a level-0 construction as removal, because it is not a building yet', () => {
    const placed = run(
      starterAt(0),
      { id: 'place', type: 'PlaceBuilding', payload: { buildingType: 'gold_store', x: 20, y: 24 } },
      0,
    );
    expect(placed.ok).toBe(true);
    if (!placed.ok) return;
    const store = placed.state.buildings.find((building) => building.type === 'gold_store');
    if (!store) throw new Error('the construction fixture did not place');

    const preview = getUpgradeCancel(placed.state, GAME_CONFIG, store.id);
    expect(preview.kind).toBe('available');
    if (preview.kind !== 'available') return;
    expect(preview.currentLevel).toBe(0);
    expect(preview.removesBuilding).toBe(true);

    const cancelled = run(
      placed.state,
      { id: 'cancel', type: 'CancelUpgrade', payload: { buildingId: store.id } },
      1_000,
    );
    expect(cancelled.ok).toBe(true);
    if (!cancelled.ok) return;
    expect(cancelled.state.buildings.some((building) => building.id === store.id)).toBe(false);
    expect(cancelled.events.some((event) => event.type === 'BuildingRemoved')).toBe(true);
  });

  it('keeps the completed level of an ordinary upgrade, as the command does', () => {
    const state = upgradingWell(0);
    const cancelled = run(
      state,
      { id: 'cancel', type: 'CancelUpgrade', payload: { buildingId: WELL_ID } },
      1_000,
    );
    expect(cancelled.ok).toBe(true);
    if (!cancelled.ok) return;
    const well = cancelled.state.buildings.find((building) => building.id === WELL_ID);
    expect(well?.level).toBe(1);
    expect(well?.upgrade).toBeUndefined();
  });

  it('offers nothing for a building that is not upgrading', () => {
    expect(getUpgradeCancel(starterAt(), GAME_CONFIG, WELL_ID)).toEqual({ kind: 'none' });
    expect(getUpgradeCancel(starterAt(), GAME_CONFIG, 999)).toEqual({ kind: 'none' });
  });
});

describe('after the actions, the panel stops offering them', () => {
  it('clears both previews once the upgrade has finished', () => {
    const state = upgradingWell(0);
    const sped = run(
      state,
      { id: 'speed', type: 'SpeedUp', payload: { buildingId: WELL_ID } },
      1_000,
    );
    expect(sped.ok).toBe(true);
    if (!sped.ok) return;

    expect(getUpgradeSpeedUp(sped.state, GAME_CONFIG, WELL_ID, 1_000)).toEqual({ kind: 'none' });
    expect(getUpgradeCancel(sped.state, GAME_CONFIG, WELL_ID)).toEqual({ kind: 'none' });
  });

  it('clears both previews once the upgrade has been cancelled', () => {
    const state = upgradingWell(0);
    const cancelled = run(
      state,
      { id: 'cancel', type: 'CancelUpgrade', payload: { buildingId: WELL_ID } },
      1_000,
    );
    expect(cancelled.ok).toBe(true);
    if (!cancelled.ok) return;

    expect(getUpgradeSpeedUp(cancelled.state, GAME_CONFIG, WELL_ID, 1_000)).toEqual({
      kind: 'none',
    });
    expect(getUpgradeCancel(cancelled.state, GAME_CONFIG, WELL_ID)).toEqual({ kind: 'none' });
  });
});
