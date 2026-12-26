import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { stateFor } from './seed';

/**
 * Issue #2425 — the rare campaign settings are under "Advanced". The fold is closed at first, a link,
 * a failure or a waiting request opens it, and closed it still says what is not the usual.
 */
test.use({ storageState: stateFor('dm'), viewport: { width: 1440, height: 900 } });

let campaignId: number;
let api: string;

test.beforeEach(async ({ page }) => {
  const created = await page.request.post('/api/v1/campaigns', { data: { name: 'E2E 2425 advanced' } });
  expect(created.ok()).toBe(true);
  campaignId = ((await created.json()) as { id: number }).id;
  api = `/api/v1/campaigns/${campaignId}`;
});

test.afterEach(async ({ page }) => {
  expect((await page.request.delete(api)).ok()).toBe(true);
});

const fold = (page: Page, section = 'campaign') => page.locator(`#${section} .settings-fold`);

test('Advanced is closed at first, and what matters for safety is outside it', async ({ page }) => {
  await page.goto(`/c/${campaignId}/settings`);
  await expect(fold(page).locator('summary')).toContainText('Public recap links are allowed');
  await expect(fold(page)).not.toHaveAttribute('open', '');
  await expect(page.getByTestId('public-invites-settings')).toBeVisible();
  await expect(page.getByTestId('public-recap-sharing-settings')).toBeHidden();
  await page.goto(`/c/${campaignId}/settings#data`);
  await expect(page.locator('#export')).toBeVisible();
  await expect(page.locator('#duplicate')).toBeHidden();
  // Who runs the game, the connection and the limit are not in any fold.
  for (const id of ['ai-dm-mode', 'ai-dm-connection', 'ai-dm-budget']) {
    await expect(page.locator(`#ai details #${id}`)).toHaveCount(0);
    await expect(page.locator(`#ai #${id}`)).toHaveCount(1);
  }
});

test('a link to a folded setting opens the fold and goes there', async ({ page }) => {
  for (const id of ['public-recap-sharing', 'catalog-privacy', 'export-requests', 'cast-sessions', 'duplicate']) {
    await page.goto('about:blank');
    await page.goto(`/c/${campaignId}/settings#${id}`);
    await expect(page.locator(`#${id}`)).toBeFocused();
    await expect(page.locator(`#${id}`)).toBeInViewport();
  }
});

test('the closed fold says what is not the usual', async ({ page }) => {
  expect((await page.request.put(`${api}/catalog/privacy`, { data: { catalogPrivacy: 'redacted' } })).ok()).toBe(true);
  const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
  expect((await page.request.post(`${api}/cast-sessions`, { data: { label: 'TV', expiresAt } })).ok()).toBe(true);
  await page.goto(`/c/${campaignId}/settings`);
  const summary = fold(page).locator('summary');
  await expect(summary).toContainText("The campaign's name is hidden from server admins");
  await expect(summary).toContainText('Open links for a shared screen: 1');
  await expect(fold(page)).not.toHaveAttribute('open', '');

  // It follows a change made inside, also after closing.
  await summary.click();
  await page.getByTestId('public-recap-sharing-settings').getByRole('button', { name: 'Disable and revoke all' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Disable and revoke all' }).click();
  await page.getByTestId('catalog-privacy-settings').getByRole('button', { name: 'Follow the server default' }).click();
  await expect(summary).toContainText('Public recap links are switched off');
  await expect(summary).not.toContainText('hidden from server admins');
  await summary.click();
  await expect(page.getByTestId('public-recap-sharing-settings')).toBeHidden();
  await expect(summary).toContainText('Public recap links are switched off');
});

test('an export request that waits for the DM opens the fold', async ({ browser, page }) => {
  const adminContext = await browser.newContext({ storageState: stateFor('admin') });
  try {
    const asked = await adminContext.request.post('/api/v1/admin/campaigns/bulk', {
      data: {
        operation: 'request_export',
        campaignIds: [campaignId],
        dryRun: false,
        exportProfile: 'backup',
        reason: 'A copy before the server moves',
      },
    });
    expect(asked.ok()).toBe(true);
  } finally {
    await adminContext.close();
  }
  await page.goto(`/c/${campaignId}/settings`);
  await expect(fold(page).locator('summary')).toContainText('Export requests that wait for you: 1');
  await expect(page.locator('#export-requests')).toContainText('A copy before the server moves');
  await expect(page.locator('#export-requests')).toBeVisible();
});

test('something that fails inside opens the fold', async ({ page }) => {
  await page.route(`**${api}/catalog/privacy`, (route) => route.fulfill({ status: 500, json: { message: 'It broke' } }));
  await page.goto(`/c/${campaignId}/settings`);
  await expect(page.getByTestId('catalog-privacy-settings')).toContainText('It broke');
  await expect(page.getByTestId('catalog-privacy-settings')).toBeVisible();
});

test('the folds under AI say what is set, on a small phone in Arabic', async ({ page }) => {
  expect((await page.request.put(`${api}/ai-dm`, { data: { instructions: 'The baker is a spy' } })).ok()).toBe(true);
  expect((await page.request.patch(api, { data: { narrationLanguage: 'fr' } })).ok()).toBe(true);
  await page.goto(`/c/${campaignId}/settings#ai`);
  const notes = page.locator('#ai .settings-fold > summary');
  await expect(notes.filter({ hasText: 'Instructions are set' })).toHaveCount(1);
  await expect(notes.filter({ hasText: 'Language: French' })).toHaveCount(1);
  await expect(notes.filter({ hasText: 'This campaign has its own provider' })).toHaveCount(0);
  await expect(page.locator('#ai .settings-fold[open]')).toHaveCount(0);

  await page.setViewportSize({ width: 320, height: 640 });
  await page.evaluate(() => localStorage.setItem('cf.lang', JSON.stringify({ version: 1, mode: 'language', locale: 'ar' })));
  await page.reload();
  await expect(notes.filter({ hasText: 'اللغة: الفرنسية' })).toHaveCount(1);
  for (const section of ['ai', 'campaign']) {
    await page.goto(`/c/${campaignId}/settings#${section}`);
    await expect(page.locator(`#${section} .settings-fold`).first()).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    const scan = await new AxeBuilder({ page }).include(`#${section}`).analyze();
    expect(scan.violations, section).toEqual([]);
  }
});
