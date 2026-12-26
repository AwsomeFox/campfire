/**
 * Issue #2311 — a player alone with the AI gets through a whole fight. No DM is at the table, so
 * nothing may wait for one: the AI creates the fight, starts it, plays it and ends it.
 *
 * The test plays the AI provider on a loopback port; the rest is the real server and the real UI.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { CREDS } from '../global-setup';
import { stateFor } from './seed';

type Step = { calls: Array<[name: string, args: Record<string, unknown>]> } | { say: string };

let provider: Server;
let baseUrl: string;
/** What the AI does next, one step per request to the provider. */
const steps: Step[] = [];

const read = async (req: IncomingMessage): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
};

test.beforeAll(async () => {
  let callNo = 0;
  provider = createServer((req, res) => {
    void read(req).then(() => {
      const step = steps.shift() ?? { say: 'The story goes on.' };
      const frames: unknown[] = [];
      if ('say' in step) {
        frames.push({ type: 'response.output_text.delta', delta: step.say });
      } else {
        step.calls.forEach(([name, args], output_index) => {
          const item = { type: 'function_call', call_id: `call_${(callNo += 1)}`, name, arguments: JSON.stringify(args) };
          frames.push(
            { type: 'response.output_item.added', output_index, item: { ...item, arguments: '' } },
            { type: 'response.output_item.done', output_index, item },
          );
        });
      }
      frames.push({ type: 'response.completed', response: { status: 'completed', output: [], usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10 } } });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(''));
    });
  });
  await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`;
});

test.afterAll(async () => {
  await new Promise((resolve) => provider.close(resolve));
});

async function send<T>(ctx: APIRequestContext, method: 'get' | 'post' | 'put' | 'patch', path: string, data?: unknown): Promise<T> {
  const res = await ctx[method](`/api/v1/${path}`, { data });
  expect(res.ok(), `${method} ${path}: ${await res.text()}`).toBe(true);
  return (await res.json()) as T;
}

/** The player speaks at the table and waits for the AI's answer. */
async function say(page: Page, words: string, answer: string, ...actions: Step[]): Promise<void> {
  steps.push(...actions, { say: answer });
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
    await send(dm, 'put', `campaigns/${campaignId}/ai-provider`, { providerType: 'openai', model: 'fake-model', baseUrl, apiKey: 'fake-key' });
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
      { calls: [['add_combatant', { encounterId, kind: 'monster', name: 'Dire wolf', hpMax: 22, initMod: 2 }]] },
      { calls: [['roll_initiative', { encounterId }]] },
      { calls: [['begin_encounter', { encounterId }]] },
    );
    // The fight is there for the player, one press from the story.
    await page.getByTestId('ai-table-fight-link').click();
    await expect(page).toHaveURL(new RegExp(`/c/${campaignId}/encounters/${encounterId}$`));
    await expect(page.getByText('Dire wolf').first()).toBeVisible();

    const { combatants } = (await (await forPlayer()).json()) as { combatants: Array<{ id: number; name: string }> };
    const wolf = combatants.find((c) => c.name === 'Dire wolf')!.id;
    await page.goto(`/c/${campaignId}/table`);
    await say(page, 'I strike at the wolf.', 'The wolf falls.', { calls: [['update_combatant', { encounterId, combatantId: wolf, hpDelta: -22 }]] });
    await say(page, 'Is it over?', 'The reeds are silent again.', { calls: [['end_encounter', { encounterId }]] });

    await expect(page.getByTestId('ai-table-fight-link')).toHaveCount(0);
    expect(await (await forPlayer()).json()).toMatchObject({ status: 'ended' });
    expect(await send(dm, 'get', `campaigns/${campaignId}/ai-dm/tool-confirmations`)).toEqual([]);
  } finally {
    await send(admin, 'patch', 'settings', { experimentalAiDm: before.experimentalAiDm });
    await admin.dispose();
    await dm.dispose();
  }
});
