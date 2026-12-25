import { expect, request, test, type APIRequestContext } from '@playwright/test';
import { PNG_16_9, seed, stateFor } from './seed';

/**
 * Issue #2294: a cast link opened on a phone. The 16:9 stage left the map almost no height on an
 * upright phone. Real server, real cast link, a campaign of its own.
 */

const FIGHTERS = 8;

async function json<T>(call: ReturnType<APIRequestContext['get']>, what: string): Promise<T> {
  const response = await call;
  expect(response.ok(), `${what}: ${await response.text()}`).toBe(true);
  return (await response.json()) as T;
}

let dm: APIRequestContext;
let campaignId: number;
let castUrl: string;

test.beforeAll(async () => {
  dm = await request.newContext({ baseURL: seed().baseURL, storageState: stateFor('dm') });
  campaignId = (await json<{ id: number }>(dm.post('/api/v1/campaigns', { data: { name: 'Phone table' } }), 'campaign')).id;
  const fight = await json<{ id: number }>(
    dm.post(`/api/v1/campaigns/${campaignId}/encounters`, { data: { name: 'Bridge', hidden: false } }), 'fight',
  );
  const api = `/api/v1/encounters/${fight.id}`;
  for (let i = 1; i <= FIGHTERS; i++) {
    await json(dm.post(`${api}/combatants`, { data: { kind: 'monster', name: `Goblin ${i}`, hpMax: 12 } }), 'goblin');
  }
  const { combatants } = await json<{ combatants: Array<{ id: number; name: string }> }>(dm.get(api), 'roster');
  for (const c of combatants) {
    const initiative = 20 - Number(c.name.split(' ')[1]);
    await json(dm.patch(`${api}/combatants/${c.id}`, { data: { initiative } }), 'initiative');
  }
  const file = { name: 'map.png', mimeType: 'image/png', buffer: PNG_16_9 };
  const map = await json<{ id: number }>(
    dm.post(`/api/v1/campaigns/${campaignId}/attachments`, { multipart: { kind: 'map', file } }), 'upload',
  );
  await json(dm.patch(api, { data: { mapAttachmentId: map.id } }), 'map');
  await json(dm.post(`${api}/start`), 'start');
  const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
  const cast = await json<{ token: string }>(
    dm.post(`/api/v1/campaigns/${campaignId}/cast-sessions`, { data: { expiresAt } }), 'cast session',
  );
  castUrl = `/cast/${campaignId}/${cast.token}`;
});

test.afterAll(async () => {
  if (campaignId) await dm.delete(`/api/v1/campaigns/${campaignId}`);
  await dm.dispose();
});

for (const { held, size, least } of [
  { held: 'upright', size: { width: 375, height: 812 }, least: 400 },
  { held: 'sideways', size: { width: 812, height: 375 }, least: 200 },
]) {
  test.describe(`phone held ${held}`, () => {
    test.use({ viewport: size });

    for (const fullscreen of [true, false]) {
      test(`the map is large and nothing stays on top of it (${fullscreen ? 'with' : 'without'} fullscreen)`, async ({ page }) => {
        await page.addInitScript(([key, supported]) => {
          localStorage.setItem(key as string, 'map');
          // An iPhone has no fullscreen for pages; the notice about that never goes away.
          if (!supported) Object.defineProperty(document, 'fullscreenEnabled', { value: false });
        }, [`cf.screen.scene.${campaignId}`, fullscreen] as const);
        await page.goto(castUrl);
        await expect(page.getByTestId('safety-display-overlay')).toHaveCount(0);
        await expect(page.getByTestId('cf-status-current')).toContainText('Goblin 1');
        await expect(page.getByTestId('cf-status-next')).toContainText('Goblin 2');

        const surface = page.getByTestId('battle-map-surface');
        await expect.poll(async () => (await surface.boundingBox())?.height ?? 0).toBeGreaterThan(least);
        expect((await surface.boundingBox())!.width).toBeGreaterThan(size.width * 0.9);

        // Scroll as far as a finger can, then look what is at the edges of the map and its buttons.
        await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
        const covered = () =>
          page.evaluate(() => {
            const parts = document.querySelectorAll('[data-testid="battle-map-surface"], [data-testid="map-viewport-toolbar"] button');
            return Array.from(parts).flatMap((part) => {
              const box = part.getBoundingClientRect();
              return [
                [box.left + 9, box.top + 9], [box.right - 9, box.top + 9],
                [box.left + 9, box.bottom - 9], [box.right - 9, box.bottom - 9],
              ].filter(([x, y]) => !part.contains(document.elementFromPoint(x, y))).map(() => part.textContent || 'map');
            });
          });
        await expect.poll(covered).toEqual([]);
      });
    }

    test('every row of the turn order can be reached', async ({ page }) => {
      // The scene the display opens with.
      await page.goto(castUrl);
      await expect(page.getByTestId('safety-display-overlay')).toHaveCount(0);
      const rows = page.locator('.cf-init-list > li');
      await expect(rows).toHaveCount(FIGHTERS);
      const cutOff = await rows.evaluateAll((items) => {
        const page = document.scrollingElement!;
        return items.filter((item) => {
          const { bottom } = item.getBoundingClientRect();
          if (bottom + window.scrollY > page.scrollHeight) return true;
          for (let box = item.parentElement; box && box !== document.body; box = box.parentElement) {
            if (getComputedStyle(box).overflowY === 'hidden' && bottom > box.getBoundingClientRect().bottom + 1) return true;
          }
          return false;
        }).map((item) => item.textContent);
      });
      expect(cutOff).toEqual([]);
    });
  });
}

