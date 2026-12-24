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

for (const role of ['dm', 'player', 'viewer'] as const) {
  test.describe(`campaign menu, ${role}`, () => {
    test.use({ storageState: stateFor(role) });

    test('computer: each place opens its first page and lists its pages, all without scrolling', async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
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
        await expect(menu(page).getByRole('group')).toHaveCount(1);
        await expect(pages.locator('[aria-current="page"]')).toHaveCount(1);
        expect(await pages.locator('a').evaluateAll((as) => as.map((a) => a.getAttribute('href')))).toEqual(paths.map(url));
        for (const other of names) {
          await expect(place(page, other)).toBeInViewport({ ratio: 1 });
        }
      }
      await expect(strip(page)).toHaveCount(0);
    });

    test('phone: the bar opens each place and the strip its pages', async ({ page }) => {
      await page.setViewportSize({ width: 320, height: 640 });
      await page.route('**/encounters?status=running', (route) => route.fulfill({ json: [] }));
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
        ? [...PLACES.dm.Review, ...PLACES.dm.Settings]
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
    let waiting = true;
    await page.route(`**/campaigns/${campaignId}/inbox?limit=1`, (route) =>
      route.fulfill({ json: { items: [], total: waiting ? 2 : 0, limit: 1, offset: 0 } }));
    await page.route(`**/campaigns/${campaignId}/proposals?status=pending`, (route) =>
      route.fulfill({ json: waiting ? [{ id: 1 }] : [] }));
    await page.goto(url('/party'));
    const more = page.locator('.cf-tabbar').getByRole('button');
    await expect(more).toHaveAccessibleName('More Waiting for review: 3');
    await expect(more.locator('.cf-tabbar-count')).toHaveText('3');
    await expect(more.locator('.cf-tabbar-count')).toBeInViewport({ ratio: 1 });
    waiting = false;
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
    await expect(page).toHaveURL(at('/compendium'));
  });

  test('no strip where it has nothing to offer, and none on paper', async ({ page }) => {
    const { encounterId } = seed();
    await page.goto(url(`/encounters/${encounterId}`));
    await expect(page.getByTestId('encounter-vtt-header')).toBeVisible();
    await expect(strip(page)).toHaveCount(0);
    await page.goto(url('/table'));
    await expect(page.locator('.cf-tabbar').getByRole('link', { name: /^(Play|Live)/ })).toHaveAttribute('aria-current', 'true');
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
