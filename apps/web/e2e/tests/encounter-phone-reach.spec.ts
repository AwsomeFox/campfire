import { expect, request, test, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import { LANG_STORAGE_KEY, serializeLocalePreference } from '../../src/i18n/locale';
import { openCockpitDiceTray, openCockpitTab, type CockpitTab } from '../lib/encounterCockpit';
import { unreachableControls } from '../lib/reachableControls';
import { seed, stateFor } from './seed';

/**
 * On a phone, every control of the fight page can be reached and pressed; and a fight that
 * players cannot see says so. Each test uses its own campaign, so the seeded fight is untouched.
 */

const PHONES = [
  { width: 320, height: 640 },
  { width: 375, height: 812 },
  { width: 812, height: 375 },
] as const;

type Fight = { id: number; combatants: Array<{ id: number; name: string }> };

async function json<T>(call: ReturnType<APIRequestContext['get']>, what: string): Promise<T> {
  const response = await call;
  expect(response.ok(), `${what}: ${await response.text()}`).toBe(true);
  return (await response.json()) as T;
}

async function withCampaign(
  run: (table: { dm: APIRequestContext; campaignId: number; prepare: (opts?: { hidden?: boolean; map?: boolean }) => Promise<Fight>; start: (fight: Fight) => Promise<void> }) => Promise<void>,
) {
  const { baseURL } = seed();
  const dm = await request.newContext({ baseURL, storageState: stateFor('dm') });
  const player = await request.newContext({ baseURL, storageState: stateFor('player') });
  let campaignId: number | null = null;
  try {
    const me = await json<{ user: { id: number } }>(player.get('/api/v1/me'), 'player');
    campaignId = (await json<{ id: number }>(dm.post('/api/v1/campaigns', { data: { name: 'Phone table' } }), 'campaign')).id;
    const id = campaignId;
    await json(dm.post(`/api/v1/campaigns/${id}/members`, { data: { userId: me.user.id, role: 'player' } }), 'member');
    await json(
      player.post(`/api/v1/campaigns/${id}/characters`, {
        data: {
          name: 'Aria Stormwind', className: 'Fighter', level: 3, ac: 16, hpCurrent: 28, hpMax: 28,
          stats: { STR: 16, DEX: 14, CON: 14, INT: 10, WIS: 12, CHA: 8 },
          actions: [{ name: 'Longsword', kind: 'melee', toHit: '+5', damage: '1d8+3 slashing', notes: '' }],
        },
      }),
      'character',
    );
    await run({
      dm,
      campaignId: id,
      prepare: async ({ hidden = false, map = false } = {}) => {
        const { id: fightId } = await json<Fight>(
          dm.post(`/api/v1/campaigns/${id}/encounters`, { data: { name: 'Ambush at the Ember Hearth', hidden } }), 'fight',
        );
        for (const name of ['Goblin Boss', 'Goblin Archer', 'Goblin Skirmisher']) {
          await json(dm.post(`/api/v1/encounters/${fightId}/combatants`, { data: { kind: 'monster', name, hpMax: 12 } }), name);
        }
        if (map) await json(dm.post(`/api/v1/encounters/${fightId}/generate-map`, { data: { kind: 'dungeon', seed: '428' } }), 'map');
        const fight = await json<Fight>(dm.get(`/api/v1/encounters/${fightId}`), 'roster');
        for (const [index, c] of fight.combatants.entries()) {
          // Aria acts first, so a player's own turn is what the fight opens on.
          const initiative = c.name.startsWith('Aria') ? 20 : 10 - index;
          await json(dm.patch(`/api/v1/encounters/${fightId}/combatants/${c.id}`, { data: { initiative } }), 'initiative');
        }
        return fight;
      },
      start: async (fight) => {
        await json(dm.post(`/api/v1/encounters/${fight.id}/start`), 'start');
      },
    });
  } finally {
    if (campaignId != null) await dm.delete(`/api/v1/campaigns/${campaignId}`).catch(() => undefined);
    await player.dispose();
    await dm.dispose();
  }
}

async function openPhone(
  browser: Browser,
  who: 'dm' | 'player' | 'viewer',
  size: { width: number; height: number },
  run: (page: Page) => Promise<void>,
  language?: 'ar',
) {
  const context = await browser.newContext({
    baseURL: seed().baseURL, storageState: stateFor(who), viewport: size, isMobile: true, hasTouch: true,
  });
  if (language) {
    await context.addInitScript(([key, value]) => localStorage.setItem(key, value), [LANG_STORAGE_KEY, serializeLocalePreference(language)] as const);
  }
  try {
    await run(await context.newPage());
  } finally {
    await context.close();
  }
}

/** Every control, on every tab, with the dice tray shut and open and with the panel put away. */
async function expectAllReachable(page: Page, url: string, when: string) {
  await page.goto(url);
  await expect(page.getByTestId('encounter-vtt-canvas')).toBeVisible();
  await expect(page.locator('.cf-vtt-tab').first()).toBeVisible();
  const fight = page.locator('.cf-vtt');
  const check = async (what: string) => {
    await expect.poll(() => unreachableControls(fight), { message: `${when}, ${what}`, timeout: 5_000 }).toEqual([]);
    const sideways = await page.evaluate(() => {
      const shell = document.querySelector('.cf-vtt')!;
      return Math.max(shell.scrollWidth - shell.clientWidth, document.documentElement.scrollWidth - window.innerWidth);
    });
    expect(sideways, `${when}, ${what}: sideways scroll`).toBeLessThanOrEqual(0);
  };
  const tabs = await page.locator('.cf-vtt-tab').evaluateAll((nodes) => nodes.map((n) => (n as HTMLElement).dataset.testid!));
  for (const tab of tabs) {
    const name = tab.replace('encounter-vtt-tab-', '') as CockpitTab;
    await openCockpitTab(page, name);
    await check(`${name} tab`);
    // And what the tab folds away.
    await page.getByTestId('encounter-vtt-panel').locator('details').evaluateAll((nodes) => {
      for (const node of nodes) (node as HTMLDetailsElement).open = true;
    });
    await check(`${name} tab, everything unfolded`);
  }
  await openCockpitDiceTray(page);
  await check('dice tray open');
  await page.getByTestId('encounter-vtt-roll').click();
  await page.getByTestId('encounter-vtt-panel-close').click();
  await check('panel put away');
  await page.getByTestId('encounter-vtt-panel-open').click();
  await expect(page.getByTestId('encounter-vtt-panel')).toBeVisible();
}

test.describe('every control of a fight can be reached on a phone', () => {
  for (const size of PHONES) {
    test(`${size.width}x${size.height}`, async ({ browser }) => {
      test.setTimeout(150_000);
      await withCampaign(async ({ dm, campaignId, prepare, start }) => {
        const url = (fight: Fight) => `/c/${campaignId}/encounters/${fight.id}`;
        const withoutMap = await prepare();
        const fight = await prepare({ map: true });

        await openPhone(browser, 'dm', size, async (page) => {
          await expectAllReachable(page, url(withoutMap), 'DM, before the fight, no map');
          await expectAllReachable(page, url(fight), 'DM, before the fight');
        });
        await start(fight);

        await openPhone(browser, 'player', size, async (page) => {
          await expectAllReachable(page, url(fight), 'player, own turn');
          await openCockpitTab(page, 'turn');
          await page.getByTestId('workspace-end-turn').click();
          await expect(page.getByTestId('workspace-end-turn')).toHaveCount(0);
        });

        await openPhone(browser, 'dm', size, async (page) => {
          await expectAllReachable(page, url(fight), 'DM, during the fight');

          // The turn buttons stay on screen from the first row to the last.
          const next = page.getByTestId('encounter-header-next-turn');
          await page.locator('.cf-vtt').evaluate((el) => el.scrollTo(0, el.scrollHeight));
          await expect(next).toBeInViewport({ ratio: 1 });

          // What "More" holds opens on screen, and works; the running time is there without it.
          const more = page.getByRole('button', { name: 'More for this fight' });
          await expect(page.getByTestId('turn-elapsed-chip')).toBeVisible();
          await more.click();
          const menu = page.getByTestId('fight-more-menu');
          await expect(menu).toBeVisible();
          // Open, it covers nothing.
          expect(await unreachableControls(page.locator('.cf-vtt'))).toEqual([]);
          await menu.getByRole('button', { name: '90s' }).click();
          await expect(menu.getByRole('button', { name: '90s' })).toHaveAttribute('aria-pressed', 'true');
          await expect(page.getByTestId('turn-elapsed-chip')).toHaveAttribute('aria-label', /of 1:30/);
          await more.click();
          await expect(menu).toHaveCount(0);

          // The control this started with: ending the fight.
          await page.getByRole('button', { name: 'End', exact: true }).click();
          const dialog = page.getByRole('dialog');
          expect(await unreachableControls(dialog)).toEqual([]);
          await dialog.getByRole('button', { name: 'End encounter' }).click();
          await expect(page.getByRole('button', { name: 'Reopen' })).toBeVisible();
          await expectAllReachable(page, url(fight), 'DM, after the fight');
        });
        await openPhone(browser, 'player', size, async (page) => {
          await expectAllReachable(page, url(fight), 'player, after the fight');
        });
        expect((await json<{ status: string }>(dm.get(`/api/v1/encounters/${fight.id}`), 'fight')).status).toBe('ended');
      });
    });
  }
});

test.describe('a fight players cannot see', () => {
  test('asks at the start, and says so in the header until it is shown', async ({ browser }) => {
    test.setTimeout(90_000);
    await withCampaign(async ({ dm, campaignId, prepare }) => {
      const player = await request.newContext({ baseURL: seed().baseURL, storageState: stateFor('player') });
      const seenByPlayer = async (fight: Fight) => (await player.get(`/api/v1/encounters/${fight.id}`)).status();
      const statusOf = async (fight: Fight) =>
        json<{ status: string; hidden: boolean }>(dm.get(`/api/v1/encounters/${fight.id}`), 'fight');
      const fight = await prepare({ hidden: true });
      const url = `/c/${campaignId}/encounters/${fight.id}`;
      const phone = PHONES[0];

      await openPhone(browser, 'dm', phone, async (page) => {
        await page.goto(url);
        const start = page.getByRole('button', { name: 'Start', exact: true });
        const dialog = page.getByRole('dialog', { name: "Players can't see this fight" });

        // Backing out starts nothing.
        await start.click();
        expect(await unreachableControls(dialog)).toEqual([]);
        await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeEnabled();
        await page.keyboard.press('Escape');
        await expect(dialog).toHaveCount(0);
        expect((await statusOf(fight)).status).toBe('preparing');

        await start.click();
        await dialog.getByRole('button', { name: 'Start, keep it hidden' }).click();
        await expect(page.getByTestId('encounter-running-hidden')).toHaveText('Running, hidden from players');
        await expect(page.getByTestId('encounter-sync-chip')).toHaveCount(0);
        await expect(page.getByRole('heading', { level: 1 })).toBeFocused();
        expect(await statusOf(fight)).toMatchObject({ status: 'running', hidden: true });
        expect(await seenByPlayer(fight)).toBe(404);
        expect(await unreachableControls(page.locator('.cf-vtt'))).toEqual([]);
      });

      // Arabic, right to left: same warning, everything still in reach.
      await openPhone(browser, 'dm', phone, async (page) => {
        await page.goto(url);
        await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
        await expect(page.getByTestId('encounter-running-hidden')).toHaveText('جارية، مخفية عن اللاعبين');
        await page.getByRole('button', { name: 'المزيد لهذه المواجهة' }).click();
        await expect(page.getByTestId('fight-more-menu')).toBeVisible();
        await expect.poll(() => unreachableControls(page.locator('.cf-vtt'))).toEqual([]);
      }, 'ar');

      // By keyboard, at computer size.
      const context = await browser.newContext({ baseURL: seed().baseURL, storageState: stateFor('dm') });
      const page = await context.newPage();
      await page.goto(url);
      const header = page.getByTestId('encounter-vtt-header');
      const more = header.getByRole('button', { name: 'More for this fight' });
      await more.focus();
      await page.keyboard.press('Enter');
      await expect(page.getByTestId('fight-more-menu')).toBeVisible();
      expect(await unreachableControls(header)).toEqual([]);
      // Escape closes it from More itself, and from inside the row.
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('fight-more-menu')).toHaveCount(0);
      await page.keyboard.press('Enter');
      await page.keyboard.press('Tab');
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('fight-more-menu')).toHaveCount(0);
      await expect(more).toBeFocused();
      const show = header.getByRole('button', { name: 'Show to players' });
      await show.focus();
      await page.keyboard.press('Enter');
      await expect(show).toHaveCount(0);
      await expect(page.getByText('Running', { exact: true })).toBeVisible();
      await expect(page.getByTestId('encounter-sync-chip')).toHaveText('Live');
      await expect(page.getByRole('heading', { level: 1 })).toBeFocused();
      await expect.poll(() => seenByPlayer(fight)).toBe(200);
      await json(dm.post(`/api/v1/encounters/${fight.id}/end`), 'end');

      // The other answer: start it and show it, in one press.
      const second = await prepare({ hidden: true });
      await page.goto(`/c/${campaignId}/encounters/${second.id}`);
      await page.getByRole('button', { name: 'Start', exact: true }).click();
      await page.getByRole('button', { name: 'Start and show to players' }).click();
      await expect(page.getByText('Running', { exact: true })).toBeVisible();
      await expect.poll(() => statusOf(second)).toMatchObject({ status: 'running', hidden: false });
      await expect(page.getByTestId('error-note')).toHaveCount(0);
      await json(dm.post(`/api/v1/encounters/${second.id}/end`), 'end');

      // A fight players can already see starts without a question.
      const visible = await prepare();
      await page.goto(`/c/${campaignId}/encounters/${visible.id}`);
      await page.getByRole('button', { name: 'Start', exact: true }).click();
      await expect(page.getByText('Running', { exact: true })).toBeVisible();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await context.close();
      await player.dispose();
    });
  });
});

