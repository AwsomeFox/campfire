import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { openCockpitTab } from '../lib/encounterCockpit';
import { stateFor } from './seed';

/**
 * Issue #2309 — what the AI table page shows is what the server holds, for the DM and for a
 * player, live and after a reload. Real server, real event stream; only the AI provider is a fake.
 */

/** One reply of the fake: its text, and then a tool call or a failure in the middle. */
interface Reply { text?: string; tool?: { name: string; args: Record<string, unknown> }; breakOff?: boolean }

let provider: Server;
let providerUrl: string;
const replies: Reply[] = [];

test.beforeAll(async () => {
  provider = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const { text = '', tool, breakOff } = replies.shift() ?? { text: 'Nothing was scripted.' };
      const send = (event: unknown) => res.write(`data: ${JSON.stringify(event)}\n\n`);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (text) send({ type: 'response.output_text.delta', item_id: 'msg', output_index: 0, delta: text });
      if (breakOff) {
        // Later, so that the text is on the table first.
        setTimeout(() => {
          send({ type: 'response.failed', response: { status: 'failed', error: { code: 'server_error', message: 'The model stopped.' } } });
          res.end();
        }, 2_000);
        return;
      }
      if (tool) {
        const item = { type: 'function_call', id: 'fc', call_id: 'call', name: tool.name, arguments: JSON.stringify(tool.args) };
        send({ type: 'response.output_item.added', output_index: 1, item: { ...item, arguments: '' } });
        send({ type: 'response.function_call_arguments.done', item_id: 'fc', output_index: 1, arguments: item.arguments });
        send({ type: 'response.output_item.done', output_index: 1, item });
      }
      send({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 1 } } });
      res.end();
    });
  });
  await new Promise<void>((done) => provider.listen(0, '127.0.0.1', done));
  providerUrl = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`;
});
test.afterAll(() => new Promise<void>((done) => {
  provider.close(() => done());
  provider.closeAllConnections();
}));

async function ok(res: Awaited<ReturnType<APIRequestContext['post']>>) {
  expect(res.ok(), await res.text()).toBeTruthy();
  return res.json();
}

/** A fight that has not started, in which Alder acts before Birch. */
async function fightIn(dm: APIRequestContext, campaignId: number, hidden: boolean): Promise<number> {
  const { id: encounterId } = await ok(await dm.post(`/api/v1/campaigns/${campaignId}/encounters`, { data: { name: 'The gate', hidden } }));
  for (const [name, initiative] of [['Alder', 20], ['Birch', 10]] as const) {
    const { id } = await ok(await dm.post(`/api/v1/encounters/${encounterId}/combatants`, { data: { kind: 'monster', name, hpMax: 10 } }));
    await ok(await dm.patch(`/api/v1/encounters/${encounterId}/combatants/${id}`, { data: { initiative } }));
  }
  return encounterId;
}

/** A campaign of its own, with a running fight, whose AI runs the game on the fake provider. */
async function table(dm: APIRequestContext, player: APIRequestContext) {
  const { id: campaignId } = await ok(await dm.post('/api/v1/campaigns', { data: { name: 'True state' } }));
  const me = await ok(await player.get('/api/v1/me'));
  await ok(await dm.post(`/api/v1/campaigns/${campaignId}/members`, { data: { userId: (me.user ?? me).id, role: 'player' } }));
  const encounterId = await fightIn(dm, campaignId, false);
  await ok(await dm.post(`/api/v1/encounters/${encounterId}/start`));
  await ok(await dm.put(`/api/v1/campaigns/${campaignId}/ai-provider`, {
    data: { providerType: 'openai', model: 'fake', baseUrl: providerUrl, apiKey: 'not-a-real-key' },
  }));
  await ok(await dm.put(`/api/v1/campaigns/${campaignId}/ai-dm`, { data: { mode: 'driver', enabled: true, tokenBudget: 100_000 } }));
  return { campaignId, encounterId };
}

const log = (page: Page) => page.locator('.cf-ai-table__log');
/** The whole visible story, as text. */
const story = async (page: Page) => (await log(page).innerText()).replace(/\s+/g, ' ');

test('waiting changes, broken-off replies and the turn show as the server has them', async ({ browser }) => {
  test.setTimeout(120_000);
  // The fight page gets a context of its own: each page keeps three event streams open, and over
  // plain HTTP a browser allows six connections in all.
  const contexts = await Promise.all(
    (['dm', 'player', 'dm'] as const).map((who) => browser.newContext({ storageState: stateFor(who) })),
  );
  try {
    const [dm, player, fight] = await Promise.all(contexts.map((c) => c.newPage()));
    const { campaignId, encounterId } = await table(dm.request, player.request);
    const say = async (input: string, ...script: Reply[]) => {
      replies.push(...script);
      const res = await player.request.post(`/api/v1/campaigns/${campaignId}/ai-dm/message`, { data: { input } });
      expect(res.ok(), await res.text()).toBeTruthy();
      expect(replies).toHaveLength(0);
    };
    const both = async (check: (page: Page) => Promise<void>) => { await check(dm); await check(player); };
    const reload = () => both(async (page) => {
      const before = await story(page);
      await page.reload();
      await expect.poll(() => story(page)).toBe(before);
    });

    await both(async (page) => {
      await page.goto(`/c/${campaignId}/table`);
      await expect(page.getByTestId('ai-table-fight-link')).toContainText("Alder's turn");
    });

    const approveChanges = async (enabled: boolean) =>
      ok(await dm.request.post(`/api/v1/campaigns/${campaignId}/ai-dm/collaborative`, { data: { enabled } }));

    // The provider breaks off in the middle of a reply. The next reply is complete. (While a DM approves
    // every change, players do not get the broken-off one, #2452.)
    await approveChanges(false);
    // Alone, the AI at once also plays Alder (#2512), and again when a person took part. Then it waits.
    const waits = (times: number) => both((page) => expect.poll(async () => (await story(page)).split('The AI is waiting for the players').length - 1).toBe(times));
    await waits(1);
    const breaking = say('I push the gate.', { text: 'The gate creaks and', breakOff: true });
    await both((page) => expect(log(page)).toContainText('The gate creaks and'));
    await breaking;
    await say('I push again.', { text: 'It swings open at last.' });
    await both(async (page) => {
      await expect(log(page)).toContainText('It swings open at last.');
      const text = await story(page);
      for (const reply of ['The gate creaks and', 'It swings open at last.']) expect(text.split(reply)).toHaveLength(2);
      expect(text.indexOf('The gate creaks and')).toBeLessThan(text.indexOf('It swings open at last.'));
    });
    await waits(2);
    await reload();

    await approveChanges(true);
    // A change of turn that waits is not a change of turn.
    const nextTurn = { tool: { name: 'next_turn', args: { encounterId } } };
    await fight.goto(`/c/${campaignId}/encounters/${encounterId}`);
    await openCockpitTab(fight, 'driver');
    await fight.getByTestId('encounter-ai-driver-toggle').click();
    const panel = fight.getByRole('log', { name: 'AI DM transcript' });
    await expect(panel).toContainText('It swings open at last.');
    await say('Go on.', nextTurn, { text: 'Birch is next.' });
    await expect(fight.getByText('The AI DM asked for approval: Next turn').first()).toBeVisible();
    await expect(fight.getByText('The AI DM next turn')).toHaveCount(0);
    await expect(panel).toContainText(/next turn · waits for a DM/i);
    await expect(log(dm)).toContainText(/next turn · waits for a DM/i);
    await both((page) => expect(page.getByTestId('ai-table-fight-link')).toContainText("Alder's turn"));
    // A player is not told what waits (#2452).
    await expect(player.getByText('Waiting for the DM', { exact: true }).first()).toBeVisible();
    await expect(log(player)).not.toContainText(/next turn|Birch is next/i);
    await reload();

    const decide = async (action: 'approve' | 'reject') => {
      const queue = await ok(await dm.request.get(`/api/v1/campaigns/${campaignId}/ai-dm/tool-confirmations`));
      await ok(await dm.request.post(`/api/v1/campaigns/${campaignId}/ai-dm/tool-confirmation`, {
        data: { action, confirmationId: queue[0].id },
      }));
    };
    await decide('approve');
    await expect(log(dm)).toContainText(/next turn · approved and made/i);
    await expect(log(player)).toContainText('Birch is next.');
    await both(async (page) => {
      await expect(page.getByTestId('ai-table-fight-link')).toContainText("Birch's turn");
      await expect(page.locator('textarea').first()).toHaveAttribute('placeholder', /Birch's turn/);
    });

    await say('And on.', nextTurn, { text: 'Alder is next.' });
    await decide('reject');
    await expect(log(dm)).toContainText(/next turn · rejected/i);
    await reload();
    await expect(log(player)).not.toContainText(/next turn|Alder is next/i);
    await expect(panel).not.toContainText(/waits for a DM/i);
    await expect(panel).toContainText(/next turn · approved and made/i);
    await expect(panel).toContainText(/next turn · rejected/i);

    // Somebody acts on the fight page, and ends the fight there.
    await ok(await dm.request.post(`/api/v1/encounters/${encounterId}/next-turn`, { data: {} }));
    await both((page) => expect(page.getByTestId('ai-table-fight-link')).toContainText("Alder's turn"));
    await ok(await dm.request.post(`/api/v1/encounters/${encounterId}/end`, { data: {} }));
    await both(async (page) => {
      await expect(page.getByTestId('ai-table-fight-link')).toHaveCount(0);
      await expect(page.locator('textarea').first()).toHaveAttribute('placeholder', 'Describe what you do…');
    });
  } finally {
    await Promise.all(contexts.map((c) => c.close()));
  }
});

test('on a phone a DM answers a whole AI turn with one tap, and can say why not (#2366)', async ({ browser }) => {
  const phone = { viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true };
  const contexts = await Promise.all((['dm', 'player'] as const).map((who) => browser.newContext({ storageState: stateFor(who), ...phone })));
  try {
    const [dm, player] = await Promise.all(contexts.map((c) => c.newPage()));
    const { campaignId, encounterId } = await table(dm.request, player.request);
    const { id: characterId } = await ok(await dm.request.post(`/api/v1/campaigns/${campaignId}/characters`, {
      data: { name: 'Mira', hpCurrent: 90, hpMax: 90, xp: 20 },
    }));
    const hit = (delta: number) => ({ tool: { name: 'update_character_hp', args: { characterId, delta } } });
    const nextTurn = { tool: { name: 'next_turn', args: { encounterId } } };
    const say = async (...script: Reply[]) => {
      replies.push(...script);
      await ok(await player.request.post(`/api/v1/campaigns/${campaignId}/ai-dm/message`, { data: { input: 'Go on.' } }));
    };
    const hp = async () => (await ok(await dm.request.get(`/api/v1/characters/${characterId}`))).hpCurrent;
    await dm.goto(`/c/${campaignId}/table`);
    await player.goto(`/c/${campaignId}/table`);

    await say(hit(-7), hit(-2), nextTurn, hit(-1), { text: 'The brute swings.' });
    const turn = dm.getByTestId('ai-tool-confirmation-turn');
    await expect(turn.getByTestId('ai-tool-confirmation-row')).toHaveText(
      ['Deal 7 damage to Mira', 'Deal 2 damage to Mira', 'Advance to the next turn (open for more)', 'Deal 1 damage to Mira'],
    );
    // All of it is on screen at once, so nothing is approved unseen.
    await expect(turn).toBeInViewport({ ratio: 1 });
    await turn.getByRole('button', { name: 'Approve all' }).tap();
    await expect(dm.getByTestId('ai-tool-confirmations')).toHaveCount(0);
    expect(await hp()).toBe(80);
    await expect(dm.getByTestId('ai-table-fight-link')).toContainText("Birch's turn");
    await expect(log(dm).getByText(/approved and made/i)).toHaveCount(4);
    await expect(log(player)).toContainText('The brute swings.');

    await say(hit(-9), hit(-9), { text: 'It swings again.' });
    await turn.getByRole('button', { name: 'Say why not' }).tap();
    const why = turn.getByRole('textbox', { name: /Why not/ });
    await expect(why).toBeFocused();
    await why.fill('She has cover here.');
    await turn.getByRole('button', { name: 'Reject all' }).tap();
    await expect(dm.getByTestId('ai-tool-confirmations')).toHaveCount(0);
    expect(await hp()).toBe(80);
    await expect(log(dm).getByText(/· rejected/i)).toHaveCount(2);

    // Changes of two turns can wait only while the AI acts alone (#2452). A second tap on the same place
    // does not approve the second one. The fight goes first: alone, the AI would play its monsters (#2512).
    await ok(await dm.request.delete(`/api/v1/encounters/${encounterId}`));
    await ok(await dm.request.post(`/api/v1/campaigns/${campaignId}/ai-dm/collaborative`, { data: { enabled: false } }));
    // It gives XP by itself, but still asks before it takes some away.
    const lose = (amount: number) => ({ tool: { name: 'award_xp', args: { campaignId, characterId, amount: -amount } } });
    const xp = async () => (await ok(await dm.request.get(`/api/v1/characters/${characterId}`))).xp;
    await say(lose(1), lose(1), { text: 'A memory fades.' });
    await say(lose(9), lose(9), { text: 'More memories fade.' });
    await expect(turn).toHaveCount(2);
    const all = turn.first().getByRole('button', { name: 'Approve all' });
    await all.scrollIntoViewIfNeeded();
    await expect(all).toBeEnabled();
    const spot = (await all.boundingBox())!;
    await dm.touchscreen.tap(spot.x + spot.width / 2, spot.y + spot.height / 2);
    await dm.waitForTimeout(200);
    await dm.touchscreen.tap(spot.x + spot.width / 2, spot.y + spot.height / 2);
    await expect(turn).toHaveCount(1);
    await expect(turn.getByTestId('ai-tool-confirmation-row')).toHaveText([/9 XP/, /9 XP/]);
    // Once the buttons are back nothing more is on its way.
    await expect(turn.getByRole('button', { name: 'Approve all' })).toBeEnabled();
    expect(await xp()).toBe(18);
    await turn.getByRole('button', { name: 'Reject all' }).tap();
    await expect(dm.getByTestId('ai-tool-confirmations')).toHaveCount(0);
    expect(await xp()).toBe(18);
    // The players saw these texts at once, so they also read what became of the changes.
    await expect(log(player).getByText(/approved and made/i)).toHaveCount(2);
    await expect(log(player).getByText(/· rejected/i)).toHaveCount(2);
    await expect(log(player)).not.toContainText('It swings again.');
    await expect(player.locator('body')).not.toContainText('She has cover here.');
  } finally {
    await Promise.all(contexts.map((c) => c.close()));
  }
});

test('the AI table page follows a hidden fight for the DM, and shows a player nothing of it', async ({ browser }) => {
  const contexts = await Promise.all((['dm', 'player'] as const).map((who) => browser.newContext({ storageState: stateFor(who) })));
  try {
    const [dm, player] = await Promise.all(contexts.map((c) => c.newPage()));
    const { campaignId, encounterId } = await table(dm.request, player.request);
    await ok(await dm.request.post(`/api/v1/encounters/${encounterId}/end`, { data: {} }));
    const hiddenId = await fightIn(dm.request, campaignId, true);
    for (const page of [dm, player]) {
      await page.goto(`/c/${campaignId}/table`);
      await expect(page.locator('textarea').first()).toHaveAttribute('placeholder', 'Describe what you do…');
    }

    const link = dm.getByTestId('ai-table-fight-link');
    await ok(await dm.request.post(`/api/v1/encounters/${hiddenId}/start`));
    await expect(link).toContainText("Alder's turn");
    await ok(await dm.request.post(`/api/v1/encounters/${hiddenId}/next-turn`, { data: {} }));
    await expect(link).toContainText("Birch's turn");
    await expect(player.getByTestId('ai-table-fight-link')).toHaveCount(0);
    await ok(await dm.request.post(`/api/v1/encounters/${hiddenId}/end`, { data: {} }));
    await expect(link).toHaveCount(0);
  } finally {
    await Promise.all(contexts.map((c) => c.close()));
  }
});
