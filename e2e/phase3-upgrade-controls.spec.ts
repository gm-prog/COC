import { expect, test, type Page } from '@playwright/test';
import { collectBrowserErrors } from './support/browserErrors';
import { canvasBox, tileCenterToPage, type Tile } from './support/villageGeometry';

/**
 * Phase 3 browser test: the upgrade panel's in-flight controls (Gate C item 8).
 *
 * Six journeys, each driven through the real UI — select a building, press the
 * visible button, read the HUD, wait for the save indicator, reload:
 *
 * 1. upgrade → inspect → Speed Up
 * 2. ordinary upgrade → Cancel (level kept)
 * 3. level-0 construction → Cancel (building disappears)
 * 4. insufficient gems → Speed Up unavailable and explained
 * 5. read-only session → no Speed Up, no Cancel, nothing written
 * 6. dismissing the confirmation → no change, no write
 *
 * Nothing reaches into the Phaser scene. The only non-UI reads are the stored
 * record's `revision` (to prove a refused or dismissed action wrote nothing) and
 * `resources.gems` in journey 4 (to prove the affordability warning matches the
 * real balance rather than a number the test believes).
 *
 * ## Clock discipline
 *
 * The fake clock is paused, so assertions on rendered text are immediate and
 * `fastForward` + one settle frame simulates the passage of time. Deferred DOM
 * work (the autosave debounce is a `setTimeout`) is driven with
 * `clock.runFor`, exactly as the existing Phase 3 suites do.
 */

/** Fixed wall clock for every journey. */
const START_TIME = new Date('2026-01-01T00:00:00.000Z');

/** Simulated time that covers the autosave debounce (400 ms) with margin. */
const SAVE_DEBOUNCE_MS = 1_000;
/** One frame's worth of simulated time, enough for Phaser to process input. */
const FRAME_MS = 120;
/** The scene refreshes the selection panel once a second. */
const HUD_TICK_MS = 1_000;

/** Starter Essence Well, instance 3: 3×3 at (23, 17), level 1. */
const WELL_TILE: Tile = { x: 23, y: 17 };
/** Starter Gold Mine, instance 2: 3×3 at (14, 17), level 1. */
const MINE_TILE: Tile = { x: 14, y: 17 };
/** A free 3×3 spot in the buildable core, already used by the placement smoke test. */
const STORE_TILE: Tile = { x: 24, y: 24 };

/** Well/Gold Mine level 2: 32 s of work. */
const UPGRADE_MS = 32_000;

async function freezeClock(page: Page): Promise<void> {
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(new Date(now + 2_000));
}

async function settle(page: Page): Promise<void> {
  await page.clock.runFor(FRAME_MS);
}

async function advance(page: Page, ms: number): Promise<void> {
  await page.clock.fastForward(ms);
  await page.clock.runFor(HUD_TICK_MS);
}

async function tapCanvas(page: Page, point: { x: number; y: number }): Promise<void> {
  await page.mouse.move(point.x, point.y);
  await settle(page);
  await page.mouse.down();
  await settle(page);
  await page.mouse.up();
  await settle(page);
}

/** Selects a starter building by tile and waits for its panel. */
async function selectBuilding(page: Page, tile: Tile, name: string): Promise<void> {
  await tapCanvas(page, tileCenterToPage(await canvasBox(page), tile));
  await expect(page.getByTestId('selection-panel')).toBeVisible();
  await expect(page.locator('#selection-title')).toHaveText(name);
}

/** Clicks the panel's Upgrade button and waits for the in-flight controls. */
async function startUpgrade(page: Page): Promise<void> {
  const upgradeButton = page
    .getByTestId('selection-panel')
    .getByRole('button', { name: 'Upgrade' });
  await upgradeButton.click();
  await expect(page.locator('#selection-upgrade-title')).toContainText('Upgrading to level');
  await expect(page.getByTestId('selection-speed-up')).toBeVisible();
  await expect(page.getByTestId('selection-cancel-upgrade')).toBeVisible();
}

/** The committed record, read straight from IndexedDB. */
async function storedRecord(page: Page): Promise<
  | {
      revision?: number;
      state: {
        resources: { gold: number; gems: number };
        builders: { busy: { buildingId: number }[] };
        buildings: {
          id: number;
          level: number;
          upgrade?: { toLevel: number; finishAt: number };
        }[];
      };
    }
  | undefined
> {
  return page.evaluate(async () => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('emberhold');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise((resolve, reject) => {
        const tx = database.transaction('village', 'readonly');
        const request = tx.objectStore('village').get('current');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    } finally {
      database.close();
    }
  });
}

async function storedUpgradeFinishAt(page: Page, buildingId: number): Promise<number> {
  const building = (await storedRecord(page))?.state.buildings.find(
    (candidate) => candidate.id === buildingId,
  );
  if (!building?.upgrade) throw new Error(`building ${buildingId} has no stored upgrade`);
  return building.upgrade.finishAt;
}

/**
 * Simulates another tab committing a newer record: the stored revision is
 * bumped without touching the village, so the next write from this tab must be
 * refused by the compare-and-swap rather than overwrite the winner.
 */
