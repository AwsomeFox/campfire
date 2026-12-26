/**
 * A new player's first step on Home is one card: "Make your character" (#2270).
 *
 * Every test uses its own campaign, because the seeded player already has a character.
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, request, test, type APIRequestContext, type Browser } from '@playwright/test';
import { stateFor } from './seed';

const PHONE = { width: 375, height: 812 };
const SMALL_PHONE = { width: 320, height: 640 };

let dm: APIRequestContext;
let campaignId: number;

async function ok(api: APIRequestContext, path: string, data: object) {
  const res = await api.post(`/api/v1${path}`, { data });
  expect(res.ok(), await res.text()).toBe(true);
  return res.json();
}

/** A campaign that has already been played: a teammate's character and a session recap. */
test.beforeEach(async ({ baseURL }) => {
  dm = await request.newContext({ baseURL, storageState: stateFor('dm') });
  campaignId = (await ok(dm, '/campaigns', { name: 'E2E — First step' })).id;
  for (const role of ['player', 'viewer'] as const) {
    const api = await request.newContext({ baseURL, storageState: stateFor(role) });
    const userId = (await (await api.get('/api/v1/me')).json()).user.id;
    await api.dispose();
    await ok(dm, `/campaigns/${campaignId}/members`, { userId, role });
  }
  await ok(dm, `/campaigns/${campaignId}/sessions`, { number: 1, title: 'The first night', playedAt: '2026-01-02' });
});

test.afterEach(async () => {
  await dm.delete(`/api/v1/campaigns/${campaignId}`);
  await dm.dispose();
});

async function openHome(browser: Browser, role: 'dm' | 'player' | 'viewer', viewport = PHONE, lang = 'en') {
  const context = await browser.newContext({ storageState: stateFor(role), viewport });
  await context.addInitScript((locale) => {
    localStorage.setItem('cf.lang', JSON.stringify({ version: 1, mode: 'language', locale }));
  }, lang);
  const page = await context.newPage();
  await page.goto(`/c/${campaignId}`);
  await expect(page.getByTestId('dashboard-session-rail')).toBeVisible();
  return page;
}

test('a player makes their character from the first card, by keyboard, and the card goes away', async ({ browser }) => {
  // A teammate's character must not count as the player's own.
  await ok(dm, `/campaigns/${campaignId}/characters`, { name: 'Bryn', level: 3, hpMax: 20, hpCurrent: 20 });
  const page = await openHome(browser, 'player');

  const card = page.getByRole('region', { name: 'Make your character' });
  const make = card.getByRole('link', { name: 'Make a character' });
  await expect(make).toBeInViewport({ ratio: 1 });

  // It leads the page, even above the news a new member gets about earlier sessions.
  const news = page.getByRole('region', { name: 'Since you were last here' });
  await expect(news).toBeVisible();
  const cardBox = (await card.boundingBox())!;
  expect(cardBox.y + cardBox.height).toBeLessThanOrEqual((await news.boundingBox())!.y);

  await make.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/c/${campaignId}/party\\?action=new$`));
  await expect(page.getByLabel('Character name')).toBeFocused();
  await page.keyboard.type('Wren');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('link', { name: 'Wren' }).first()).toBeVisible();

  await page.goto(`/c/${campaignId}`);
  await expect(page.getByTestId('dashboard-session-rail').getByRole('link', { name: /Wren/ })).toBeVisible();
  await expect(card).toHaveCount(0);
  await page.context().close();
});

test('an empty party offers a player one button and a DM the usual one', async ({ browser }) => {
  const newCharacterLinks = `main a[href="/c/${campaignId}/party?action=new"]`;

  const player = await openHome(browser, 'player');
  await expect(player.locator(newCharacterLinks)).toHaveText(['Make a character']);
  await player.context().close();

  const dmPage = await openHome(browser, 'dm');
  const add = dmPage.getByRole('region', { name: 'Add to your campaign' });
  await expect(add.getByRole('link', { name: 'Add a character' })).toHaveAttribute('href', `/c/${campaignId}/party?action=new`);
  await expect(dmPage.getByRole('region', { name: 'Make your character' })).toHaveCount(0);
  await dmPage.context().close();

  const viewer = await openHome(browser, 'viewer');
  await expect(viewer.getByRole('link', { name: /The first night/ }).first()).toBeVisible();
  await expect(viewer.locator(newCharacterLinks)).toHaveCount(0);
  await expect(viewer.getByRole('region', { name: 'Make your character' })).toHaveCount(0);
  await viewer.context().close();
});

test('an archived campaign does not ask a player for a character', async ({ browser }) => {
  const archived = await dm.patch(`/api/v1/campaigns/${campaignId}`, { data: { status: 'completed' } });
  expect(archived.ok(), await archived.text()).toBe(true);
  const page = await openHome(browser, 'player');
  await expect(page.getByRole('link', { name: /The first night/ }).first()).toBeVisible();
  await expect(page.getByRole('region', { name: 'Make your character' })).toHaveCount(0);
  await page.context().close();
});

test('the install hint and the offline notice come after the main content', async ({ browser }) => {
  for (const role of ['player', 'dm'] as const) {
    const page = await openHome(browser, role);
    const dice = (await page.getByTestId('dashboard-table-rail').boundingBox())!;
    const install = (await page.getByRole('region', { name: 'Install Campfire on this device' }).boundingBox())!;
    const offline = (await page.locator('[data-offline-pack]').boundingBox())!;
    expect(install.y, role).toBeGreaterThanOrEqual(dice.y + dice.height);
    expect(offline.y, role).toBeGreaterThanOrEqual(install.y + install.height);
    await page.context().close();
  }
});

test('the card and the offline notice are in Arabic and fit a 320px phone', async ({ browser }) => {
  const page = await openHome(browser, 'player', SMALL_PHONE, 'ar');
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');

  const card = page.getByRole('region', { name: 'أنشئ شخصيتك' });
  await expect(card.getByRole('link', { name: 'إنشاء شخصية' })).toBeInViewport({ ratio: 1 });
  expect(await card.innerText()).not.toMatch(/[A-Za-z]/);

  const offline = page.locator('[data-offline-pack]');
  await expect(offline.getByRole('button', { name: 'تنزيل للعمل دون اتصال' })).toBeVisible();
  expect(await offline.innerText()).not.toMatch(/[A-Za-z]/);

  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  const scan = await new AxeBuilder({ page }).include('main section[aria-labelledby]').analyze();
  expect(scan.violations.map((v) => v.id)).toEqual([]);
  await page.context().close();
});
