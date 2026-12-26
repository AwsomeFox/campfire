/**
 * A DM makes every change of the AI wait for approval, from the AI table page (#2303).
 *
 * Nothing is stubbed: the real server runs the turns, and only the AI service is a small fake on
 * this computer that answers as OpenAI does and asks for the change the test wants.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, request as playwrightRequest, test } from '@playwright/test';
import { assertAxeClean, createAxeBuilder } from '../lib/axe';
import { stateFor } from './seed';

test.use({ storageState: stateFor('dm'), viewport: { width: 320, height: 640 } });

let ai: Server;
/** The change the AI asks for in its next turn. */
let wanted: { characterId: number; delta: number };

test.beforeAll(async () => {
  // Every reply differs: an AI that repeats itself is stopped.
  let replies = 0;
  ai = createServer((req, res) => {
    let text = '';
    req.on('data', (chunk) => { text += chunk; });
    req.on('end', () => {
      const body = JSON.parse(text || '{}') as { model?: string; input?: { type?: string }[] };
      const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 };
      const events = body.input?.at(-1)?.type === 'function_call_output'
        ? [{ type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, delta: `Stone ${replies += 1} rolls past.` }]
        : [{
          type: 'response.output_item.done',
          output_index: 0,
          item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'update_character_hp', arguments: JSON.stringify(wanted) },
        }];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const event of [...events, { type: 'response.completed', response: { model: body.model, status: 'completed', usage } }]) {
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

test('a change waits for the DM from the first turn on; switched off, it happens at once', async ({ page, baseURL }) => {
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
  const campaign = await ok('post', '/campaigns', { name: 'Falling rocks' });
  try {
    await ok('patch', '/settings', { experimentalAiDm: true }, admin);
    const at = `/campaigns/${campaign.id}`;
    const hero = await ok('post', `${at}/characters`, { name: 'Rowan', hpMax: 20, hpCurrent: 20 });
    const hp = async () => (await ok('get', `/characters/${hero.id}`)).hpCurrent;
    await ok('put', `${at}/ai-provider`, {
      providerType: 'openai', model: 'fake', apiKey: 'fake-key', baseUrl: `http://127.0.0.1:${(ai.address() as AddressInfo).port}/v1`,
    });
    await ok('put', `${at}/ai-dm`, { enabled: true, mode: 'driver', tokenBudget: 1_000_000 });

    const approvalSwitch = page.getByRole('switch', { name: 'Approve every change before it happens' });
    const more = page.getByTestId('ai-table-more');
    const waiting = page.getByTestId('ai-tool-confirmation-row');
    const setSwitch = async (on: boolean) => {
      await more.click();
      await expect(approvalSwitch).toHaveAttribute('aria-checked', String(!on));
      await approvalSwitch.focus();
      await page.keyboard.press('Space');
      await expect(approvalSwitch).toHaveAttribute('aria-checked', String(on));
      await page.getByRole('button', { name: 'Close', exact: true }).click();
    };
    /** One turn of the AI, in which it wants to change Rowan's hit points by `delta`. */
    const turn = async (delta: number) => {
      wanted = { characterId: hero.id, delta };
      await page.getByRole('textbox', { name: 'Your action' }).fill('I walk on.');
      const done = page.waitForResponse((r) => r.url().endsWith('/ai-dm/message'), { timeout: 30_000 });
      await page.getByRole('button', { name: 'Send', exact: true }).click();
      expect((await done).status()).toBe(201);
    };

    await page.goto(`/c/${campaign.id}/table`);

    await expect(page.locator('.cf-ai-table__bar .cf-chip')).toHaveText('DM approves');
    await turn(-3);
    await expect(waiting).toHaveCount(1);
    expect(await hp()).toBe(20);
    await waiting.getByRole('button', { name: 'Approve' }).click();
    await expect(waiting).toHaveCount(0);
    expect(await hp()).toBe(17);

    // What waits when it is switched off neither happens nor goes away, and the AI waits for it too (#2452).
    await turn(-5);
    await expect(waiting).toHaveCount(1);
    await setSwitch(false);
    await expect(waiting).toHaveCount(1);
    expect(await hp()).toBe(17);
    await expect(page.getByRole('textbox', { name: 'Your action' })).toBeDisabled();
    await waiting.getByRole('button', { name: 'Approve' }).click();
    await expect.poll(hp).toBe(12);
    await turn(-4);
    await expect.poll(hp).toBe(8);
    await expect(waiting).toHaveCount(0);

    // Someone else switches it: the open dialog follows, and fits a small phone.
    await more.click();
    await expect(approvalSwitch).toHaveAttribute('aria-checked', 'false');
    await ok('post', `${at}/ai-dm/collaborative`, { enabled: true });
    await expect(approvalSwitch).toHaveAttribute('aria-checked', 'true');
    // The table keeps its other tools while approval is on.
    await expect(page.getByRole('dialog').getByRole('button', { name: 'Call a vote' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
    await expect(approvalSwitch).toBeInViewport({ ratio: 1 });
    assertAxeClean(await createAxeBuilder(page).include('[data-testid="ai-approval-switch"]').analyze());
  } finally {
    await ok('patch', '/settings', { experimentalAiDm: before.experimentalAiDm }, admin);
    await admin.dispose();
    await api.delete(`/api/v1/campaigns/${campaign.id}`);
  }
});
