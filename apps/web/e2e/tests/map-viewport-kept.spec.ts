import { crc32, deflateSync } from 'node:zlib';
import { expect, request, test, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import { seed, stateFor } from './seed';

/**
 * Issue #2283: zoom, position and proportions of the battle map stay as they are while the fight
 * goes on, and start afresh for another fight or another picture. Real server, real live updates;
 * each test uses its own campaign.
 */

type Fight = { id: number; combatants: Array<{ id: number; name: string }> };
type Table = {
  dm: APIRequestContext;
  campaignId: number;
  /** A fight that players see, with two goblins on the given map. Only one can be running. */
  fight: (mapAttachmentId: number, opts?: { running?: boolean }) => Promise<Fight>;
  upload: (width: number, height: number) => Promise<number>;
};

async function json<T>(call: ReturnType<APIRequestContext['get']>, what: string): Promise<T> {
  const response = await call;
  expect(response.ok(), `${what}: ${await response.text()}`).toBe(true);
  return (await response.json()) as T;
}

/** A plain white picture. */
function png(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 0, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width, 255)]);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

async function withTable(run: (table: Table) => Promise<void>) {
  const { baseURL } = seed();
  const dm = await request.newContext({ baseURL, storageState: stateFor('dm') });
  const player = await request.newContext({ baseURL, storageState: stateFor('player') });
  let campaignId: number | null = null;
  try {
    const me = await json<{ user: { id: number } }>(player.get('/api/v1/me'), 'player');
    const id = (await json<{ id: number }>(dm.post('/api/v1/campaigns', { data: { name: 'Zoom table' } }), 'campaign')).id;
    campaignId = id;
    await json(dm.post(`/api/v1/campaigns/${id}/members`, { data: { userId: me.user.id, role: 'player' } }), 'member');
    await run({
      dm,
      campaignId: id,
      upload: async (width, height) =>
        (await json<{ id: number }>(
          dm.post(`/api/v1/campaigns/${id}/attachments`, {
            multipart: { kind: 'map', file: { name: `map-${width}x${height}.png`, mimeType: 'image/png', buffer: png(width, height) } },
          }),
          'upload',
        )).id,
      fight: async (mapAttachmentId, { running = true } = {}) => {
        const { id: fightId } = await json<Fight>(
          dm.post(`/api/v1/campaigns/${id}/encounters`, { data: { name: 'Bridge', hidden: false } }), 'fight',
        );
        const api = `/api/v1/encounters/${fightId}`;
        for (const name of ['Goblin A', 'Goblin B']) {
          await json(dm.post(`${api}/combatants`, { data: { kind: 'monster', name, hpMax: 12 } }), name);
        }
        const { combatants } = await json<Fight>(dm.get(api), 'roster');
        for (const [index, c] of combatants.entries()) {
          await json(dm.patch(`${api}/combatants/${c.id}`, { data: { initiative: 20 - index, tokenX: 40 + index * 20, tokenY: 50 } }), 'token');
        }
        // Grid fields too, so that no page has defaults of its own to write.
        await json(dm.patch(api, { data: { mapAttachmentId, gridSize: 10, gridScale: 5, gridUnit: 'ft', gridSnap: false } }), 'map');
        if (running) await json(dm.post(`${api}/start`), 'start');
        return json<Fight>(dm.get(api), 'fight');
      },
    });
  } finally {
    if (campaignId != null) await dm.delete(`/api/v1/campaigns/${campaignId}`).catch(() => undefined);
    await player.dispose();
    await dm.dispose();
  }
}

async function withPage(
  browser: Browser,
  who: 'dm' | 'player',
  viewport: { width: number; height: number },
  run: (page: Page) => Promise<void>,
) {
  const context = await browser.newContext({ baseURL: seed().baseURL, storageState: stateFor(who), viewport });
  try {
    await run(await context.newPage());
  } finally {
    await context.close();
  }
}

