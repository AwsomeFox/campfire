import { test, expect } from '@playwright/test';
import { seed, stateFor } from './seed';

test.use({ storageState: stateFor('dm') });

/** Each NPC and faction gets a page of its own, so the browser can only return to a place that the placeholder keeps. */
for (const kind of ['npcs', 'factions']) {
  test(`Back from one of the ${kind} to another returns to the reading place`, async ({ page }) => {
    const { campaignId } = seed();
    const list = `/api/v1/campaigns/${campaignId}/${kind}`;
    const add = async (name: string, body: string) => {
      const created = await page.request.post(list, { data: { name, body } });
      expect(created.status()).toBe(201);
      return ((await created.json()) as { id: number }).id;
    };
    const story = Array.from({ length: 40 }, (_, i) => `Paragraph ${i} of a long story.`).join('\n\n');
    const second = await add(`Back second ${kind}`, story);
    const first = await add(`Back first ${kind}`, `${story}\n\nAsk Back second ${kind} about it.\n\n${story}`);
    try {
      // Slow enough that the placeholder is on the page for a while.
      await page.route(`**/api/v1/${kind}/*`, async (route) => {
        await new Promise((resolve) => { setTimeout(resolve, 300); });
        await route.continue();
      });
      await page.goto(`/c/${campaignId}/${kind}/${first}`);
      const link = page.getByRole('link', { name: `Back second ${kind}` });
      await link.scrollIntoViewIfNeeded();
      const place = await page.evaluate(() => window.scrollY);
      expect(place).toBeGreaterThan(300);
      await link.click();
      await expect(page.getByRole('heading', { level: 1, name: `Back second ${kind}` })).toBeVisible();
      await page.goBack();
      await expect(page.getByRole('heading', { level: 1, name: `Back first ${kind}` })).toBeFocused();
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(place);
    } finally {
      for (const id of [first, second]) await page.request.delete(`/api/v1/${kind}/${id}`);
    }
  });
}
