/**
 * After a short connection drop the AI table's message box is locked only while a turn runs (#2313).
 */
import { expect, test, type Page } from '@playwright/test';
import { liveStory, mockAiTable, type AiTableState } from '../lib/aiTable';
import { seed, stateFor } from './seed';

// A service worker would answer in place of the stubs.
test.use({ serviceWorkers: 'block', storageState: stateFor('player') });

const box = (page: Page) => page.getByTestId('ai-table-composer').getByRole('textbox', { name: 'Your action' });
const story = (page: Page) => page.getByRole('log', { name: 'Table transcript' });

async function openTable(page: Page, states: AiTableState[]) {
  const { campaignId } = seed();
  const mock = await mockAiTable(page, campaignId, states);
  const live = await liveStory(page, campaignId);
  await page.goto(`/c/${campaignId}/table`);
  await expect(story(page)).toContainText('Story line 60');
  await expect(box(page)).toBeEnabled();
  return { campaignId, mock, live };
}

async function expectTurn(page: Page, runs: boolean) {
  await expect(box(page))[runs ? 'toBeDisabled' : 'toBeEnabled']();
  if (runs) await expect(story(page)).toHaveAttribute('aria-busy', 'true');
  else await expect(story(page)).not.toHaveAttribute('aria-busy');
}

for (const [name, states] of [
  ['a table that plays on', ['long']],
  ['a table where every change waits for a DM', ['long', 'collaborative']],
  ['a table whose last turn failed', ['stopped']],
] as [string, AiTableState[]][]) {
  test(`${name}: a turn that ended during the drop frees the box`, async ({ page }) => {
    const { live } = await openTable(page, states);
    await live.start(60);
    await expectTurn(page, true);
    await live.reconnect();
    await expectTurn(page, false);
  });

  test(`${name}: a turn that began during the drop locks it until the turn ends`, async ({ page }) => {
    const { mock, live } = await openTable(page, states);
    mock.states = [...states, 'turn'];
    await live.reconnect();
    await expectTurn(page, true);
    mock.states = states;
    await live.stop();
    await expectTurn(page, false);
  });
}

for (const [name, states, news, runs] of [
  ['a turn that ended meanwhile', ['long', 'turn'], ['turn.start', 'turn.end'], false],
  ['a turn that began meanwhile', ['long'], ['turn.start'], true],
] as [string, AiTableState[], string[], boolean][]) {
  test(`an answer that arrives late does not overrule ${name}`, async ({ page }) => {
    const { campaignId, mock, live } = await openTable(page, ['long']);
    mock.states = states;
    let release = () => {};
    const held = new Promise<void>((done) => { release = done; });
    let asked = 0;
    let answered = 0;
    page.on('requestfinished', (request) => { if (request.url().endsWith('/ai-dm/session')) answered += 1; });
    await page.route(`**/campaigns/${campaignId}/ai-dm/session`, async (route) => {
      asked += 1;
      await held;
      await route.fallback();
    });
    await live.reconnect();
    // One read for the page's data and one to learn about the turn.
    await expect.poll(() => asked).toBeGreaterThanOrEqual(2);
    for (const type of news) await live.say({ type, stopReason: 'end_turn', steps: 1, tokensUsed: 10, budgetRemaining: 1000 });
    await expectTurn(page, runs);
    release();
    await expect.poll(() => answered).toBe(asked);
    await page.evaluate(() => new Promise((done) => { requestAnimationFrame(() => requestAnimationFrame(done)); }));
    await expectTurn(page, runs);
  });
}
