import { expect, test } from '@playwright/test';
import { stateFor } from './seed';

/** Issue #2277: turning either of the two on or off emptied every text on the page that was not saved yet. */
test.describe('public recap sharing and public invites keep unsaved settings text', () => {
  test.use({ storageState: stateFor('dm'), viewport: { width: 1440, height: 900 } });

  let campaignId: number;

  test.beforeEach(async ({ page }) => {
    const created = await page.request.post('/api/v1/campaigns', { data: { name: 'E2E 2277 unsaved settings' } });
    expect(created.ok()).toBe(true);
    campaignId = ((await created.json()) as { id: number }).id;
  });

  test.afterEach(async ({ page }) => {
    expect((await page.request.delete(`/api/v1/campaigns/${campaignId}`)).ok()).toBe(true);
  });

  const cards = [
    {
      name: 'public recap sharing',
      testId: 'public-recap-sharing-settings',
      field: 'publicRecapSharingEnabled',
      offButton: 'Disable and revoke all',
      offTag: 'disabled',
      offMessage: 'Public recap sharing disabled. 0 links were revoked.',
      onButton: 'Enable public sharing',
      onMessage: 'Public recap sharing enabled. Old links remain revoked.',
    },
    {
      name: 'public invites',
      testId: 'public-invites-settings',
      field: 'publicInvitesEnabled',
      offButton: 'Suspend invites',
      offTag: 'suspended',
      offMessage: 'Public invites suspended. Outstanding links stop working until you re-enable them.',
      onButton: 'Re-enable invites',
      onMessage: 'Public invites re-enabled. Existing unrevoked links work again.',
    },
  ] as const;

  for (const policy of cards) {
    test(`turning ${policy.name} off and on`, async ({ page }) => {
      const saved = async () => (await (await page.request.get(`/api/v1/campaigns/${campaignId}`)).json()) as Record<string, unknown>;

      await page.goto(`/c/${campaignId}/settings#ai-dm-instructions`);
      const instructions = page.locator('#ai-dm-instructions-input');
      await instructions.fill('Unsaved AI instructions');
      await page.getByRole('navigation', { name: 'Settings sections' }).getByRole('link', { name: 'Campaign', exact: true }).click();
      const description = page.locator('#settings-desc');
      await description.fill('Unsaved description');

      // Recap sharing is under Advanced; public invites are always in view.
      if (policy.name === 'public recap sharing') await page.locator('#campaign .settings-fold > summary').click();
      const card = page.getByTestId(policy.testId);
      const expectDraftsKept = async () => {
        await expect(description).toHaveValue('Unsaved description');
        await expect(instructions).toHaveValue('Unsaved AI instructions');
      };

      await card.getByRole('button', { name: policy.offButton }).click();
      // The campaign list is read again too: the Members and Sessions pages take the policy from it.
      const listRefreshed = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/v1/campaigns');
      await page.getByRole('dialog').getByRole('button', { name: policy.offButton }).click();
      await expect(card.getByText(policy.offTag, { exact: true })).toBeVisible();
      await listRefreshed;
      await expectDraftsKept();
      await expect(card.getByRole('status')).toHaveText(policy.offMessage);
      await expect(card.getByRole('button', { name: policy.onButton })).toBeFocused();
      expect((await saved())[policy.field]).toBe(false);

      // Saving the kept text does not turn the policy back on, here or on the server.
      await page.locator('#campaign-general').getByRole('button', { name: 'Save changes' }).click();
      await expect.poll(async () => (await saved()).description).toBe('Unsaved description');
      expect((await saved())[policy.field]).toBe(false);
      await expect(card.getByText(policy.offTag, { exact: true })).toBeVisible();

      await card.getByRole('button', { name: policy.onButton }).press('Enter');
      await expect(card.getByText('enabled', { exact: true })).toBeVisible();
      await expect(card.getByRole('button', { name: policy.offButton })).toBeFocused();
      await expectDraftsKept();
      await expect(card.getByRole('status')).toHaveText(policy.onMessage);
      expect((await saved())[policy.field]).toBe(true);
    });
  }

  test('archiving the campaign clears the message that invites work again', async ({ page }) => {
    await page.goto(`/c/${campaignId}/settings`);
    const card = page.getByTestId('public-invites-settings');
    await card.getByRole('button', { name: 'Suspend invites' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Suspend invites' }).click();
    await card.getByRole('button', { name: 'Re-enable invites' }).click();
    await expect(card.getByRole('status')).toHaveText('Public invites re-enabled. Existing unrevoked links work again.');

    const sections = page.getByRole('navigation', { name: 'Settings sections' });
    await sections.getByRole('link', { name: 'Lifecycle', exact: true }).click();
    await page.locator('#status').getByRole('combobox').selectOption('paused');
    await page.locator('#status').getByRole('button', { name: 'Apply Paused' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Archive as Paused' }).click();
    await expect.poll(async () => ((await (await page.request.get(`/api/v1/campaigns/${campaignId}`)).json()) as { status: string }).status).toBe('paused');
    await sections.getByRole('link', { name: 'Campaign', exact: true }).click();
    await expect(card.getByText('suspended', { exact: true })).toBeVisible();
    await expect(card.getByRole('status')).toHaveCount(0);
  });
});
