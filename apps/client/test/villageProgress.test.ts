import { GAME_CONFIG } from '@coc/game-data';
import { applyCommand, catchUp, createNewPlayerState, upgradeDurationMs } from '@coc/sim-core';
import { describe, expect, it } from 'vitest';
import { buildVillageHudSnapshot } from '../src/villageHud';
import { configuredDurationMs, progressPercent, progressRatio } from '../src/villageProgress';

const START = 10_000;

function startTwoJobs() {
  const context = { now: START, config: GAME_CONFIG };
  const placed = applyCommand(
    createNewPlayerState(GAME_CONFIG, START),
    {
      id: 'place',
      type: 'PlaceBuilding',
      payload: { buildingType: 'gold_store', x: 24, y: 24 },
    },
    context,
  );
  if (!placed.ok) throw new Error(placed.error.message);
  const upgraded = applyCommand(
    placed.state,
    {
      id: 'upgrade',
      type: 'StartUpgrade',
      payload: { buildingId: 2 },
    },
    context,
  );
  if (!upgraded.ok) throw new Error(upgraded.error.message);
  return upgraded.state;
}

describe('presentation progress from configured work', () => {
  it('tracks both assignments independently from start through midpoint to their due boundaries', () => {
    const state = startTwoJobs();
    const read = (now: number) => buildVillageHudSnapshot(state, GAME_CONFIG, now).builders.busy;
    const construction = upgradeDurationMs(GAME_CONFIG, 'gold_store', 1);
    const upgrade = upgradeDurationMs(GAME_CONFIG, 'gold_mine', 2);
    expect(read(START).map((x) => x.progress)).toEqual([
      { kind: 'construction', durationMs: construction, progress: 0, percent: 0 },
      { kind: 'upgrade', durationMs: upgrade, progress: 0, percent: 0 },
    ]);
    expect(read(START + construction / 2)[0]?.progress?.percent).toBe(50);
    expect(read(START + upgrade / 2)[1]?.progress?.percent).toBe(50);
    expect(read(START + construction - 1)[0]).toMatchObject({
      remainingMs: 1,
      progress: { percent: 99 },
    });
    expect(read(START + construction)[0]).toMatchObject({
      remainingMs: 0,
      progress: { percent: 99 },
    });
    expect(read(START + upgrade)[1]?.progress?.percent).toBe(99);
  });

  it('has no stale bar after exact catch-up or cancellation', () => {
    const state = startTwoJobs();
    const due = START + upgradeDurationMs(GAME_CONFIG, 'gold_store', 1);
    const completed = catchUp(state, due, GAME_CONFIG);
    if (!completed.ok) throw new Error('catch-up refused');
    const after = buildVillageHudSnapshot(completed.state, GAME_CONFIG, due).builders;
    expect(after.available).toBe(1);
    expect(after.busy.map((x) => x.buildingType)).toEqual(['gold_mine']);
    const cancelled = applyCommand(
      completed.state,
      {
        id: 'cancel',
        type: 'CancelUpgrade',
        payload: { buildingId: 2 },
      },
      { config: GAME_CONFIG, now: due },
    );
    if (!cancelled.ok) throw new Error(cancelled.error.message);
    expect(buildVillageHudSnapshot(cancelled.state, GAME_CONFIG, due).builders).toEqual({
      available: 2,
      total: 2,
      busy: [],
    });
  });

  it('uses the Keep target-level duration and never invents a missing duration', () => {
    const keep = GAME_CONFIG.buildings
      .find((building) => building.id === 'keep')!
      .levels.find((row) => row.level === 2)!;
    expect(configuredDurationMs(GAME_CONFIG, 'keep', 2)).toBe(keep.buildSeconds * 1000);
    expect(configuredDurationMs(GAME_CONFIG, 'keep', 0)).toBeNull();
    const state = startTwoJobs();
    state.builders.busy[0]!.toLevel = 999;
    expect(
      buildVillageHudSnapshot(state, GAME_CONFIG, START).builders.busy[0]?.progress,
    ).toBeNull();
  });

  it.each([0, -1, Infinity, NaN])(
    'handles an invalid duration (%s) without exposing a bogus value',
    (duration) => {
      expect(progressRatio(1, 2, duration)).toBe(0);
      expect(progressPercent(1, 2, duration)).toBe(0);
      const config = structuredClone(GAME_CONFIG);
      config.buildings
        .find((building) => building.id === 'keep')!
        .levels.find((row) => row.level === 2)!.buildSeconds = duration;
      expect(configuredDurationMs(config, 'keep', 2)).toBeNull();
    },
  );

  it('clamps both ends and handles non-finite clocks', () => {
    expect(progressRatio(-10, 50, 10)).toBe(0);
    expect(progressRatio(1000, 50, 10)).toBe(0.99);
    expect(progressPercent(-10, 50, 10)).toBe(0);
    expect(progressPercent(1000, 50, 10)).toBe(99);
    expect(progressPercent(1, Infinity, 10)).toBe(0);
    expect(progressRatio(NaN, 50, 10)).toBe(0);
  });
});