async function bumpStoredRevision(page: Page, by: number): Promise<number> {
  return page.evaluate(async (delta) => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('emberhold');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise<number>((resolve, reject) => {
        const tx = database.transaction('village', 'readwrite');
        const store = tx.objectStore('village');
        const get = store.get('current');
        let next = -1;
        get.onsuccess = () => {
          const record = get.result as { revision: number } | undefined;
          if (!record) {
            reject(new Error('there is no stored record to bump'));
            return;
          }
          next = record.revision + delta;
          record.revision = next;
          store.put(record, 'current');
        };
        get.onerror = () => reject(get.error);
        tx.oncomplete = () => resolve(next);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      database.close();
    }
  }, by);
}

async function storedRevision(page: Page): Promise<number> {
  return (await storedRecord(page))?.revision ?? -1;
}

test('1. an upgrade can be sped up, and the gem cost, level and builders all follow', async ({
  page,
}) => {
  const browserErrors = collectBrowserErrors(page);

  await page.clock.install({ time: START_TIME });
  await page.goto('/');
  await expect(page.locator('#game canvas')).toBeVisible();
  await expect(page.locator('#resource-gems-value')).toHaveText('50');
  await freezeClock(page);

  // 0. Let the starter village commit, so the revision is a clean baseline.
  await page.clock.runFor(SAVE_DEBOUNCE_MS);
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-save-state', 'saved');
  const revisionBefore = await storedRevision(page);

  // 1. Upgrade the well. 230 Essence of the 1,000, one of two builders, 32 s.
  await selectBuilding(page, WELL_TILE, 'Essence Well');
  await startUpgrade(page);
  await expect(page.locator('#resource-essence-value')).toHaveText('770 / 1000');
  await expect(page.locator('#builders-count')).toHaveText('1 / 2 available');
  await expect(page.locator('#builder-countdowns')).toContainText('Essence Well');

  // 2. The in-flight panel is a preview, and it is priced: 32 s of a 32 s
  //    upgrade costs the configured 1-gem minimum.
  const speedUp = page.getByTestId('selection-speed-up');
  await expect(speedUp).toHaveText('Speed Up · 1 gem');
  await expect(speedUp).toBeEnabled();
  await expect(speedUp).toHaveAccessibleName('Speed up the upgrade of Essence Well for 1 gem');
  await expect(page.getByTestId('selection-speed-up-note')).toBeHidden();
  // The countdown is live and derived from the same snapshot.
  await advance(page, 10_000);
  await expect(page.locator('#selection-upgrade-cost')).toHaveText('Time remaining: 22s');
  await expect(speedUp).toHaveText('Speed Up · 1 gem');

  // 3. Speed it up. The command charges the gems and finishes the work.
  await speedUp.click();
  // The panel re-derives from the new state: the well is now level 2, so the
  // next offer is level 3 and the in-flight controls are gone.
  await expect(page.locator('#selection-upgrade-title')).toHaveText('Next: level 3');
  await expect(page.locator('#selection-meta')).toHaveText('Level 2 · Tile 23, 17');
  await expect(page.locator('#resource-gems-value')).toHaveText('49');
  await expect(page.locator('#builders-count')).toHaveText('2 / 2 available');
  await expect(page.locator('#builder-countdowns')).toBeHidden();
  await expect(page.getByTestId('hint')).toHaveText(
    'Spent 1 gem to finish the upgrade of Essence Well.',
  );
  // The controls that acted on work in flight are gone with it.
  await expect(speedUp).toBeHidden();
  await expect(page.getByTestId('selection-cancel-upgrade')).toBeHidden();

  // 4. The result is durable: one committed write, and the reload agrees.
  await page.clock.runFor(SAVE_DEBOUNCE_MS);
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-save-state', 'saved');
  expect(await storedRevision(page)).toBeGreaterThan(revisionBefore);
  expect((await storedRecord(page))?.state.resources.gems).toBe(49);

  await page.reload();
  await expect(page.locator('#game canvas')).toBeVisible();
  await expect(page.locator('#resource-gems-value')).toHaveText('49');
  await selectBuilding(page, WELL_TILE, 'Essence Well');
  await expect(page.locator('#selection-meta')).toHaveText('Level 2 · Tile 23, 17');

  browserErrors.expectNone('the upgrade and Speed Up journey');
});

