import { expect, test, type Page } from '@playwright/test';
import { collectBrowserErrors } from './support/browserErrors';
import { canvasBox, tileCenterToPage, type Tile } from './support/villageGeometry';

const GOLD_STORE = { x: 24, y: 24 };
const ESSENCE_STORE = { x: 27, y: 24 };
const GOLD_MINE = { x: 14, y: 17 };

async function start(page: Page): Promise<void> {
  await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
  await page.goto('/');
  await expect(page.locator('#builders-count')).toHaveText('2 / 2 available');
  await page.clock.pauseAt(new Date((await page.evaluate(() => Date.now())) + 2_000));
}

async function tapTile(page: Page, tile: Tile): Promise<void> {
  const point = tileCenterToPage(await canvasBox(page), tile);
  await page.mouse.move(point.x, point.y);
  await page.clock.runFor(120);
  await page.mouse.down();
  await page.clock.runFor(120);
  await page.mouse.up();
  await page.clock.runFor(120);
}

async function place(page: Page, tile: Tile, name: string): Promise<void> {
  await page.getByRole('button', { name: 'Build', exact: true }).click();
  await page.getByRole('button', { name: `Choose ${name}` }).click();
  await tapTile(page, tile);
}

async function upgradeMine(page: Page): Promise<void> {
  await tapTile(page, GOLD_MINE);
  await expect(page.locator('#selection-title')).toHaveText('Gold Mine');
  await page.getByRole('button', { name: 'Start upgrade to level 2', exact: true }).click();
}

function builderBar(page: Page, name: string) {
  return page.locator('#builder-countdowns').getByRole('progressbar', { name });
}

function notices(page: Page) {
  return page.getByRole('region', { name: 'Notifications' });
}

async function jumpWallClock(page: Page, ms: number): Promise<void> {
  await page.clock.setSystemTime(new Date((await page.evaluate(() => Date.now())) + ms));
}

