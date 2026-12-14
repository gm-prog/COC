import { upgradeDurationMs, type BuildingInstance, type GameConfig } from '@coc/sim-core';
import type { TranslationKey } from './i18n';

/**
 * Presentation-only progress for work a builder is doing right now (Gate C
 * item 11).
 *
 * Nothing in this module decides whether a build has finished — `catchUp` in
 * `@coc/sim-core` does that, and the scene only adopts what it returns. This
 * module turns the assignment the simulation already holds (`toLevel` +
 * `finishAt`) and the configured duration for that target level into a ratio
 * between 0 and 1, plus the small amount of copy the HUD needs to describe it.
 *
 * ## Where the start instant comes from
 *
 * The state model deliberately stores no `startAt`: an assignment carries the
 * target level and the completion timestamp (`BuilderAssignment` in
 * `packages/sim-core/src/state/index.ts`), and the duration is a config fact
 * (`packages/game-data/data/buildings.json` → `buildSeconds`). `PlaceBuilding`
 * and `StartUpgrade` both write `finishAt = now + upgradeDurationMs(...)`, so
 *
 *     startAt = finishAt − configuredDuration(toLevel)
 *
 * reproduces the start instant for every assignment the simulation produces.
 * It is a derivation, not a stored value: if a save ever carried a stale
 * `finishAt`, the bar could be wrong while the completion remains correct,
 * because `catchUp` still decides completion.
 *
 * ## Work that is already due
 *
 * Between the instant work becomes due and the next catch-up, the state can
 * still hold the assignment while `now >= finishAt`. A full 100% bar there
 * would claim a completion the simulation has not accepted yet, so the ratio
 * and the whole percent are capped just below one (`DUE_CEILING`, 99%). The
 * bar only disappears when the completion is real and the assignment is gone.
 */

/** The highest ratio a bar may show while the assignment still exists. */
export const DUE_CEILING = 0.99;

/** The highest whole percent a bar may expose while the work is still active. */
export const DUE_PERCENT_CEILING = 99;

/** Whether the work creates a building (level 0 → 1) or raises an existing one. */
export type WorkKind = 'construction' | 'upgrade';

export interface WorkProgress {
  kind: WorkKind;
  /** Configured duration for the target level, in milliseconds. */
  durationMs: number;
  /** `(now − startAt) / duration`, clamped to `[0, DUE_CEILING]`. */
  progress: number;
  /** Whole percent `0–99`, exposed as `aria-valuenow` and used for bar width. */
  percent: number;
}

/** A level-0 building is being constructed; anything else is being upgraded. */
export function workKindForLevel(level: number): WorkKind {
  return level === 0 ? 'construction' : 'upgrade';
}

/**
 * The configured duration for `toLevel`, or `null` when no honest bar can be
 * drawn from it.
 *
 * Uses the simulation's own `upgradeDurationMs` helper rather than reading
 * `buildSeconds` here, so the bar follows the same rule as the timer. That
 * helper returns `0` when the level table has no row for the target, which
 * would divide by zero, and a config could in principle carry a non-finite or
 * negative value; both are refused here rather than clamped into a
 * plausible-looking bar.
 */
export function configuredDurationMs(
  config: GameConfig,
  buildingType: string,
  toLevel: number,
): number | null {
  if (!Number.isInteger(toLevel) || toLevel < 1) return null;
  const durationMs = upgradeDurationMs(config, buildingType, toLevel);
  return Number.isFinite(durationMs) && durationMs > 0 ? durationMs : null;
}

/**
 * Progress as a ratio in `[0, DUE_CEILING]` for work finishing at `finishAt`
 * that takes `durationMs`.
 *
 * Exposed separately so the clamping rules can be tested with values no valid
 * config produces (zero, negative, NaN, Infinity, a finish time before the
 * start).
 */
export function progressRatio(now: number, finishAt: number, durationMs: number): number {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return 0;
  if (!Number.isFinite(now) || !Number.isFinite(finishAt)) return 0;
  const elapsed = now - (finishAt - durationMs);
  if (!Number.isFinite(elapsed) || elapsed <= 0) return 0;
  return Math.min(DUE_CEILING, elapsed / durationMs);
}

/**
 * Whole percent `0–99` for the same inputs as {@link progressRatio}.
 *
 * Computed from the elapsed milliseconds rather than from the floating ratio,
 * so an exact midpoint (or any exact fraction) cannot land one percent low to
 * a binary rounding artefact.
 */
export function progressPercent(now: number, finishAt: number, durationMs: number): number {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return 0;
  if (!Number.isFinite(now) || !Number.isFinite(finishAt)) return 0;
  const elapsed = now - (finishAt - durationMs);
  if (!Number.isFinite(elapsed) || elapsed <= 0) return 0;
  return Math.min(DUE_PERCENT_CEILING, Math.floor((elapsed * 100) / durationMs));
}

/**
 * Progress for a building's work in flight, or `null` when the configured
 * duration is unusable and the HUD should fall back to the plain countdown.
 */
export function workProgressFor(
  building: BuildingInstance,
  config: GameConfig,
  toLevel: number,
  finishAt: number,
  now: number,
): WorkProgress | null {
  const durationMs = configuredDurationMs(config, building.type, toLevel);
  if (durationMs === null) return null;
  return {
    kind: workKindForLevel(building.level),
    durationMs,
    progress: progressRatio(now, finishAt, durationMs),
    percent: progressPercent(now, finishAt, durationMs),
  };
}

/** Translation key for the name of a building type, with a safe fallback. */
const BUILDING_LABEL_KEYS: Record<string, TranslationKey> = {
  keep: 'building.keep',
  gold_mine: 'building.gold_mine',
  essence_well: 'building.essence_well',
  gold_store: 'building.gold_store',
  essence_store: 'building.essence_store',
  wall: 'building.wall',
};

/** i18n key for a building type; unknown types fall back to a generic label. */
export function buildingLabelKey(buildingType: string): TranslationKey {
  return (
    (Object.hasOwn(BUILDING_LABEL_KEYS, buildingType)
      ? BUILDING_LABEL_KEYS[buildingType]
      : undefined) ?? 'builders.unknownBuilding'
  );
}

/** i18n key for the kind of work: one key for construction, one for upgrades. */
export function workKindKey(kind: WorkKind): TranslationKey {
  return kind === 'construction' ? 'builders.kindConstruction' : 'builders.kindUpgrade';
}

/** i18n key for the accessible name of a progress bar. */
export function progressLabelKey(kind: WorkKind): TranslationKey {
  return kind === 'construction' ? 'builders.progressConstruction' : 'builders.progressUpgrade';
}