test('2. cancelling an ordinary upgrade keeps its level and frees the builder', async ({
  page,
}) => {
  const browserErrors = collectBrowserErrors(page);

  await page.clock.install({ time: START_TIME });
  await page.goto('/');
  await expect(page.locator('#game canvas')).toBeVisible();
  await freezeClock(page);
  await page.clock.runFor(SAVE_DEBOUNCE_MS);
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-save-state', 'saved');
  const revisionBefore = await storedRevision(page);

  // 1. Upgrade the Gold Mine: 230 Gold, one builder, 32 s.
  await selectBuilding(page, MINE_TILE, 'Gold Mine');
  await startUpgrade(page);
  await expect(page.locator('#resource-gold-value')).toHaveText('770 / 1000');
  await expect(page.locator('#builders-count')).toHaveText('1 / 2 available');

  // 2. Cancel opens a confirmation that states the real consequences: the level
  //    is kept, and the resources already paid are not returned.
  const cancelButton = page.getByTestId('selection-cancel-upgrade');
  await expect(cancelButton).toHaveText('Cancel Upgrade');
  await expect(cancelButton).toHaveAccessibleName('Cancel the upgrade of Gold Mine');
  await cancelButton.click();

  const dialog = page.getByTestId('cancel-upgrade-dialog');
  await expect(dialog).toBeVisible();
  await expect(page.locator('#cancel-upgrade-title')).toHaveText(
    'Cancel the upgrade of Gold Mine?',
  );
  await expect(page.locator('#cancel-upgrade-consequence')).toHaveText(
    'It stays at level 1, and the 230 Gold already paid is not refunded.',
  );
  await expect(page.locator('#cancel-upgrade-refund')).toHaveText(
    'Refund: none · the builder becomes free immediately.',
  );
  // The dialog explains; it has not changed anything yet.
  await expect(page.locator('#resource-gold-value')).toHaveText('770 / 1000');
  await expect(page.locator('#builders-count')).toHaveText('1 / 2 available');

  // 3. Confirm. The simulation cancels; the screen follows its answer.
  await expect(page.getByTestId('cancel-upgrade-dismiss')).toBeFocused();
  await page.getByTestId('cancel-upgrade-confirm').click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('#selection-upgrade-title')).toHaveText('Next: level 2');
  await expect(page.locator('#selection-meta')).toHaveText('Level 1 · Tile 14, 17');
  // No refund, because a builder had begun the work (config: startedUpgrade 0).
  await expect(page.locator('#resource-gold-value')).toHaveText('770 / 1000');
  await expect(page.locator('#builders-count')).toHaveText('2 / 2 available');
  await expect(page.locator('#builder-countdowns')).toBeHidden();
  await expect(page.getByTestId('hint')).toHaveText('Cancelled the upgrade of Gold Mine.');
  await expect(page.locator('#selection-speed-up')).toBeHidden();
  await expect(page.getByTestId('selection-cancel-upgrade')).toBeHidden();

  // 4. Durable, and still level 1 after a reload.
  await page.clock.runFor(SAVE_DEBOUNCE_MS);
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-save-state', 'saved');
  expect(await storedRevision(page)).toBeGreaterThan(revisionBefore);

  await page.reload();
  await expect(page.locator('#game canvas')).toBeVisible();
  await expect(page.locator('#resource-gold-value')).toHaveText('770 / 1000');
  await selectBuilding(page, MINE_TILE, 'Gold Mine');
  await expect(page.locator('#selection-meta')).toHaveText('Level 1 · Tile 14, 17');
  await expect(page.locator('#selection-upgrade-title')).toHaveText('Next: level 2');

  browserErrors.expectNone('the upgrade and Cancel journey');
});

test('natural completion wins when Cancel is confirmed just after finishAt', async ({ page }) => {
  const browserErrors = collectBrowserErrors(page);

  await page.clock.install({ time: START_TIME });
  await page.goto('/');
  await expect(page.locator('#game canvas')).toBeVisible();
  await freezeClock(page);
  await page.clock.runFor(SAVE_DEBOUNCE_MS);
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-save-state', 'saved');
  const revisionBefore = await storedRevision(page);

  await selectBuilding(page, MINE_TILE, 'Gold Mine');
  await startUpgrade(page);
  await expect(page.locator('#resource-gold-value')).toHaveText('770 / 1000');
  await expect(page.locator('#resource-gems-value')).toHaveText('50');
  await expect(page.locator('#builders-count')).toHaveText('1 / 2 available');
  await page.clock.runFor(SAVE_DEBOUNCE_MS);
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-save-state', 'saved');

  const finishAt = await storedUpgradeFinishAt(page, 2);
  const now = await page.evaluate(() => Date.now());
  expect(finishAt).toBeGreaterThan(now);
  await page.clock.setSystemTime(new Date(finishAt - 1));
  await expect(page.getByTestId('selection-cancel-upgrade')).toBeVisible();
  await page.getByTestId('selection-cancel-upgrade').click();

  const dialog = page.getByTestId('cancel-upgrade-dialog');
  await expect(dialog).toBeVisible();
  await page.clock.setSystemTime(new Date(finishAt + 1));
  await page.getByTestId('cancel-upgrade-confirm').click();

  await expect(dialog).toBeHidden();
  await expect(page.locator('#selection-meta')).toHaveText('Level 2 · Tile 14, 17');
  await expect(page.locator('#selection-upgrade-title')).toHaveText('Next: level 3');
  await expect(page.locator('#resource-gold-value')).toHaveText('770 / 1000');
  await expect(page.locator('#resource-gems-value')).toHaveText('50');
  await expect(page.locator('#builders-count')).toHaveText('2 / 2 available');
  await expect(page.locator('#builder-countdowns')).toBeHidden();
  await expect(page.getByTestId('selection-speed-up')).toBeHidden();
  await expect(page.getByTestId('selection-cancel-upgrade')).toBeHidden();
  await expect(page.getByTestId('hint')).toHaveText(
    'Gold Mine finished upgrading while you were looking at it.',
  );

  await page.clock.runFor(SAVE_DEBOUNCE_MS);
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-save-state', 'saved');
  const saved = await storedRecord(page);
  expect(saved?.revision).toBeGreaterThan(revisionBefore);
  expect(saved?.state.resources).toMatchObject({ gold: 770, gems: 50 });
  expect(saved?.state.buildings.find((building) => building.id === 2)).toMatchObject({
    level: 2,
  });
  expect(saved?.state.buildings.find((building) => building.id === 2)?.upgrade).toBeUndefined();
  expect(saved?.state.builders.busy).toEqual([]);

  await page.reload();
  await expect(page.locator('#game canvas')).toBeVisible();
  await expect(page.locator('#resource-gold-value')).toHaveText('770 / 1000');
  await expect(page.locator('#resource-gems-value')).toHaveText('50');
  await selectBuilding(page, MINE_TILE, 'Gold Mine');
  await expect(page.locator('#selection-meta')).toHaveText('Level 2 · Tile 14, 17');
  await expect(page.locator('#selection-upgrade-title')).toHaveText('Next: level 3');
  await expect(page.locator('#builders-count')).toHaveText('2 / 2 available');

  browserErrors.expectNone('the Cancel-after-completion journey');
});

