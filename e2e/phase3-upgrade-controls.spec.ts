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
async function storedRecord(
  page: Page,
): Promise<{ revision?: number; state: { resources: { gems: number } } } | undefined> {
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
  await expect(speedUp).toHaveAccessibleName('Speed up the upgrade of Essence Well for 1 gems');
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

test('5. a read-only session offers neither control and writes nothing', async ({ page }) => {
  const browserErrors = collectBrowserErrors(page);

  await page.clock.install({ time: START_TIME });
  await page.goto('/');
  await expect(page.locator('#game canvas')).toBeVisible();
  await freezeClock(page);

  // Make the save's watermark an hour ahead of the device clock: a real record
  // this session must not mutate (the same `clock_behind` path a slow device
  // takes, and the same one the obstacle-removal suite uses).
  await page.clock.runFor(SAVE_DEBOUNCE_MS);
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-save-state', 'saved');
  const revisionBefore = await storedRevision(page);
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
          const record = get.result as { state: { lastSyncAt: number } };
          record.state.lastSyncAt = Date.now() + 3_600_000;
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

  // Viewing is allowed: the building can be selected and inspected.
  await selectBuilding(page, WELL_TILE, 'Essence Well');
  await expect(page.locator('#selection-upgrade-title')).toHaveText('Next: level 2');

  // Starting an upgrade is refused at the command pipeline, and says why.
  await page.getByTestId('selection-panel').getByRole('button', { name: 'Upgrade' }).click();
  await expect(page.getByTestId('hint')).toHaveText(
    "Read-only: correct this device's clock, then reload, to keep playing.",
  );
  await expect(page.getByTestId('selection-speed-up')).toBeHidden();
  await expect(page.getByTestId('selection-cancel-upgrade')).toBeHidden();
  await expect(page.locator('#resource-essence-value')).toHaveText('1000 / 1000');
  await expect(page.locator('#builders-count')).toHaveText('2 / 2 available');

  // Nothing was written, and a reload shows the untouched village.
  expect(await storedRevision(page)).toBe(revisionBefore);
  await page.reload();
  await expect(page.locator('#game canvas')).toBeVisible();
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-save-state', 'clock_behind');
  await expect(page.locator('#resource-essence-value')).toHaveText('1000 / 1000');

  browserErrors.expectNone('the read-only upgrade attempt');
});

test('6. dismissing the confirmation leaves the upgrade running and writes nothing', async ({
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

  // 2. Escape is the same safe exit.
  await page.getByTestId('selection-cancel-upgrade').click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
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
