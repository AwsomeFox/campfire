import AxeBuilder from '@axe-core/playwright';
import { expect, request, test } from '@playwright/test';
import { validateHeadingOutline } from '../../src/lib/headingOutline';
import { CREDS } from '../global-setup';
import { seed, stateFor } from './seed';

/**
 * Issue #457 — Quests, Storylines, Timeline, and Admin Users expose one
 * descriptive h1 per route, ordered section headings, and meaningful record
 * headings without duplicate adjacent titles.
 */

test.describe('Page heading hierarchy (#457)', () => {
  test.use({ storageState: stateFor('dm') });

  test('campaign quests, storylines, and timeline keep a valid outline', async ({ page }) => {
    const { campaignId } = seed();

    const routes = [
      {
        path: `/c/${campaignId}/quests`,
        pageTitle: 'Quests',
        recordHeading: 'DLRNAV Grand Route',
      },
      {
        path: `/c/${campaignId}/storylines`,
        pageTitle: 'Storylines',
        recordHeading: 'DLRNAV Ember Arc',
        nestedHeading: 'DLRNAV Broken Oath',
      },
      {
        path: `/c/${campaignId}/timeline`,
        pageTitle: 'Timeline',
        sectionHeading: 'Current in-world date',
        recordHeading: 'DLRNAV Sundering',
      },
    ] as const;

    for (const route of routes) {
      await page.goto(route.path);
      const main = page.locator('main');
      await expect(main.getByRole('heading', { level: 1, name: route.pageTitle })).toHaveCount(1);

      const outline = await main.evaluate((el) => {
        const nodes = Array.from(el.querySelectorAll('h1, h2, h3, h4, h5, h6'));
        return nodes.map((node) => ({
          level: Number(node.tagName.slice(1)),
          text: (node.textContent ?? '').replace(/\s+/g, ' ').trim(),
        }));
      });
      expect(validateHeadingOutline(outline), `${route.path} outline`).toEqual([]);

      await expect(main.getByRole('heading', { level: 2, name: route.recordHeading })).toBeVisible();
      if ('sectionHeading' in route) {
        await expect(main.getByRole('heading', { level: 2, name: route.sectionHeading })).toBeVisible();
      }
      if ('nestedHeading' in route) {
        await expect(main.getByRole('heading', { level: 3, name: route.nestedHeading })).toBeVisible();
      }

      const results = await new AxeBuilder({ page }).include('main').analyze();
      expect(
        results.violations.filter((v) => v.id === 'heading-order' || v.id === 'page-has-heading-one'),
        `${route.path} axe`,
      ).toEqual([]);
    }
  });

  test('admin users keeps one h1 and distinct section headings', async ({ browser }) => {
    const context = await browser.newContext({ storageState: stateFor('admin') });
    const page = await context.newPage();

    await page.goto('/admin/users');
    const main = page.locator('main');
    await expect(main.getByRole('heading', { level: 1, name: 'Users' })).toHaveCount(1);
    await expect(main.getByRole('heading', { level: 2, name: 'All accounts' })).toBeVisible();
    await expect(main.getByRole('heading', { level: 2, name: 'Users' })).toHaveCount(0);

    const outline = await main.evaluate((el) => {
      const nodes = Array.from(el.querySelectorAll('h1, h2, h3, h4, h5, h6'));
      return nodes.map((node) => ({
        level: Number(node.tagName.slice(1)),
        text: (node.textContent ?? '').replace(/\s+/g, ' ').trim(),
      }));
    });
    expect(validateHeadingOutline(outline)).toEqual([]);

    const results = await new AxeBuilder({ page }).include('main').analyze();
    expect(results.violations.filter((v) => v.id === 'heading-order' || v.id === 'page-has-heading-one')).toEqual([]);

    await context.close();
  });
});

