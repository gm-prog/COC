import { expect, test, type Page } from '@playwright/test';
import limits from '../packages/game-data/data/limits.json' with { type: 'json' };
import { collectBrowserErrors } from './support/browserErrors';
import { canvasBox, tileCenterToPage, type Tile } from './support/villageGeometry';

/**
 * Gate C item 18: a fresh browser village earns and completes Keep 2 through
 * the same shop, map, collection, upgrade and IndexedDB paths a player uses.
 */

const START_TIME = new Date('2026-01-01T00:00:00.000Z');
const FRAME_MS = 120;
const HUD_TICK_MS = 1_100;
const SAVE_DEBOUNCE_MS = 1_000;
const STORE_BUILD_MS = 31_000;
const COLLECTOR_UPGRADE_MS = 33_000;
const COLLECTOR_TO_NEAR_FULL_MS =
  COLLECTOR_UPGRADE_MS + 2 * 60 * 60 * 1_000 + 29 * 60 * 1_000;
const ADDITIONAL_PRODUCTION_MS = 16 * 60 * 1_000;
const KEEP_UPGRADE_MS = 300_000;

const KEEP_TILE: Tile = { x: 18, y: 18 };
const GOLD_MINE_TILE: Tile = { x: 14, y: 17 };
const ESSENCE_WELL_TILE: Tile = { x: 23, y: 17 };
const GOLD_STORE_TILE: Tile = { x: 24, y: 24 };
const ESSENCE_STORE_TILE: Tile = { x: 27, y: 24 };

interface StoredVillageRecord {
  revision: number;
  state: {
    keepLevel: number;
    lastSyncAt: number;
    resources: { gold: number; essence: number; gems: number };
    builders: { count: number; busy: { buildingId: number }[] };
    buildings: {
      type: string;
      level: number;
      upgrade?: { toLevel: number; finishAt: number };
    }[];
  };
}

interface ProgressionSnapshot {
  stage: string;
  simulatedMs: number;
  gold: string;
  essence: string;
  builders: string;
  keep: number;
}

function parseResourceBalance(value: string | null): { amount: number; capacity: number } {
  const match = value?.match(/^([\d,]+) \/ ([\d,]+)$/);
  if (!match) throw new Error(`Unexpected resource display: ${String(value)}`);
  return {
    amount: Number(match[1]?.replaceAll(',', '')),
    capacity: Number(match[2]?.replaceAll(',', '')),
  };
}

function parseCollectorBuffer(value: string | null, resource: 'Gold' | 'Essence'): number {
  const match = value?.match(/^Stored: ([\d,]+) (Gold|Essence)$/);
  if (!match || match[2] !== resource) {
    throw new Error(`Unexpected ${resource} collector display: ${String(value)}`);
  }
  return Number(match[1]?.replaceAll(',', ''));
}

async function freezeClock(page: Page): Promise<void> {
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(new Date(now + 2_000));
}

async function settle(page: Page): Promise<void> {
  await page.clock.runFor(FRAME_MS);
}

async function advance(page: Page, ms: number): Promise<void> {
  const now = await page.evaluate(() => Date.now());
  await page.clock.setSystemTime(new Date(now + ms));
  await page.clock.runFor(HUD_TICK_MS);
  await freezeClock(page);
}

async function tapTile(page: Page, tile: Tile): Promise<void> {
  const point = tileCenterToPage(await canvasBox(page), tile);
  await page.mouse.move(point.x, point.y);
  await settle(page);
  await page.mouse.down();
  await settle(page);
  await page.mouse.up();
  await settle(page);
}

async function selectBuilding(page: Page, tile: Tile, name: string): Promise<void> {
  await tapTile(page, tile);
  await expect(page.getByTestId('selection-panel')).toBeVisible();
  await expect(page.locator('#selection-title')).toHaveText(name);
}

async function openBuildShop(page: Page): Promise<void> {
  const toggle = page.getByRole('button', { name: 'Build', exact: true });
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  await expect(page.locator('#shop-panel')).toBeVisible();
}

