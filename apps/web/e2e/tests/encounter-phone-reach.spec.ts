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
  who: 'dm' | 'player',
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