/** Zoom, position, and the box that the tokens and the grid are laid out in. */
const look = (page: Page) =>
  page.evaluate(() => {
    const layer = document.querySelector<HTMLElement>('[data-testid="battle-map-layer"]');
    return {
      view: document.querySelector<HTMLElement>('[data-testid="battle-map-viewport"]')?.style.transform,
      layer: layer && [layer.style.left, layer.style.top, layer.style.width, layer.style.height].join(' '),
    };
  });

/** Height of the layer for each unit of width: the proportions the map is drawn with. */
const proportions = (page: Page) =>
  page.evaluate(() => {
    const layer = document.querySelector<HTMLElement>('[data-testid="battle-map-layer"]');
    return layer ? Math.round((parseFloat(layer.style.height) / parseFloat(layer.style.width)) * 100) / 100 : null;
  });

const mapImage = (page: Page) => page.getByAltText('Battle map', { exact: true });

/** The picture for the fight as it is on the server now has arrived. */
async function upToDate(page: Page, dm: APIRequestContext, fightId: number) {
  const { updatedAt } = await json<{ updatedAt: string }>(dm.get(`/api/v1/encounters/${fightId}`), 'fight');
  await expect
    .poll(() => mapImage(page).evaluate((img: HTMLImageElement) => (img.complete && img.naturalWidth > 0 ? decodeURIComponent(img.src) : '')))
    .toContain(updatedAt);
}

/** Zooms in and moves away from the corner, like someone looking at one part of the map. */
async function lookCloser(page: Page) {
  const surface = page.getByTestId('battle-map-surface');
  await surface.focus();
  await page.keyboard.press('=');
  await page.keyboard.press('=');
  await page.keyboard.press('ArrowRight');
  await expect(page.getByTestId('map-viewport-zoom-label')).toHaveText('144%');
}

/** Every look the map has from now on, frame by frame. */
async function watch(page: Page) {
  await page.evaluate(() => {
    const seen = new Set<string>();
    (window as unknown as { seenLooks: Set<string> }).seenLooks = seen;
    const note = () => {
      const view = document.querySelector<HTMLElement>('[data-testid="battle-map-viewport"]');
      const layer = document.querySelector<HTMLElement>('[data-testid="battle-map-layer"]');
      seen.add(`${view?.style.transform} | ${layer?.style.left} ${layer?.style.top} ${layer?.style.width} ${layer?.style.height}`);
      requestAnimationFrame(note);
    };
    note();
  });
  return () => page.evaluate(() => [...(window as unknown as { seenLooks: Set<string> }).seenLooks]);
}

/** One of everything that happens in a fight all the time. */
async function playOn(dm: APIRequestContext, fight: Fight, after: () => Promise<void>) {
  const api = `/api/v1/encounters/${fight.id}`;
  const goblin = `${api}/combatants/${fight.combatants[1].id}`;
  await json(dm.patch(goblin, { data: { hpDelta: -1 } }), 'hit point');
  await after();
  await json(dm.patch(goblin, { data: { addConditions: ['Poisoned'] } }), 'condition');
  await after();
  await json(dm.patch(goblin, { data: { tokenX: 70, tokenY: 40 } }), 'token');
  await after();
  await json(dm.post(`${api}/next-turn`), 'turn');
  await after();
}

/** Pictures take a moment, as they do on a real network. */
const slowPictures = (page: Page) =>
  page.route(/\/encounters\/\d+\/map\?/, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 250));
    await route.continue().catch(() => undefined);
  });

for (const [who, size] of [
  ['dm', { width: 1280, height: 800 }],
  ['player', { width: 375, height: 812 }],
] as const) {
  test(`${who} at ${size.width}px: the map stays as it is while the fight goes on`, async ({ browser }) => {
    test.setTimeout(60_000);
    await withTable(async ({ dm, campaignId, fight: prepare, upload }) => {
      const fight = await prepare(await upload(300, 600));
      await withPage(browser, who, size, async (page) => {
        await slowPictures(page);
        await page.goto(`/c/${campaignId}/encounters/${fight.id}`);
        await upToDate(page, dm, fight.id);
        await expect.poll(() => proportions(page)).toBe(2);
        await lookCloser(page);
        const looks = await watch(page);
        await playOn(dm, fight, () => upToDate(page, dm, fight.id));
        expect(await looks()).toHaveLength(1);

        // The buttons still bring the whole map back.
        await page.getByTestId('map-viewport-fit').click();
        await expect(page.getByTestId('map-viewport-zoom-label')).toHaveText('100%');
        await page.getByTestId('map-viewport-zoom-in').click();
        await page.getByTestId('map-viewport-reset').click();
        await expect(page.getByTestId('map-viewport-zoom-label')).toHaveText('100%');
      });
    });
  });
}

