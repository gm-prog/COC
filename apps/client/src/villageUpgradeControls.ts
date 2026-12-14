import {
  refundFor,
  speedUpCost,
  type GameConfig,
  type PlayerState,
  type ResourceAmount,
} from '@coc/sim-core';

/**
 * Read-only previews for the two controls that act on an upgrade in flight:
 * **Speed Up** and **Cancel Upgrade**.
 *
 * Neither function owns a rule. The gem price is `speedUpCost`, the refund is
 * `refundFor`, and the "is it still in progress?" question is answered from the
 * same `upgrade` field the commands read. What they add is the *presentation*
 * those rules need: a value at a given instant, with the player's balance next
 * to it so the panel can say "affordable" or "not yet".
 *
 * The displayed numbers are a **preview**. `SpeedUp` and `CancelUpgrade`
 * recompute both from the state they are handed, and the scene adopts that
 * result; if a preview were ever stale, the command would still be right and
 * the panel would be rebuilt from its answer. Nothing here is written back.
 */

/** What the **Speed Up** button should show, or `none` when nothing is running. */
export type UpgradeSpeedUpSnapshot =
  | {
      kind: 'available';
      /** Time the gems would skip, at `now`. */
      remainingMs: number;
      /** Price quoted by `speedUpCost` for exactly that remaining time. */
      costGems: number;
      /** Gems the player holds right now. */
      gems: number;
      /** `gems >= costGems`; the command is the final arbiter. */
      affordable: boolean;
    }
  | { kind: 'none' };

/**
 * Preview of the Speed Up button for one building.
 *
 * `remainingMs` is clamped to zero exactly as the counting-down panel is, so
 * the price shown always matches the time next to it. A zero-length remainder
 * still costs the configured minimum — the command charges that too — so the
 * button keeps quoting a real price instead of pretending the work is free.
 */
export function getUpgradeSpeedUp(
  state: PlayerState,
  config: GameConfig,
  buildingId: number,
  now: number,
): UpgradeSpeedUpSnapshot {
  const building = state.buildings.find((candidate) => candidate.id === buildingId);
  if (!building || building.upgrade === undefined) return { kind: 'none' };

  const remainingMs = Math.max(0, building.upgrade.finishAt - now);
  const costGems = speedUpCost(remainingMs, config);
  const gems = state.resources.gems ?? 0;

  return { kind: 'available', remainingMs, costGems, gems, affordable: gems >= costGems };
}

/** What the **Cancel Upgrade** confirmation must disclose, or `none`. */
export type UpgradeCancelSnapshot =
  | {
      kind: 'available';
      currentLevel: number;
      targetLevel: number;
      /** Resources the command would return, computed by the shared rule. */
      refund: ResourceAmount;
      /** True when confirming removes the building instead of keeping a level. */
      removesBuilding: boolean;
      /** Price that was paid for the work, when the config still names it. */
      paidCost?: ResourceAmount;
    }
  | { kind: 'none' };

/**
 * Preview of what cancelling would do.
 *
 * The refund is not recalculated here in any hand-written form: it comes from
 * `refundFor`, with `started` answered the same way the command answers it — a
 * builder is assigned to the building, so the work has begun. Today the
 * configured fraction for begun work is zero, and the dialog therefore says
 * "nothing is refunded" rather than inventing a partial return. If the balance
 * data ever changes, this preview follows without a code change.
 *
 * `removesBuilding` mirrors the command's own rule: a level-0 construction is
 * not a building yet, so cancelling it frees its tiles. That is read from
 * `currentLevel`, not assumed from the absence of one.
 */
export function getUpgradeCancel(
  state: PlayerState,
  config: GameConfig,
  buildingId: number,
): UpgradeCancelSnapshot {
  const building = state.buildings.find((candidate) => candidate.id === buildingId);
  if (!building || building.upgrade === undefined) return { kind: 'none' };

  const started = state.builders.busy.some((job) => job.buildingId === building.id);
  const targetLevel = building.upgrade.toLevel;
  const definition = config.buildings.find((candidate) => candidate.id === building.type);
  const paidCost = definition?.levels.find((entry) => entry.level === targetLevel)?.cost;

  return {
    kind: 'available',
    currentLevel: building.level,
    targetLevel,
    refund: refundFor(config, building.type, targetLevel, started),
    removesBuilding: building.level === 0,
    ...(paidCost === undefined ? {} : { paidCost }),
  };
}
