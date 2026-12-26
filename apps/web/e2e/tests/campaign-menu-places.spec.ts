import { expect, test, type Page } from '@playwright/test';
import { assertAxeClean, createAxeBuilder } from '../lib/axe';
import { restoreSeedEncounter, seed, stateFor } from './seed';

/**
 * Issue #2300 — the campaign menu is a short list of places, the same on a computer and a phone.
 * `campaign-nav.unit.spec.ts` checks which pages each place holds; this checks that a person can
 * get to every one of them.
 */

type Role = 'dm' | 'player' | 'viewer';

const PLACES: Record<Role, Record<string, string[]>> = (() => {
  const member = {
    Home: ['', '/session-zero'],
    Play: ['/encounters', '/compendium'],
    Party: ['/party', '/inventory'],
    World: ['/quests', '/locations', '/npcs', '/factions'],
    Journal: ['/sessions', '/timeline', '/notes', '/proposals'],
  };
  return {
    player: member,
    viewer: member,
    dm: {
      ...member,
      Play: ['/encounters', '/screen?from=', '/compendium'],
      World: [...member.World, '/storylines'],
      Journal: ['/sessions', '/timeline', '/notes'],
      Review: ['/proposals', '/inbox', '/moderation'],
      Settings: ['/settings', '/members', '/audit', '/trash', '/library'],
    },
  };
})();

/** Its pages are tabs on the page (review-tabs.spec.ts), so the menu has one line for it. */
const TABS = 'Review';

const menu = (page: Page) => page.getByRole('navigation', { name: 'Campaign menu' });
/** A place's link. Its name ends in a number while something waits there ("Review 3"). */
const place = (page: Page, name: string) =>
  menu(page).getByRole('link', { name: new RegExp(`^${name}( \\d+)?$`) });
const strip = (page: Page) => page.locator('.cf-place-strip');
const url = (path: string) => `/c/${seed().campaignId}${path === '/screen?from=' ? `/screen?from=/c/${seed().campaignId}/encounters` : path}`;
const at = (path: string) => new RegExp(`${url(path)}$`);

async function hrefs(page: Page, selector: string): Promise<string[]> {
  return page.locator(selector).evaluateAll((links) => links.map((a) => a.getAttribute('href')!));
}

