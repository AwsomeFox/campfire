import { expect, test, type Page } from '@playwright/test';
import { seed, stateFor } from './seed';

/** In Arabic the headings of these tables stood over the neighbouring column (#2500). */

test.beforeEach(({ page }) => page.addInitScript(() => {
  localStorage.setItem('cf.lang', JSON.stringify({ version: 1, mode: 'language', locale: 'ar' }));
}));

/** How far each of the first two headings starts from the first entry under it, from the right. */
const offsets = (page: Page) => page.locator('main table').first().evaluate((table) => {
  const start = (cell: Element) => {
    const range = document.createRange();
    range.selectNodeContents(cell);
    return range.getBoundingClientRect().right;
  };
  const headings = Array.from(table.querySelectorAll('th'));
  const cells = Array.from(table.querySelectorAll('tbody tr:first-child td'));
  return [0, 1].map((column) => Math.abs(start(headings[column]) - start(cells[column])));
});

test.describe('as a player', () => {
  test.use({ storageState: stateFor('player') });
  test('the list of members', async ({ page }) => {
    await page.goto(`/c/${seed().campaignId}/members`);
    await expect(page.getByRole('columnheader')).toHaveCount(2);
    for (const offset of await offsets(page)) expect(offset).toBeLessThan(2);
  });
});

test.describe('as the DM', () => {
  test.use({ storageState: stateFor('dm') });
  test('who gets experience points', async ({ page }) => {
    await page.goto(`/c/${seed().campaignId}/party`);
    await page.getByRole('button', { name: '✦ منح نقاط خبرة' }).click();
    await expect(page.getByRole('columnheader')).toHaveCount(4);
    for (const offset of await offsets(page)) expect(offset).toBeLessThan(2);
  });
});