test('the player display keeps the proportions of the map while the fight goes on', async ({ browser }) => {
  test.setTimeout(60_000);
  await withTable(async ({ dm, campaignId, fight: prepare, upload }) => {
    const fight = await prepare(await upload(300, 600));
    await withPage(browser, 'dm', { width: 1280, height: 720 }, async (page) => {
      await slowPictures(page);
      await page.addInitScript((id) => localStorage.setItem(`cf.screen.scene.${id}`, 'map'), campaignId);
      await page.goto(`/c/${campaignId}/screen`);
      await upToDate(page, dm, fight.id);
      await expect.poll(() => proportions(page)).toBe(2);
      const looks = await watch(page);
      await playOn(dm, fight, () => upToDate(page, dm, fight.id));
      expect(await looks()).toHaveLength(1);
    });
  });
});

test('a player who zoomed in still gets a new picture when the fog changes', async ({ browser }) => {
  test.setTimeout(60_000);
  await withTable(async ({ dm, campaignId, fight: prepare, upload }) => {
    const fight = await prepare(await upload(300, 600));
    const fog = async (revealed: Array<{ x: number; y: number; w: number; h: number }>) =>
      json(dm.patch(`/api/v1/encounters/${fight.id}`, { data: { fog: { enabled: true, revealed } } }), 'fog');
    await fog([{ x: 0, y: 0, w: 100, h: 50 }]);
    await withPage(browser, 'player', { width: 1280, height: 800 }, async (page) => {
      // How bright the drawn picture is, in the upper and in the lower half.
      const halves = () =>
        mapImage(page).evaluate((img: HTMLImageElement) => {
          const canvas = document.createElement('canvas');
          canvas.width = 2;
          canvas.height = 4;
          const ctx = canvas.getContext('2d')!;
          ctx.drawImage(img, 0, 0, 2, 4);
          return [0, 3].map((y) => (ctx.getImageData(0, y, 1, 1).data[0] > 200 ? 'map' : 'dark'));
        });
      await page.goto(`/c/${campaignId}/encounters/${fight.id}`);
      await upToDate(page, dm, fight.id);
      await expect.poll(() => proportions(page)).toBe(2);
      expect(await halves()).toEqual(['map', 'dark']);
      await lookCloser(page);
      const before = await look(page);

      await fog([{ x: 0, y: 0, w: 100, h: 100 }]);
      await upToDate(page, dm, fight.id);
      expect(await halves()).toEqual(['map', 'map']);
      await fog([{ x: 0, y: 50, w: 100, h: 50 }]);
      await upToDate(page, dm, fight.id);
      expect(await halves()).toEqual(['dark', 'map']);
      expect(await look(page)).toEqual(before);
    });
  });
});

