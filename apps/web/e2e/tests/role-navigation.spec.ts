import { test, expect, type Page } from '@playwright/test';
import { seed, stateFor } from './seed';

/**
 * Role-appropriate navigation + login-per-role smoke (issue #81).
 *
 * Each captured storageState is a real cookie session, so a bare `goto` lands
 * already authenticated — that alone smoke-tests login for every role. Then we
 * assert the sidebar reflects the campaign role: the DM gets Review and Settings
 * (Members/Trash/…); a player/viewer do not, and their role badge reads correctly.
 * Server-admin gating is checked on /admin directly.
 *
 * The sidebar lists the pages of the open place only (issue #2300), so "no Members
 * link" is checked with every place open in turn.
 */

async function openCampaign(page: Page) {
  const { campaignId } = seed();
  await page.goto(`/c/${campaignId}`);
  // The role badge in the sidebar footer proves we're authed + inside the campaign.
  await expect(page.getByText('Cinderhaven', { exact: false }).first()).toBeVisible();
}

/** A place's link. Its name ends in a number while something waits there ("Review 3"). */
const place = (page: Page, name: string) =>
  page.getByRole('navigation', { name: 'Campaign menu' }).getByRole('link', { name: new RegExp(`^${name}( \\d+)?$`) });

/** Neither place nor page of the DM's tools is offered, whichever place is open. */
async function expectNoDmTools(page: Page) {
  const { campaignId } = seed();
  for (const name of ['Home', 'Play', 'Party', 'World', 'Journal']) {
    await place(page, name).click();
    await expect(place(page, name)).toHaveAttribute('aria-current', 'true');
    await expect(place(page, 'Review')).toHaveCount(0);
    await expect(place(page, 'Settings')).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Members' })).toHaveCount(0);
    await expect(page.locator(`a[href="/c/${campaignId}/trash"]`)).toHaveCount(0);
  }
}

test.describe('DM navigation', () => {
  test.use({ storageState: stateFor('dm') });

  test('DM sees Settings with Members, and the role badge', async ({ page }) => {
    await openCampaign(page);
    await place(page, 'Settings').click();
    await expect(page.getByRole('link', { name: 'Members' })).toBeVisible();
    await expect(page.getByText('DM', { exact: true }).first()).toBeVisible();
  });

  // Issue #638 — campaign Trash is a DM-only recovery surface; it must appear in
  // the Settings place (sidebar + mobile More sheet share the same builder) so
  // soft-deletes stay findable after the undo snackbar expires. Match by href so
  // a non-empty count badge in the accessible name ("Trash 2") cannot break the assertion.
  test('DM sees the Trash nav link', async ({ page }) => {
    const { campaignId } = seed();
    await openCampaign(page);
    await place(page, 'Settings').click();
    const trash = page.locator(`a[href="/c/${campaignId}/trash"]`);
    await expect(trash).toBeVisible();
    await expect(trash).toContainText('Trash');
  });
});

test.describe('player navigation', () => {
  test.use({ storageState: stateFor('player') });

  test('player has no DM tools, sees your data, and reads as Player', async ({ page }) => {
    await openCampaign(page);
    await expectNoDmTools(page);
    // expectNoDmTools leaves the last place, Journal, open.
    await expect(page.getByRole('link', { name: /My proposals/i })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Your data', exact: true })).toBeVisible();
    await expect(page.getByText('Player', { exact: true }).first()).toBeVisible();
  });
});

test.describe('viewer navigation', () => {
  test.use({ storageState: stateFor('viewer') });

  test('viewer has no DM tools, sees your data, and reads as Viewer', async ({ page }) => {
    await openCampaign(page);
    await expectNoDmTools(page);
    // expectNoDmTools leaves the last place, Journal, open.
    await expect(page.getByRole('link', { name: /My proposals/i })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Your data', exact: true })).toBeVisible();
    await expect(page.getByText('Viewer', { exact: true }).first()).toBeVisible();
  });
});

test.describe('server-admin console gating', () => {
  test('admin reaches the server admin console', async ({ browser }) => {
    const ctx = await browser.newContext({ storageState: stateFor('admin') });
    const page = await ctx.newPage();
    await page.goto('/admin');
    await expect(page.getByRole('heading', { name: /Server admin/ })).toBeVisible();
    await ctx.close();
  });

  test('a non-admin is refused the server admin console', async ({ browser }) => {
    const ctx = await browser.newContext({ storageState: stateFor('player') });
    const page = await ctx.newPage();
    await page.goto('/admin');
    await expect(page.getByText('Server admins only')).toBeVisible();
    await ctx.close();
  });
});