/** A finger on the glass. Playwright's own touchscreen can only tap. */
async function finger(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  const send = (type: 'touchStart' | 'touchMove' | 'touchEnd', at?: { x: number; y: number }) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: at ? [at] : [] });
  return {
    down: (at: { x: number; y: number }) => send('touchStart', at),
    move: (at: { x: number; y: number }) => send('touchMove', at),
    up: () => send('touchEnd'),
  };
}

const pageScroll = (page: Page) => page.locator('.cf-vtt').evaluate((el) => el.scrollTop);

/** A token its player can take hold of, and a page that has stopped shifting around it. */
async function readyToken(page: Page, id: number) {
  const token = page.getByTestId(`map-token-${id}`);
  await expect(token).toHaveAttribute('tabindex', '0');
  await expect(page.locator('.cf-vtt-tab').first()).toBeVisible();
  let last = '';
  await expect.poll(async () => {
    const now = JSON.stringify(await token.boundingBox());
    const still = now === last;
    last = now;
    return still;
  }, { intervals: [400] }).toBe(true);
  return token;
}

/** The lower left of a token. */
async function gripOf(token: ReturnType<Page['locator']>) {
  const box = await token.boundingBox();
  if (!box) throw new Error('not on the page');
  return { x: box.x + box.width / 4, y: box.y + box.height * 0.75 };
}

