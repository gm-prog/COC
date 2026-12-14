import type { CatchUpEvent, GameEvent } from '@coc/sim-core';
import { t, type TranslationKey } from './i18n';
import { buildingLabelKey } from './villageProgress';

// Restoration, the HUD tick, and commands all use the same completion event.
export type CompletionSource = GameEvent | CatchUpEvent;

/** The completion variant shared by both event unions. */
export type CompletionEvent = Extract<CompletionSource, { type: 'UpgradeFinished' }>;

export interface CompletionNotice {
  /** Stable identity, also exposed on the DOM for tests. */
  id: string;
  /** Localized sentence describing exactly what finished. */
  message: string;
}

/** True for the one event type that means "work actually completed". */
export function isCompletionEvent(event: CompletionSource): event is CompletionEvent {
  return event.type === 'UpgradeFinished';
}

/**
 * Deduplication identity derived from the event's own data.
 *
 * `fromLevel` is what separates a finished construction (0 → 1) from a finished
 * upgrade (1 → 2), and `buildingId` is what keeps two buildings finishing in the
 * same catch-up apart.
 */
export function completionIdentity(event: CompletionEvent): string {
  return `${event.buildingId}:${event.fromLevel}:${event.toLevel}`;
}

/**
 * Translation key for the notice: construction and upgrades must never read as
 * the same message, so they have separate keys.
 */
export function completionMessageKey(event: CompletionEvent): TranslationKey {
  return event.fromLevel === 0 ? 'completion.construction' : 'completion.upgrade';
}

/** Translate only accepted completions, once per building and level transition. */
export function collectCompletionNotices(
  events: readonly CompletionSource[],
  delivered: Set<string>,
): CompletionNotice[] {
  // Speed Up has its own existing confirmation. Mark that completion delivered
  // too, so it cannot be announced again by a repeated delivery.
  const spedUp = new Set(
    events.flatMap((event) => (event.type === 'SpeedUpUsed' ? [event.buildingId] : [])),
  );
  const notices: CompletionNotice[] = [];
  for (const event of events) {
    if (!isCompletionEvent(event)) continue;
    const id = completionIdentity(event);
    if (delivered.has(id)) continue;
    delivered.add(id);
    if (spedUp.has(event.buildingId)) continue;
    notices.push({
      id,
      message: t(completionMessageKey(event), {
        building: t(buildingLabelKey(event.buildingType)),
        level: event.toLevel,
      }),
    });
  }
  return notices;
}
