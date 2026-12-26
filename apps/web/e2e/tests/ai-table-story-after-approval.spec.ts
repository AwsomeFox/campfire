/**
 * Issue #2452 — a DM and a player side by side at the AI table, while a DM approves every change.
 * The player reads the AI's story only once it is true.
 */
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { CREDS } from '../global-setup';
import { fakeAiProvider } from '../lib/fakeAiProvider';
import { stateFor } from './seed';

test.use({ serviceWorkers: 'block' });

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

const story = (page: Page) => page.getByRole('log', { name: 'Table transcript' });
const box = (page: Page) => page.getByRole('textbox', { name: 'Your action' });
const press = (page: Page) => page.getByTestId('ai-table-composer').getByRole('button', { name: 'Send' }).click();

test('the player reads the story when the DM has approved it, and never when it was rejected', async ({ browser, playwright, baseURL }) => {
  const admin = await playwright.request.newContext({ baseURL, storageState: stateFor('admin') });
  const dmContext = await browser.newContext({ storageState: stateFor('dm') });
  // A context of its own: over plain HTTP a browser allows six connections, and each page keeps some open.
  const screenContext = await browser.newContext({ storageState: stateFor('dm') });
  const playerContext = await browser.newContext({ storageState: stateFor('player') });
  const dm = dmContext.request;
  const before = await send<{ experimentalAiDm: boolean }>(admin, 'get', 'settings');
  await send(admin, 'patch', 'settings', { experimentalAiDm: true });
  try {
    const { id: campaignId } = await send<{ id: number }>(dm, 'post', 'campaigns', { name: 'Side by side' });
    const users = await send<Array<{ id: number; username: string }>>(admin, 'get', 'users');
    await send(dm, 'post', `campaigns/${campaignId}/members`, { userId: users.find((u) => u.username === CREDS.player.username)!.id, role: 'player' });
    const { id: mira } = await send<{ id: number }>(dm, 'post', `campaigns/${campaignId}/characters`, { name: 'Mira', hpCurrent: 20, hpMax: 20 });
    const { id: questId } = await send<{ id: number }>(dm, 'post', `campaigns/${campaignId}/quests`, { title: 'Stop the baron', status: 'active' });
    await send(dm, 'put', `campaigns/${campaignId}/ai-provider`, { providerType: 'openai', model: 'fake-model', baseUrl: ai.baseUrl, apiKey: 'fake-key' });
    await send(dm, 'put', `campaigns/${campaignId}/ai-dm`, { mode: 'driver', approveChanges: true, tokenBudget: 1_000_000 });
    const hit = { calls: [['update_character_hp', { characterId: mira, delta: -7 }]] as Array<[string, Record<string, unknown>]> };

    const dmPage = await dmContext.newPage();
    const playerPage = await playerContext.newPage();
    await dmPage.goto(`/c/${campaignId}/table`);
    await playerPage.goto(`/c/${campaignId}/table`);
    const cards = dmPage.getByTestId('ai-tool-confirmation-row');
    // The screen that the whole table looks at. It is open under the DM's own sign-in.
    const screenPage = await screenContext.newPage();
    const followsTheAi = screenPage.waitForResponse((r) => r.url().includes('/ai-dm/transcript'));
    await screenPage.goto(`/c/${campaignId}/screen`);
    await followsTheAi;
    const ticker = screenPage.locator('.cf-ai-ticker');
    ai.steps.push({ say: 'A hallway opens before you.' });
    await box(playerPage).fill('We go in.');
    await press(playerPage);
    await expect(ticker).toContainText('A hallway opens before you.');

    ai.steps.push(hit, { say: 'The trap snaps shut on Mira.' });
    await box(playerPage).fill('I step on the plate.');
    await press(playerPage);

    // The DM has the text and the change together.
    await expect(story(dmPage)).toContainText('The trap snaps shut on Mira.');
    await expect(cards).toHaveCount(1);
    await expect(ticker).toContainText('A hallway opens before you.');
    // The player learns that it is the DM's turn, and nothing else.
    await expect(playerPage.getByText('Waiting for the DM', { exact: true }).first()).toBeVisible();
    await expect(box(playerPage)).toBeDisabled();
    await expect(story(playerPage)).toContainText('I step on the plate.');
    await expect(playerPage.locator('body')).not.toContainText(/trap snaps|damage/i);
    await playerPage.reload();
    await expect(story(playerPage)).toContainText('I step on the plate.');
    await expect(box(playerPage)).toBeDisabled();
    await expect(playerPage.locator('body')).not.toContainText(/trap snaps|damage/i);

    // No empty reply that looks as if the AI were still typing.
    await expect(story(playerPage)).not.toContainText('…');

    await dmPage.getByTestId('ai-tool-confirmation-approve').click();
    await expect(story(playerPage)).toContainText('The trap snaps shut on Mira.');
    await expect(ticker).toContainText('The trap snaps shut on Mira.');
    await expect(box(playerPage)).toBeEnabled();
    expect(await send(dm, 'get', `characters/${mira}`)).toMatchObject({ hpCurrent: 13 });

    // The player types while the DM's own message starts the next turn: the words stay.
    ai.steps.push(hit, { say: 'A second trap crushes Mira.' });
    await box(playerPage).fill('I jump away.');
    await box(dmPage).fill('Another plate clicks.');
    await press(dmPage);
    await expect(cards).toHaveCount(1);
    await expect(box(playerPage)).toBeDisabled();
    await expect(box(playerPage)).toHaveValue('I jump away.');
    // Also when a page has not heard of it yet: the server refuses, and the page says why.
    const refused = await playerContext.request.post(`/api/v1/campaigns/${campaignId}/ai-dm/message`, { data: { input: 'I jump away.' } });
    expect(refused.status()).toBe(409);

    await dmPage.getByTestId('ai-tool-confirmation-reject').click();
    await expect(cards).toHaveCount(0);
    await expect(ticker).toContainText('The trap snaps shut on Mira.');
    await expect(box(playerPage)).toBeEnabled();
    await expect(box(playerPage)).toHaveValue('I jump away.');
    ai.steps.push({ say: 'Mira lands on her feet.' });
    await press(playerPage);
    await expect(story(playerPage)).toContainText('Mira lands on her feet.');
    await expect(playerPage.locator('body')).not.toContainText('crushes');
    await expect(ticker).toContainText('Mira lands on her feet.');
    await playerPage.reload();
    await expect(story(playerPage)).toContainText('Mira lands on her feet.');
    await expect(playerPage.locator('body')).not.toContainText('crushes');
    expect(await send(dm, 'get', `characters/${mira}`)).toMatchObject({ hpCurrent: 13 });

    // A change to the world stands on the same card, with the change to the fight (#2484).
    await screenPage.goto(`/c/${campaignId}/proposals`);
    await expect(screenPage.getByText('No pending proposals')).toBeVisible();
    const suggest = { calls: [
      ...hit.calls,
      ['set_quest_status', { questId, status: 'completed' }],
      // About Mira, whom the hit of the same turn changes first.
      ['upsert_character', { campaignId, characterId: mira, name: 'Mira', notes: 'Scarred by the baron.' }],
    ] as Array<[string, Record<string, unknown>]> };
    ai.steps.push(suggest, { say: 'The baron is dead.' });
    await box(playerPage).fill('I strike the baron.');
    await press(playerPage);
    await expect(story(dmPage)).toContainText('The baron is dead.');
    await expect(box(playerPage)).toBeDisabled();
    await expect(playerPage.locator('body')).not.toContainText(/baron is dead|Stop the baron/);
    await expect(cards).toHaveCount(3);
    await dmPage.getByRole('button', { name: 'Update quest "Stop the baron" status: active → completed' }).click();
    await expect(cards.nth(1).getByRole('link', { name: 'Edit it on the Proposals page' })).toBeVisible();
    // The other window of the DM shows the proposal by itself, and loses it with the answer.
    await expect(screenPage.getByText('Update quest "Stop the baron"')).toBeVisible();
    await dmPage.getByRole('button', { name: 'Approve all' }).click();
    await expect(cards).toHaveCount(0);
    await expect(screenPage.getByText('No pending proposals')).toBeVisible();
    await expect(story(playerPage)).toContainText('The baron is dead.');
    await expect(box(playerPage)).toBeEnabled();
    expect(await send(dm, 'get', `quests/${questId}`)).toMatchObject({ status: 'completed' });
    expect(await send(dm, 'get', `characters/${mira}`)).toMatchObject({ hpCurrent: 6, notes: 'Scarred by the baron.' });

    // The other way round, one of two: the card in the open window follows.
    ai.steps.push(
      { calls: [['set_quest_status', { questId, status: 'failed' }], ['create_quest', { campaignId, title: 'Bury the baron' }]] },
      { say: 'The baron rises again.' },
      { say: 'The baron stays dead.' },
    );
    await box(playerPage).fill('I look back.');
    await press(playerPage);
    await expect(cards).toHaveCount(2);
    const onPage = (title: string) => screenPage.locator('.cf-card').filter({ hasText: title });
    await onPage('Create quest "Bury the baron"').getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(cards).toHaveCount(1);
    await expect(cards).toContainText('Update quest "Stop the baron"');
    await expect(cards).toContainText('→ failed');
    await dmPage.getByRole('button', { name: 'Reject', exact: true }).click();
    await expect(onPage('Update quest "Stop the baron"').getByRole('button', { name: 'Approve' })).toHaveCount(0);
    await expect(story(playerPage)).toContainText('The baron stays dead.');
    await expect(playerPage.locator('body')).not.toContainText('rises again');
    expect(await send(dm, 'get', `quests/${questId}`)).toMatchObject({ status: 'completed' });
  } finally {
    await send(admin, 'patch', 'settings', { experimentalAiDm: before.experimentalAiDm });
    await admin.dispose();
    await dmContext.close();
    await screenContext.close();
    await playerContext.close();
  }
});