test.describe('a token of normal size under a finger', () => {
  /** A running fight with Aria's token in the middle of a grid cell, seen by a phone. */
  async function onPhone(
    browser: Browser,
    who: 'dm' | 'player',
    size: { width: number; height: number },
    run: (table: { page: Page; token: ReturnType<Page['locator']>; place: () => Promise<{ x: number | null; y: number | null }> }) => Promise<void>,
    { tokenSize = 'medium', language }: { tokenSize?: string; language?: 'ar' } = {},
  ) {
    await withCampaign(async ({ dm, campaignId, prepare, start }) => {
      const fight = await prepare({ map: true });
      const aria = fight.combatants.find((c) => c.name.startsWith('Aria'))!;
      const api = `/api/v1/encounters/${fight.id}`;
      await json(dm.patch(`${api}/combatants/${aria.id}`, { data: { ...START, tokenSize } }), 'token');
      await start(fight);
      await openPhone(browser, who, size, async (page) => {
        await page.goto(`/c/${campaignId}/encounters/${fight.id}`);
        const token = page.getByTestId(`map-token-${aria.id}`);
        await token.evaluate((el) => el.scrollIntoView({ block: 'center' }));
        await readyToken(page, aria.id);
        await run({
          page,
          token,
          place: async () => {
            const now = await json<{ combatants: Array<{ id: number; tokenX: number | null; tokenY: number | null }> }>(dm.get(api), 'fight');
            const at = now.combatants.find((c) => c.id === aria.id)!;
            return { x: at.tokenX, y: at.tokenY };
          },
        });
      }, language);
    });
  }
  const START = { tokenX: 42.5, tokenY: 42.5 };
  const settled = (page: Page) => page.waitForTimeout(800); // longer than a save, which must not happen

  for (const size of [PHONES[1], PHONES[2]]) {
    for (const who of ['player', 'dm'] as const) {
      test(`moves with the finger, wherever it is taken hold of, ${who}, ${size.width}x${size.height}`, async ({ browser }) => {
        test.setTimeout(60_000);
        await onPhone(browser, who, size, async ({ page, token, place }) => {
          const touch = await finger(page);
          // Measured now, while nothing is being saved. For a moment after each save the image
          // has no known size and the map is as wide as the space around it.
          const map = (await page.getByTestId('battle-map-layer').boundingBox())!;
          for (const [across, down] of [[0.5, 0.5], [0.8, 0.2], [0.2, 0.8]] as const) {
            await test.step(`taken hold of at ${across}, ${down}`, async () => {
              const before = await place();
              // On a short screen the message with Undo lies over the lower part for a while.
              await token.evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
              const box = (await token.boundingBox())!;
              const from = { x: box.x + box.width * across, y: box.y + box.height * down };
              await touch.down(from);
              await touch.move({ x: from.x + 12, y: from.y });
              await expect(token).toHaveCSS('opacity', '0.85');
              await touch.move({ x: from.x + 30, y: from.y });
              await touch.up();
              await expect.poll(async () => (await place()).x, { message: 'where the token is' }).toBeGreaterThan(before.x! + 3);
              // 30px to the right, give or take a cell of the grid.
              const after = await place();
              expect(Math.abs(after.x! - before.x! - (30 / map.width) * 100)).toBeLessThan((13 / map.width) * 100);
              expect(Math.abs(after.y! - before.y!)).toBeLessThan((13 / map.height) * 100);
              await readyToken(page, Number((await token.getAttribute('data-testid'))!.replace('map-token-', '')));
            });
          }
        });
      });
    }

    test(`a tap selects it and changes nothing; Remove in its panel takes it off, ${size.width}x${size.height}`, async ({ browser }) => {
      test.setTimeout(60_000);
      await onPhone(browser, 'player', size, async ({ page, token, place }) => {
        const tap = async () => {
          const box = (await token.boundingBox())!;
          await page.touchscreen.tap(box.x + box.width * 0.7, box.y + box.height * 0.3);
          await settled(page);
        };
        const panel = page.getByTestId('selected-token-panel');
        for (const time of ['first', 'second', 'third']) {
          await tap();
          expect(await place(), `after the ${time} tap`).toEqual({ x: START.tokenX, y: START.tokenY });
          await expect(panel).toContainText('Aria Stormwind');
        }
        const remove = panel.getByRole('button', { name: 'Remove' });
        await remove.scrollIntoViewIfNeeded();
        const box = (await remove.boundingBox())!;
        expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(24);
        await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
        await expect.poll(place).toEqual({ x: null, y: null });
        await expect(token).toHaveCount(0);
      });
    });
  }

  test('a pen tap on it or just beside it selects it and changes nothing; a pen drag moves it', async ({ browser }) => {
    test.setTimeout(60_000);
    await onPhone(browser, 'player', PHONES[1], async ({ page, token, place }) => {
      const cdp = await page.context().newCDPSession(page);
      const pen = (type: 'mousePressed' | 'mouseMoved' | 'mouseReleased', at: { x: number; y: number }) =>
        cdp.send('Input.dispatchMouseEvent', { type, ...at, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, pointerType: 'pen' });
      const middle = async () => {
        const box = (await token.boundingBox())!;
        return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      };
      const panel = page.getByTestId('selected-token-panel');
      for (const [dx, dy] of [[-13, 0], [0, 14], [-5, 5]]) {
        await page.reload();
        await readyToken(page, Number((await token.getAttribute('data-testid'))!.replace('map-token-', '')));
        const at = await middle();
        await pen('mousePressed', { x: at.x + dx, y: at.y + dy });
        await page.waitForTimeout(100); // a tap is not instant; the panel must wait for its end
        await expect(panel).toHaveCount(0);
        await pen('mouseReleased', { x: at.x + dx, y: at.y + dy });
        await settled(page);
        expect(await place(), `after a tap at ${dx}, ${dy} from the middle`).toEqual({ x: START.tokenX, y: START.tokenY });
        await expect(panel).toContainText('Aria Stormwind');
      }
      const from = await middle();
      await pen('mousePressed', from);
      await pen('mouseMoved', { x: from.x + 12, y: from.y });
      await pen('mouseMoved', { x: from.x + 30, y: from.y });
      await pen('mouseReleased', { x: from.x + 30, y: from.y });
      await expect.poll(async () => (await place()).x).toBeGreaterThan(START.tokenX + 3);
    });
  });

  test('a tiny token has room around it for a finger, right to left and zoomed in too', async ({ browser }) => {
    await onPhone(browser, 'player', PHONES[1], async ({ page, token, place }) => {
      const room = () => token.evaluate((el) => {
        const box = el.getBoundingClientRect();
        const reach = (dx: number, dy: number) => {
          let n = 0;
          while (n < 60 && el.contains(document.elementFromPoint(box.x + box.width / 2 + dx * n, box.y + box.height / 2 + dy * n))) n++;
          return n;
        };
        return { box: box.width, reach: [reach(1, 0), reach(-1, 0), reach(0, 1), reach(0, -1)] };
      });
      const small = await room();
      expect(small.box).toBeLessThan(24);
      for (const n of small.reach) expect(Math.abs(n - 16)).toBeLessThan(2);

      const box = (await token.boundingBox())!;
      const from = { x: box.x - 4, y: box.y + box.height / 2 };
      const touch = await finger(page);
      await touch.down(from);
      await touch.move({ x: from.x + 20, y: from.y });
      await touch.move({ x: from.x + 50, y: from.y });
      await touch.up();
      await expect.poll(async () => (await place()).x).toBeGreaterThan(START.tokenX + 3);

      // Twice as large on screen, it needs no extra room.
      const zoomIn = page.getByRole('button', { name: 'Zoom in' });
      for (let i = 0; i < 4; i++) await zoomIn.click();
      await expect.poll(async () => (await room()).box).toBeGreaterThan(32);
      const zoomed = await room();
      for (const n of zoomed.reach) expect(Math.abs(n - zoomed.box / 2)).toBeLessThan(3); // a pixel of the map, zoomed in
    }, { tokenSize: 'tiny', language: 'ar' });
  });

  test('side by side, a touch goes to the token it lands on', async ({ browser }) => {
    await withCampaign(async ({ dm, campaignId, prepare, start }) => {
      const fight = await prepare({ map: true });
      // Less than a pixel apart, and one a little further off.
      const spots = [[42, 42], [48.2, 42], [48.2, 50.4], [57, 42]];
      for (const [i, c] of fight.combatants.entries()) {
        await json(dm.patch(`/api/v1/encounters/${fight.id}/combatants/${c.id}`, { data: { tokenX: spots[i][0], tokenY: spots[i][1] } }), 'token');
      }
      await start(fight);
      await openPhone(browser, 'dm', PHONES[1], async (page) => {
        await page.goto(`/c/${campaignId}/encounters/${fight.id}`);
        for (const c of fight.combatants) await readyToken(page, c.id);
        const wrong = await page.evaluate((ids) => {
          const misses: string[] = [];
          for (const id of ids) {
            const el = document.querySelector(`[data-testid="map-token-${id}"]`)!;
            const box = el.getBoundingClientRect();
            // Less the outermost pixel, which the browser rounds one way or the other.
            for (let x = 1.5; x < box.width - 1; x++) for (let y = 1.5; y < box.height - 1; y++) {
              const hit = document.elementFromPoint(box.x + x, box.y + y);
              if (hit !== el && !el.contains(hit) || hit?.closest('button')) misses.push(`${id} at ${x},${y}`);
            }
          }
          return misses;
        }, fight.combatants.map((c) => c.id));
        expect(wrong).toEqual([]);
      });
    });
  });

  test('with a mouse the button on the token is where it was, and it and the Delete key remove the token', async ({ browser }) => {
    await withCampaign(async ({ dm, campaignId, prepare, start }) => {
      const fight = await prepare({ map: true });
      const aria = fight.combatants.find((c) => c.name.startsWith('Aria'))!;
      const combatant = `/api/v1/encounters/${fight.id}/combatants/${aria.id}`;
      await start(fight);
      const context = await browser.newContext({ baseURL: seed().baseURL, storageState: stateFor('player') });
      const page = await context.newPage();
      for (const how of ['button', 'key'] as const) {
        await json(dm.patch(combatant, { data: START }), 'token');
        await page.goto(`/c/${campaignId}/encounters/${fight.id}`);
        const token = await readyToken(page, aria.id);
        const remove = page.getByRole('button', { name: 'Remove Aria Stormwind from the map' });
        const [disc, button] = [(await token.boundingBox())!, (await remove.boundingBox())!];
        expect([button.width, button.height]).toEqual([16, 16]);
        expect(button.x + button.width - (disc.x + disc.width)).toBeCloseTo(6, 0);
        expect(disc.y - button.y).toBeCloseTo(6, 0);
        // And no extra room to press: just outside the token is the map.
        expect(await token.evaluate((el, at) => el.contains(document.elementFromPoint(at.x, at.y)), { x: disc.x - 3, y: disc.y + disc.height / 2 })).toBe(false);
        if (how === 'button') await remove.click();
        else {
          await token.focus();
          await page.keyboard.press('Delete');
        }
        await expect(token).toHaveCount(0);
      }
      await context.close();
    });
  });
});

