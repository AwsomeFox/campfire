/**
 * Home draws only panels that have something in them. What an empty panel offered the DM is one
 * press away under "Add to your campaign"; everyone else reads one line while none of it is there.
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, request, test, type APIRequestContext, type Browser } from '@playwright/test';
import { stateFor } from './seed';

type Role = 'dm' | 'player' | 'viewer';
const DESK = { width: 1700, height: 900 };
const SMALL_PHONE = { width: 320, height: 640 };
const PANELS = ['Session log', 'Party', 'Handouts', 'World map', 'Quests', 'NPCs', 'Bookmarks', 'Recently viewed'];
const LINE = 'Sessions, characters, places and quests show up here once there are some to see.';
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

let dm: APIRequestContext;
let campaignId: number;

async function add(path: string, data: object) {
  const res = await dm.post(`/api/v1/campaigns/${campaignId}${path}`, { data });
  expect(res.ok(), await res.text()).toBe(true);
  return res.json();
}

test.beforeEach(async ({ baseURL }) => {
  dm = await request.newContext({ baseURL, storageState: stateFor('dm') });
  campaignId = (await (await dm.post('/api/v1/campaigns', { data: { name: 'E2E — Quiet home' } })).json()).id;
  for (const role of ['player', 'viewer'] as const) {
    const api = await request.newContext({ baseURL, storageState: stateFor(role) });
    const userId = (await (await api.get('/api/v1/me')).json()).user.id;
    await api.dispose();
    await add('/members', { userId, role });
  }
});

test.afterEach(async () => {
  await dm.delete(`/api/v1/campaigns/${campaignId}`);
  await dm.dispose();
});

async function openHome(browser: Browser, role: Role, viewport = DESK, lang = 'en') {
  const context = await browser.newContext({ storageState: stateFor(role), viewport });
  await context.addInitScript((locale) => {
    localStorage.setItem('cf.lang', JSON.stringify({ version: 1, mode: 'language', locale }));
  }, lang);
  const page = await context.newPage();
  // The panels that load by themselves have answered, so their absence means something.
  const loaded = ['/attachments', '/me/bookmarks', '/me/recent'].map((path) =>
    page.waitForResponse((res) => new URL(res.url()).pathname.endsWith(path) && res.request().method() === 'GET'));
  await page.goto(`/c/${campaignId}`);
  await expect(page.getByTestId('dashboard-table-rail')).toBeVisible();
  await Promise.all(loaded);
  return page;
}

test('a new campaign has no empty panels, and says what to do first', async ({ browser }) => {
  for (const role of ['dm', 'player', 'viewer'] as const) {
    const page = await openHome(browser, role);
    const main = page.getByRole('main');
    if (role === 'dm') {
      await expect(main.getByRole('region', { name: 'Get your table ready' })).toBeVisible();
      await expect(main.getByText('Add a handout')).toBeVisible();
      await expect(main.getByRole('region', { name: 'Add to your campaign' }).getByRole('link')).toHaveText(
        ['Plan a session', 'Add a character', 'Add a quest', 'Add an NPC', 'Add a place', 'Add a map'],
      );
      await expect(main.getByText(LINE)).toHaveCount(0);
    } else {
      await expect(main.getByText(LINE)).toBeVisible();
      await expect(main.getByRole('region', { name: 'Make your character' })).toHaveCount(role === 'player' ? 1 : 0);
      await expect(main.getByRole('region', { name: 'Add to your campaign' })).toHaveCount(0);
      await expect(main.getByText('Add a handout')).toHaveCount(0);
    }
    for (const panel of PANELS) {
      await expect(main.getByText(panel, { exact: true }), `${role}: ${panel}`).toHaveCount(0);
    }
    await page.context().close();
  }
});

test('nobody reads that there is nothing here above a handout the DM has shared', async ({ browser }) => {
  const upload = await dm.post(`/api/v1/campaigns/${campaignId}/attachments`, {
    multipart: { kind: 'image', file: { name: 'letter.png', mimeType: 'image/png', buffer: TINY_PNG } },
  });
  expect(upload.ok(), await upload.text()).toBe(true);
  expect((await dm.post(`/api/v1/attachments/${(await upload.json()).id}/reveal`)).ok()).toBe(true);

  for (const role of ['player', 'viewer'] as const) {
    const page = await openHome(browser, role);
    const rail = page.getByTestId('dashboard-session-rail');
    await expect(rail.getByText('letter.png').first()).toBeVisible();
    await expect(rail.getByText(/nothing/i)).toHaveCount(0);
    await expect(rail.getByText(LINE)).toBeVisible();
    await page.context().close();
  }
});

test('each button leads the DM straight to the form, and the map button to the ways to get a map', async ({ browser }) => {
  const page = await openHome(browser, 'dm');
  const targets = {
    'Plan a session': () => page.getByRole('button', { name: 'Schedule', exact: true }),
    'Add a character': () => page.getByLabel('Character name'),
    'Add a quest': () => page.getByRole('button', { name: /Create quest/i }),
    'Add an NPC': () => page.getByRole('button', { name: 'Create', exact: true }),
    'Add a place': () => page.getByLabel('Location name'),
    'Add a map': () => page.getByTestId('generate-map-toggle'),
  };
  for (const [name, target] of Object.entries(targets)) {
    await page.goto(`/c/${campaignId}`);
    await page.getByRole('region', { name: 'Add to your campaign' }).getByRole('link', { name }).click();
    await expect(target().first(), name).toBeVisible();
  }
  await expect(page.getByRole('button', { name: /Drop a map image/ })).toBeVisible();
  await page.context().close();
});

test('a panel appears with its first entry, its button goes, and no gap is left beside it', async ({ browser }) => {
  await add('/locations', { name: 'Harbor', status: 'explored' });
  await add('/quests', { title: 'Find the bell', hidden: false });

  const dmPage = await openHome(browser, 'dm');
  await expect(dmPage.getByRole('region', { name: 'Add to your campaign' }).getByRole('link')).toHaveText(
    ['Plan a session', 'Add a character', 'Add an NPC', 'Add a map'],
  );
  await expect(dmPage.getByRole('main').getByRole('link', { name: 'Find the bell' }).first()).toBeVisible();
  // Places without a map are a list, not an empty field; the upload is on the Locations page.
  const map = dmPage.getByTestId('dashboard-map');
  await expect(map.getByRole('link', { name: /Harbor/ })).toBeVisible();
  await expect(map.getByTestId('region-map-surface')).toHaveCount(0);
  await expect(map.locator('input[type="file"]')).toHaveCount(0);
  await dmPage.context().close();

  // Nothing for the left rail: the world column starts where the rail would.
  const viewer = await openHome(browser, 'viewer');
  await expect(viewer.getByTestId('dashboard-session-rail')).toBeHidden();
  const deck = (await viewer.locator('.cf-dashboard-deck').boundingBox())!;
  const world = (await viewer.getByTestId('dashboard-map').boundingBox())!;
  expect(Math.abs(world.x - deck.x)).toBeLessThanOrEqual(1);
  await expect(viewer.getByText(LINE)).toHaveCount(0);
  await viewer.context().close();
});

test('the card is in Arabic, fits a 320px phone and has no accessibility faults', async ({ browser }) => {
  const page = await openHome(browser, 'dm', SMALL_PHONE, 'ar');
  const card = page.getByRole('region', { name: 'أضف إلى حملتك' });
  await expect(card.getByRole('link')).toHaveCount(6);
  expect(await card.innerText()).not.toMatch(/[A-Za-z]/);
  for (const link of await card.getByRole('link').all()) {
    expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  const scan = await new AxeBuilder({ page }).include('.cf-dashboard-deck').analyze();
  expect(scan.violations.map((v) => v.id)).toEqual([]);
  await page.context().close();
});
