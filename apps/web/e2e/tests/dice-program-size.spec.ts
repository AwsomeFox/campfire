/**
 * The program that draws the dice is large, so it only comes to people who roll (#1352). Replaced a
 * check of the source text (#2327).
 */
import { expect, test } from '@playwright/test';
import { seed, stateFor } from './seed';

test.use({ storageState: stateFor('player') });

test('the 3D dice are loaded with the first roll, not with the page', async ({ page }) => {
  const programs: string[] = [];
  page.on('request', (request) => { if (request.resourceType() === 'script') programs.push(new URL(request.url()).pathname); });
  await page.goto(`/c/${seed().campaignId}`);
  const tray = page.getByRole('button', { name: 'Add a d20' }).filter({ visible: true }).first();
  await expect(tray).toBeVisible();
  expect(programs.length).toBeGreaterThan(0);
  const dice = () => programs.filter((path) => /dice3d|three/.test(path));
  expect(dice()).toEqual([]);

  await tray.click();
  await page.getByRole('button', { name: /^Roll( 1d20)?$/ }).filter({ visible: true }).first().click();
  await expect.poll(dice).toHaveLength(2);
});