test.describe('two fingers on the map zoom it, also when they land on a token', () => {
  type Point = { x: number; y: number };

  /** A running fight with four tokens on the map, and a DM with two fingers. */
  async function pinching(
    browser: Browser,
    size: { width: number; height: number },
    run: (table: {
      page: Page;
      tokens: ReturnType<Page['locator']>[];
      at: (index: number) => Promise<Point>;
      /** The fingers now on the glass, by number. One that is no longer named is lifted. */
      hold: (fingers: Record<number, Point>) => Promise<void>;
      zoom: () => Promise<number>;
      /** A creature loses a hit point, and the page has the picture that goes with that. */
      fightGoesOn: () => Promise<void>;
      expectNothingMoved: () => Promise<void>;
    }) => Promise<void>,
  ) {
    await withCampaign(async ({ dm, campaignId, prepare, start }) => {
      const fight = await prepare({ map: true });
      const api = `/api/v1/encounters/${fight.id}`;
      const spots = [[42.5, 42.5], [22.5, 42.5], [62.5, 42.5], [42.5, 75]];
      const places = async () =>
        (await json<{ combatants: Array<{ id: number; tokenX: number; tokenY: number }> }>(dm.get(api), 'fight')).combatants
          .map((c) => [c.id, c.tokenX, c.tokenY]).sort((a, b) => a[0] - b[0]);
      for (const [i, c] of fight.combatants.entries()) {
        await json(dm.patch(`${api}/combatants/${c.id}`, { data: { tokenX: spots[i][0], tokenY: spots[i][1] } }), 'token');
      }
      await start(fight);
      const before = await places();
      await openPhone(browser, 'dm', size, async (page) => {
        await page.goto(`/c/${campaignId}/encounters/${fight.id}`);
        const tokens = fight.combatants.map((c) => page.getByTestId(`map-token-${c.id}`));
        await tokens[0].evaluate((el) => el.scrollIntoView({ block: 'center' }));
        await readyToken(page, fight.combatants[0].id);
        const cdp = await page.context().newCDPSession(page);
        let held: Record<string, Point> = {};
        // To lift some fingers, `touchEnd` names those; with no points it lifts all.
        const send = (type: 'touchStart' | 'touchMove' | 'touchEnd', points: Record<string, Point>) =>
          cdp.send('Input.dispatchTouchEvent', { type, touchPoints: Object.entries(points).map(([id, p]) => ({ id: Number(id), ...p })) });
        await run({
          page,
          tokens,
          at: async (index) => {
            const box = (await tokens[index].boundingBox())!;
            return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
          },
          hold: async (fingers) => {
            const lifted = Object.fromEntries(Object.entries(held).filter(([id]) => !(id in fingers)));
            if (Object.keys(fingers).length === 0) await send('touchEnd', {});
            else {
              if (Object.keys(lifted).length > 0) await send('touchEnd', lifted);
              await send(Object.keys(fingers).some((id) => !(id in held)) ? 'touchStart' : 'touchMove', fingers);
            }
            held = fingers;
          },
          zoom: async () => Number((await page.getByTestId('map-viewport-zoom-label').innerText()).replace('%', '')),
          fightGoesOn: async () => {
            await json(dm.patch(`${api}/combatants/${fight.combatants[3].id}`, { data: { hpDelta: -1 } }), 'hit point');
            const { updatedAt } = await json<{ updatedAt: string }>(dm.get(api), 'fight');
            await expect.poll(() => page.getByAltText('Battle map', { exact: true }).evaluate((img: HTMLImageElement) =>
              (img.complete && img.naturalWidth > 0 ? decodeURIComponent(img.src) : ''))).toContain(updatedAt);
          },
          expectNothingMoved: async () => {
            await page.waitForTimeout(800); // longer than a save, which must not happen
            expect(await places()).toEqual(before);
            for (const token of tokens) await expect(token).toHaveCSS('opacity', '1');
            await expect(page.getByTestId('selected-token-panel')).toHaveCount(0);
          },
        });
      });
    });
  }
  const by = (p: Point, x: number, y = 0) => ({ x: p.x + x, y: p.y + y });

  for (const size of [PHONES[1], PHONES[2]]) {
    for (const order of ['token first', 'map first', 'both at once', 'on two tokens', 'after the drag began'] as const) {
      test(`${order}, ${size.width}x${size.height}`, async ({ browser }) => {
        test.setTimeout(60_000);
        await pinching(browser, size, async ({ page, at, hold, zoom, expectNothingMoved }) => {
          const one = await at(0);
          const two = order === 'on two tokens' ? await at(1) : by(one, 0, -45);
          if (order === 'map first') await hold({ 2: two });
          else if (order !== 'both at once') await hold({ 1: one });
          if (order === 'after the drag began') {
            await hold({ 1: by(one, 8) });
            await hold({ 1: by(one, 20) });
          }
          const start = order === 'after the drag began' ? by(one, 20) : one;
          await hold({ 1: start, 2: two });
          await hold({ 1: by(start, 15, 10), 2: by(two, -10) });
          await hold({ 1: by(start, 40, 20), 2: by(two, -25) });
          await page.waitForTimeout(200);
          const reached = await zoom();
          expect(reached).toBeGreaterThan(130);

          // One finger lifted, the first or the second, and the other goes on: still not a drag,
          // and no more zoom.
          const [stays, from] = order === 'token first' || order === 'on two tokens' ? [2, by(two, -25)] : [1, by(start, 40, 20)];
          await hold({ [stays]: from });
          await hold({ [stays]: by(from, 20, 20) });
          await hold({});
          await expectNothingMoved();
          expect(await zoom()).toBe(reached);

          // And the map is not left waiting for a finger: one alone drags the token again.
          await page.getByRole('button', { name: 'Reset viewport' }).click();
          await expect.poll(zoom).toBe(100);
          const again = await at(0);
          await hold({ 1: again });
          await hold({ 1: by(again, 15) });
          await hold({ 1: by(again, 30) });
          await hold({});
          await expect(page.getByTestId('selected-token-panel')).toBeVisible();
          expect(await zoom()).toBe(100);
        });
      });
    }
  }

  test('several selected tokens stay where they are, and stay selected', async ({ browser }) => {
    test.setTimeout(60_000);
    await pinching(browser, PHONES[1], async ({ page, tokens, at, hold, zoom, expectNothingMoved }) => {
      await page.getByTestId('map-selection-toggle').click();
      await page.getByRole('button', { name: 'Select enemies' }).click();
      await page.getByTestId('map-selection-toggle').click();
      const selected = async () => Promise.all(tokens.map(async (token) => (await token.getAttribute('aria-label'))!.endsWith(', selected')));
      const group = await selected();
      expect(group.filter(Boolean)).toHaveLength(3);
      // From a token inside the group, then from the one outside it.
      for (const index of [group.indexOf(true), group.indexOf(false)]) {
        await tokens[index].evaluate((el) => el.scrollIntoView({ block: 'center' }));
        const one = await at(index);
        await hold({ 1: one });
        await hold({ 1: one, 2: by(one, 30, 30) });
        await hold({ 1: by(one, -20, -20), 2: by(one, 50, 50) });
        await hold({});
        expect(await zoom()).toBeGreaterThan(130);
        await expectNothingMoved();
        expect(await selected()).toEqual(group);
        await page.getByRole('button', { name: 'Reset viewport' }).click();
      }
    });
  });

  test('goes on when a finger slides off the map', async ({ browser }) => {
    await pinching(browser, PHONES[1], async ({ page, at, hold, zoom, expectNothingMoved }) => {
      const one = await at(0);
      const surface = (await page.getByTestId('battle-map-surface').boundingBox())!;
      await hold({ 1: one });
      await hold({ 1: one, 2: by(one, 0, 40) });
      await hold({ 1: { x: one.x, y: surface.y + 5 }, 2: by(one, 0, 40) });
      const inside = await zoom();
      await hold({ 1: { x: one.x, y: surface.y - 40 }, 2: by(one, 0, 40) });
      await expect.poll(zoom).toBeGreaterThan(inside);
      await hold({});
      await expectNothingMoved();
    });
  });

  test('still do when something in the fight changes while the first one holds a token', async ({ browser }) => {
    await pinching(browser, PHONES[1], async ({ page, at, hold, zoom, fightGoesOn, expectNothingMoved }) => {
      const one = await at(0);
      await hold({ 1: one });
      await hold({ 1: by(one, 8) });
      await hold({ 1: by(one, 20) });
      await fightGoesOn();
      await hold({ 1: by(one, 20), 2: by(one, 20, -45) });
      await hold({ 1: by(one, 35, 10), 2: by(one, 10, -45) });
      await hold({ 1: by(one, 60, 20), 2: by(one, -5, -45) });
      await expect.poll(zoom).toBeGreaterThan(130);
      await page.waitForTimeout(200);
      const reached = await zoom();
      // And while both are down.
      await fightGoesOn();
      expect(await zoom()).toBe(reached);
      await hold({ 1: by(one, 75, 25), 2: by(one, -20, -45) });
      await expect.poll(zoom).toBeGreaterThan(reached);
      await hold({});
      await expectNothingMoved();
    });
  });

  test('leave no finger behind in Pan mode when the first one lets go outside the map', async ({ browser }) => {
    test.setTimeout(60_000);
    await pinching(browser, PHONES[1], async ({ page, hold, zoom, fightGoesOn, expectNothingMoved }) => {
      const pan = page.getByTestId('map-viewport-pan');
      const view = () => page.getByTestId('battle-map-viewport').evaluate((el) => (el as HTMLElement).style.transform);
      const pings: string[] = [];
      page.on('request', (sent) => { if (/\/encounters\/\d+\/ping$/.test(sent.url())) pings.push(sent.method()); });

      await pan.click();
      const surface = (await page.getByTestId('battle-map-surface').boundingBox())!;
      const one = { x: surface.x + surface.width / 2, y: surface.y + 60 };
      const two = by(one, 0, 80);
      await hold({ 1: one });
      await hold({ 1: one, 2: two });
      await hold({ 1: by(one, 0, -50), 2: two });
      await hold({ 1: by(one, 0, -80), 2: two });
      await hold({ 2: two });
      await hold({});
      await page.waitForTimeout(200);
      const reached = await zoom();
      expect(reached).toBeGreaterThan(130);
      expect(reached).toBeLessThan(300); // room to zoom further, which would show
      await fightGoesOn();
      expect(await zoom()).toBe(reached);

      // One finger moves the map and does not zoom it.
      const middle = { x: surface.x + surface.width / 2, y: surface.y + surface.height / 2 };
      const before = await view();
      await hold({ 1: middle });
      await hold({ 1: by(middle, 15, 10) });
      await hold({ 1: by(middle, 30, 20) });
      await hold({});
      await page.waitForTimeout(200);
      expect(await view()).not.toBe(before);
      expect(await zoom()).toBe(reached);

      // And one tap is one ping.
      await pan.click();
      await page.getByTestId('map-tool-ping').click();
      await hold({ 1: middle });
      await hold({});
      await expect.poll(() => pings).toEqual(['POST']);
      await expectNothingMoved();
    });
  });
});