test.describe('the DM on a phone', () => {
  test.use({ viewport: { width: 375, height: 812 }, storageState: stateFor('dm') });

  test('gets the scene buttons, but not the 16:9 / 4:3 buttons, which do nothing there', async ({ page }) => {
    await page.goto(`/c/${campaignId}/screen`);
    await expect(page.getByTestId('cf-scene-btn-map')).toBeVisible();
    await expect(page.getByTestId('cf-aspect-btn-4-3')).toBeHidden();
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.getByTestId('cf-aspect-btn-4-3')).toBeVisible();
  });
});

test.describe('large screen', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('keeps the 16:9 stage in the middle, without scrolling', async ({ page }) => {
    await page.goto(castUrl);
    await expect(page.getByTestId('cf-stage')).toBeVisible();
    expect(await page.getByTestId('cf-stage').boundingBox()).toEqual({ x: 0, y: 40, width: 1280, height: 720 });
    expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBe(800);
  });
});

// Last in this file: from here on the server knows a scene for this campaign.
test.describe('the scene the DM picks (issue #2315)', () => {
  test.use({ viewport: { width: 375, height: 812 } });

  test('reaches a cast link on another device, and one in the browser of the DM', async ({ browser, page: phone }) => {
    test.setTimeout(60_000); // Two picks, and a cast link asks every 5 seconds.
    // Only this one is signed in; the phone and the TV have a browser storage of their own.
    const dmBrowser = await browser.newContext({ storageState: stateFor('dm'), viewport: { width: 1280, height: 800 } });
    const tvBrowser = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    try {
      const dmPage = await dmBrowser.newPage();
      await dmPage.goto(`/c/${campaignId}/screen`);
      const pick = (scene: string) => dmPage.getByTestId(`cf-scene-btn-${scene}`).click();
      const dmCast = await dmBrowser.newPage();
      await dmCast.goto(castUrl);
      await phone.goto(castUrl);
      for (const display of [phone, dmCast]) await expect(display.locator('.cf-init-list > li')).toHaveCount(FIGHTERS);

      await pick('map');
      const map = (display: typeof phone) => display.getByTestId('battle-map-surface');
      await expect(map(phone)).toBeVisible({ timeout: 12_000 });
      await expect.poll(async () => (await map(phone).boundingBox())?.height ?? 0).toBeGreaterThan(400);
      await expect(map(phone).locator('img').first()).toHaveJSProperty('complete', true);
      await expect(map(dmCast)).toBeVisible();

      await phone.reload();
      await expect(map(phone)).toBeVisible();
      const tv = await tvBrowser.newPage();
      await tv.goto(castUrl);
      await expect(map(tv)).toBeVisible();

      await pick('blackout');
      for (const display of [phone, tv, dmCast]) {
        await expect(display.locator('.cf-blackout')).toBeVisible({ timeout: 12_000 });
      }
      // The cast window in the same browser must not send an older scene back to the DM's own tab.
      await expect(dmPage.getByTestId('cf-scene-btn-blackout')).toHaveAttribute('aria-pressed', 'true');
    } finally {
      await dmBrowser.close();
      await tvBrowser.close();
    }
  });

  test('that did not reach the server is said on a phone too, shown nowhere, and sent again with one press (#2345)', async ({ browser, page: phone }) => {
    test.setTimeout(60_000);
    const pickScene = (scene: string) => dm.post(`/api/v1/campaigns/${campaignId}/cast-sessions/scene`, { data: { scene } });
    expect((await pickScene('party')).ok()).toBe(true);
    const dmBrowser = await browser.newContext({ storageState: stateFor('dm'), viewport: { width: 375, height: 812 }, serviceWorkers: 'block' });
    try {
      const dmPage = await dmBrowser.newPage();
      // Opened after the DM picked the scene: it shows what the server has.
      await dmPage.goto(`/c/${campaignId}/screen`);
      await phone.goto(castUrl);
      const showing = (display: typeof phone, scene: string) =>
        expect(display.getByTestId('cf-stage')).toHaveAttribute('data-scene', scene, { timeout: 12_000 });
      for (const display of [dmPage, phone]) await showing(display, 'party');

      const blocked = '**/cast-sessions/scene';
      await dmPage.route(blocked, (route) => route.abort());
      await dmPage.mouse.move(24, 24); // The buttons hide after a while.
      await dmPage.getByTestId('cf-scene-btn-blackout').click();
      const notice = dmPage.getByRole('alert').filter({ hasText: 'Blackout did not reach the other screens.' });
      await expect(notice).toBeInViewport({ ratio: 1 });
      await expect(dmPage.getByTestId('cf-scene-btn-party')).toHaveAttribute('aria-pressed', 'true');
      for (const display of [dmPage, phone]) await showing(display, 'party');

      await dmPage.unroute(blocked);
      await notice.getByRole('button', { name: 'Retry' }).click();
      for (const display of [dmPage, phone]) await showing(display, 'blackout');
      await expect(notice).toHaveCount(0);
    } finally {
      await dmBrowser.close();
    }
  });
});
