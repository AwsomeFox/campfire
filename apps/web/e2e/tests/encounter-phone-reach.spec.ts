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

          // The turn-timer choices open on screen, and work.
          await page.locator('.cf-turn-timer-control summary').click();
          expect(await unreachableControls(page.locator('.cf-turn-timer-control'))).toEqual([]);
          await page.locator('.cf-turn-timer-control summary').click();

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
        await expect.poll(() => unreachableControls(page.locator('.cf-vtt'))).toEqual([]);
      }, 'ar');

      // By keyboard, at computer size.
      const context = await browser.newContext({ baseURL: seed().baseURL, storageState: stateFor('dm') });
      const page = await context.newPage();
      await page.goto(url);
      const show = page.getByTestId('encounter-vtt-header').getByRole('button', { name: 'Show to players' });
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
              const map = (await page.getByTestId('battle-map-layer').boundingBox())!;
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