test.describe('the page stays still under a person', () => {
  for (const size of [PHONES[1], PHONES[2]]) {
    test(`a turn that starts while a player drags their token changes nothing about the drop, ${size.width}x${size.height}`, async ({ browser }) => {
      test.setTimeout(90_000);
      await withCampaign(async ({ dm, campaignId, prepare, start }) => {
        const fight = await prepare({ map: true });
        const aria = fight.combatants.find((c) => c.name.startsWith('Aria'))!;
        const api = `/api/v1/encounters/${fight.id}`;
        // Someone else goes first, so that Next turn starts Aria's.
        const first = fight.combatants.find((c) => c !== aria)!;
        await json(dm.patch(`${api}/combatants/${first.id}`, { data: { initiative: 25 } }), 'initiative');
        await start(fight);

        const drag = async (turnStarts: boolean) => {
          await json(dm.patch(`${api}/combatants/${aria.id}`, { data: { tokenX: 30, tokenY: 20, tokenSize: 'huge' } }), 'token');
          let dropped = { x: -1, y: -1 };
          await openPhone(browser, 'player', size, async (page) => {
            await page.goto(`/c/${campaignId}/encounters/${fight.id}`);
            const token = await readyToken(page, aria.id);
            const from = await gripOf(token);
            const touch = await finger(page);
            await touch.down(from);
            await touch.move({ x: from.x + 20, y: from.y + 10 });
            const before = await pageScroll(page);
            if (turnStarts) {
              await json(dm.post(`${api}/next-turn`), 'next turn');
              const notice = page.getByTestId('turn-takeover');
              await expect(notice).toBeVisible();
              await expect(notice).toBeInViewport({ ratio: 1 });
              await page.waitForTimeout(800); // longer than a smooth scroll
            }
            expect(await pageScroll(page), 'the page moved under the finger').toBe(before);
            await touch.move({ x: from.x + 60, y: from.y + 25 });
            const saved = page.waitForResponse((res) => res.request().method() === 'PATCH' && res.url().endsWith(`/combatants/${aria.id}`), { timeout: 10_000 });
            await touch.up();
            expect((await saved).ok()).toBe(true);
            const now = await json<{ combatants: Array<{ id: number; tokenX: number; tokenY: number }> }>(dm.get(api), 'fight');
            const at = now.combatants.find((c) => c.id === aria.id)!;
            dropped = { x: at.tokenX, y: at.tokenY };
          });
          return dropped;
        };

        const without = await drag(false);
        const during = await drag(true);
        expect(without.x).not.toBe(30);
        expect(during.x).toBeCloseTo(without.x, 0);
        expect(during.y).toBeCloseTo(without.y, 0);
      });
    });
  }

  test('touching a token near the top of the screen does not scroll the map', async ({ browser }) => {
    await withCampaign(async ({ dm, campaignId, prepare, start }) => {
      const fight = await prepare({ map: true });
      const aria = fight.combatants.find((c) => c.name.startsWith('Aria'))!;
      await json(dm.patch(`/api/v1/encounters/${fight.id}/combatants/${aria.id}`, { data: { tokenX: 50, tokenY: 50, tokenSize: 'huge' } }), 'token');
      await start(fight);
      await openPhone(browser, 'player', PHONES[1], async (page) => {
        await page.goto(`/c/${campaignId}/encounters/${fight.id}`);
        const token = await readyToken(page, aria.id);
        const top = await page.locator('.cf-vtt').evaluate((el) => el.getBoundingClientRect().top);
        const at = await gripOf(token);
        await page.locator('.cf-vtt').evaluate((el, by) => el.scrollBy(0, by), at.y - top - 50);
        const before = await pageScroll(page);
        const touch = await finger(page);
        await touch.down(await gripOf(token));
        await expect(token).toBeFocused();
        await page.waitForTimeout(800); // longer than a smooth scroll
        expect(await pageScroll(page)).toBe(before);
        await touch.up();
      });
    });
  });

  test('a prompt that arrives below the screen shows a button to it, and moves nothing', async ({ browser }) => {
    await withCampaign(async ({ dm, campaignId, prepare, start }) => {
      const fight = await prepare({ map: true });
      const aria = fight.combatants.find((c) => c.name.startsWith('Aria'))!;
      const combatant = `/api/v1/encounters/${fight.id}/combatants/${aria.id}`;
      await start(fight);
      await openPhone(browser, 'player', PHONES[1], async (page) => {
        await page.goto(`/c/${campaignId}/encounters/${fight.id}`);
        await expect(page.locator('.cf-vtt-tab').first()).toBeVisible();
        const before = await pageScroll(page);
        await json(dm.post(`${combatant}/turn-state`, { data: { concentration: 'Bless' } }), 'concentration');
        await json(dm.patch(combatant, { data: { hpDelta: -6 } }), 'damage');

        const button = page.getByTestId('encounter-vtt-prompt-below');
        await expect(button).toBeVisible();
        await page.waitForTimeout(800); // longer than a smooth scroll
        expect(await pageScroll(page)).toBe(before);
        await button.click();
        await expect(page.getByTestId('concentration-check-prompt')).toBeInViewport({ ratio: 1 });
        await expect(button).toHaveCount(0);
      });
    });
  });

  test('from 768px wide the pause button stays at hand', async ({ browser }) => {
    test.setTimeout(90_000);
    await withCampaign(async ({ dm, campaignId, prepare, start }) => {
      const viewer = await request.newContext({ baseURL: seed().baseURL, storageState: stateFor('viewer') });
      const { user } = await json<{ user: { id: number } }>(viewer.get('/api/v1/me'), 'viewer');
      await viewer.dispose();
      await json(dm.post(`/api/v1/campaigns/${campaignId}/members`, { data: { userId: user.id, role: 'viewer' } }), 'member');
      const fight = await prepare({ map: true });
      await start(fight);
      for (const who of ['dm', 'player', 'viewer'] as const) {
        for (const size of [PHONES[2], { width: 768, height: 1024 }, { width: 899, height: 700 }]) {
          await openPhone(browser, who, size, async (page) => {
            await page.goto(`/c/${campaignId}/encounters/${fight.id}`);
            await expect(page.locator('.cf-vtt-tab').first()).toBeVisible();
            const pause = page.locator('.cf-vtt').getByRole('button', { name: 'Pause the table' });
            const question = page.getByTestId('safety-confirm');
            for (const part of [0, 0.5, 1]) {
              await test.step(`${who}, ${size.width}x${size.height}, scrolled ${part}`, async () => {
                await page.locator('.cf-vtt').evaluate((el, to) => el.scrollTo(0, to * el.scrollHeight), part);
                if (part > 0) expect(await pageScroll(page)).toBeGreaterThan(0);
                await expect(pause).toBeInViewport({ ratio: 1 });
                const box = (await pause.boundingBox())!;
                await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
                await expect(question).toBeVisible();
                await question.getByRole('button', { name: 'Cancel' }).click();
                await expect(question).toHaveCount(0);
              });
            }
            expect(await unreachableControls(page.locator('.cf-vtt'))).toEqual([]);
          });
        }
      }
    });
  });
});

