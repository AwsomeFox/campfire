import { expect, test, type Locator } from '@playwright/test';
import { seed, stateFor } from './seed';

/** An empty field follows what is typed into it, so in Arabic it started on the left (#2531). */

test.use({ storageState: stateFor('dm') });

test.beforeEach(({ page }) => page.addInitScript(() => {
  localStorage.setItem('cf.lang', JSON.stringify({ version: 1, mode: 'language', locale: 'ar' }));
}));

async function startsOnTheRight(field: Locator) {
  await field.fill('');
  await expect(field).toHaveCSS('direction', 'rtl');
  await field.fill('Dragon');
  await expect(field).toHaveCSS('direction', 'ltr');
  await field.fill('تنين');
  await expect(field).toHaveCSS('direction', 'rtl');
}

test('the hint of an empty field starts on the right, and typed text finds its own side', async ({ page }) => {
  await page.goto(`/c/${seed().campaignId}/quests/new`);
  for (const label of [/^العنوان/, /^النص/]) await startsOnTheRight(page.getByRole('textbox', { name: label }));
});

test('an empty field without a hint starts on the right too', async ({ page }) => {
  await page.goto(`/c/${seed().campaignId}/npcs/${seed().npcId}`);
  await page.getByRole('button', { name: '✎ تعديل' }).click();
  for (const label of [/^الدور/, /^سر سيد اللعبة/]) await startsOnTheRight(page.getByRole('textbox', { name: label }));
});
