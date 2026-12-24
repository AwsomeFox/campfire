import { test, expect } from '@playwright/test';
import { stateFor } from './seed';

async function openRuleSystemStep(page: import('@playwright/test').Page) {
  // The shared E2E server deliberately carries a synthetic statblock pack for
  // compendium/encounter coverage. This spec owns the empty-list boundary, so
  // isolate only the pack-list read instead of uninstalling shared fixtures and
  // making later tests order-dependent.
  await page.route('**/api/v1/rules/packs', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
  });
  await page.goto('/?newCampaign=1');
  await expect(page.getByRole('heading', { level: 1, name: 'New campaign' })).toBeVisible();
  await page.getByLabel('Name').fill('Rules navigation test');
  await page.getByRole('button', { name: /Next: rule system/ }).click();
  await expect(page.getByRole('radio', { name: /None \/ homebrew/ })).toBeVisible();
}

test.describe('empty rule-system navigation', () => {
  test('server admins get the exact rules route and an accessible return to campaign setup', async ({ browser }) => {
    const context = await browser.newContext({ storageState: stateFor('admin') });
    const page = await context.newPage();
    await openRuleSystemStep(page);

    const rulesLink = page.getByRole('link', { name: 'Have a rules file? Add it here' });
    await expect(rulesLink).toHaveAttribute('href', '/admin/rules?returnTo=%2F%3FnewCampaign%3D1');
    await rulesLink.click();

    await expect(page).toHaveURL(/\/admin\/rules\?returnTo=/);
    await expect(page.getByRole('heading', { name: 'Rule packs' })).toBeVisible();
    await page.reload();
    const returnLink = page.getByRole('link', { name: 'Back to campaign setup' });
    await expect(returnLink).toBeVisible();
    await returnLink.click();
    await expect(page).toHaveURL(/\?newCampaign=1$/);
    await expect(page.getByRole('heading', { level: 1, name: 'New campaign' })).toBeVisible();

    // What was typed before the detour is still there (issue #2322).
    await expect(page.getByLabel('Name')).toHaveValue('Rules navigation test');
    await page.getByRole('button', { name: /Next: rule system/ }).click();
    await page.getByRole('button', { name: 'Create without the rules' }).click();
    await expect(page).toHaveURL(/\/c\/\d+$/);
    expect(new URL(page.url()).search).toBe('');

    await context.close();
  });

  test('non-admin DMs get ask-an-admin guidance without an admin-console link', async ({ browser }) => {
    const context = await browser.newContext({ storageState: stateFor('dm') });
    const page = await context.newPage();
    await openRuleSystemStep(page);

    await expect(page.getByText('Only a server admin can install rules', { exact: false })).toBeVisible();
    await expect(page.locator('a[href^="/admin/rules"]')).toHaveCount(0);

    await context.close();
  });

  test('non-admin deep links stay gated and unsafe return paths are ignored', async ({ browser }) => {
    const dmContext = await browser.newContext({ storageState: stateFor('dm') });
    const dmPage = await dmContext.newPage();
    await dmPage.goto('/admin/rules?returnTo=%2F%2Fevil.example');
    await expect(dmPage.getByText('Server admins only')).toBeVisible();
    await expect(dmPage.getByRole('heading', { name: 'Rule packs' })).toHaveCount(0);
    await expect(dmPage.getByRole('link', { name: /Back to campaign/ })).toHaveCount(0);
    await dmContext.close();

    const adminContext = await browser.newContext({ storageState: stateFor('admin') });
    const adminPage = await adminContext.newPage();
    await adminPage.goto('/admin/rules?returnTo=%2F%2Fevil.example');
    await expect(adminPage.getByRole('heading', { name: 'Rule packs' })).toBeVisible();
    await expect(adminPage.getByRole('link', { name: /Back to campaign/ })).toHaveCount(0);
    await adminContext.close();
  });
});
