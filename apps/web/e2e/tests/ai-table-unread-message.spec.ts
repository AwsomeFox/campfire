/** Issue #2497 — a player's message that the AI never reads says so in the story, for everybody and after a reload. */
import { expect, test, type APIRequestContext } from '@playwright/test';
import { CREDS } from '../global-setup';
import { fakeAiProvider } from '../lib/fakeAiProvider';
import { stateFor } from './seed';

test.use({ serviceWorkers: 'block' });

async function send<T>(ctx: APIRequestContext, method: 'get' | 'post' | 'put' | 'patch', path: string, data?: unknown): Promise<T> {
  const res = await ctx[method](`/api/v1/${path}`, { data });
  expect(res.ok(), `${method} ${path}: ${await res.text()}`).toBe(true);
  return (await res.json()) as T;
}

test('a message that waits when the DM pauses the AI is marked, and can be sent again', async ({ browser, playwright, baseURL }) => {
  const ai = await fakeAiProvider();
  const admin = await playwright.request.newContext({ baseURL, storageState: stateFor('admin') });
  const dmContext = await browser.newContext({ storageState: stateFor('dm') });
  const playerContext = await browser.newContext({ storageState: stateFor('player') });
  const dm = dmContext.request;
  const before = await send<{ experimentalAiDm: boolean }>(admin, 'get', 'settings');
  await send(admin, 'patch', 'settings', { experimentalAiDm: true });
  try {
    const { id: campaignId } = await send<{ id: number }>(dm, 'post', 'campaigns', { name: 'Unread' });
    const users = await send<Array<{ id: number; username: string }>>(admin, 'get', 'users');
    await send(dm, 'post', `campaigns/${campaignId}/members`, { userId: users.find((u) => u.username === CREDS.player.username)!.id, role: 'player' });
    await send(dm, 'put', `campaigns/${campaignId}/ai-provider`, { providerType: 'openai', model: 'fake-model', baseUrl: ai.baseUrl, apiKey: 'fake-key' });
    await send(dm, 'put', `campaigns/${campaignId}/ai-dm`, { mode: 'driver', approveChanges: false, tokenBudget: 1_000_000 });
    const message = `/api/v1/campaigns/${campaignId}/ai-dm/message`;
    const pages = [await dmContext.newPage(), await playerContext.newPage()];
    for (const page of pages) await page.goto(`/c/${campaignId}/table`);
    const [dmStory, playerStory] = pages.map((page) => page.getByRole('log', { name: 'Table transcript' }));
    const player = pages[1];

    let answer = (): void => undefined;
    ai.steps.push({ say: 'It tolls again.', until: new Promise<void>((done) => { answer = done; }) });
    const first = dm.post(message, { data: { input: 'The bell tolls.' } });
    await expect(playerStory).toContainText('The bell tolls.');
    // This request is cut off long before the AI is free, as a proxy or a phone may do.
    await playerContext.request.post(message, { data: { input: 'I look up.' }, timeout: 1_000 }).catch(() => undefined);
    for (const story of [dmStory, playerStory]) await expect(story).toContainText(/I look up\.\s*Waiting for the AI/);

    await send(dm, 'post', `campaigns/${campaignId}/ai-dm/pause`, { paused: true });
    answer();
    await first;
    const NOT_READ = /I look up\.\s*The AI did not read this message\. Send it again to get an answer\./;
    for (const story of [dmStory, playerStory]) await expect(story).toContainText(NOT_READ);
    await player.reload();
    await expect(playerStory).toContainText(NOT_READ);
    await expect(playerStory).not.toContainText('Waiting for the AI');

    await send(dm, 'post', `campaigns/${campaignId}/ai-dm/resume`, {});
    ai.steps.push({ say: 'A crow sits on the bell.' });
    await player.getByRole('textbox', { name: 'Your action' }).fill('I look up.');
    await player.getByTestId('ai-table-composer').getByRole('button', { name: 'Send' }).click();
    await expect(playerStory).toContainText('A crow sits on the bell.');
  } finally {
    await send(admin, 'patch', 'settings', { experimentalAiDm: before.experimentalAiDm });
    await admin.dispose();
    await dmContext.close();
    await playerContext.close();
    await ai.close();
  }
});