test('another picture or another fight starts with the whole map', async ({ browser }) => {
  test.setTimeout(90_000);
  await withTable(async ({ dm, campaignId, fight: prepare, upload }) => {
    const tall = await upload(300, 600);
    const flat = await upload(600, 300);
    const fight = await prepare(tall);
    const other = await prepare(tall, { running: false });
    const setMap = (mapAttachmentId: number | null) =>
      json(dm.patch(`/api/v1/encounters/${fight.id}`, { data: { mapAttachmentId } }), 'map');
    await withPage(browser, 'dm', { width: 1280, height: 800 }, async (page) => {
      const whole = async (shape: number, fightId: number) => {
        await upToDate(page, dm, fightId);
        await expect(page.getByTestId('map-viewport-zoom-label')).toHaveText('100%');
        await expect.poll(() => proportions(page)).toBe(shape);
      };
      await page.goto(`/c/${campaignId}/encounters/${fight.id}`);
      await whole(2, fight.id);

      // Replaced by someone else, with another size.
      await lookCloser(page);
      await setMap(flat);
      await whole(0.5, fight.id);

      // A generated map.
      await lookCloser(page);
      await json(dm.post(`/api/v1/encounters/${fight.id}/generate-map`, { data: { kind: 'dungeon', seed: '428' } }), 'generate');
      await upToDate(page, dm, fight.id);
      await expect(page.getByTestId('map-viewport-zoom-label')).toHaveText('100%');

      // Another fight on the same picture, without loading the page again.
      await setMap(tall);
      await whole(2, fight.id);
      await lookCloser(page);
      await page.evaluate((url) => {
        (window as unknown as { sameDocument: boolean }).sameDocument = true;
        history.pushState({}, '', url);
        dispatchEvent(new PopStateEvent('popstate', { state: {} }));
      }, `/c/${campaignId}/encounters/${other.id}`);
      await whole(2, other.id);
      expect(await page.evaluate(() => 'sameDocument' in window)).toBe(true);

      // Taken away, and put back.
      await page.goto(`/c/${campaignId}/encounters/${fight.id}`);
      await whole(2, fight.id);
      await lookCloser(page);
      await setMap(null);
      await expect(mapImage(page)).toHaveCount(0);
      await setMap(tall);
      await upToDate(page, dm, fight.id);
      await expect(page.getByTestId('map-viewport-zoom-label')).toHaveText('100%');
    });
  });
});

test('a replacement that fails leaves the old map with its own proportions', async ({ browser }) => {
  test.setTimeout(60_000);
  await withTable(async ({ dm, campaignId, fight: prepare, upload }) => {
    const fight = await prepare(await upload(300, 600));
    await withPage(browser, 'dm', { width: 1280, height: 800 }, async (page) => {
      await page.goto(`/c/${campaignId}/encounters/${fight.id}`);
      await upToDate(page, dm, fight.id);
      await expect.poll(() => proportions(page)).toBe(2);
      await page.route(`**/api/v1/encounters/${fight.id}`, async (route) => {
        if (route.request().method() !== 'PATCH') return route.continue();
        await new Promise((resolve) => setTimeout(resolve, 300));
        await route.fulfill({ status: 500, contentType: 'application/json', json: { message: 'no' } });
      });
      const refused = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.status() === 500);
      await page.getByTestId('map-setup-toggle').click();
      await page.getByRole('button', { name: 'Replace map' }).locator('..').locator('input[type="file"]')
        .setInputFiles({ name: 'flat.png', mimeType: 'image/png', buffer: png(600, 300) });
      await page.getByRole('dialog').getByRole('button', { name: 'Use this map' }).click();
      await refused;
      await expect.poll(() => proportions(page)).toBe(2);
    });
  });
});

/** Holds back every picture of the map that is asked for from now on. */
async function holdPictures(page: Page) {
  let answer: (how: 'send' | 'fail') => void = () => undefined;
  const answered = new Promise<'send' | 'fail'>((resolve) => { answer = resolve; });
  let asked = 0;
  const address = /\/encounters\/\d+\/map\?/;
  await page.route(address, async (route) => {
    asked += 1;
    await (await answered === 'send' ? route.continue() : route.abort()).catch(() => undefined);
  });
  return {
    asked: () => expect.poll(() => asked).toBeGreaterThan(0),
    send: () => answer('send'),
    fail: async () => {
      answer('fail');
      await expect.poll(() => mapImage(page).evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth === 0)).toBe(true);
      await page.unroute(address);
    },
  };
}