async function placeStorage(
  page: Page,
  tile: Tile,
  type: 'gold_store' | 'essence_store',
  label: 'Gold Store' | 'Essence Store',
  resource: 'gold' | 'essence',
): Promise<void> {
  await openBuildShop(page);
  const card = page.getByTestId(`shop-item-${type}`);
  await expect(card).toContainText(`200 ${resource === 'gold' ? 'Gold' : 'Essence'}`);
  await expect(card).toContainText('30s');
  await card.getByRole('button', { name: `Choose ${label}` }).click();
  await expect(page.locator('#placement-title')).toHaveText(`Place ${label}`);

  const point = tileCenterToPage(await canvasBox(page), tile);
  await page.mouse.move(point.x, point.y);
  await settle(page);
  await expect(page.getByTestId('tile')).toHaveText(`${tile.x}, ${tile.y}`);
  await expect(page.getByTestId('zone')).toHaveText('Buildable');
  await expect(page.locator('#placement-feedback')).toHaveText('Valid spot');
  const before = parseResourceBalance(await page.locator(`#resource-${resource}-value`).textContent());

  await page.mouse.down();
  await settle(page);
  await page.mouse.up();
  await settle(page);

  const after = parseResourceBalance(await page.locator(`#resource-${resource}-value`).textContent());
  expect(after.amount).toBe(before.amount - 200);
  await expect(page.locator('#builders-count')).toContainText('/ 2 available');
  await expect(page.locator('#builder-countdowns')).toContainText(label);
}

async function startCollectorUpgrade(
  page: Page,
  tile: Tile,
  name: 'Gold Mine' | 'Essence Well',
  resource: 'gold' | 'essence',
): Promise<void> {
  await selectBuilding(page, tile, name);
  const cost = page.locator('#selection-upgrade-cost');
  await expect(cost).toContainText(`230 ${resource === 'gold' ? 'Gold' : 'Essence'}`);
  await expect(cost).toContainText('32s');
  await expect(page.locator('#selection-meta')).toContainText('Level 1');
  const before = parseResourceBalance(await page.locator(`#resource-${resource}-value`).textContent());
  await page.locator('#selection-upgrade-button').click();

  const after = parseResourceBalance(await page.locator(`#resource-${resource}-value`).textContent());
  expect(after.amount).toBe(before.amount - 230);
  await expect(page.locator('#selection-meta')).toContainText('Level 1');
  await expect(page.locator('#selection-upgrade-title')).toHaveText('Upgrading to level 2');
  await expect(page.locator('#selection-upgrade-cost')).toHaveText('Time remaining: 32s');
}

async function readStoredRecord(page: Page): Promise<StoredVillageRecord | undefined> {
  return page.evaluate(async () => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('emberhold');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise<StoredVillageRecord | undefined>((resolve, reject) => {
        const transaction = database.transaction('village', 'readonly');
        const request = transaction.objectStore('village').get('current');
        request.onsuccess = () => resolve(request.result as StoredVillageRecord | undefined);
        request.onerror = () => reject(request.error);
        transaction.onabort = () => reject(transaction.error);
      });
    } finally {
      database.close();
    }
  });
}

async function waitForSaved(page: Page): Promise<void> {
  await page.clock.fastForward(SAVE_DEBOUNCE_MS);
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-save-state', 'saved');
  await expect(page.getByTestId('save-status')).toHaveText('Saved');
}

async function recordSnapshot(
  page: Page,
  ledger: ProgressionSnapshot[],
  stage: string,
): Promise<void> {
  await expect(page.locator('#selection-title')).toHaveText('Keep');
  const keepMeta = await page.locator('#selection-meta').textContent();
  const keepLevel = Number(keepMeta?.match(/Level (\d+)/)?.[1]);
  if (!Number.isInteger(keepLevel)) throw new Error(`Unexpected Keep details: ${String(keepMeta)}`);
  ledger.push({
    stage,
    simulatedMs: (await page.evaluate(() => Date.now())) - START_TIME.getTime(),
    gold: (await page.locator('#resource-gold-value').textContent()) ?? '',
    essence: (await page.locator('#resource-essence-value').textContent()) ?? '',
    builders: (await page.locator('#builders-count').textContent()) ?? '',
    keep: keepLevel,
  });
}

