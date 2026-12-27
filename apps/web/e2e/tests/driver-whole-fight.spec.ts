/**
 * Issue #2311 — a player alone with the AI gets through a whole fight. No DM is at the table, so
 * nothing may wait for one: the AI creates the fight, starts it, plays the monster and ends it.
 * Afterwards it gives the reward and writes the next quest (#2512).
 *
 * The test plays the AI provider on a loopback port; the rest is the real server and the real UI.
 */
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { CREDS } from '../global-setup';
import { fakeAiProvider, type AiStep } from '../lib/fakeAiProvider';
import { stateFor } from './seed';

let ai: Awaited<ReturnType<typeof fakeAiProvider>>;
test.beforeAll(async () => {
  ai = await fakeAiProvider();
});
test.afterAll(() => ai.close());

async function send<T>(ctx: APIRequestContext, method: 'get' | 'post' | 'put' | 'patch', path: string, data?: unknown): Promise<T> {
  const res = await ctx[method](`/api/v1/${path}`, { data });
  expect(res.ok(), `${method} ${path}: ${await res.text()}`).toBe(true);
  return (await res.json()) as T;
}

/** The player speaks at the table and waits for the AI's answer. */
async function say(page: Page, words: string, answer: string, ...actions: AiStep[]): Promise<void> {
  ai.steps.push(...actions, { say: answer });
  await page.getByRole('textbox', { name: 'Your action' }).fill(words);
  await page.getByTestId('ai-table-composer').getByRole('button', { name: 'Send' }).click();
  await expect(page.getByRole('log', { name: 'Table transcript' })).toContainText(answer);
}

test.use({ storageState: stateFor('player') });

test('a player alone with the AI gets through a whole fight', async ({ page, playwright, baseURL }) => {
  const as = async (who: 'admin' | 'dm') => playwright.request.newContext({ baseURL, storageState: stateFor(who) });
  const admin = await as('admin');
  const dm = await as('dm');
  const before = await send<{ experimentalAiDm: boolean }>(admin, 'get', 'settings');
  await send(admin, 'patch', 'settings', { experimentalAiDm: true });
  try {
    // Someone set the table up once; from here on no DM does anything.
    const { id: campaignId } = await send<{ id: number }>(dm, 'post', 'campaigns', { name: 'Nobody in the DM chair' });
    const users = await send<Array<{ id: number; username: string }>>(admin, 'get', 'users');
    const playerId = users.find((u) => u.username === CREDS.player.username)!.id;
    await send(dm, 'post', `campaigns/${campaignId}/members`, { userId: playerId, role: 'player' });
    await send(page.request, 'post', `campaigns/${campaignId}/characters`, { name: 'Mira', hpCurrent: 20, hpMax: 20, ac: 14 });
    await send(dm, 'put', `campaigns/${campaignId}/ai-provider`, { providerType: 'openai', model: 'fake-model', baseUrl: ai.baseUrl, apiKey: 'fake-key' });
    await send(dm, 'put', `campaigns/${campaignId}/ai-dm`, { mode: 'driver', approveChanges: false, tokenBudget: 1_000_000 });

    await page.goto(`/c/${campaignId}/table`);
    await say(page, 'I follow the tracks into the reeds.', 'Something moves in the reeds.', {
      calls: [['create_encounter', { campaignId, name: 'Reed ambush' }]],
    });
    const fights = await send<Array<{ id: number }>>(dm, 'get', `campaigns/${campaignId}/encounters`);
    expect(fights).toHaveLength(1);
    const encounterId = fights[0].id;
    const forPlayer = () => page.request.get(`/api/v1/encounters/${encounterId}`);
    expect((await forPlayer()).status()).toBe(404);
    await expect(page.getByTestId('ai-table-fight-link')).toHaveCount(0);

    await say(
      page,
      'I draw my sword.',
      'A dire wolf leaps at you!',
      { calls: [['add_combatant', { encounterId, kind: 'monster', name: 'Dire wolf', hpMax: 22, initMod: -30 }]] },
      { calls: [['roll_initiative', { encounterId }]] },
      { calls: [['begin_encounter', { encounterId }]] },
    );
    // The fight is there for the player, one press from the story.
    await page.getByTestId('ai-table-fight-link').click();
    await expect(page).toHaveURL(new RegExp(`/c/${campaignId}/encounters/${encounterId}$`));
    await expect(page.getByText('Dire wolf').first()).toBeVisible();

    const { combatants } = (await (await forPlayer()).json()) as { combatants: Array<{ id: number; name: string }> };
    const wolf = combatants.find((c) => c.name === 'Dire wolf')!.id;
    const mira = combatants.find((c) => c.name === 'Mira')!.id;
    await page.goto(`/c/${campaignId}/table`);

    // Mira is first. When her turn ends, the wolf takes its own, and nobody has to write for it.
    const first = say(page, 'I cut at its flank.', 'Your blade bites.', {
      calls: [['update_combatant', { encounterId, combatantId: wolf, hpDelta: -5 }], ['next_turn', { encounterId }]],
    });
    ai.steps.push(
      { calls: [['update_combatant', { encounterId, combatantId: mira, hpDelta: -4 }], ['next_turn', { encounterId }]] },
      { say: 'The wolf tears at your arm.' },
    );
    await first;
    await expect(page.getByRole('log', { name: 'Table transcript' })).toContainText('The wolf tears at your arm.');
    expect(await (await forPlayer()).json()).toMatchObject({ currentCombatantId: mira, round: 2 });

    await say(page, 'I strike at the wolf.', 'The wolf falls.', { calls: [['update_combatant', { encounterId, combatantId: wolf, hpDelta: -22 }]] });
    await say(page, 'Is it over?', 'The reeds are silent again.', { calls: [['end_encounter', { encounterId }]] });

    await expect(page.getByTestId('ai-table-fight-link')).toHaveCount(0);
    expect(await (await forPlayer()).json()).toMatchObject({ status: 'ended' });

    await say(page, 'What did it guard?', 'A silver bell, and a name.', {
      calls: [
        ['award_xp', { campaignId, amount: 100 }],
        ['add_inventory_item', { campaignId, name: 'Silver bell' }],
        ['create_quest', { campaignId, title: 'Whose bell is it?', hidden: false }],
      ],
    });
    await page.goto(`/c/${campaignId}/quests`);
    await expect(page.getByText('Whose bell is it?').first()).toBeVisible();
    expect(await send(page.request, 'get', `campaigns/${campaignId}/characters`)).toMatchObject([{ name: 'Mira', xp: 100 }]);
    expect(await send(dm, 'get', `campaigns/${campaignId}/ai-dm/tool-confirmations`)).toEqual([]);
    expect(await send(dm, 'get', `campaigns/${campaignId}/proposals`)).toEqual([]);
  } finally {
    await send(admin, 'patch', 'settings', { experimentalAiDm: before.experimentalAiDm });
    await admin.dispose();
    await dm.dispose();
  }
});