/** The DM picks a flat picture instead of the map, in the page itself. */
async function replaceWithFlat(page: Page) {
  await page.getByTestId('map-setup-toggle').click();
  await page.getByRole('button', { name: 'Replace map' }).locator('..').locator('input[type="file"]')
    .setInputFiles({ name: 'flat.png', mimeType: 'image/png', buffer: png(600, 300) });
  await expect(page.getByRole('dialog').getByRole('button', { name: 'Use this map' })).toBeEnabled();
  const looks = await watch(page);
  await page.getByRole('dialog').getByRole('button', { name: 'Use this map' }).click();
  // The proportions the map has had since then, in order.
  return async () => [...new Set((await looks()).map((seen) => {
    const [width, height] = seen.split(' ').slice(-2).map(parseFloat);
    return Math.round((height / width) * 100) / 100;
  }))];
}

test('a replacement that fails while a picture is on its way leaves the old map with its own proportions', async ({ browser }) => {
  test.setTimeout(60_000);
  await withTable(async ({ dm, campaignId, fight: prepare, upload }) => {
    const fight = await prepare(await upload(300, 600));
    await withPage(browser, 'dm', { width: 1280, height: 800 }, async (page) => {
      await page.goto(`/c/${campaignId}/encounters/${fight.id}`);
      await upToDate(page, dm, fight.id);
      await expect.poll(() => proportions(page)).toBe(2);
      const pictures = await holdPictures(page);
      await json(dm.patch(`/api/v1/encounters/${fight.id}/combatants/${fight.combatants[1].id}`, { data: { hpDelta: -1 } }), 'hit point');
      await pictures.asked();
      await page.route(`**/api/v1/encounters/${fight.id}`, async (route) => {
        if (route.request().method() !== 'PATCH') return route.continue();
        // The picture arrives between the DM's press and the server's answer.
        pictures.send();
        await upToDate(page, dm, fight.id);
        await route.fulfill({ status: 500, contentType: 'application/json', json: { message: 'no' } });
      });
      const refused = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.status() === 500);
      const shapes = await replaceWithFlat(page);
      await refused;
      await expect(page.getByTestId('error-note')).toBeVisible();
      expect(await shapes()).toEqual([2]);
      expect(await proportions(page)).toBe(2);
    });
  });
});

test('the old map keeps its proportions until the replacement is on the screen', async ({ browser }) => {
  test.setTimeout(60_000);
  await withTable(async ({ dm, campaignId, fight: prepare, upload }) => {
    const fight = await prepare(await upload(300, 600));
    const goblin = `/api/v1/encounters/${fight.id}/combatants/${fight.combatants[1].id}`;
    await json(dm.patch(goblin, { data: { tokenX: null, tokenY: null } }), 'token');
    await withPage(browser, 'dm', { width: 1280, height: 800 }, async (page) => {
      // Tokens are only placed by the shape of the map that they end up on.
      const placeAll = page.getByTestId('map-token-place-all');
      await page.goto(`/c/${campaignId}/encounters/${fight.id}`);
      await upToDate(page, dm, fight.id);
      await expect.poll(() => proportions(page)).toBe(2);
      await page.getByTestId('map-selection-toggle').click();
      await expect(placeAll).toBeEnabled();

      const pictures = await holdPictures(page);
      const shapes = await replaceWithFlat(page);
      await pictures.asked();
      await expect(placeAll).toBeDisabled();
      expect(await shapes()).toEqual([2]);
      pictures.send();
      await upToDate(page, dm, fight.id);
      await expect.poll(() => proportions(page)).toBe(0.5);
      expect(await shapes()).toEqual([2, 0.5]);
      await expect(placeAll).toBeEnabled();

      // A picture that does not arrive leaves nothing to place tokens by, until the next one.
      const lost = await holdPictures(page);
      await json(dm.patch(goblin, { data: { hpDelta: -1 } }), 'hit point');
      await lost.asked();
      await lost.fail();
      await expect(placeAll).toBeDisabled();
      await json(dm.patch(goblin, { data: { hpDelta: -1 } }), 'hit point');
      await upToDate(page, dm, fight.id);
      await expect(placeAll).toBeEnabled();
      expect(await proportions(page)).toBe(0.5);
    });
  });
});