test('both construction bars advance, then both notices appear; an upgrade has its own bar and copy', async ({
  page,
}) => {
  const errors = collectBrowserErrors(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await start(page);
  await place(page, GOLD_STORE, 'Gold Store');
  await place(page, ESSENCE_STORE, 'Essence Store');
  await expect(page.locator('#builders-count')).toHaveText('0 / 2 available');
  const goldBar = builderBar(page, 'Gold Store construction progress');
  const essenceBar = builderBar(page, 'Essence Store construction progress');
  await expect(goldBar).toBeVisible();
  await expect(essenceBar).toBeVisible();
  await expect(goldBar).toHaveAttribute('aria-valuemin', '0');
  await expect(goldBar).toHaveAttribute('aria-valuemax', '100');
  await expect(page.locator('#builder-countdowns')).toContainText(
    /Gold Store · Under construction · \d+% · \d+s/,
  );
  const before = Number(await goldBar.getAttribute('aria-valuenow'));
  await tapTile(page, GOLD_STORE);
  const selected = page.locator('#selection-work-progress').getByRole('progressbar');
  await expect(selected).toHaveAccessibleName('Gold Store construction progress');
  await jumpWallClock(page, 11_000);
  await page.clock.runFor(1_100);
  expect(Number(await goldBar.getAttribute('aria-valuenow'))).toBeGreaterThan(before);
  expect(Number(await essenceBar.getAttribute('aria-valuenow'))).toBeGreaterThan(0);
  await expect(selected).toHaveAttribute('aria-valuenow', /^[34]\d$/);
  await expect(page.locator('#selection-upgrade-cost')).toContainText(/Time remaining: \d+s/);
  await expect(notices(page)).toBeEmpty();

  // Move the wall clock past both deadlines without firing frames between them.
  await jumpWallClock(page, 30_000);
  await page.clock.runFor(1_100);
  await expect(page.locator('#builders-count')).toHaveText('2 / 2 available');
  await expect(goldBar).toHaveCount(0);
  await expect(essenceBar).toHaveCount(0);
  await expect(selected).toHaveCount(0);
  await expect(notices(page)).toHaveAttribute('aria-live', 'polite');
  const gold = notices(page).getByText('Construction complete: Gold Store is now level 1.');
  const essence = notices(page).getByText('Construction complete: Essence Store is now level 1.');
  await expect(gold).toBeVisible();
  await expect(essence).toBeVisible();
  const dismissGold = notices(page).getByRole('button', {
    name: /Dismiss notification:.*Gold Store/,
  });
  await expect(dismissGold).not.toBeFocused();
  await dismissGold.click();
  await expect(gold).toHaveCount(0);
  await expect(essence).toBeVisible();

  await upgradeMine(page);
  const upgrade = builderBar(page, 'Gold Mine upgrade progress');
  await expect(upgrade).toBeVisible();
  await expect(selected).toHaveAccessibleName('Gold Mine upgrade progress');
  await page.clock.fastForward(8_000);
  await page.clock.runFor(1_100);
  expect(Number(await upgrade.getAttribute('aria-valuenow'))).toBeGreaterThan(0);
  await expect(essence).toHaveCount(0);
  await jumpWallClock(page, 33_000);
  await page.clock.runFor(1_100);
  await expect(upgrade).toHaveCount(0);
  await expect(selected).toHaveCount(0);
  await expect(page.locator('#builders-count')).toHaveText('2 / 2 available');
  await expect(
    notices(page).getByText('Upgrade complete: Gold Mine is now level 2.'),
  ).toBeVisible();
  errors.expectNone('construction, upgrade and independent notification dismissal');
});

test('an offline completion is announced on restoration but not after the completed save reloads', async ({
  page,
}) => {
  const errors = collectBrowserErrors(page);
  await start(page);
  await place(page, GOLD_STORE, 'Gold Store');
  await expect(builderBar(page, 'Gold Store construction progress')).toBeVisible();
  await page.clock.runFor(1_000);
  const save = page.getByTestId('save-status');
  await expect(save).toHaveAttribute('data-save-state', 'saved');
  await jumpWallClock(page, 31_000);
  await page.reload();
  await expect(page.locator('#builders-count')).toHaveText('2 / 2 available');
  const message = notices(page).getByText('Construction complete: Gold Store is now level 1.');
  await expect(message).toHaveCount(1);
  await expect(message).toBeVisible();
  await page.clock.runFor(1_100);
  await expect(save).toHaveAttribute('data-save-state', 'saved');
  await expect(message).toHaveCount(1);
  await page.reload();
  await expect(page.locator('#builders-count')).toHaveText('2 / 2 available');
  await expect(page.locator('#resource-gold-value')).toContainText('/ 3500');
  await expect(notices(page)).toBeEmpty();
  errors.expectNone('offline completion and subsequent reload');
});

test('a due action reconciles once; an actual Speed Up and Cancel do not add notices', async ({
  page,
}) => {
  const errors = collectBrowserErrors(page);
  await start(page);
  await upgradeMine(page);
  const speedUp = page.getByTestId('selection-speed-up');
  const bar = builderBar(page, 'Gold Mine upgrade progress');
  await expect(bar).toBeVisible();
  await jumpWallClock(page, 33_000); // no HUD tick; the button is still present
  await expect(notices(page)).toBeEmpty();
  await speedUp.click();
  await expect(notices(page).getByText('Upgrade complete: Gold Mine is now level 2.')).toHaveCount(
    1,
  );
  await expect(bar).toHaveCount(0);
  await expect(page.locator('#resource-gems-value')).toHaveText('50');
  await page.clock.runFor(1_100);
  await expect(notices(page).getByRole('button')).toHaveCount(1);

  await place(page, GOLD_STORE, 'Gold Store');
  await tapTile(page, GOLD_STORE);
  await speedUp.click();
  await expect(page.locator('#resource-gems-value')).not.toHaveText('50');
  await expect(notices(page).getByRole('button')).toHaveCount(1);

  await place(page, ESSENCE_STORE, 'Essence Store');
  await tapTile(page, ESSENCE_STORE);
  await expect(builderBar(page, 'Essence Store construction progress')).toBeVisible();
  await page.getByTestId('selection-cancel-upgrade').click();
  await page.getByTestId('cancel-upgrade-confirm').click();
  await expect(builderBar(page, 'Essence Store construction progress')).toHaveCount(0);
  await expect(page.locator('#selection-work-progress')).toBeHidden();
  await expect(page.locator('#builders-count')).toHaveText('2 / 2 available');
  await expect(notices(page).getByRole('button')).toHaveCount(1);
  errors.expectNone('action reconciliation, Speed Up and cancellation');
});
