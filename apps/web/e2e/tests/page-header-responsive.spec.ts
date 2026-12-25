import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { seed, stateFor } from './seed';

/**
 * Responsive page headers (issue #707).
 *
 * Crowded list hubs must keep a visible primary action at ≥44×44 CSS px, park
 * secondary actions in an accessible overflow menu on narrow / high-zoom
 * viewports, and reflow without horizontal scrolling at the 320px / 400%-zoom
 * equivalent (plus landscape + large text).
 */

async function assertNoHorizontalOverflow(page: Page, maxWidth: number) {
  const metrics = await page.evaluate(() => ({
    viewportWidth: document.documentElement.clientWidth,
    documentWidth: document.documentElement.scrollWidth,
  }));
  expect(metrics.viewportWidth).toBeLessThanOrEqual(maxWidth);
  expect(metrics.documentWidth).toBeLessThanOrEqual(metrics.viewportWidth);
}

async function assertMinTarget(locator: ReturnType<Page['locator']>, label: string) {
  const box = await locator.boundingBox();
  expect(box, label).not.toBeNull();
  expect(box!.width, `${label} width`).toBeGreaterThanOrEqual(44);
  expect(box!.height, `${label} height`).toBeGreaterThanOrEqual(44);
}

test.describe('responsive page headers', () => {
  test.use({ storageState: stateFor('dm') });

  test('Party header stacks at 320px with 44px primary and overflow secondary', async ({ page }) => {
    const { campaignId } = seed();
    await page.setViewportSize({ width: 320, height: 720 });
    await page.goto(`/c/${campaignId}/party`);

    const header = page.getByTestId('page-header');
    await expect(header.getByRole('heading', { name: 'Party' })).toBeVisible();

    const primary = header.getByTestId('page-header-primary').getByRole('button', { name: '+ New character' });
    await expect(primary).toBeVisible();
    await assertMinTarget(primary, 'New character');

    // Secondary "Award XP" collapses into the overflow menu on narrow layouts.
    await expect(header.getByTestId('page-header-overflow')).toBeVisible();
    await expect(header.getByTestId('page-header-secondary-inline')).toBeHidden();
    await assertMinTarget(header.getByTestId('page-header-overflow'), 'More actions');

    await header.getByTestId('page-header-overflow').click();
    const menu = page.getByTestId('page-header-overflow-menu');
    await expect(menu).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: /Award XP/ })).toBeVisible();
    await assertMinTarget(menu.getByRole('menuitem', { name: /Award XP/ }), 'Award XP menuitem');

    // Menu stays inside the viewport.
    const menuBox = await menu.boundingBox();
    expect(menuBox).not.toBeNull();
    expect(menuBox!.x).toBeGreaterThanOrEqual(0);
    expect(menuBox!.x + menuBox!.width).toBeLessThanOrEqual(320);

    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(header.getByTestId('page-header-overflow')).toBeFocused();

    await assertNoHorizontalOverflow(page, 320);
  });

  test('Sessions header keeps primary visible and parks Trash in overflow at high zoom', async ({ page }) => {
    const { campaignId } = seed();
    // 1280 CSS px → 320 CSS px is the WCAG 400% reflow equivalent.
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 320,
      height: 720,
      deviceScaleFactor: 4,
      mobile: false,
    });
    await page.goto(`/c/${campaignId}/sessions`);

    const header = page.getByTestId('page-header');
    const primary = header.getByTestId('page-header-primary').getByRole('button', { name: '+ Add recap' });
    await expect(primary).toBeVisible();
    await assertMinTarget(primary, 'Add recap');

    await header.getByTestId('page-header-overflow').click();
    const menu = page.getByTestId('page-header-overflow-menu');
    await expect(menu.getByRole('menuitem', { name: 'Trash' })).toBeVisible();

    await assertNoHorizontalOverflow(page, 320);
    expect(await page.evaluate(() => window.devicePixelRatio)).toBe(4);

    const accessibilityScan = await new AxeBuilder({ page }).include('[data-testid="page-header"]').analyze();
    expect(accessibilityScan.violations).toEqual([]);
  });

  test('Locations header reflows long labels in landscape with large text', async ({ page }) => {
    const { campaignId } = seed();
    await page.setViewportSize({ width: 640, height: 360 });
    await page.goto(`/c/${campaignId}/locations`);

    await page.evaluate(() => {
      document.documentElement.style.fontSize = '20px';
      document.documentElement.setAttribute('data-reading-mode', 'large');
    });

    const header = page.getByTestId('page-header');
    await expect(header.getByRole('heading', { name: /World/ })).toBeVisible();
    await expect(header.getByText('Locations', { exact: true })).toBeVisible();

    // 640 CSS px is above the 40rem (640px) inline breakpoint at default root
    // font size, but large text + long translated labels still must not force
    // document-level horizontal scroll.
    const primary = header.getByRole('button', { name: '+ New location' });
    await expect(primary).toBeVisible();
    await assertMinTarget(primary, 'New location');

    await assertNoHorizontalOverflow(page, 640);
  });

  // Issue #2324 — every page shares one title style, one start and a normal height on a phone.
  for (const width of [390, 1440, 1900]) {
    test(`page titles look and start the same at ${width}px`, async ({ page }) => {
      const { campaignId, navigation } = seed();
      await page.setViewportSize({ width, height: 844 });
      const campaignPages = [
        '', '/quests', '/npcs', '/party', '/inventory', '/sessions', '/timeline', '/session-zero',
        '/storylines', '/encounters', '/compendium', '/library', '/notes', '/members', '/audit',
        '/proposals', '/moderation', '/search', '/settings', '/trash', `/quests/${navigation.questId}`,
        `/characters/${navigation.characterId}`,
      ].map((path) => `/c/${campaignId}${path}`);
      // Home and account pages have no side menu, so on a computer they form a group of their own.
      const first: Record<string, unknown> = {};
      for (const path of ['/', '/preferences', '/notifications', '/tokens', '/credits', ...campaignPages]) {
        await page.goto(path);
        const header = page.locator('main').getByTestId('page-header');
        await expect(header.locator('h1'), path).toBeVisible();
        const look = await header.locator('h1').evaluate((h1) => {
          const { fontFamily, fontSize, fontWeight } = getComputedStyle(h1);
          return { left: Math.round(h1.getBoundingClientRect().left), fontFamily, fontSize, fontWeight };
        });
        const group = path.startsWith('/c/') ? 'campaign' : 'other';
        first[group] ??= look;
        expect(look, path).toEqual(first[group]);
        // The box is only as tall as what is in it.
        const slack = await header.evaluate((el) => {
          const bottoms = Array.from(el.querySelectorAll('h1, p, a, button, span')).map((n) => n.getBoundingClientRect().bottom);
          return el.getBoundingClientRect().bottom - Math.max(...bottoms);
        });
        expect(slack, `${path} empty space under the title`).toBeLessThan(16);
        // No page is pushed against the far edge on a computer.
        const gaps = await page.locator('main .cf-page').evaluate((el) => {
          const box = el.getBoundingClientRect();
          const main = el.closest('main')!.getBoundingClientRect();
          return { start: box.left - main.left, end: main.right - box.right };
        });
        expect(gaps.end, `${path} space at the far edge`).toBeGreaterThanOrEqual(gaps.start - 1);
      }

      // "New campaign" opens over Home and starts at the same edge.
      await page.goto('/');
      await page.getByRole('button', { name: /New campaign/ }).click();
      const title = page.getByRole('heading', { name: 'New campaign', level: 1 });
      await expect(title).toBeVisible();
      expect(await title.evaluate((h1) => Math.round(h1.getBoundingClientRect().left))).toBe(
        (first.other as { left: number }).left,
      );
    });
  }

  test('Library rows fit on phones, all with the buttons below the name', async ({ page }) => {
    const { campaignId } = seed();
    await page.goto(`/c/${campaignId}/library`);
    const buttons = page.getByRole('button', { name: 'Save template' });
    await expect(buttons.first()).toBeVisible();
    for (const width of [320, 375, 430]) {
      await page.setViewportSize({ width, height: 812 });
      await assertNoHorizontalOverflow(page, width);
      const beside = await buttons.evaluateAll((all) =>
        all.filter((b) => b.getBoundingClientRect().top < b.closest('span')!.previousElementSibling!.getBoundingClientRect().bottom).length);
      expect(beside, `rows with the buttons beside the name at ${width}px`).toBe(0);
    }
  });

  test('wide Party header shows secondary inline and hides overflow', async ({ page }) => {
    const { campaignId } = seed();
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.goto(`/c/${campaignId}/party`);

    const header = page.getByTestId('page-header');
    await expect(header.getByTestId('page-header-secondary-inline')).toBeVisible();
    await expect(header.getByRole('button', { name: /Award XP/ })).toBeVisible();
    await expect(header.getByTestId('page-header-overflow')).toBeHidden();
    await assertMinTarget(header.getByRole('button', { name: '+ New character' }), 'New character wide');
    await assertMinTarget(header.getByRole('button', { name: /Award XP/ }), 'Award XP wide');
  });
});
