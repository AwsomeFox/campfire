/** Campfire in a browser that does not let a page use localStorage and sessionStorage (issue #2405). */
import { expect, test } from '@playwright/test';
import { seed, stateFor } from './seed';

// The two ways in which browsers refuse.
for (const refusal of ['throws', 'is null'] as const) {
  test.describe(`with storage that ${refusal}`, () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript((throws) => {
        for (const name of ['localStorage', 'sessionStorage']) {
          Object.defineProperty(window, name, {
            configurable: true,
            get() {
              if (throws) throw new DOMException('Access is denied for this document.', 'SecurityError');
              return null;
            },
          });
        }
      }, refusal === 'throws');
    });

    test('a visitor can reach the sign-in page', async ({ page }) => {
      await page.goto('/login');
      await expect(page.locator('input[type="password"]')).toBeVisible();
    });

    test.describe('a DM', () => {
      test.use({ storageState: stateFor('dm') });

      test('can open the pages of a campaign and start a new one', async ({ page }) => {
        const failed: string[] = [];
        page.on('pageerror', (error) => failed.push(`${page.url()}: ${error.message}`));

        const { campaignId, encounterId } = seed();
        for (const path of ['', '/quests', '/party', '/inventory', '/notes', '/inbox', '/compendium', '/settings', `/encounters/${encounterId}`]) {
          await page.goto(`/c/${campaignId}${path}`);
          await expect(page.locator('main').getByRole('heading').first(), path).toBeVisible();
        }
        await page.goto(`/c/${campaignId}/screen`);
        await expect(page.getByTestId('cf-stage')).toBeVisible();

        await page.goto('/');
        await page.getByRole('button', { name: 'New campaign' }).click();
        await page.getByLabel('Name').fill('Without storage');
        await page.getByRole('button', { name: /next|continue/i }).click();
        await expect(page.getByRole('radiogroup')).toBeVisible();
        expect(failed).toEqual([]);
      });
    });
  });
}