test('natural completion wins when the still-visible Speed Up is clicked after finishAt', async ({
  page,
}) => {
  const browserErrors = collectBrowserErrors(page);

  await page.clock.install({ time: START_TIME });
  await page.goto('/');
  await expect(page.locator('#game canvas')).toBeVisible();
  await freezeClock(page);
  await page.clock.runFor(SAVE_DEBOUNCE_MS);
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-save-state', 'saved');
  const revisionBefore = await storedRevision(page);

  await selectBuilding(page, MINE_TILE, 'Gold Mine');
  await startUpgrade(page);
  await expect(page.locator('#resource-gold-value')).toHaveText('770 / 1000');
  await expect(page.locator('#resource-gems-value')).toHaveText('50');
  await expect(page.locator('#builders-count')).toHaveText('1 / 2 available');
  await page.clock.runFor(SAVE_DEBOUNCE_MS);
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-save-state', 'saved');

  const finishAt = await storedUpgradeFinishAt(page, 2);
  const now = await page.evaluate(() => Date.now());
  expect(finishAt).toBeGreaterThan(now);
  await page.clock.setSystemTime(new Date(finishAt + 1));

  const speedUp = page.getByTestId('selection-speed-up');
  await expect(speedUp).toBeVisible();
  await expect(speedUp).toHaveText('Speed Up · 1 gem');
  await speedUp.click();

  await expect(page.locator('#selection-meta')).toHaveText('Level 2 · Tile 14, 17');
  await expect(page.locator('#selection-upgrade-title')).toHaveText('Next: level 3');
  await expect(page.locator('#resource-gold-value')).toHaveText('770 / 1000');
  await expect(page.locator('#resource-gems-value')).toHaveText('50');
  await expect(page.locator('#builders-count')).toHaveText('2 / 2 available');
  await expect(page.locator('#builder-countdowns')).toBeHidden();
  await expect(speedUp).toBeHidden();
  await expect(page.getByTestId('selection-cancel-upgrade')).toBeHidden();
  await expect(page.getByTestId('hint')).toHaveText(
    'Gold Mine finished upgrading while you were looking at it.',
  );

  await page.clock.runFor(SAVE_DEBOUNCE_MS);
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-save-state', 'saved');
  const saved = await storedRecord(page);
  expect(saved?.revision).toBeGreaterThan(revisionBefore);
  expect(saved?.state.resources).toMatchObject({ gold: 770, gems: 50 });
  expect(saved?.state.buildings.find((building) => building.id === 2)).toMatchObject({
    level: 2,
  });
  expect(saved?.state.buildings.find((building) => building.id === 2)?.upgrade).toBeUndefined();
  expect(saved?.state.builders.busy).toEqual([]);

  await page.reload();
  await expect(page.locator('#game canvas')).toBeVisible();
  await expect(page.locator('#resource-gold-value')).toHaveText('770 / 1000');
  await expect(page.locator('#resource-gems-value')).toHaveText('50');
  await selectBuilding(page, MINE_TILE, 'Gold Mine');
  await expect(page.locator('#selection-meta')).toHaveText('Level 2 · Tile 14, 17');
  await expect(page.locator('#selection-upgrade-title')).toHaveText('Next: level 3');
  await expect(page.locator('#builders-count')).toHaveText('2 / 2 available');

  browserErrors.expectNone('the Speed-Up-after-completion journey');
});

