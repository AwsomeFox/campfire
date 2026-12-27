/** Issue #2497 — what the AI never reads says so in the story, for everybody and after a reload. */
import { expect, test as base, type APIRequestContext, type Page } from '@playwright/test';
import { CREDS } from '../global-setup';
import { fakeAiProvider } from '../lib/fakeAiProvider';
import { stateFor } from './seed';

async function send<T>(ctx: APIRequestContext, method: 'get' | 'post' | 'put' | 'patch', path: string, data?: unknown): Promise<T> {
  const res = await ctx[method](`/api/v1/${path}`, { data });
  expect(res.ok(), `${method} ${path}: ${await res.text()}`).toBe(true);
  return (await res.json()) as T;
}

/** The open AI table of a DM and of a player, with an AI that says what the test tells it to. */
const test = base.extend<{ table: { campaignId: number; ai: Awaited<ReturnType<typeof fakeAiProvider>>; dmPage: Page; playerPage: Page } }>({
  table: async ({ browser, playwright, baseURL }, provide) => {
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
      const pages = [await dmContext.newPage(), await playerContext.newPage()];
      for (const page of pages) await page.goto(`/c/${campaignId}/table`);
      await provide({ campaignId, ai, dmPage: pages[0], playerPage: pages[1] });
    } finally {
      await send(admin, 'patch', 'settings', { experimentalAiDm: before.experimentalAiDm });
      await admin.dispose();
      await dmContext.close();
      await playerContext.close();
      await ai.close();
    }
  },
});
test.use({ serviceWorkers: 'block' });
const storyOn = (page: Page) => page.getByRole('log', { name: 'Table transcript' });

test('a message that waits when the DM pauses the AI is marked, and can be sent again', async ({ table: { campaignId, ai, dmPage, playerPage } }) => {
  const message = `/api/v1/campaigns/${campaignId}/ai-dm/message`;
  const [dm, playerRequests] = [dmPage.request, playerPage.request];
  const [dmStory, playerStory] = [dmPage, playerPage].map(storyOn);

  let answer = (): void => undefined;
  ai.steps.push({ say: 'It tolls again.', until: new Promise<void>((done) => { answer = done; }) });
  const first = dm.post(message, { data: { input: 'The bell tolls.' } });
  await expect(playerStory).toContainText('The bell tolls.');
  // This request is cut off long before the AI is free, as a proxy or a phone may do.
  await playerRequests.post(message, { data: { input: 'I look up.' }, timeout: 1_000 }).catch(() => undefined);
  for (const story of [dmStory, playerStory]) await expect(story).toContainText(/I look up\.\s*Waiting for the AI/);

  await send(dm, 'post', `campaigns/${campaignId}/ai-dm/pause`, { paused: true });
  answer();
  await first;
  const NOT_READ = /I look up\.\s*The AI did not read this message\. Send it again to get an answer\./;
  for (const story of [dmStory, playerStory]) await expect(story).toContainText(NOT_READ);
  await playerPage.reload();
  await expect(playerStory).toContainText(NOT_READ);
  await expect(playerStory).not.toContainText('Waiting for the AI');

  await send(dm, 'post', `campaigns/${campaignId}/ai-dm/resume`, {});
  ai.steps.push({ say: 'A crow sits on the bell.' });
  await playerPage.getByRole('textbox', { name: 'Your action' }).fill('I look up.');
  await playerPage.getByTestId('ai-table-composer').getByRole('button', { name: 'Send' }).click();
  await expect(playerStory).toContainText('A crow sits on the bell.');
});

test('a turn is repeated once, and the story shows who disputed what and that the AI did not read it', async ({ table: { campaignId, ai, dmPage, playerPage } }) => {
  const stories = [dmPage, playerPage].map(storyOn);
  ai.steps.push({ say: '' });
  await send(dmPage.request, 'post', `campaigns/${campaignId}/ai-dm/message`, { input: 'The bell tolls.' });

  let answer = (): void => undefined;
  ai.steps.push({ say: 'It tolls again.', until: new Promise<void>((done) => { answer = done; }) });
  await dmPage.getByRole('button', { name: 'Retry', exact: true }).click();
  for (const story of stories) await expect(story).toContainText('asked the AI to try again.');
  await playerPage.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(playerPage.getByText('The AI is already working on this. There is no need to ask again.')).toBeVisible();

  // A dispute waits for its turn, which never comes.
  await playerPage.request
    .post(`/api/v1/campaigns/${campaignId}/ai-dm/flag`, { data: { objection: 'There is no bell.' }, timeout: 1_000 })
    .catch(() => undefined);
  for (const story of stories) await expect(story).toContainText(/disagrees with the AI: “There is no bell\.”\s*Waiting for the AI/);
  await send(dmPage.request, 'post', `campaigns/${campaignId}/ai-dm/pause`, { paused: true });
  answer();
  await playerPage.reload();
  for (const story of stories) {
    await expect(story).toContainText(/“There is no bell\.”\s*The AI did not read this message\. Send it again to get an answer\./);
    await expect(story).toContainText('The AI was stopped before it had finished.');
    await expect(story.getByText('asked the AI to try again.')).toHaveCount(1);
    await expect(story).not.toContainText('State:');
  }
});

test('a DM who disputes a rejected change reads first that only DMs get the words', async ({ table: { campaignId, ai, dmPage, playerPage } }) => {
  const dm = dmPage.request;
  await send(dm, 'put', `campaigns/${campaignId}/ai-dm`, { mode: 'driver', approveChanges: true, tokenBudget: 1_000_000 });
  const { id: characterId } = await send<{ id: number }>(dm, 'post', `campaigns/${campaignId}/characters`, { name: 'Mira', hpCurrent: 20, hpMax: 20 });
  await Promise.all([dmPage, playerPage].map((page) => page.reload()));
  // The AI asks for a change and writes nothing.
  ai.steps.push({ calls: [['update_character_hp', { characterId, delta: -20 }]] }, { say: '' });
  await send(dm, 'post', `campaigns/${campaignId}/ai-dm/message`, { input: 'I step on the plate.' });
  await dmPage.getByTestId('ai-tool-confirmation-reject').click();
  await expect(dmPage.getByTestId('ai-tool-confirmation-row')).toHaveCount(0);

  await dmPage.getByTestId('ai-table-more').click();
  await dmPage.getByRole('button', { name: 'Flag a ruling', exact: true }).click();
  await expect(dmPage.getByText('Only DMs can read this in the story.')).toBeVisible();
  await dmPage.getByPlaceholder('Why was that ruling wrong or unfair?').fill('Mira must not die in this trap.');
  ai.steps.push({ say: 'The trap clicks.' });
  await dmPage.getByRole('button', { name: 'Dispute the ruling' }).click();
  await expect(storyOn(playerPage)).toContainText('The trap clicks.');
  await expect(storyOn(dmPage)).toContainText('disagrees with the AI: “Mira must not die in this trap.” · Only DMs can read this.');
  await expect(playerPage.locator('body')).not.toContainText('must not die');
});
