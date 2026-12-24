import { expect, request, test, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test';
import { PNG_16_9, seed, stateFor } from './seed';

/**
 * Issue #2287: a map that is added while the page is open gets its tokens, grid and fog without a
 * reload, also after it was taken away. Real server, real live updates, a campaign of its own.
 */

const TOKEN = { x: 25, y: 70 };
const CELL = 10;
const FOG = { x: 10, y: 40, w: 50, h: 50 };

async function json<T>(call: ReturnType<APIRequestContext['get']>, what: string): Promise<T> {
  const response = await call;
  expect(response.ok(), `${what}: ${await response.text()}`).toBe(true);
  return (await response.json()) as T;
}

/**
 * Where token, grid and fog are, in percent of the drawn picture. The picture's place is worked
 * out from the <img> itself, not from the layer that the page lays things out in.
 */
const places = (page: Page, tokenId: number) =>
  page.evaluate((id) => {
    const img = document.querySelector<HTMLImageElement>('[data-testid="battle-map-surface"] img[alt="Battle map"]');
    const token = document.querySelector(`[data-testid="map-token-${id}"]`)?.getBoundingClientRect();
    const grid = document.querySelector('[data-testid="battle-map-grid"]');
    const fog = document.querySelector('[data-testid="battle-map-layer"] mask[id^="fogmask-"]')?.closest('svg');
    if (!img?.naturalWidth) return 'no picture';
    const box = img.getBoundingClientRect();
    const scale = Math.min(box.width / img.naturalWidth, box.height / img.naturalHeight);
    const width = img.naturalWidth * scale;
    const height = img.naturalHeight * scale;
    const left = box.left + (box.width - width) / 2;
    const top = box.top + (box.height - height) / 2;
    // "+ 0" turns -0 into 0.
    const percent = (part: number, whole: number) => Math.round((part / whole) * 100) + 0;
    const inPicture = (r: DOMRect) => ({
      x: percent(r.left - left, width),
      y: percent(r.top - top, height),
      w: percent(r.width, width),
      h: percent(r.height, height),
    });
    const cell = Number(grid?.querySelector('pattern')?.getAttribute('width'));
    const hole = fog?.querySelector('mask rect:nth-of-type(2)');
    return {
      token: token
        ? {
            x: percent(token.left + token.width / 2 - left, width),
            y: percent(token.top + token.height / 2 - top, height),
          }
        : null,
      grid: grid ? { ...inPicture(grid.getBoundingClientRect()), cell: percent(cell, width) } : null,
      fog: fog
        ? {
            ...inPicture(fog.getBoundingClientRect()),
            open: ['x', 'y', 'width', 'height'].map((name) => Number(hole?.getAttribute(name))),
          }
        : null,
    };
  }, tokenId);

const WHOLE = { x: 0, y: 0, w: 100, h: 100 };
const IN_PLACE = {
  token: TOKEN,
  grid: { ...WHOLE, cell: CELL },
  fog: { ...WHOLE, open: [FOG.x, FOG.y, FOG.w, FOG.h] },
};

test('a map added while pages are open shows tokens, grid and fog on every one of them', async ({ browser }) => {
  test.setTimeout(120_000);
  const { baseURL } = seed();
  const dm = await request.newContext({ baseURL, storageState: stateFor('dm') });
  const player = await request.newContext({ baseURL, storageState: stateFor('player') });
  const contexts: BrowserContext[] = [];
  let campaignId: number | null = null;
  try {
    const me = await json<{ user: { id: number } }>(player.get('/api/v1/me'), 'player');
    const id = (await json<{ id: number }>(dm.post('/api/v1/campaigns', { data: { name: 'Late map' } }), 'campaign')).id;
    campaignId = id;
    await json(dm.post(`/api/v1/campaigns/${id}/members`, { data: { userId: me.user.id, role: 'player' } }), 'member');
    const fight = await json<{ id: number }>(
      dm.post(`/api/v1/campaigns/${id}/encounters`, { data: { name: 'Bridge', hidden: false } }), 'fight',
    );
    const api = `/api/v1/encounters/${fight.id}`;
    await json(dm.post(`${api}/combatants`, { data: { kind: 'monster', name: 'Goblin', hpMax: 12 } }), 'goblin');
    const { combatants: [goblin] } = await json<{ combatants: Array<{ id: number }> }>(dm.get(api), 'roster');
    await json(
      dm.patch(`${api}/combatants/${goblin.id}`, { data: { initiative: 10, tokenX: TOKEN.x, tokenY: TOKEN.y } }), 'token',
    );
    await json(
      dm.patch(api, {
        data: { gridSize: CELL, gridScale: 5, gridUnit: 'ft', gridSnap: false, fog: { enabled: true, revealed: [FOG] } },
      }),
      'grid and fog',
    );
    await json(dm.post(`${api}/start`), 'start');
    const cast = await json<{ token: string }>(
      dm.post(`/api/v1/campaigns/${id}/cast-sessions`, { data: { expiresAt: new Date(Date.now() + 3_600_000).toISOString() } }),
      'cast session',
    );

    const open = async (url: string, storageState?: string) => {
      const context = await browser.newContext({ baseURL, storageState, viewport: { width: 1280, height: 800 } });
      contexts.push(context);
      const page = await context.newPage();
      await page.addInitScript((key) => localStorage.setItem(key, 'map'), `cf.screen.scene.${id}`);
      await page.goto(url);
      // The page is open, with the fight on it and no map.
      await expect(page.getByText('Goblin').filter({ visible: true }).first()).toBeVisible();
      await expect(page.getByTestId('battle-map-surface')).toHaveCount(0);
      return page;
    };
    const pages = {
      dm: await open(`/c/${id}/encounters/${fight.id}`, stateFor('dm')),
      player: await open(`/c/${id}/encounters/${fight.id}`, stateFor('player')),
      playerDisplay: await open(`/c/${id}/screen`, stateFor('dm')),
      sharedScreen: await open(`/cast/${id}/${cast.token}`),
    };
    const onEach = async <T>(look: (page: Page) => Promise<T>) =>
      Object.fromEntries(await Promise.all(Object.entries(pages).map(async ([who, page]) => [who, await look(page)])));
    const inPlace = () =>
      expect
        .poll(() => onEach((page) => places(page, goblin.id)), { timeout: 20_000 })
        .toEqual({ dm: IN_PLACE, player: IN_PLACE, playerDisplay: IN_PLACE, sharedScreen: IN_PLACE });
    const setMap = (mapAttachmentId: number | null) => json(dm.patch(api, { data: { mapAttachmentId } }), 'map');

    // The DM adds a map on the page.
    const file = { name: 'map.png', mimeType: 'image/png', buffer: PNG_16_9 };
    await pages.dm.getByTestId('battle-map').locator('input[type="file"]').first().setInputFiles(file);
    await inPlace();

    // The map is taken away, and put back.
    const { mapAttachmentId } = await json<{ mapAttachmentId: number }>(dm.get(api), 'map in use');
    await setMap(null);
    await onEach((page) => expect(page.getByTestId('battle-map-surface')).toHaveCount(0, { timeout: 20_000 }));
    await setMap(mapAttachmentId);
    await inPlace();

    // Another window size.
    await onEach(async (page) => {
      const layer = page.getByTestId('battle-map-layer');
      const before = (await layer.boundingBox())?.width;
      await page.setViewportSize({ width: 820, height: 700 });
      await expect.poll(async () => (await layer.boundingBox())?.width).not.toBe(before);
    });
    await inPlace();
  } finally {
    for (const context of contexts) await context.close();
    if (campaignId != null) await dm.delete(`/api/v1/campaigns/${campaignId}`).catch(() => undefined);
    await player.dispose();
    await dm.dispose();
  }
});
