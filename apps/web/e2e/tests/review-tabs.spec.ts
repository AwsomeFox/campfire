import { expect, test, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import { assertAxeClean, createAxeBuilder } from '../lib/axe';
import { mockAiTable } from '../lib/aiTable';
import { stateFor } from './seed';

/**
 * Issue #2408 — proposals, inbox and reports are tabs of one Review page for the DM. A player and a
 * viewer keep their own pages. Each test has a campaign of its own, so the numbers are exact.
 */

type Role = 'dm' | 'player' | 'viewer';

async function call<T = { id: number }>(as: APIRequestContext, path: string, data: unknown): Promise<T> {
  const response = await as.post(`/api/v1/${path}`, { data });
  expect(response.ok(), `${path}: ${await response.text()}`).toBe(true);
  return response.json() as Promise<T>;
}

/** One proposal of the player, one inbox note of the player, and one report of each of the two. */
async function campaignWithWork(browser: Browser) {
  const [dm, player, viewer] = await Promise.all((['dm', 'player', 'viewer'] as const).map(async (role) =>
    (await browser.newContext({ storageState: stateFor(role) })).request));
  const { id } = await call(dm, 'campaigns', { name: `Review ${Date.now()}` });
  for (const [who, role] of [[player, 'player'], [viewer, 'viewer']] as const) {
    const me = await (await who.get('/api/v1/me')).json() as { user: { id: number } };
    await call(dm, `campaigns/${id}/members`, { userId: me.user.id, role });
  }
  await call(player, `campaigns/${id}/npcs?proposed=true`, { name: 'Mira the smith' });
  const note = await call(player, `campaigns/${id}/inbox`, { body: 'The innkeeper owes us a favour' });
  const report = (who: APIRequestContext, reason: string) =>
    call(who, `campaigns/${id}/moderation/reports`, { targetType: 'conduct', reason, content: 'At the table.' });
  await report(player, 'spam');
  await report(viewer, 'privacy');
  return { id, note: note.id };
}

const tabs = (page: Page) => page.locator('main').getByRole('navigation', { name: 'Review', exact: true });
const menuReview = (page: Page) =>
  page.getByRole('navigation', { name: 'Campaign menu' }).getByRole('link', { name: /^Review( \d+)?$/ });

async function open(browser: Browser, role: Role, phone = false): Promise<Page> {
  const context = await browser.newContext({
    // A service worker would send the requests itself, past the answers a test puts in their place.
    serviceWorkers: 'block',
    storageState: stateFor(role), viewport: phone ? { width: 320, height: 640 } : { width: 1440, height: 900 },
  });
  return context.newPage();
}

test.describe('Review: one page with tabs', () => {
  test('DM: every address opens its tab, and the numbers follow what the DM settles', async ({ browser }) => {
    const { id } = await campaignWithWork(browser);
    const page = await open(browser, 'dm');
    for (const [path, tab] of [['proposals', 'Proposals'], ['inbox', 'Scribe inbox'], ['moderation', 'Moderation']]) {
      await page.goto(`/c/${id}/${path}`);
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(`Review: ${tab}`);
      await expect(page).toHaveTitle(new RegExp(`^Review: ${tab} · `));
      await expect(tabs(page).locator('[aria-current="page"]')).toHaveText(new RegExp(`^${tab}`));
      await expect(tabs(page).getByRole('link')).toHaveText(['Proposals1', 'Scribe inbox1', 'Moderation2']);
      await expect(menuReview(page)).toHaveText('Review4');
      await expect(menuReview(page)).toHaveAttribute('aria-current', 'true');
    }

    // Settling a report. Having seen it is not enough.
    const row = page.getByRole('row').filter({ hasText: 'Spam' });
    await row.getByRole('button', { name: 'Acknowledge' }).click();
    await expect(row).toContainText('Acknowledged');
    await expect(tabs(page).getByRole('link')).toHaveText(['Proposals1', 'Scribe inbox1', 'Moderation2']);
    await row.getByRole('button', { name: 'Resolve' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Resolve' }).click();
    await expect(tabs(page).getByRole('link')).toHaveText(['Proposals1', 'Scribe inbox1', 'Moderation1']);

    await tabs(page).getByRole('link', { name: /^Proposals/ }).click();
    await expect(page).toHaveURL(new RegExp(`/c/${id}/proposals$`));
    await expect(page.getByRole('heading', { level: 1 })).toBeFocused();
    await page.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(tabs(page).getByRole('link')).toHaveText(['Proposals', 'Scribe inbox1', 'Moderation1']);

    // Nothing waits under Proposals any more, so Review leads to the inbox.
    await menuReview(page).click();
    await expect(page).toHaveURL(new RegExp(`/c/${id}/inbox$`));
    await page.getByRole('button', { name: /^Resolve/ }).click();
    await page.getByRole('button', { name: 'Dismiss' }).click();
    await expect(tabs(page).getByRole('link')).toHaveText(['Proposals', 'Scribe inbox', 'Moderation1']);
    await expect(menuReview(page)).toHaveText('Review1');
    await menuReview(page).click();
    await expect(page).toHaveURL(new RegExp(`/c/${id}/moderation$`));
  });

  test('DM: a note that is not sent yet is still there after a look at another tab', async ({ browser }) => {
    const { id } = await campaignWithWork(browser);
    const page = await open(browser, 'dm');
    const proposalNote = page.getByLabel('Note (optional)');
    const inboxNote = page.getByPlaceholder(/^Resolution note/);
    const openTab = async (name: RegExp) => {
      await tabs(page).getByRole('link', { name }).click();
      await expect(page.getByRole('heading', { level: 1 })).toBeFocused();
    };

    await page.goto(`/c/${id}/proposals`);
    await page.getByRole('button', { name: '+ note' }).click();
    await proposalNote.fill('Fits the story');
    await openTab(/^Scribe inbox/);
    await page.getByRole('button', { name: 'Resolve →' }).click();
    await inboxNote.fill('Paid back in session 4');
    await openTab(/^Proposals/);
    await expect(proposalNote).toHaveValue('Fits the story');
    await openTab(/^Scribe inbox/);
    await expect(inboxNote).toHaveValue('Paid back in session 4');
    await page.getByRole('button', { name: /History/ }).click();
    await page.getByRole('button', { name: /Open/ }).click();
    await expect(inboxNote).toHaveValue('Paid back in session 4');

    // Sent with the decision.
    await page.getByRole('button', { name: 'Resolve', exact: true }).click();
    await page.getByRole('button', { name: /History/ }).click();
    await expect(page.locator('main')).toContainText('Paid back in session 4');

    // Leaving the page drops what was not sent.
    await page.getByRole('navigation', { name: 'Campaign menu' }).getByRole('link', { name: 'Home', exact: true }).click();
    await expect(page.getByRole('heading', { level: 1 })).not.toContainText('Review: ');
    await menuReview(page).click();
    await page.getByRole('button', { name: '+ note' }).click();
    await expect(proposalNote).toHaveValue('');
  });

  test('DM: a list that did not load is not called empty, and can be loaded again', async ({ browser }) => {
    const { id } = await campaignWithWork(browser);
    const page = await open(browser, 'dm');
    const members = await (await page.request.get(`/api/v1/campaigns/${id}/members`)).json() as { userId: number | string; role: string }[];
    const player = members.find((member) => member.role === 'player')!;
    await call(page.request, `campaigns/${id}/moderation/mutes`, { userId: String(player.userId) });
    for (const [path, request, empty, content] of [
      ['proposals', '**/proposals?status=pending', 'No pending proposals', 'Mira the smith'],
      ['inbox', '**/inbox?*', /Inbox clear|the inbox is empty/, 'The innkeeper owes us a favour'],
      ['moderation', /\/moderation\/(reports|mutes)$/, /Loading…|Nobody is muted/, /Spam.*indefinitely/s],
    ] as const) {
      await page.route(request, (route) => route.fulfill({ status: 500, json: {} }));
      await page.goto(`/c/${id}/${path}`);
      const error = page.getByTestId('error-note');
      await expect(error).toBeVisible();
      await expect(page.getByText(empty)).toHaveCount(0);
      await page.unroute(request);
      await error.getByRole('button', { name: 'Retry' }).click();
      await expect(page.locator('main')).toContainText(content);
      await expect(error).toHaveCount(0);
    }
  });

  test('DM: after Retry the number of reports is as fresh as the list', async ({ browser }) => {
    const { id } = await campaignWithWork(browser);
    const page = await open(browser, 'dm');
    const retry = page.locator('main').getByRole('button', { name: 'Retry' });
    const numbers = tabs(page).getByRole('link');

    // The reports could not be read, so there is no number either.
    const reports = /\/moderation\/reports\?|\/moderation\/reports$/;
    await page.route(reports, (route) => route.fulfill({ status: 503, json: {} }));
    await page.goto(`/c/${id}/moderation`);
    await expect(retry).toBeVisible();
    await expect(numbers).toHaveText(['Proposals1', 'Scribe inbox1', 'Moderation']);
    await page.unroute(reports);
    await retry.click();
    await expect(page.getByRole('row')).toHaveCount(3);
    await expect(numbers).toHaveText(['Proposals1', 'Scribe inbox1', 'Moderation2']);
    await expect(menuReview(page)).toHaveText('Review4');

    // Another DM settles a report first.
    const row = page.getByRole('row').filter({ hasText: 'Spam' });
    const list = await (await page.request.get(`/api/v1/campaigns/${id}/moderation/reports`)).json() as
      { items: { id: number; reason: string }[] };
    const spam = list.items.find((report) => report.reason === 'spam')!;
    await call(page.request, `campaigns/${id}/moderation/reports/${spam.id}/actions`, { action: 'resolve', resolution: 'upheld' });
    await row.getByRole('button', { name: 'Resolve' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Resolve' }).click();
    await retry.click();
    await expect(row).toContainText('Upheld');
    await expect(numbers).toHaveText(['Proposals1', 'Scribe inbox1', 'Moderation1']);
    await expect(menuReview(page)).toHaveText('Review3');
  });

  test('DM: the bell opens the inbox note it is about', async ({ browser }) => {
    const { note } = await campaignWithWork(browser);
    const page = await open(browser, 'dm');
    await page.goto('/notifications');
    await page.locator(`a[href*="inbox=${note}"], [role="button"]`).filter({ hasText: /innkeeper|inbox/i }).first().click();
    await expect(page).toHaveURL(new RegExp(`/inbox\\?inbox=${note}`));
    await expect(tabs(page).locator('[aria-current="page"]')).toHaveText(/^Scribe inbox/);
    await expect(page.locator(`#entity-inbox-${note}`)).toBeInViewport();
  });

  test('DM on a phone: one line in More, the tabs fit, and there is no second strip', async ({ browser }) => {
    const { id } = await campaignWithWork(browser);
    const page = await open(browser, 'dm', true);
    await page.goto(`/c/${id}/party`);
    await page.locator('.cf-tabbar').getByRole('button').click();
    const sheet = page.getByRole('dialog', { name: 'More navigation' });
    await expect(sheet.locator(`a[href="/c/${id}/proposals"]`)).toHaveText('Review4');
    await expect(sheet.locator(`a[href="/c/${id}/inbox"], a[href="/c/${id}/moderation"]`)).toHaveCount(0);
    await sheet.locator(`a[href="/c/${id}/proposals"]`).click();
    for (const tab of ['Moderation', 'Scribe inbox', 'Proposals']) {
      await tabs(page).getByRole('link', { name: new RegExp(`^${tab}`) }).click();
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(`Review: ${tab}`);
      await expect(page.locator('.cf-place-strip')).toHaveCount(1);
      await expect(tabs(page).locator('[aria-current="page"]')).toBeInViewport({ ratio: 1 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    }
    assertAxeClean(await createAxeBuilder(page).include('.cf-place-tabs').analyze());
  });

  test('DM: links to the AI table while the AI has changes that wait', async ({ browser }) => {
    const { id } = await campaignWithWork(browser);
    const page = await open(browser, 'dm');
    const link = page.getByRole('link', { name: /Changes the AI wants to make/ });
    await page.goto(`/c/${id}/proposals`);
    await expect(tabs(page)).toBeVisible();
    await expect(link).toHaveCount(0);
    await mockAiTable(page, id, ['approval']);
    await page.reload();
    await expect(link).toHaveAttribute('href', `/c/${id}/table`);
    await expect(link).toHaveText(/: \d+$/);
  });

  for (const role of ['player', 'viewer'] as const) {
    test(`${role}: no tabs and no counts, and only their own proposals and reports`, async ({ browser }) => {
      const { id } = await campaignWithWork(browser);
      const page = await open(browser, role);
      const refused: string[] = [];
      page.on('response', (response) => { if (response.status() === 403) refused.push(response.url()); });

      await page.goto(`/c/${id}/proposals`);
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('My proposals');
      if (role === 'player') await expect(page.getByText('Create npc "Mira the smith"')).toBeVisible();
      else {
        await expect(page.getByText("You haven't proposed anything yet")).toBeVisible();
        await expect(page.getByText('Mira the smith')).toHaveCount(0);
      }
      await expect(tabs(page)).toHaveCount(0);

      await page.goto(`/c/${id}/moderation`);
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Your reports');
      await expect(page.getByRole('row')).toHaveCount(2); // the head of the table, and the one they filed
      await expect(page.getByRole('row').last()).toContainText(role === 'player' ? 'Spam' : 'Privacy');
      await expect(tabs(page)).toHaveCount(0);

      await page.goto(`/c/${id}/inbox`);
      await expect(page.getByText('innkeeper')).toHaveCount(0);
      await expect(tabs(page)).toHaveCount(0);
      await expect(menuReview(page)).toHaveCount(0);
      expect(refused).toEqual([]);
    });
  }
});
