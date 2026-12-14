import { afterEach, describe, expect, it, vi } from 'vitest';
import { CompletionToasts, COMPLETION_NOTICE_MS } from '../src/completionToasts';
import { t } from '../src/i18n';
import { collectCompletionNotices, type CompletionEvent } from '../src/villageCompletion';
import { Hud } from '../src/hud';

const STORE: CompletionEvent = {
  type: 'UpgradeFinished',
  buildingId: 6,
  buildingType: 'gold_store',
  fromLevel: 0,
  toLevel: 1,
};
const KEEP: CompletionEvent = {
  type: 'UpgradeFinished',
  buildingId: 1,
  buildingType: 'keep',
  fromLevel: 1,
  toLevel: 2,
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('completion event delivery', () => {
  it('localizes distinct simultaneous events and deduplicates repeats across batches', () => {
    const delivered = new Set<string>();
    expect(collectCompletionNotices([STORE, KEEP, { ...STORE }], delivered)).toEqual([
      {
        id: '6:0:1',
        message: t('completion.construction', { building: t('building.gold_store'), level: 1 }),
      },
      { id: '1:1:2', message: t('completion.upgrade', { building: t('building.keep'), level: 2 }) },
    ]);
    expect(collectCompletionNotices([{ ...KEEP }, STORE], delivered)).toEqual([]);
    expect(collectCompletionNotices([{ ...STORE, buildingId: 7 }], delivered)).toHaveLength(1);
  });

  it('leaves Speed Up and cancellation feedback to their existing hints', () => {
    const delivered = new Set<string>();
    const notices = collectCompletionNotices(
      [
        { type: 'BuildingRemoved', buildingId: 8, buildingType: 'essence_store', level: 0 },
        { type: 'SpeedUpUsed', buildingId: KEEP.buildingId, gemsSpent: 1, remainingMs: 100 },
        KEEP,
        STORE,
      ],
      delivered,
    );
    expect(notices.map((x) => x.id)).toEqual(['6:0:1']);
    expect(collectCompletionNotices([KEEP], delivered)).toEqual([]);
  });
});

class FakeNode extends EventTarget {
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  children: FakeNode[] = [];
  nodes = new Map<string, FakeNode>();
  parent?: FakeNode;
  textContent = '';
  hidden = false;

  append(...nodes: FakeNode[]) {
    for (const node of nodes) node.parent = this;
    this.children.push(...nodes);
  }

  replaceChildren() {
    this.children = [];
  }
  querySelector(id: string) {
    return this.nodes.get(id) ?? null;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this);
  }
}

function fakeDocument() {
  vi.stubGlobal('document', { createElement: () => new FakeNode() });
}

it('dismisses independently, pauses expiry on focus, and tears down timers and nodes', () => {
  vi.useFakeTimers();
  fakeDocument();
  const region = new FakeNode();
  const toasts = new CompletionToasts(region as unknown as HTMLElement);
  expect(region.attributes.get('aria-label')).toBe(t('completion.region'));
  const notices = collectCompletionNotices([STORE, KEEP], new Set());
  for (const notice of notices) toasts.show(notice);
  const first = region.children[0]!;
  const second = region.children[1]!;
  expect(first.children[0]?.textContent).toBe(notices[0]?.message);
  first.children[1]!.dispatchEvent(new Event('click'));
  expect(region.children).toEqual([second]);
  second.children[1]!.dispatchEvent(new Event('focus'));
  vi.advanceTimersByTime(COMPLETION_NOTICE_MS);
  expect(region.children).toEqual([second]);
  second.children[1]!.dispatchEvent(new Event('blur'));
  vi.advanceTimersByTime(COMPLETION_NOTICE_MS);
  expect(region.children).toEqual([]);
  toasts.show(notices[0]!);
  expect(vi.getTimerCount()).toBe(1);
  toasts.dispose();
  expect(region.children).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

it('renders the countdown and accessible progress in builder and selection HUDs and clears both', () => {
  fakeDocument();
  const root = new FakeNode();
  for (const id of ['builder-countdowns', 'selection-panel', 'selection-work-progress']) {
    root.nodes.set(`#${id}`, new FakeNode());
  }
  const hud = new Hud(root as unknown as HTMLElement);
  const builders = root.nodes.get('#builder-countdowns')!;
  const selection = root.nodes.get('#selection-work-progress')!;
  const progress = {
    kind: 'construction' as const,
    durationMs: 30_000,
    progress: 0.5,
    percent: 50,
  };
  hud.setVillageSnapshot({
    resources: [],
    builders: {
      total: 2,
      available: 0,
      busy: [
        { buildingType: 'gold_store', buildingId: 6, remainingMs: 15_000, progress },
        { buildingType: 'keep', buildingId: 1, remainingMs: 30_000, progress: null },
      ],
    },
  });
  hud.setSelection({ kind: 'building', id: 'gold_store', x: 24, y: 24, level: 0, progress });
  expect(builders.children[0]?.textContent).toBe('Gold Store · Under construction · 50% · 15s');
  expect(builders.children[1]?.textContent).toBe('Keep · 30s');
  expect(builders.children[1]?.children).toEqual([]);
  for (const bar of [builders.children[0]?.children[0], selection.children[0]]) {
    expect(Object.fromEntries(bar!.attributes)).toEqual({
      role: 'progressbar',
      'aria-label': 'Gold Store construction progress',
      'aria-valuemin': '0',
      'aria-valuemax': '100',
      'aria-valuenow': '50',
    });
    expect(bar!.children[0]?.style.width).toBe('50%');
  }
  hud.setVillageSnapshot({ resources: [], builders: { total: 2, available: 2, busy: [] } });
  hud.setSelection(null);
  expect(builders.hidden).toBe(true);
  expect(selection.hidden).toBe(true);
  expect(builders.children).toEqual([]);
  expect(selection.children).toEqual([]);
  hud.dispose();
});