/** The strip is one line high, and the page's own link is inside it. */
async function expectStripFits(page: Page, what: string) {
  const box = await strip(page).evaluate((el) => {
    const s = el.getBoundingClientRect();
    const c = el.querySelector('[aria-current="page"]')?.getBoundingClientRect();
    return {
      height: s.height,
      currentIn: !!c && c.left >= s.left - 1 && c.right <= s.right + 1,
      pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
  expect(box.height, `${what}: one line`).toBeLessThanOrEqual(46);
  expect(box.currentIn, `${what}: current page in view`).toBe(true);
  expect(box.pageOverflow, `${what}: the page itself does not scroll sideways`).toBeLessThanOrEqual(0);
}

/** Review opens the tab where something waits. Other specs leave things there. */
async function nothingWaits(page: Page) {
  const empty = { json: { items: [], total: 0, hasMore: false, nextCursor: null, limit: 1 } };
  await page.route('**/inbox?limit=1', (route) => route.fulfill(empty));
  await page.route('**/moderation/reports?status=*', (route) => route.fulfill(empty));
  await page.route('**/proposals?status=pending', (route) => route.fulfill({ json: [] }));
}

for (const role of ['dm', 'player', 'viewer'] as const) {
  test.describe(`campaign menu, ${role}`, () => {
    test.use({ storageState: stateFor(role) });

    test('computer: each place opens its first page and lists its pages, all without scrolling', async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await nothingWaits(page);
      await page.goto(url(''));
      const names = Object.keys(PLACES[role]);
      for (const [i, name] of names.entries()) {
        const paths = PLACES[role][name];
        const link = place(page, name);
        // Every other place by keyboard.
        if (i % 2 === 0) await link.click();
        else {
          await link.focus();
          await page.keyboard.press('Enter');
        }
        await expect(page).toHaveURL(at(paths[0]));
        await expect(link).toHaveAttribute('aria-current', 'true');
        const pages = menu(page).getByRole('group', { name, exact: true });
        await expect(menu(page).getByRole('group')).toHaveCount(name === TABS ? 0 : 1);
        if (name !== TABS) {
          await expect(pages.locator('[aria-current="page"]')).toHaveCount(1);
          expect(await pages.locator('a').evaluateAll((as) => as.map((a) => a.getAttribute('href')))).toEqual(paths.map(url));
        }
        for (const other of names) {
          await expect(place(page, other)).toBeInViewport({ ratio: 1 });
        }
      }
      await expect(strip(page)).toHaveCount(0);
    });

    test('phone: the bar opens each place and the strip its pages', async ({ page }) => {
      await page.setViewportSize({ width: 320, height: 640 });
      await page.route('**/encounters?status=running', (route) => route.fulfill({ json: [] }));
      await nothingWaits(page);
      await page.goto(url(''));
      const bar = page.locator('.cf-tabbar');
      for (const name of ['Home', 'Play', 'Party', 'World', 'Journal']) {
        const paths = PLACES[role][name];
        await bar.getByRole('link', { name, exact: true }).click();
        await expect(page).toHaveURL(at(paths[0]));
        await expect(bar.getByRole('link', { name, exact: true })).toHaveAttribute('aria-current', 'true');
        expect(await hrefs(page, '.cf-place-strip a')).toEqual(paths.map(url));
        // Cast is a full-screen page of its own, outside the campaign's frame.
        for (const path of paths.filter((p) => !p.startsWith('/screen'))) {
          await strip(page).locator(`a[href="${url(path)}"]`).click();
          await expect(page).toHaveURL(at(path));
          await expect(strip(page).locator('[aria-current="page"]')).toHaveAttribute('href', url(path));
          await expectStripFits(page, `${name}${path}`);
        }
      }

      // More holds the rest.
      await bar.getByRole('button', { name: /^More/ }).click();
      const sheet = page.getByRole('dialog', { name: 'More navigation' });
      await expect(sheet).toBeVisible();
      const expected = role === 'dm'
        ? [PLACES.dm.Review[0], ...PLACES.dm.Settings]
        : ['/moderation', '/members'];
      const campaignLinks = (await hrefs(page, '[role="dialog"] a')).filter((h) => h.startsWith('/c/'));
      expect(campaignLinks).toEqual(expected.map(url));
      await sheet.locator(`a[href="${url('/members')}"]`).click();
      await expect(page).toHaveURL(at('/members'));
      await expect(sheet).toHaveCount(0);
    });
  });
}

test.describe('campaign menu, phone details', () => {
  test.use({ storageState: stateFor('dm'), viewport: { width: 390, height: 844 } });

  test('More says how much waits for review', async ({ page }) => {
    const { campaignId } = seed();
    let waiting = 2;
    await page.route(`**/campaigns/${campaignId}/inbox?limit=1`, (route) =>
      route.fulfill({ json: { items: [], total: waiting, limit: 1, offset: 0 } }));
    await page.route(`**/campaigns/${campaignId}/proposals?status=pending`, (route) =>
      route.fulfill({ json: waiting ? [{ id: 1 }] : [] }));
    await page.route(`**/campaigns/${campaignId}/moderation/reports?*`, (route) =>
      route.fulfill({ json: { items: [], total: waiting && route.request().url().includes('status=open') ? 1 : 0 } }));
    await page.goto(url('/party'));
    const more = page.locator('.cf-tabbar').getByRole('button');
    await expect(more).toHaveAccessibleName('More Waiting for review: 4');
    await expect(more.locator('.cf-tabbar-count')).toHaveText('4');
    await expect(more.locator('.cf-tabbar-count')).toBeInViewport({ ratio: 1 });
    // Four digits do not fit at 320 px.
    waiting = 1232;
    await page.setViewportSize({ width: 320, height: 640 });
    await page.reload();
    await expect(more).toHaveAccessibleName('More Waiting for review: 1234');
    await expect(more.locator('.cf-tabbar-count')).toHaveText('99+');
    await expect(more.locator('.cf-tabbar-count')).toBeInViewport({ ratio: 1 });
    waiting = 0;
    await page.locator('.cf-tabbar').getByRole('link', { name: 'World', exact: true }).click();
    await expect(more).toHaveAccessibleName('More');
    await expect(more.locator('.cf-tabbar-count')).toHaveCount(0);
  });

  test('during a fight Live takes the slot of Play, and More lists the pages of Play', async ({ page }) => {
    await restoreSeedEncounter();
    await page.goto(url('/party'));
    await expect(page.getByTestId('tabbar-live')).toBeVisible();
    await page.locator('.cf-tabbar').getByRole('button', { name: /^More/ }).click();
    const sheet = page.getByRole('dialog', { name: 'More navigation' });
    for (const path of PLACES.dm.Play) {
      await expect(sheet.locator(`a[href="${url(path)}"]`)).toBeVisible();
    }
    await sheet.getByRole('link', { name: 'Compendium', exact: true }).click();
    // Only the fight itself is Live. Its other pages are in More, and the strip names the page.
    const current = page.locator('.cf-tabbar [aria-current]');
    for (const path of ['/compendium', '/encounters', '/table']) {
      if (path !== '/compendium') await page.goto(url(path));
      await expect(page).toHaveURL(at(path));
      await expect(page.getByTestId('tabbar-live')).toBeVisible();
      await expect(current).toHaveCount(1);
      await expect(current).toHaveText(/More/);
    }
    await page.goto(url(`/encounters/${seed().encounterId}`));
    await expect(page.getByTestId('tabbar-live')).toHaveAttribute('aria-current', 'true');
    await expect(current).toHaveCount(1);
  });

  test('late counts do not push the current page out of the strip, unless the reader scrolled', async ({ page }) => {
    let answer = () => {};
    const held = new Promise<void>((resolve) => { answer = resolve; });
    await page.route(`**/campaigns/${seed().campaignId}/trash`, async (route) => {
      await held;
      await route.fulfill({ json: Array.from({ length: 12 }, (_, id) => ({ id })) });
    });
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto(url('/library'));
    const count = strip(page).locator('.tag');
    await expect(strip(page).locator('[aria-current="page"]')).toBeInViewport({ ratio: 1 });
    await expect(count).toHaveCount(0);
    answer();
    await expect(count).toHaveText('12');
    await expectStripFits(page, 'with the count');

    let answerAgain = () => {};
    const heldAgain = new Promise<void>((resolve) => { answerAgain = resolve; });
    await page.route(`**/campaigns/${seed().campaignId}/trash`, async (route) => {
      await heldAgain;
      await route.fulfill({ json: [{ id: 1 }] });
    });
    await page.reload();
    await expect(strip(page).locator('[aria-current="page"]')).toBeInViewport({ ratio: 1 });
    await strip(page).hover();
    await page.mouse.wheel(-600, 0);
    const left = () => strip(page).evaluate((el) => el.scrollLeft);
    await expect.poll(left).toBe(0);
    answerAgain();
    await expect(count).toHaveText('1');
    await page.waitForTimeout(300);
    expect(await left()).toBe(0);
  });

  test('an arrow marks each edge of the strip that hides links', async ({ page }) => {
    await page.setViewportSize({ width: 393, height: 852 });
    await page.goto(url('/settings'));
    await expect(strip(page).locator('[aria-current="page"]')).toBeVisible();
    const arrows = () => strip(page).evaluate((el) =>
      ['::before', '::after'].map((edge) => parseFloat(getComputedStyle(el.parentElement!, edge).width)));
    await expect.poll(arrows).toEqual([0, 18]);
    await strip(page).hover();
    await page.mouse.wheel(600, 0);
    await expect.poll(arrows).toEqual([18, 0]);
    // Everything fits: no arrow.
    await page.goto(url('/party'));
    await expect(strip(page).locator('a')).toHaveCount(2);
    await expect.poll(arrows).toEqual([0, 0]);
  });

  test('low window: the side menu keeps a pressed place and its page in view', async ({ page }) => {
    await page.setViewportSize({ width: 812, height: 375 });
    await page.goto(url('/storylines'));
    for (const name of ['Journal', 'World', 'Review', 'World', 'Settings', 'Journal']) {
      await place(page, name).click();
      await expect(place(page, name)).toHaveAttribute('aria-current', 'true');
      await expect(place(page, name)).toBeInViewport({ ratio: 1 });
      if (name !== TABS) await expect(menu(page).locator('[aria-current="page"]')).toBeInViewport({ ratio: 1 });
    }
  });

  test('low window: the side menu shows the current page after a late AI table link and a turned phone', async ({ page }) => {
    let answer = () => {};
    const held = new Promise<void>((resolve) => { answer = resolve; });
    await page.route(`**/campaigns/${seed().campaignId}/ai-dm`, async (route) => {
      const response = await route.fetch();
      await held;
      await route.fulfill({ response, json: { ...await response.json(), enabled: true, mode: 'driver' } });
    });
    const current = menu(page).locator('[aria-current="page"]');
    // So low that the menu ends right below the last page of Play.
    await page.setViewportSize({ width: 812, height: 900 });
    await page.goto(url('/compendium'));
    // The DM's pages join the menu a moment after the others and move this one down.
    await expect(menu(page).getByRole('link', { name: 'Cast', exact: true })).toBeVisible();
    const box = (await current.boundingBox())!;
    await page.setViewportSize({ width: 812, height: Math.ceil(box.y + box.height) + 8 });
    await expect(current).toBeInViewport({ ratio: 1 });
    answer();
    await expect(menu(page).getByRole('link', { name: 'AI table', exact: true })).toBeVisible();
    await expect(current).toBeInViewport({ ratio: 1 });

    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(url('/library'));
    await expect(strip(page)).toBeVisible();
    await page.setViewportSize({ width: 812, height: 375 });
    await expect(current).toHaveAttribute('href', url('/library'));
    await expect(current).toBeInViewport({ ratio: 1 });
  });

  test('side menu: a name beside a long count is not cut off', async ({ page }) => {
    await page.route(`**/campaigns/${seed().campaignId}/inbox?limit=1`, (route) =>
      route.fulfill({ json: { items: [], total: 1234, limit: 1, offset: 0 } }));
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(url('/party'));
    const review = place(page, 'Review');
    await expect(review).toContainText(/12\d\d/);
    expect(await review.getByText('Review', { exact: true }).evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    expect((await review.boundingBox())!.height).toBeLessThanOrEqual(36);
  });

  test('no strip where it has nothing to offer, and none on paper', async ({ page }) => {
    const { encounterId } = seed();
    await page.goto(url(`/encounters/${encounterId}`));
    await expect(page.getByTestId('encounter-vtt-header')).toBeVisible();
    await expect(strip(page)).toHaveCount(0);
    await page.goto(url('/table'));
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(strip(page)).toHaveCount(0);
    await page.goto(url('/search'));
    await expect(page.getByRole('heading', { level: 1, name: 'Search' })).toBeVisible();
    await expect(strip(page)).toHaveCount(0);
    await page.goto(url('/quests'));
    await expect(strip(page)).toBeVisible();
    await page.emulateMedia({ media: 'print' });
    await expect(strip(page)).toBeHidden();
  });

  test('Arabic: the strip runs from right to left and shows the current page', async ({ page }) => {
    await page.addInitScript(() =>
      localStorage.setItem('cf.lang', JSON.stringify({ version: 1, mode: 'language', locale: 'ar' })));
    await page.setViewportSize({ width: 320, height: 640 });
    // Storylines is last, and out of view until the strip scrolls to it.
    await page.goto(url('/storylines'));
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    const texts = strip(page).locator('a');
    await expect(texts).toHaveText(['المهام', 'الأماكن', 'الشخصيات غير اللاعبة', 'الفصائل', 'خطوط القصة']);
    expect(await strip(page).evaluate((el) => el.scrollLeft)).toBeLessThan(0);
    await expectStripFits(page, 'Arabic');
    const x = await texts.evaluateAll((as) => as.map((a) => a.getBoundingClientRect().left));
    expect([...x].sort((a, b) => b - a)).toEqual(x);
    const bar = page.locator('.cf-tabbar').locator('a, button');
    await expect(bar).toHaveCount(6);
    // Arabic fonts differ in width from system to system, so also with wider letters than here.
    for (const letterWidth of ['11px', '14px']) {
      await bar.evaluateAll((items, size) => items.forEach((el) => { (el as HTMLElement).style.fontSize = size; }), letterWidth);
      for (const item of await bar.all()) {
        expect(await item.evaluate((el) => el.scrollWidth - el.clientWidth), letterWidth).toBeLessThanOrEqual(0);
        await expect(item).toHaveText(/^[^A-Za-z]+$/);
      }
    }
  });

  test('Settings opens with the strip in view', async ({ page }) => {
    // The page scrolls to its first section, more than once while it loads; the last pass is after a second.
    await page.goto(url('/settings'));
    await expect(strip(page)).toBeVisible();
    await page.waitForTimeout(1500);
    await expect(strip(page).getByRole('link', { name: 'Campaign settings', exact: true })).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
  });

  test('menu, strip and bar pass the accessibility scan', async ({ page }) => {
    await page.goto(url('/quests'));
    await expect(strip(page)).toBeVisible();
    assertAxeClean(await createAxeBuilder(page).include('.cf-place-strip').include('.cf-tabbar').analyze());
    await page.setViewportSize({ width: 1440, height: 900 });
    assertAxeClean(await createAxeBuilder(page).include('aside').analyze());
  });
});