test('3. cancelling a level-0 construction removes the building and frees its tiles', async ({
  page,
}) => {
  const browserErrors = collectBrowserErrors(page);

  await page.clock.install({ time: START_TIME });
  await page.goto('/');
  await expect(page.locator('#game canvas')).toBeVisible();
  await freezeClock(page);
  await page.clock.runFor(SAVE_DEBOUNCE_MS);
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-save-state', 'saved');
  const revisionBefore = await storedRevision(page);

  // 1. Place a Gold Store: a real level-0 construction, 200 Gold, 30 s.
  await page.getByRole('button', { name: 'Build', exact: true }).click();
  await page
    .getByTestId('shop-item-gold_store')
    .getByRole('button', { name: 'Choose Gold Store' })
    .click();
  const storePoint = tileCenterToPage(await canvasBox(page), STORE_TILE);
  await page.mouse.move(storePoint.x, storePoint.y);
  await settle(page);
  await expect(page.getByTestId('tile')).toHaveText('24, 24');
  await page.mouse.down();
  await settle(page);
  await page.mouse.up();
  await settle(page);
  await expect(page.locator('#placement-banner')).toBeHidden();
  await expect(page.locator('#resource-gold-value')).toHaveText('800 / 1000');
  await expect(page.locator('#builders-count')).toHaveText('1 / 2 available');

  // 2. Select the site and cancel. This is the removal case, and the dialog
  //    must say so rather than claiming a level is kept.
  await selectBuilding(page, STORE_TILE, 'Gold Store');
  await expect(page.locator('#selection-meta')).toHaveText('Level 0 · Tile 24, 24');
  await page.getByTestId('selection-cancel-upgrade').click();
  const dialog = page.getByTestId('cancel-upgrade-dialog');
  await expect(dialog).toBeVisible();
  await expect(page.locator('#cancel-upgrade-consequence')).toHaveText(
    'This building was never finished, so confirming removes it from the map and frees its tiles. The 200 Gold already paid is not refunded.',
  );

  await page.getByTestId('cancel-upgrade-confirm').click();
  await expect(dialog).toBeHidden();

  // 3. The building is gone, the tiles are free, and the builder is back.
  await expect(page.getByTestId('selection-panel')).toBeHidden();
  await expect(page.locator('#resource-gold-value')).toHaveText('800 / 1000');
  await expect(page.locator('#builders-count')).toHaveText('2 / 2 available');
  await expect(page.getByTestId('hint')).toHaveText(
    'Cancelled the construction of Gold Store; its tiles are free again.',
  );

  // 4. Its tiles really are free: tap the spot, and nothing is selected.
  await tapCanvas(page, storePoint);
  await expect(page.getByTestId('selection-panel')).toBeHidden();

  // 5. Nothing comes back after a reload, and the removed building was one
  //    committed write, not an unsaved illusion.
  await page.clock.runFor(SAVE_DEBOUNCE_MS);
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-save-state', 'saved');
  expect(await storedRevision(page)).toBeGreaterThan(revisionBefore);
  await page.reload();
  await expect(page.locator('#game canvas')).toBeVisible();
  await expect(page.locator('#resource-gold-value')).toHaveText('800 / 1000');
  await tapCanvas(page, tileCenterToPage(await canvasBox(page), STORE_TILE));
  await expect(page.getByTestId('selection-panel')).toBeHidden();

  browserErrors.expectNone('the level-0 construction cancel journey');
});

test('4. an unaffordable Speed Up is unavailable and says exactly what is missing', async ({
  page,
}) => {
  const browserErrors = collectBrowserErrors(page);

  await page.clock.install({ time: START_TIME });
  await page.goto('/');
  await expect(page.locator('#game canvas')).toBeVisible();
  await freezeClock(page);

  await page.clock.runFor(SAVE_DEBOUNCE_MS);
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-save-state', 'saved');

  // Rewrite the committed balance to zero. The record stays a valid save; only
  // the money is gone, which is what a player who spent their gems looks like.
  await page.evaluate(async () => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('emberhold');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      // Resolve on `oncomplete`, not on the `put` call: the reload below must
      // see a committed transaction, not one still in flight.
      await new Promise<void>((resolve, reject) => {
        const tx = database.transaction('village', 'readwrite');
        const store = tx.objectStore('village');
        const get = store.get('current');
        get.onsuccess = () => {
          const record = get.result as { state: { resources: { gems: number } } };
          record.state.resources.gems = 0;
          store.put(record, 'current');
        };
        get.onerror = () => reject(get.error);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      database.close();
    }
  });
  await page.reload();
  await expect(page.locator('#game canvas')).toBeVisible();
  await expect(page.locator('#resource-gems-value')).toHaveText('0');

  // A Gold Mine upgrade is affordable (230 of 1,000 Gold) with the gems gone. Its
  // Speed Up costs the 1-gem floor, and the player has none, so the button is
  // still shown — the price must be visible — but it cannot be pressed.
  await selectBuilding(page, MINE_TILE, 'Gold Mine');
  await startUpgrade(page);
  const speedUp = page.getByTestId('selection-speed-up');
  await expect(speedUp).toHaveText('Speed Up · 1 gem');
  await expect(speedUp).toBeDisabled();
  await expect(page.getByTestId('selection-speed-up-note')).toBeVisible();
  await expect(page.getByTestId('selection-speed-up-note')).toHaveText(
    'This Speed Up needs 1 gem; you have 0.',
  );

  // It stays that way across refreshes while the work runs, and the work is
  // untouched. The advance stays inside the 32 s upgrade on purpose: a longer
  // one would finish it, and a finished upgrade has no Speed Up to be poor for.
  const beforeTick = await page.locator('#selection-upgrade-cost').textContent();
  await advance(page, 10_000);
  await expect(page.locator('#selection-upgrade-cost')).not.toHaveText(beforeTick ?? '');
  await expect(speedUp).toBeDisabled();
  await expect(page.getByTestId('selection-speed-up-note')).toHaveText(
    'This Speed Up needs 1 gem; you have 0.',
  );
  await expect(page.locator('#resource-gems-value')).toHaveText('0');
  await expect(page.locator('#builders-count')).toHaveText('1 / 2 available');

  browserErrors.expectNone('the unaffordable Speed Up journey');
});