test.describe('the question before a hidden fight starts', () => {
  test('is about one fight, stays true, and survives a double press', async ({ browser }) => {
    test.setTimeout(90_000);
    await withCampaign(async ({ dm, campaignId, prepare }) => {
      const context = await browser.newContext({ baseURL: seed().baseURL, storageState: stateFor('dm') });
      const page = await context.newPage();
      const start = page.getByRole('button', { name: 'Start', exact: true });
      const question = page.getByRole('dialog', { name: "Players can't see this fight" });
      const url = (fight: Fight) => `/c/${campaignId}/encounters/${fight.id}`;
      const statusOf = async (fight: Fight) =>
        json<{ status: string; hidden: boolean }>(dm.get(`/api/v1/encounters/${fight.id}`), 'fight');

      // The second half of a double press neither closes the question nor answers it.
      const alpha = await prepare({ hidden: true });
      await page.goto(url(alpha));
      await start.dblclick({ delay: 20 });
      await expect(question.getByRole('button', { name: 'Cancel' })).toBeEnabled();
      expect((await statusOf(alpha)).status).toBe('preparing');

      // Another DM starts that fight. The question must not follow this one to the next fight.
      await json(dm.post(`/api/v1/encounters/${alpha.id}/start`), 'start');
      await expect(question).toHaveCount(0);
      const bravo = await prepare({ hidden: true });
      await page.evaluate((to) => {
        history.pushState(null, '', to);
        window.dispatchEvent(new PopStateEvent('popstate'));
      }, url(bravo));
      await expect(start).toBeVisible();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await json(dm.post(`/api/v1/encounters/${alpha.id}/end`), 'end');

      // Another DM shows the fight while the question is open.
      await start.click();
      await expect(question).toBeVisible();
      await json(dm.patch(`/api/v1/encounters/${bravo.id}`, { data: { hidden: false } }), 'show');
      const shown = page.getByRole('dialog', { name: 'Players can see this fight now' });
      await expect(shown).toBeVisible();
      await expect(question).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Start, keep it hidden' })).toHaveCount(0);
      await shown.getByRole('button', { name: 'Start', exact: true }).click();
      await expect(page.getByText('Running', { exact: true })).toBeVisible();
      await json(dm.post(`/api/v1/encounters/${bravo.id}/end`), 'end');

      // Or in the instant between the answer and the start. Then the page says so.
      const charlie = await prepare({ hidden: true });
      await page.goto(url(charlie));
      await page.route(`**/api/v1/encounters/${charlie.id}/start`, async (route) => {
        await json(dm.patch(`/api/v1/encounters/${charlie.id}`, { data: { hidden: false } }), 'show');
        await route.continue();
      });
      await start.click();
      await question.getByRole('button', { name: 'Start, keep it hidden' }).click();
      await expect(page.getByText('Players can see this fight. Another DM showed it just before it started.')).toBeVisible();
      expect(await statusOf(charlie)).toMatchObject({ status: 'running', hidden: false });
      await context.close();
    });
  });
});
