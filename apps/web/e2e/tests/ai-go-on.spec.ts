/**
 * After a DM has answered the AI's changes, one tap lets it go on (#2381).
 *
 * Nothing is stubbed: the real server runs the turns, and only the AI service is a small fake on
 * this computer that answers as OpenAI does and keeps what it was sent.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, request as playwrightRequest, test } from '@playwright/test';
import { assertAxeClean, createAxeBuilder } from '../lib/axe';
import { stateFor } from './seed';

test.use({ storageState: stateFor('dm'), viewport: { width: 375, height: 667 } });

let ai: Server;
/** What the AI does next, one step per request. */
const steps: Array<{ deltas: number[] } | { say: string }> = [];
/** What it was sent, one text per request. */
const sent: string[] = [];
let characterId: number;

test.beforeAll(async () => {
  let calls = 0;
  ai = createServer((req, res) => {
    let text = '';
    req.on('data', (chunk) => { text += chunk; });
    req.on('end', () => {
      sent.push(text);
      const step = steps.shift() ?? { say: `Nothing more (${sent.length}).` };
      const events: unknown[] = 'say' in step
        ? [{ type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, delta: step.say }]
        : step.deltas.map((delta, output_index) => ({
          type: 'response.output_item.done',
          output_index,
          item: { type: 'function_call', id: `fc_${calls}`, call_id: `call_${calls += 1}`, name: 'update_character_hp', arguments: JSON.stringify({ characterId, delta }) },
        }));
      const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const event of [...events, { type: 'response.completed', response: { status: 'completed', usage } }]) {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      }
      res.end();
    });
  });
  await new Promise<void>((resolve) => ai.listen(0, '127.0.0.1', resolve));
});
test.afterAll(async () => {
  await new Promise((resolve) => ai.close(resolve));
});

test('approve all, tap, and the AI goes on knowing the outcome', async ({ page, baseURL }) => {
  test.slow();
  page.setDefaultTimeout(15_000);
  const api = page.request;
  const ok = async (method: 'get' | 'post' | 'put' | 'patch', path: string, data?: unknown, from = api) => {
    const res = await from[method](`/api/v1${path}`, { data });
    expect(res.ok(), `${method} ${path}: ${res.status()} ${await res.text()}`).toBe(true);
    return res.json();
  };
  const admin = await playwrightRequest.newContext({ baseURL, storageState: stateFor('admin') });
  const before = await ok('get', '/settings', undefined, admin);
  const campaign = await ok('post', '/campaigns', { name: 'The lever' });
  try {
    await ok('patch', '/settings', { experimentalAiDm: true }, admin);
    const at = `/campaigns/${campaign.id}`;
    ({ id: characterId } = await ok('post', `${at}/characters`, { name: 'Rowan', hpMax: 20, hpCurrent: 20 }));
    const hp = async () => (await ok('get', `/characters/${characterId}`)).hpCurrent;
    await ok('put', `${at}/ai-provider`, {
      providerType: 'openai', model: 'fake', apiKey: 'fake-key', baseUrl: `http://127.0.0.1:${(ai.address() as AddressInfo).port}/v1`,
    });
    await ok('put', `${at}/ai-dm`, { enabled: true, mode: 'driver', tokenBudget: 1_000_000 });
    await ok('post', `${at}/ai-dm/collaborative`, { enabled: true });

    await page.goto(`/c/${campaign.id}/table`);
    const story = page.getByRole('log', { name: 'Table transcript' });
    const goOn = page.getByRole('button', { name: 'Let the AI go on' });
    steps.push({ deltas: [-3, -4] }, { say: 'The lever creaks, and darts fly out of the wall.' });
    await page.getByRole('textbox', { name: 'Your action' }).fill('I pull the lever.');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(story).toContainText('darts fly out of the wall');
    const approveAll = page.getByTestId('ai-tool-confirmation-approve-all');
    await expect(approveAll).not.toHaveAttribute('aria-disabled', 'true');
    await expect(goOn).toHaveCount(0);

    // A finger that goes on tapping in the same place decides nothing more.
    const box = (await approveAll.boundingBox())!;
    const asked = sent.length;
    for (let tap = 0; tap < 4; tap += 1) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await expect(goOn).toBeVisible();
    expect(await hp()).toBe(13);
    expect(sent).toHaveLength(asked);

    // On a phone the offer is whole on screen, and leaves the story to read.
    await expect(goOn).not.toHaveAttribute('aria-disabled', 'true');
    await expect(page.getByTestId('ai-go-on')).toBeInViewport({ ratio: 1 });
    const [offer, log] = [(await page.getByTestId('ai-go-on').boundingBox())!, (await story.boundingBox())!];
    expect(offer.y + offer.height).toBeLessThanOrEqual(log.y);
    expect(log.height).toBeGreaterThan(offer.height);
    assertAxeClean(await createAxeBuilder(page).include('[data-testid="ai-go-on"]').analyze());

    // It is still there after a reload.
    await page.reload();
    steps.push({ say: 'Rowan pulls two darts out of her arm.' });
    await expect(goOn).not.toHaveAttribute('aria-disabled', 'true');
    await goOn.dblclick();
    await expect(story).toContainText('two darts out of her arm');
    await expect(goOn).toHaveCount(0);
    expect(sent).toHaveLength(asked + 1);
    expect(sent.at(-1)!.match(/update_character_hp: approved by the DM, and done/g)).toHaveLength(2);
    await expect(story.getByText('I pull the lever.')).toHaveCount(1);
    expect(await hp()).toBe(13);
  } finally {
    await ok('patch', '/settings', { experimentalAiDm: before.experimentalAiDm }, admin);
    await admin.dispose();
    await api.delete(`/api/v1/campaigns/${campaign.id}`);
  }
});