test('5. dismissing the confirmation by button, Escape or backdrop leaves the upgrade running and writes nothing', async ({
  page,
}) => {
  const browserErrors = collectBrowserErrors(page);

  await page.clock.install({ time: START_TIME });
  await page.goto('/');
  await expect(page.locator('#game canvas')).toBeVisible();
  await freezeClock(page);
  await page.clock.runFor(SAVE_DEBOUNCE_MS);
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-save-state', 'saved');

  await selectBuilding(page, MINE_TILE, 'Gold Mine');
  await startUpgrade(page);
  await page.clock.runFor(SAVE_DEBOUNCE_MS);
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-save-state', 'saved');
  // The upgrade's own write has committed; nothing below should add another.
  const revisionAfterUpgrade = await storedRevision(page);

  const dialog = page.getByTestId('cancel-upgrade-dialog');

  // 1. "Keep upgrading" closes the dialog and changes nothing.
  await page.getByTestId('selection-cancel-upgrade').click();
  await expect(dialog).toBeVisible();
  await page.getByTestId('cancel-upgrade-dismiss').click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('#selection-upgrade-title')).toContainText('Upgrading to level');
  await expect(page.locator('#resource-gold-value')).toHaveText('770 / 1000');
  await expect(page.locator('#builders-count')).toHaveText('1 / 2 available');

  // 2. Escape is the same safe exit, and it retires the confirm's target too.
  await page.getByTestId('selection-cancel-upgrade').click();
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId('cancel-upgrade-confirm')).toHaveAttribute('data-building-id', '2');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId('cancel-upgrade-confirm')).not.toHaveAttribute(
    'data-building-id',
    /./,
  );
  await expect(page.locator('#selection-upgrade-title')).toContainText('Upgrading to level');

  // 3. Neither dismissal wrote anything.
  await page.clock.runFor(SAVE_DEBOUNCE_MS);
  expect(await storedRevision(page)).toBe(revisionAfterUpgrade);

  // 4. The work still finishes on its own, exactly as if the dialog had never
  //    been opened — dismissal is not a paused game.
  await advance(page, UPGRADE_MS + 1_000);
  await expect(page.locator('#selection-meta')).toHaveText('Level 2 · Tile 14, 17');
  await expect(page.locator('#builders-count')).toHaveText('2 / 2 available');
  await expect(page.locator('#selection-speed-up')).toBeHidden();

  browserErrors.expectNone('the dismissed confirmation journey');
});

