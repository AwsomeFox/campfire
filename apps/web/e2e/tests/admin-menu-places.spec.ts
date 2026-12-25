import { expect, test, type Page } from '@playwright/test';
import { assertAxeClean, createAxeBuilder } from '../lib/axe';
import { stateFor } from './seed';

/**
 * Issue #2358 — the server admin menu is four places, built from the parts of the campaign menu.
 * `campaign-nav.unit.spec.ts` checks which pages each place holds; this checks that an admin can
 * get to every one of them on a computer and on a phone.
 */

const PLACES: Record<string, string[]> = {
  Overview: ['/admin', '/admin/campaigns', '/admin/reports'],
  'People and sign-in': ['/admin/users', '/admin/auth'],
  'Rules and AI': ['/admin/rules', '/admin/ai'],
  Data: ['/admin/storage', '/admin/audit'],
};
const names = Object.keys(PLACES);
const at = (path: string) => new RegExp(`${path}$`);

const menu = (page: Page) => page.getByRole('navigation', { name: 'Server admin', exact: true });
const strip = (page: Page) => page.locator('.cf-place-strip');
const hrefs = (page: Page, selector: string) =>
  page.locator(selector).evaluateAll((links) => links.map((a) => a.getAttribute('href')));

test.describe('server admin menu', () => {
  test.use({ storageState: stateFor('admin') });

  test('computer: four places, and the open one lists its pages', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/admin');
    for (const name of names) {
      // A place comes before its pages, and "Overview" is the name of both.
      await menu(page).getByRole('link', { name, exact: true }).first().click();
      await expect(page).toHaveURL(at(PLACES[name][0]));
      const pages = menu(page).getByRole('group', { name, exact: true });
      await expect(pages).toBeVisible();
      await expect(menu(page).getByRole('group')).toHaveCount(1);
      await expect(menu(page).locator('[aria-current="true"]')).toHaveText(name);
      await expect(menu(page).getByRole('link')).toHaveCount(names.length + PLACES[name].length);
      for (const path of PLACES[name]) {
        await pages.locator(`a[href="${path}"]`).click();
        await expect(page).toHaveURL(at(path));
        await expect(menu(page).locator('[aria-current="page"]')).toHaveAttribute('href', path);
        await expect(page.locator('main').getByRole('heading', { level: 1 })).toBeVisible();
      }
    }
    await expect(strip(page)).toHaveCount(0);
    assertAxeClean(await createAxeBuilder(page).include('aside').analyze());
  });

  test('phone: the account menu opens each place and the strip its pages', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto('/admin');
    for (const name of names) {
      await page.getByRole('button', { name: 'Account menu' }).click();
      const account = page.getByRole('menu', { name: 'Account menu' });
      await account.getByRole('menuitem', { name, exact: true }).click();
      await expect(account).toHaveCount(0);
      await expect(page).toHaveURL(at(PLACES[name][0]));
      // The address changes before the page has loaded, so the strip follows a moment later.
      await expect.poll(() => hrefs(page, '.cf-place-strip a')).toEqual(PLACES[name]);
      for (const path of PLACES[name]) {
        await strip(page).locator(`a[href="${path}"]`).click();
        await expect(page).toHaveURL(at(path));
        await expect(strip(page).locator('[aria-current="page"]')).toHaveAttribute('href', path);
        await expect(strip(page).locator('[aria-current="page"]')).toBeInViewport({ ratio: 1 });
      }
      if (name === 'Overview') {
        // A long line of the activity list must not make the page wider than the phone.
        await strip(page).locator('a[href="/admin"]').click();
        await expect(page.getByRole('heading', { name: 'Recent admin activity' })).toBeVisible();
        await expect(page.locator('main code').first()).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      }
    }
    await page.getByRole('button', { name: 'Account menu' }).click();
    await expect(page.getByRole('menuitem', { name: 'Data', exact: true })).toHaveAttribute('aria-current', 'true');
    assertAxeClean(await createAxeBuilder(page).include('.cf-place-strip').analyze());
  });

  test('the overview page links to the other pages under the same four places', async ({ page }) => {
    await page.goto('/admin');
    for (const name of names) {
      const section = page.locator('main').getByRole('region', { name, exact: true });
      await expect(section).toBeVisible();
      expect(await section.locator('a').evaluateAll((links) => links.map((a) => a.getAttribute('href'))))
        .toEqual(PLACES[name].filter((path) => path !== '/admin'));
    }
  });

  test('Arabic: the places and the pages have Arabic names', async ({ page }) => {
    await page.addInitScript(() =>
      localStorage.setItem('cf.lang', JSON.stringify({ version: 1, mode: 'language', locale: 'ar' })));
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/admin/auth');
    const links = page.getByRole('navigation', { name: 'إدارة الخادم', exact: true }).getByRole('link');
    await expect(links).toHaveText([
      'نظرة عامة', 'الأشخاص وتسجيل الدخول', 'المستخدمون', 'تسجيل الدخول', 'القواعد والذكاء الاصطناعي', 'البيانات',
    ]);
    // On a phone the menu opens inside the window, which starts at the other side.
    await page.setViewportSize({ width: 320, height: 640 });
    await page.locator('header button[aria-haspopup="menu"]').click();
    await expect(page.getByRole('menuitem', { name: 'البيانات', exact: true })).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole('menu')).toBeInViewport({ ratio: 1 });
  });
});

test.describe('server admin menu, for someone who is not an admin', () => {
  test.use({ storageState: stateFor('dm') });

  test('shows no places and no strip', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/admin/users');
    await expect(page.getByText('Server admins only')).toBeVisible();
    await expect(menu(page)).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByRole('button', { name: 'Account menu' })).toBeVisible();
    await expect(strip(page)).toHaveCount(0);
  });
});
