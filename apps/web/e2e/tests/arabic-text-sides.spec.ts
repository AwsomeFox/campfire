import { expect, test, type Locator } from '@playwright/test';
import { seed, stateFor } from './seed';

/** In Arabic a line starts at the right edge. Things made for English stood in its way there (#2500). */

/** Left and right edge of what is written in an element, not of its box. */
const written = (target: Locator) => target.evaluate((el) => {
  const range = document.createRange();
  range.selectNodeContents(el);
  const { left, right } = range.getBoundingClientRect();
  return { left, right };
});

test.beforeEach(({ page }) => page.addInitScript(() => {
  localStorage.setItem('cf.lang', JSON.stringify({ version: 1, mode: 'language', locale: 'ar' }));
}));

test('the button that shows a password stands clear of where typing starts', async ({ page }) => {
  await page.goto('/login');
  const field = page.locator('#password');
  await field.fill('123456789012');
  const button = (await page.locator('#password-reveal').boundingBox())!;
  const box = (await field.boundingBox())!;
  expect(button.x - box.x).toBeLessThan(2);
  const gap = await field.evaluate((el) => parseFloat(getComputedStyle(el).paddingLeft));
  expect(gap).toBeGreaterThanOrEqual(button.width);
});

test('the heading on an invite starts where its list starts', async ({ page, playwright, baseURL }) => {
  const dm = await playwright.request.newContext({ baseURL, storageState: stateFor('dm') });
  const invite = await (await dm.post(`/api/v1/campaigns/${seed().campaignId}/invites`, { data: { role: 'player' } })).json();
  await page.setViewportSize({ width: 375, height: 800 });
  await page.goto(`/join/${invite.code}`);
  const heading = await written(page.getByText('على هذه الطاولة ستتمكن من:'));
  const list = await written(page.locator('main ul, ul').first());
  expect(Math.abs(heading.right - list.right)).toBeLessThan(2);
  await dm.delete(`/api/v1/campaigns/${seed().campaignId}/invites/${invite.id}`);
  await dm.dispose();
});

test.describe('signed in', () => {
  test.use({ storageState: stateFor('dm') });
  test('the name on a campaign card stands over its role', async ({ page }) => {
    await page.goto('/');
    const card = page.locator('main .cf-card, main .card').filter({ has: page.locator('.card-title') }).first();
    const name = await written(card.locator('.card-title'));
    const chip = (await card.locator('.cf-chip').first().boundingBox())!;
    expect(Math.abs(name.right - (chip.x + chip.width))).toBeLessThan(2);
  });
});
