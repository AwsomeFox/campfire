import { expect, test } from '@playwright/test';
import en from '../../src/i18n/locales/en/members.json';
import { seed, stateFor, restoreSeedEncounter } from './seed';

function politeAnnouncement(page: import('@playwright/test').Page, message: string) {
  return page.locator('[aria-live="polite"]').filter({ hasText: message });
}

test.describe('invite form accessibility (issue #516)', () => {
  test.use({ storageState: stateFor('dm') });

  test.beforeEach(async ({ page }) => {
    await restoreSeedEncounter(page);
  });

  test('labels the role selector and generated links and announces copy without moving focus', async ({ page }) => {
    const { campaignId } = seed();
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto(`/c/${campaignId}/members`);

    const card = page.getByTestId('invite-card');
    await expect(card).toBeVisible();

    const roleSelect = card.getByLabel('Joins as');
    await expect(roleSelect).toHaveAttribute('id', 'invite-join-role');
    await roleSelect.selectOption('viewer');

    const [createResponse] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.url().endsWith(`/api/v1/campaigns/${campaignId}/invites`) &&
          response.request().method() === 'POST',
      ),
      card.getByRole('button', { name: 'Generate invite link' }).click(),
    ]);
    expect(createResponse.status()).toBe(201);
    const created = (await createResponse.json()) as { id: number; role: 'viewer' };

    const linkField = card.getByRole('textbox', { name: `Viewer invite link ${created.id}, read-only` });
    await expect(linkField).toHaveAttribute('id', `invite-link-${created.id}`);
    await expect(linkField).toHaveAttribute('readonly', '');
    await expect(linkField).toHaveAttribute('aria-readonly', 'true');

    const copyButton = card.getByRole('button', {
      name: `Copy Viewer invite link ${created.id}`,
    });
    await copyButton.click();
    await expect(copyButton).toBeFocused();
    await expect(politeAnnouncement(page, en.members.invite.copied)).toBeAttached();
  });

  test('announces a copy failure via the polite live region without moving focus', async ({
    page,
  }) => {
    const { campaignId } = seed();
    // Make navigator.clipboard.writeText reject so `copy()` takes its catch
    // branch. Installed before navigation so it's in place for every script
    // on the page, including the one that reads/uses navigator.clipboard.
    // `navigator.clipboard` itself may not exist yet in this context (no
    // clipboard permissions are granted for this test), so define it first
    // rather than assuming it's already an object.
    await page.addInitScript(() => {
      if (!window.navigator.clipboard) {
        Object.defineProperty(window.navigator, 'clipboard', {
          configurable: true,
          value: {},
        });
      }
      Object.defineProperty(window.navigator.clipboard, 'writeText', {
        configurable: true,
        value: () => Promise.reject(new Error('denied')),
      });
    });
    await page.goto(`/c/${campaignId}/members`);

    const card = page.getByTestId('invite-card');
    await expect(card).toBeVisible();
    await card.getByLabel('Joins as').selectOption('viewer');

    const [createResponse] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.url().endsWith(`/api/v1/campaigns/${campaignId}/invites`) &&
          response.request().method() === 'POST',
      ),
      card.getByRole('button', { name: 'Generate invite link' }).click(),
    ]);
    expect(createResponse.status()).toBe(201);
    const created = (await createResponse.json()) as { id: number; role: 'viewer' };

    const copyButton = card.getByRole('button', {
      name: `Copy Viewer invite link ${created.id}`,
    });
    await copyButton.click();

    // Failure still announces via the polite live region, and focus stays on
    // the Copy button rather than moving anywhere (same contract as success).
    await expect(politeAnnouncement(page, en.members.invite.copyFailed)).toBeAttached();
    await expect(copyButton).toBeFocused();
    // Visible, but not a second (assertive) announcement of the same message —
    // that's already covered by the polite live-region check above.
    await expect(card.getByText(en.members.invite.copyFailed)).toBeVisible();
    await expect(card.getByText(en.members.invite.copyFailed)).not.toHaveAttribute('role', 'alert');
  });
});
