import { expect, test, type Browser, type Page } from '@playwright/test';
import { stateFor } from './seed';

/**
 * Issue #2386 — a name without spaces, or a long path, breaks inside its page. It does not make
 * the page wider than the screen, in either writing direction.
 */

const WORD = 'Donaudampfschifffahrtselektrizitaetenhauptbetriebswerkbauunterbeamtengesellschaft';

async function openAs(browser: Browser, baseURL: string | undefined, role: 'dm' | 'admin', locale: string) {
  const context = await browser.newContext({ baseURL, storageState: stateFor(role), serviceWorkers: 'block' });
  await context.addInitScript((value) => {
    localStorage.setItem('cf.lang', JSON.stringify({ version: 1, mode: 'language', locale: value }));
  }, locale);
  return { context, page: await context.newPage() };
}

/** `content` is on the page when it has its data. */
async function expectToFit(page: Page, path: string, content: string | RegExp = WORD) {
  await page.setViewportSize({ width: 768, height: 900 });
  await page.goto(path);
  await expect(page.locator('main').getByText(content).filter({ visible: true }).first(), path).toBeVisible();
  for (const width of [768, 375, 320]) {
    await page.setViewportSize({ width, height: 800 });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), {
        message: `${path} at ${width}px: how much wider the page is than the screen`,
      })
      .toBeLessThanOrEqual(0);
  }
}

for (const locale of ['en', 'ar']) {
  test(`one very long word fits on every page (${locale})`, async ({ browser, baseURL }) => {
    test.slow();
    const { context, page } = await openAs(browser, baseURL, 'dm', locale);
    const post = async (path: string, data: object) => {
      const response = await page.request.post(`/api/v1${path}`, { data });
      expect(response.ok(), `${path}: ${await response.text()}`).toBe(true);
      return response.json();
    };
    const { id } = await post('/campaigns', { name: WORD });
    try {
      const on = `/campaigns/${id}`;
      const { user } = await (await page.request.get('/api/v1/me')).json();
      await post(`${on}/characters`, { name: WORD, ownerUserId: String(user.id) });
      await post(`${on}/inventory`, { name: WORD, ownerType: 'party', qty: 1 });
      await post(`${on}/sessions`, { number: 1, title: WORD });
      await post(`${on}/timeline`, { title: WORD });
      await post(`${on}/encounters`, { name: WORD });
      await post(`${on}/library/tags`, { name: WORD.slice(0, 80) });
      await page.route('**/api/v1/notifications?limit=30', (route) => route.fulfill({
        json: [{
          id: 1, userId: 2, campaignId: id, type: 'quest_updated', title: WORD, body: WORD, entityType: 'quest', entityId: 1,
          commentId: null, data: null, actorName: WORD, readAt: null, createdAt: '2026-01-01T00:00:00.000Z',
        }],
      }));
      for (const place of ['', '/members', '/inventory', '/timeline', '/encounters', '/library', `/search?q=${WORD.slice(0, 12)}`]) {
        await expectToFit(page, `/c/${id}${place}`);
      }
      await expectToFit(page, '/notifications');
      await expectToFit(page, '/preferences');
      await expectToFit(page, '/');
      // Its name is now in the trash on the home page.
      await page.request.delete(`/api/v1/campaigns/${id}`);
      await expectToFit(page, '/');
    } finally {
      await page.request.delete(`/api/v1/campaigns/${id}`);
      await context.close();
    }
  });

  test(`the server admin's tables and paths fit (${locale})`, async ({ browser, baseURL }) => {
    const { context, page } = await openAs(browser, baseURL, 'admin', locale);
    await expectToFit(page, '/admin/users', 'viewer');
    await expectToFit(page, '/admin/audit', /Archive directory: /);
    await context.close();
  });
}

test('the owner field of an item leaves room for its name', async ({ browser, baseURL }) => {
  const { context, page } = await openAs(browser, baseURL, 'dm', 'en');
  const { id } = await (await page.request.post('/api/v1/campaigns', { data: { name: 'Owner field' } })).json();
  try {
    await page.request.post(`/api/v1/campaigns/${id}/characters`, { data: { name: WORD } });
    await page.request.post(`/api/v1/campaigns/${id}/inventory`, { data: { name: 'Rope of climbing', ownerType: 'party', qty: 1 } });
    await page.setViewportSize({ width: 768, height: 900 });
    await page.goto(`/c/${id}/inventory`);
    const name = page.locator('main').getByText('Rope of climbing', { exact: true });
    await expect(name).toBeVisible();
    // Not shortened to its first letters.
    expect(await name.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  } finally {
    await page.request.delete(`/api/v1/campaigns/${id}`);
    await context.close();
  }
});