test('a fresh village earns and persists Keep 2 through the browser', async ({ page }) => {
  const browserErrors = collectBrowserErrors(page);
  const ledger: ProgressionSnapshot[] = [];

  await page.clock.install({ time: START_TIME });
  await page.goto('/');

  await expect(page.locator('#game canvas')).toBeVisible();
  await expect(page.locator('#resource-gold-value')).toHaveText('1000 / 1000');
  await expect(page.locator('#resource-essence-value')).toHaveText('1000 / 1000');
  await expect(page.locator('#resource-gems-value')).toHaveText('50');
  await expect(page.locator('#builders-count')).toHaveText('2 / 2 available');
  await freezeClock(page);
  await selectBuilding(page, KEEP_TILE, 'Keep');
  await expect(page.locator('#selection-meta')).toContainText('Level 1');
  await recordSnapshot(page, ledger, 'Fresh starter');

  await openBuildShop(page);
  const lockedWall = page.getByTestId('shop-item-wall');
  await expect(lockedWall).toContainText('Keep 2 required');
  await expect(lockedWall.getByRole('button', { name: 'Choose Wall' })).toBeDisabled();

  await placeStorage(page, GOLD_STORE_TILE, 'gold_store', 'Gold Store', 'gold');
  await expect(page.locator('#resource-gold-value')).toHaveText('800 / 1000');
  await expect(page.locator('#builders-count')).toHaveText('1 / 2 available');
  await placeStorage(page, ESSENCE_STORE_TILE, 'essence_store', 'Essence Store', 'essence');
  await expect(page.locator('#resource-essence-value')).toHaveText('800 / 1000');
  await expect(page.locator('#builders-count')).toHaveText('0 / 2 available');
  await selectBuilding(page, GOLD_STORE_TILE, 'Gold Store');
  await expect(page.locator('#selection-meta')).toContainText('Level 0');
  await expect(page.locator('#selection-upgrade-title')).toHaveText('Upgrading to level 1');
  await expect(page.locator('#selection-upgrade-cost')).toHaveText('Time remaining: 30s');
  await selectBuilding(page, ESSENCE_STORE_TILE, 'Essence Store');
  await expect(page.locator('#selection-meta')).toContainText('Level 0');
  await expect(page.locator('#selection-upgrade-title')).toHaveText('Upgrading to level 1');
  await expect(page.locator('#selection-upgrade-cost')).toHaveText('Time remaining: 30s');
  await selectBuilding(page, KEEP_TILE, 'Keep');
  await recordSnapshot(page, ledger, 'Both stores under construction');

  await advance(page, STORE_BUILD_MS);
  await expect(page.locator('#builders-count')).toHaveText('2 / 2 available');
  await expect(page.locator('#builder-countdowns')).toBeHidden();
  await expect(page.locator('#resource-gold-value')).toContainText('/ 3500');
  await expect(page.locator('#resource-essence-value')).toContainText('/ 3500');
  await selectBuilding(page, GOLD_STORE_TILE, 'Gold Store');
  await expect(page.locator('#selection-meta')).toContainText('Level 1');
  await selectBuilding(page, ESSENCE_STORE_TILE, 'Essence Store');
  await expect(page.locator('#selection-meta')).toContainText('Level 1');
  await selectBuilding(page, KEEP_TILE, 'Keep');
  await recordSnapshot(page, ledger, 'Both stores complete');

  await startCollectorUpgrade(page, GOLD_MINE_TILE, 'Gold Mine', 'gold');
  await expect(page.locator('#builders-count')).toHaveText('1 / 2 available');
  await startCollectorUpgrade(page, ESSENCE_WELL_TILE, 'Essence Well', 'essence');
  await expect(page.locator('#builders-count')).toHaveText('0 / 2 available');
  await expect(page.locator('#resource-gems-value')).toHaveText('50');

  await selectBuilding(page, GOLD_MINE_TILE, 'Gold Mine');
  await advance(page, COLLECTOR_TO_NEAR_FULL_MS);
  await expect(page.locator('#builders-count')).toHaveText('2 / 2 available');
  await expect(page.locator('#builder-countdowns')).toBeHidden();
  await expect(page.locator('#selection-meta')).toContainText('Level 2');

  const goldBeforeProductionCollection = parseResourceBalance(
    await page.locator('#resource-gold-value').textContent(),
  ).amount;
  const goldBuffer = parseCollectorBuffer(
    await page.locator('#selection-buffer').textContent(),
    'Gold',
  );
  expect(goldBuffer).toBeGreaterThan(880);
  expect(goldBuffer).toBeLessThan(900);
  await expect(page.locator('#selection-collect')).toBeEnabled();
  await page.locator('#selection-collect').click();
  const goldAfterProductionCollection = parseResourceBalance(
    await page.locator('#resource-gold-value').textContent(),
  ).amount;
  expect(goldAfterProductionCollection - goldBeforeProductionCollection).toBe(goldBuffer);

  const essenceBeforeProductionCollection = parseResourceBalance(
    await page.locator('#resource-essence-value').textContent(),
  ).amount;
  await selectBuilding(page, ESSENCE_WELL_TILE, 'Essence Well');
  await expect(page.locator('#selection-meta')).toContainText('Level 2');
  const essenceAfterProductionCollection = parseResourceBalance(
    await page.locator('#resource-essence-value').textContent(),
  ).amount;
  const essenceBuffer = essenceAfterProductionCollection - essenceBeforeProductionCollection;
  expect(essenceBuffer).toBeGreaterThan(880);
  expect(essenceBuffer).toBeLessThan(900);
  await expect(page.locator('#selection-buffer')).toHaveText('Stored: 0 Essence');
  await expect(page.locator('#selection-collect')).toBeDisabled();
  await selectBuilding(page, KEEP_TILE, 'Keep');
  await recordSnapshot(page, ledger, 'Both level 2 collector outputs collected');

  await selectBuilding(page, GOLD_MINE_TILE, 'Gold Mine');
  await advance(page, ADDITIONAL_PRODUCTION_MS);
  await expect(page.locator('#selection-collect')).toBeEnabled();
  await page.locator('#selection-collect').click();
  const essenceBeforeSecondCollection = parseResourceBalance(
    await page.locator('#resource-essence-value').textContent(),
  ).amount;
  await selectBuilding(page, ESSENCE_WELL_TILE, 'Essence Well');
  const essenceAfterSecondCollection = parseResourceBalance(
    await page.locator('#resource-essence-value').textContent(),
  ).amount;
  expect(essenceAfterSecondCollection - essenceBeforeSecondCollection).toBeGreaterThanOrEqual(80);
  const goldReady = parseResourceBalance(
    await page.locator('#resource-gold-value').textContent(),
  );
  const essenceReady = parseResourceBalance(
    await page.locator('#resource-essence-value').textContent(),
  );
  expect(goldReady.amount).toBeGreaterThanOrEqual(1_550);
  expect(essenceReady.amount).toBeGreaterThanOrEqual(1_550);
  expect(goldReady.amount).toBeLessThanOrEqual(goldReady.capacity);
  expect(essenceReady.amount).toBeLessThanOrEqual(essenceReady.capacity);
  expect(goldReady.capacity).toBe(3_500);
  expect(essenceReady.capacity).toBe(3_500);
  await selectBuilding(page, KEEP_TILE, 'Keep');
  await recordSnapshot(page, ledger, 'Earned and collected Keep 2 resources');

  await expect(page.locator('#selection-meta')).toContainText('Level 1');
  await expect(page.locator('#selection-upgrade-title')).toHaveText('Next: level 2');
  await expect(page.locator('#selection-upgrade-cost')).toContainText('1550 Gold');
  await expect(page.locator('#selection-upgrade-cost')).toContainText('1550 Essence');
  await expect(page.locator('#selection-upgrade-cost')).toContainText('5m 00s');
  await expect(page.locator('#selection-upgrade-button')).toBeEnabled();
  const goldBeforeKeep = goldReady.amount;
  const essenceBeforeKeep = essenceReady.amount;
  const keepStartAt = await page.evaluate(() => Date.now());
  await page.locator('#selection-upgrade-button').click();
  const goldAfterKeep = parseResourceBalance(
    await page.locator('#resource-gold-value').textContent(),
  ).amount;
  const essenceAfterKeep = parseResourceBalance(
    await page.locator('#resource-essence-value').textContent(),
  ).amount;
  expect(goldAfterKeep).toBe(goldBeforeKeep - 1_550);
  expect(essenceAfterKeep).toBe(essenceBeforeKeep - 1_550);
  await expect(page.locator('#resource-gems-value')).toHaveText('50');
  await expect(page.locator('#builders-count')).toHaveText('1 / 2 available');
  await expect(page.locator('#selection-meta')).toContainText('Level 1');
  await expect(page.locator('#selection-upgrade-title')).toHaveText('Upgrading to level 2');
  await expect(page.locator('#selection-upgrade-cost')).toHaveText('Time remaining: 5m 00s');
  await recordSnapshot(page, ledger, 'Keep 2 upgrade started');

  await waitForSaved(page);
  const beforeCompletion = await readStoredRecord(page);
  if (!beforeCompletion) throw new Error('Keep 2 upgrade was not committed to IndexedDB');
  const keepUpgrade = beforeCompletion.state.buildings.find((building) => building.type === 'keep');
  if (!keepUpgrade?.upgrade) throw new Error('Stored Keep has no in-flight level 2 upgrade');
  const finishAt = keepUpgrade.upgrade.finishAt;
  expect(keepUpgrade.level).toBe(1);
  expect(keepUpgrade.upgrade.toLevel).toBe(2);
  expect(finishAt - keepStartAt).toBe(KEEP_UPGRADE_MS);
  expect(await page.evaluate(() => Date.now())).toBeLessThan(finishAt);

  await page.clock.setSystemTime(new Date(finishAt - 1));
  await expect(page.locator('#selection-meta')).toContainText('Level 1');
  await expect(page.locator('#selection-upgrade-title')).toHaveText('Upgrading to level 2');
  await expect(page.locator('#builders-count')).toHaveText('1 / 2 available');
  await expect(page.locator('#resource-gold-value')).toContainText(
    `${goldAfterKeep} / 3500`,
  );
  await expect(page.locator('#resource-essence-value')).toContainText(
    `${essenceAfterKeep} / 3500`,
  );

  await page.clock.fastForward(2);
  await page.clock.runFor(HUD_TICK_MS);
  await expect(page.locator('#selection-meta')).toContainText('Level 2');
  await expect(page.locator('#selection-upgrade-title')).toHaveText('Next: level 3');
  await expect(page.locator('#builders-count')).toHaveText('2 / 2 available');
  await expect(page.locator('#builder-countdowns')).toBeHidden();
  await expect(page.locator('#resource-gold-value')).toContainText(
    `${goldAfterKeep} / 4100`,
  );
  await expect(page.locator('#resource-essence-value')).toContainText(
    `${essenceAfterKeep} / 4100`,
  );
  await expect(page.locator('#resource-gems-value')).toHaveText('50');
  await recordSnapshot(page, ledger, 'Keep 2 naturally completed');

  await openBuildShop(page);
  const unlockedWall = page.getByTestId('shop-item-wall');
  await expect(unlockedWall.getByRole('button', { name: 'Choose Wall' })).toBeEnabled();
  await expect(unlockedWall).toContainText('10 Gold');
  await expect(unlockedWall).toContainText('5s');
  expect(limits.buildingCounts.wall[2]).toBe(25);

  await waitForSaved(page);
  const finalRevision = await readStoredRecord(page);
  if (!finalRevision) throw new Error('Completed Keep 2 village was not saved');
  expect(finalRevision.revision).toBeGreaterThan(beforeCompletion.revision);
  expect(finalRevision.state.keepLevel).toBe(2);
  expect(finalRevision.state.buildings.find((building) => building.type === 'keep')).toMatchObject({
    level: 2,
    upgrade: undefined,
  });
  expect(finalRevision.state.builders.busy).toEqual([]);
  expect(finalRevision.state.resources.gold).toBe(goldAfterKeep);
  expect(finalRevision.state.resources.essence).toBe(essenceAfterKeep);

  await page.reload();
  await expect(page.locator('#game canvas')).toBeVisible();
  await expect(page.locator('#resource-gold-value')).toHaveText(`${goldAfterKeep} / 4100`);
  await expect(page.locator('#resource-essence-value')).toHaveText(
    `${essenceAfterKeep} / 4100`,
  );
  await expect(page.locator('#resource-gems-value')).toHaveText('50');
  await expect(page.locator('#builders-count')).toHaveText('2 / 2 available');
  await expect(page.locator('#builder-countdowns')).toBeHidden();
  await selectBuilding(page, KEEP_TILE, 'Keep');
  await expect(page.locator('#selection-meta')).toContainText('Level 2');
  await expect(page.locator('#selection-upgrade-title')).toHaveText('Next: level 3');
  await openBuildShop(page);
  await expect(page.getByTestId('shop-item-wall').getByRole('button', { name: 'Choose Wall' }))
    .toBeEnabled();
  await expect(page.getByTestId('shop-item-wall')).toContainText('10 Gold');
  await expect(page.getByTestId('shop-item-wall')).toContainText('5s');

  browserErrors.expectNone('the fresh-village Keep 2 progression and reload');
  await test.info().attach('keep2-progression-ledger.json', {
    body: JSON.stringify(ledger, null, 2),
    contentType: 'application/json',
  });
  console.log('Keep 2 progression ledger:', JSON.stringify(ledger));
});