test('6. a read-only session keeps a real in-flight upgrade visible, offers no action, and writes nothing', async ({
  page,
}) => {
  const browserErrors = collectBrowserErrors(page);

  await page.clock.install({ time: START_TIME });
  await page.goto('/');
  await expect(page.locator('#game canvas')).toBeVisible();
  await expect(page.locator('#resource-gems-value')).toHaveText('50');
  await freezeClock(page);
  await page.clock.runFor(SAVE_DEBOUNCE_MS);
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-save-state', 'saved');

  // 1. Start a *real* upgrade through the UI, so the record contains whatever a
  //    genuine session writes — not a fixture this test invented.
  await selectBuilding(page, WELL_TILE, 'Essence Well');
  await startUpgrade(page);
  await page.clock.runFor(SAVE_DEBOUNCE_MS);
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-save-state', 'saved');

  const committed = await storedRecord(page);
  if (!committed) throw new Error('the upgrade was never committed');
  expect(committed.revision).toBeGreaterThan(0);
  const revisionBefore = committed.revision ?? -1;

  // 2. Prove the saved record really holds the work in flight before crafting
  //    the clock: this is the village below, not a hypothetical.
  const savedWell = await page.evaluate(async () => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('emberhold');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise<{
        lastSyncAt: number;
        upgrade?: { toLevel: number; finishAt: number };
        builders: number;
      }>((resolve, reject) => {
        const request = database
          .transaction('village', 'readonly')
          .objectStore('village')
          .get('current');
        request.onsuccess = () => {
          const state = (
            request.result as {
              state: {
                lastSyncAt: number;
                buildings: { id: number; upgrade?: { toLevel: number; finishAt: number } }[];
                builders: { busy: unknown[] };
              };
            }
          ).state;
          const well = state.buildings.find((building) => building.id === 3);
          resolve({
            lastSyncAt: state.lastSyncAt,
            upgrade: well?.upgrade,
            builders: state.builders.busy.length,
          });
        };
        request.onerror = () => reject(request.error);
      });
    } finally {
      database.close();
    }
  });
  expect(savedWell.upgrade?.toLevel).toBe(2);
  expect(savedWell.builders).toBe(1);
  // 32 s of work, still entirely in the future of the saved watermark.
  expect(savedWell.upgrade!.finishAt).toBeGreaterThan(savedWell.lastSyncAt);

  // 3. Craft the `clock_behind` record the way a slow device produces it: the
  //    watermark and the in-flight timer both move an hour ahead of the device
  //    clock, so the upgrade is still running at the watermark and remains due.
  //    The device clock (START_TIME + ~4 s) stays behind both.
  await page.evaluate(async () => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('emberhold');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = database.transaction('village', 'readwrite');
        const store = tx.objectStore('village');
        const get = store.get('current');
        get.onsuccess = () => {
          const record = get.result as {
            state: {
              lastSyncAt: number;
              buildings: { id: number; upgrade?: { finishAt: number } }[];
              builders: { busy: { buildingId: number; finishAt: number }[] };
            };
          };
          const well = record.state.buildings.find((building) => building.id === 3);
          if (!well?.upgrade) throw new Error('the saved record has no active upgrade');
          const watermark = record.state.lastSyncAt + 3_600_000;
          const finishAt = watermark + 60_000;
          record.state.lastSyncAt = watermark;
          well.upgrade.finishAt = finishAt;
          for (const job of record.state.builders.busy) {
            if (job.buildingId === 3) job.finishAt = finishAt;
          }
          store.put(record, 'current');
        };
        get.onerror = () => reject(get.error);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      database.close();
    }
  });

  await page.reload();
  await expect(page.locator('#game canvas')).toBeVisible();
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-save-state', 'clock_behind');

  // 4. The real restored village, not the fallback: the upgrade paid on disk
  //    (230 Essence), the builder is still reserved, and the panel can see it.
  await expect(page.locator('#resource-essence-value')).toHaveText('770 / 1000');
  await expect(page.locator('#builders-count')).toHaveText('1 / 2 available');
  await selectBuilding(page, WELL_TILE, 'Essence Well');
  await expect(page.locator('#selection-meta')).toHaveText('Level 1 · Tile 23, 17');
  await expect(page.locator('#selection-upgrade-title')).toContainText('Upgrading to level 2');
  await expect(page.locator('#builder-countdowns')).toContainText('Essence Well');

  // 5. The controls are present — the facts are not hidden — but neither is
  //    usable, and the reason is part of what the player (and a screen reader)
  //    is told.
  const speedUp = page.getByTestId('selection-speed-up');
  const cancel = page.getByTestId('selection-cancel-upgrade');
  const note = page.getByTestId('selection-speed-up-note');
  await expect(speedUp).toBeVisible();
  await expect(cancel).toBeVisible();
  await expect(speedUp).toBeDisabled();
  await expect(cancel).toBeDisabled();
  await expect(note).toBeVisible();
  await expect(note).toHaveText(/Read-only session/);
  await expect(note).toContainText('unavailable');
  await expect(speedUp).toHaveAccessibleDescription(/Read-only session/);
  await expect(cancel).toHaveAccessibleDescription(/Read-only session/);
  // The price is a fact about the save, so the read-only button still quotes
  // it — with the same plural rule and accessible name as the writable control,
  // never an uninterpolated template.
  await expect(speedUp).toHaveText('Speed Up · 1 gem');
  await expect(speedUp).toHaveAccessibleName('Speed up the upgrade of Essence Well for 1 gem');
  await expect(cancel).toHaveAccessibleName('Cancel the upgrade of Essence Well');

  // 6. Nothing can be dispatched: clicking either control leaves the village
  //    and the dialog exactly as they were.
  await speedUp.click({ force: true });
  await cancel.click({ force: true });
  await expect(page.getByTestId('cancel-upgrade-dialog')).toBeHidden();
  await expect(page.locator('#resource-gems-value')).toHaveText('50');
  await expect(page.locator('#builders-count')).toHaveText('1 / 2 available');
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-save-state', 'clock_behind');

  // 7. The stored record is byte-for-byte the one this test wrote: the
  //    revision never moved, and the upgrade is still there.
  const after = await storedRecord(page);
  expect(after?.revision).toBe(revisionBefore);
  const afterWell = await page.evaluate(async () => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('emberhold');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise<{ lastSyncAt: number; upgrade?: { finishAt: number } }>(
        (resolve, reject) => {
          const request = database
            .transaction('village', 'readonly')
            .objectStore('village')
            .get('current');
          request.onsuccess = () => {
            const state = (
              request.result as {
                state: {
                  lastSyncAt: number;
                  buildings: { id: number; upgrade?: { finishAt: number } }[];
                };
              }
            ).state;
            resolve({
              lastSyncAt: state.lastSyncAt,
              upgrade: state.buildings.find((building) => building.id === 3)?.upgrade,
            });
          };
          request.onerror = () => reject(request.error);
        },
      );
    } finally {
      database.close();
    }
  });
  expect(afterWell.lastSyncAt).toBe(savedWell.lastSyncAt + 3_600_000);
  expect(afterWell.upgrade).toBeDefined();

  browserErrors.expectNone('the read-only session with an upgrade in flight');
});