test.describe('Character sheet heading hierarchy (#1488)', () => {
  test.use({ storageState: stateFor('player') });

  test('character sheet keeps one h1 and ordered section headings', async ({ page, baseURL }) => {
    const { campaignId } = seed();
    const name = `Heading PC ${Date.now()}`;

    const ctx = await request.newContext({ baseURL: baseURL! });
    await ctx.post('/api/v1/auth/login', { data: CREDS.player });
    const me = await (await ctx.get('/api/v1/me')).json();
    const res = await ctx.post(`/api/v1/campaigns/${campaignId}/characters`, {
      data: {
        name,
        className: 'Rogue',
        level: 3,
        ownerUserId: String(me.user.id),
        ac: 14,
        hpCurrent: 18,
        hpMax: 24,
        xp: 900,
        stats: { STR: 10, DEX: 16, CON: 12, INT: 12, WIS: 14, CHA: 10 },
      },
    });
    if (!res.ok()) throw new Error(`create character -> ${res.status()}: ${await res.text()}`);
    const characterId = ((await res.json()) as { id: number }).id;

    try {
      await page.goto(`/c/${campaignId}/characters/${characterId}`);
      const main = page.locator('main');
      await expect(main.getByRole('heading', { level: 1, name })).toHaveCount(1);

      for (const section of [
        'Ability scores',
        'Hit points & Defenses',
        'Conditions',
        'Actions',
        'Saving throws',
        'Skills',
        'Spell slots',
      ]) {
        await expect(main.getByRole('heading', { level: 2, name: section })).toBeVisible();
      }

      const outline = await main.evaluate((el) => {
        const nodes = Array.from(el.querySelectorAll('h1, h2, h3, h4, h5, h6'));
        return nodes.map((node) => ({
          level: Number(node.tagName.slice(1)),
          text: (node.textContent ?? '').replace(/\s+/g, ' ').trim(),
        }));
      });
      expect(validateHeadingOutline(outline)).toEqual([]);

      const results = await new AxeBuilder({ page }).include('main').analyze();
      expect(results.violations.filter((v) => v.id === 'heading-order' || v.id === 'page-has-heading-one')).toEqual([]);
    } finally {
      await ctx.delete(`/api/v1/characters/${characterId}`).catch(() => undefined);
      await ctx.dispose();
    }
  });
});

test('a size or weight written on a heading counts, and no heading is as large as the page title', async ({ browser }) => {
  test.setTimeout(90_000);
  const { campaignId, navigation } = seed();
  const pages = {
    dm: [
      ...['/inventory', '/members', '/moderation', '/search?q=DLRNAV', `/sessions?session=${navigation.sessionId}`,
        `/npcs/${navigation.npcId}`, `/quests/${navigation.unicode.questId}`].map((path) => `/c/${campaignId}${path}`),
      '/glossary',
    ],
    admin: ['/admin', '/admin/storage', '/admin/users'],
    guest: ['/share/heading-sizes', '/login', '/reset-password'],
  };
  for (const [who, paths] of Object.entries(pages)) {
    const context = await browser.newContext(who === 'guest' ? {} : { storageState: stateFor(who as 'dm' | 'admin') });
    const page = await context.newPage();
    await page.route('**/api/v1/shared/recaps/heading-sizes', (route) => route.fulfill({
      json: { campaignName: 'Headings', sessionNumber: 1, title: 'First Crossing', playedAt: null, recap: '# Prologue\n\n## Part two' },
    }));
    for (const path of paths) {
      await page.goto(path);
      // At least one heading under the title, so the check below cannot pass on an empty page.
      await expect(page.locator('main :is(h2, h3), .login-shell h2').filter({ visible: true }).first(), path).toBeVisible();
      for (const width of [375, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        const headings = await page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6'))
          .filter((el) => el.checkVisibility() && !el.style.fontSize)
          .map((el) => {
            const written = Array.from(el.classList).find((name) => /^text-(xs|sm|base|lg|xl|\[[\d.]+(px|rem)\])$/.test(name));
            const weight = Array.from(el.classList).find((name) => /^font-(semibold|bold|extrabold)$/.test(name));
            const probe = document.createElement('span');
            probe.className = `${written ?? ''} ${weight ?? ''}`;
            el.parentElement!.append(probe);
            const { fontSize: asked, fontWeight: askedWeight } = getComputedStyle(probe);
            probe.remove();
            const { fontSize: size, fontWeight } = getComputedStyle(el);
            return {
              text: el.textContent, isTitle: el.tagName === 'H1' && !el.closest('.cf-prose'),
              size, asked: written ? asked : null,
              weight: fontWeight, askedWeight: weight && !el.style.fontWeight ? askedWeight : null,
            };
          }));
        const title = headings.find((h) => h.isTitle);
        expect(title, `${path} title`).toBeTruthy();
        for (const h of headings) {
          if (h.asked) expect(h.size, `${path} "${h.text}" at ${width}px`).toBe(h.asked);
          if (h.askedWeight) expect(h.weight, `${path} "${h.text}" weight`).toBe(h.askedWeight);
          if (h !== title) expect(parseFloat(h.size), `${path} "${h.text}" against the title at ${width}px`).toBeLessThan(parseFloat(title!.size));
        }
      }
    }
    await context.close();
  }
});