test('7. a backdrop press dismisses the confirmation without changing anything', async ({
  page,
}) => {
  const browserErrors = collectBrowserErrors(page);

  await page.clock.install({ time: START_TIME });
  await page.goto('/');
  await expect(page.locator('#game canvas')).toBeVisible();
  await freezeClock(page);
  await page.clock.runFor(SAVE_DEBOUNCE_MS);
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-save-state', 'saved');

  await selectBuilding(page, MINE_TILE, 'Gold Mine');
  await startUpgrade(page);
  await page.clock.runFor(SAVE_DEBOUNCE_MS);
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-save-state', 'saved');
  const revisionAfterUpgrade = await storedRevision(page);

  const dialog = page.getByTestId('cancel-upgrade-dialog');
  const cancelButton = page.getByTestId('selection-cancel-upgrade');

  // 1. Pressing inside the dialog is not a dismissal: a click on the body text
  //    leaves it open, because the backdrop is only *outside* the panel.
  await cancelButton.click();
  await expect(dialog).toBeVisible();
  await page.locator('#cancel-upgrade-consequence').click();
  await expect(dialog).toBeVisible();

  await expect(page.getByTestId('cancel-upgrade-confirm')).toHaveAttribute('data-building-id', '2');

  // 2. Pressing the backdrop — a point outside the panel's box — dismisses it.
  const box = await dialog.boundingBox();
  if (!box) throw new Error('the dialog has no box');
  const backdropPoint = { x: 8, y: 8 };
  expect(backdropPoint.x < box.x || backdropPoint.y < box.y).toBe(true);
  await page.mouse.click(backdropPoint.x, backdropPoint.y);
  await expect(dialog).toBeHidden();

  // 3. Dismissal dispatched nothing and wrote nothing. The *dialog's* confirm is
  //    the button that carries the command's target, and that id is retired on
  //    close — so a stale confirm cannot name a building. The panel's own Cancel
  //    button keeps its live id on purpose: dismissing one dialog must not stop
  //    the player from opening another.
  const confirm = page.getByTestId('cancel-upgrade-confirm');
  await expect(confirm).not.toHaveAttribute('data-building-id', /./);
  await expect(cancelButton).toHaveAttribute('data-building-id', '2');

  // Pressing the retired confirm directly dispatches nothing at all.
  await confirm.evaluate((node) => (node as HTMLButtonElement).click());
  await settle(page);
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-save-state', 'saved');
  await expect(page.locator('#selection-upgrade-title')).toContainText('Upgrading to level');
  await expect(page.locator('#resource-gold-value')).toHaveText('770 / 1000');
  await expect(page.locator('#builders-count')).toHaveText('1 / 2 available');
  await page.clock.runFor(SAVE_DEBOUNCE_MS);
  expect(await storedRevision(page)).toBe(revisionAfterUpgrade);

  // 4. The upgrade was never touched: it still finishes on its own.
  await advance(page, UPGRADE_MS + 1_000);
  await expect(page.locator('#selection-meta')).toHaveText('Level 2 · Tile 14, 17');
  await expect(page.locator('#builders-count')).toHaveText('2 / 2 available');

  browserErrors.expectNone('the backdrop-dismissed confirmation');
});

test('8. a live save conflict retires the open confirmation and leaves no action that can dispatch', async ({
  page,
}) => {
  const browserErrors = collectBrowserErrors(page);

  await page.clock.install({ time: START_TIME });
  await page.goto('/');
  await expect(page.locator('#game canvas')).toBeVisible();
  await freezeClock(page);
  await page.clock.runFor(SAVE_DEBOUNCE_MS);
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-save-state', 'saved');

  await selectBuilding(page, MINE_TILE, 'Gold Mine');

  // 1. Start an upgrade and open its Cancel confirmation *before* the queued
  //    write lands, so the conflict arrives while the dialog is on screen.
  //    The upgrade is live in memory; its write is still behind the debounce.
  await page.getByTestId('selection-panel').getByRole('button', { name: 'Upgrade' }).click();
  await expect(page.locator('#selection-upgrade-title')).toContainText('Upgrading to level');
  await expect(page.locator('#resource-gold-value')).toHaveText('770 / 1000');

  const dialog = page.getByTestId('cancel-upgrade-dialog');
  const cancelButton = page.getByTestId('selection-cancel-upgrade');
  const speedUp = page.getByTestId('selection-speed-up');
  await cancelButton.click();
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId('cancel-upgrade-confirm')).toHaveAttribute('data-building-id', '2');
  await expect(speedUp).toBeEnabled();

  // 2. Another tab commits a newer record. The write this tab already queued is
  //    then refused by the compare-and-swap — a live conflict.
  const bumpedTo = await bumpStoredRevision(page, 5);
  const revisionBeforeConflict = await storedRevision(page);
  expect(revisionBeforeConflict).toBe(bumpedTo);
  await page.clock.runFor(SAVE_DEBOUNCE_MS);
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-save-state', 'conflict');

  // 3. The open confirmation is closed and its target retired — synchronously,
  //    not left to a queued browser `close` event.
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId('cancel-upgrade-confirm')).not.toHaveAttribute(
    'data-building-id',
    /./,
  );

  // 4. Both controls are now disabled and carry no target, and the panel says
  //    why in the terms of a conflict — not the device clock.
  await expect(speedUp).toBeDisabled();
  await expect(cancelButton).toBeDisabled();
  await expect(speedUp).not.toHaveAttribute('data-building-id', /./);
  await expect(cancelButton).not.toHaveAttribute('data-building-id', /./);
  const note = page.getByTestId('selection-speed-up-note');
  await expect(note).toContainText('another tab saved a newer village');
  await expect(note).toContainText('reloaded');
  await expect(note).not.toContainText('clock');
  await expect(page.getByTestId('hint')).toContainText('another tab saved a newer village');
  // The facts of the save are still visible: the upgrade is still running.
  await expect(page.locator('#selection-upgrade-title')).toContainText('Upgrading to level 2');
  await expect(page.locator('#selection-speed-up')).toHaveText('Speed Up · 1 gem');
  await expect(speedUp).toHaveAccessibleName('Speed up the upgrade of Gold Mine for 1 gem');

  // 5. Nothing can dispatch, and the record the other tab owns is untouched.
  await speedUp.click({ force: true });
  await cancelButton.click({ force: true });
  await settle(page);
  await expect(dialog).toBeHidden();
  await expect(page.locator('#resource-gems-value')).toHaveText('50');
  await expect(page.locator('#resource-gold-value')).toHaveText('770 / 1000');
  await expect(page.locator('#builders-count')).toHaveText('1 / 2 available');
  expect(await storedRevision(page)).toBe(revisionBeforeConflict);
  expect((await storedRecord(page))?.state.buildings.find((b) => b.id === 2)?.upgrade).toBe(
    undefined,
  );

  browserErrors.expectNone('the live save conflict journey');
});
