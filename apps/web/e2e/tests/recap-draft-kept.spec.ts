import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { stateFor } from './seed';
import { openCockpitTab } from '../lib/encounterCockpit';

/**
 * A drafted or typed recap must reach the session editor and stay there until it is saved.
 * Every test uses its own campaign, so nothing here depends on or changes the shared seed.
 */
const FOE = 'Cinder Wolf';

async function call<T>(api: APIRequestContext, method: 'post' | 'patch' | 'get', path: string, data?: object): Promise<T> {
  const res = await api[method](`/api/v1${path}`, data ? { data } : undefined);
  if (!res.ok()) throw new Error(`${method} ${path} -> ${res.status()}: ${await res.text()}`);
  return (await res.json()) as T;
}

/** A fight that was started and ended, linked to a session or to none. */
async function endedFight(api: APIRequestContext, campaignId: number, sessionId?: number): Promise<number> {
  const fight = await call<{ id: number }>(api, 'post', `/campaigns/${campaignId}/encounters`, {
    name: 'Fight at the Ash Bridge',
    hidden: false,
    ...(sessionId ? { sessionId } : {}),
  });
  const foe = await call<{ id: number }>(api, 'post', `/encounters/${fight.id}/combatants`, {
    kind: 'monster',
    name: FOE,
    hpMax: 11,
  });
  await call(api, 'patch', `/encounters/${fight.id}/combatants/${foe.id}`, { initiative: 12 });
  await call(api, 'post', `/encounters/${fight.id}/start`);
  await call(api, 'post', `/encounters/${fight.id}/end`);
  return fight.id;
}

async function addSession(api: APIRequestContext, campaignId: number, number: number, recap: string): Promise<number> {
  const session = await call<{ id: number }>(api, 'post', `/campaigns/${campaignId}/sessions`, {
    number,
    title: `Night ${number}`,
    recap,
  });
  return session.id;
}

async function savedRecap(api: APIRequestContext, sessionId: number): Promise<string> {
  return (await call<{ recap: string }>(api, 'get', `/sessions/${sessionId}`)).recap;
}

async function writeRecapFromFight(page: Page, campaignId: number, encounterId: number): Promise<void> {
  await page.goto(`/c/${campaignId}/encounters/${encounterId}`);
  await openCockpitTab(page, 'table');
  await page.getByRole('link', { name: /^Write recap/ }).click();
}

const newBody = (page: Page) => page.locator('#new-recap-body');
const editBody = (page: Page, sessionId: number) => page.locator(`#session-${sessionId}-recap`);
const restoreOffer = (page: Page) => page.getByRole('region', { name: 'Draft restore' });
const fightOffer = (page: Page) => page.getByRole('region', { name: 'Recap draft from the fight' });

/** Reload with unsaved text: the browser asks first, and the DM chooses to reload anyway. */
async function reloadAnyway(page: Page): Promise<void> {
  page.once('dialog', (dialog) => void dialog.accept());
  await page.reload();
}

test.describe('a recap draft is kept until it is saved', () => {
  test.use({ storageState: stateFor('dm') });

  let campaignId: number;

  test.beforeEach(async ({ request }, info) => {
    campaignId = (await call<{ id: number }>(request, 'post', '/campaigns', { name: `Recap kept ${info.title}`.slice(0, 80) })).id;
  });

  test.afterEach(async ({ request }) => {
    await request.delete(`/api/v1/campaigns/${campaignId}`);
  });

  test('the fight draft fills a new recap, survives a reload, and is offered only until it is published', async ({ page, request }) => {
    await addSession(request, campaignId, 1, 'An earlier night.');
    const fight = await endedFight(request, campaignId);
    await writeRecapFromFight(page, campaignId, fight);
    await expect(newBody(page)).toHaveValue(new RegExp(FOE));

    await newBody(page).fill('The party held the bridge. The fight draft, edited.');
    await reloadAnyway(page);
    await restoreOffer(page).getByRole('button', { name: 'Restore draft' }).click();
    await expect(newBody(page)).toHaveValue('The party held the bridge. The fight draft, edited.');
    await expect(fightOffer(page)).toHaveCount(0);

    await page.getByRole('button', { name: 'Publish recap' }).click();
    await expect(newBody(page)).toHaveCount(0);
    await expect(page.getByText('The party held the bridge. The fight draft, edited.').first()).toBeVisible();

    await page.getByRole('button', { name: '+ Add recap' }).click();
    await expect(newBody(page)).toHaveValue('');
    await expect(restoreOffer(page)).toHaveCount(0);
  });

  test('the fight draft fills an empty session recap and is saved to that session', async ({ page, request }) => {
    const session = await addSession(request, campaignId, 1, '');
    await addSession(request, campaignId, 2, 'A later night.');
    const fight = await endedFight(request, campaignId, session);
    await writeRecapFromFight(page, campaignId, fight);
    await expect(editBody(page, session)).toHaveValue(new RegExp(FOE));

    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Edit recap' })).toBeVisible();
    await expect(page).not.toHaveURL(/action=/);
    expect(await savedRecap(request, session)).toContain(FOE);
  });

  test('the fight draft never replaces a written recap; the DM can add it below', async ({ page, request }) => {
    const session = await addSession(request, campaignId, 1, 'What the DM already wrote.');
    const fight = await endedFight(request, campaignId, session);
    await page.setViewportSize({ width: 375, height: 812 });
    await writeRecapFromFight(page, campaignId, fight);
    await expect(editBody(page, session)).toHaveValue('What the DM already wrote.');

    const add = fightOffer(page).getByRole('button', { name: 'Add to recap' });
    await add.focus();
    await page.keyboard.press('Enter');
    await expect(editBody(page, session)).toHaveValue(new RegExp(`^What the DM already wrote\\.\\n\\n[\\s\\S]*${FOE}`));
    await expect(editBody(page, session)).toBeFocused();
    await expect(fightOffer(page)).toHaveCount(0);
    expect(await savedRecap(request, session)).toBe('What the DM already wrote.');
  });

  test('the fight draft does not move to another session', async ({ page, request }) => {
    const other = await addSession(request, campaignId, 1, 'The other night.');
    const session = await addSession(request, campaignId, 2, 'What the DM already wrote.');
    const fight = await endedFight(request, campaignId, session);
    await writeRecapFromFight(page, campaignId, fight);
    await expect(fightOffer(page)).toBeVisible();

    await page.getByRole('listitem').filter({ hasText: 'Night 1' }).getByRole('button').first().click();
    await expect(page.getByRole('heading', { name: 'Night 1' })).toBeVisible();
    await page.getByRole('button', { name: 'Edit recap' }).click();
    await expect(editBody(page, other)).toHaveValue('The other night.');
    await expect(fightOffer(page)).toHaveCount(0);
  });

  test('the fight draft reaches a session older than the first page of the list', async ({ page, request }) => {
    const session = await addSession(request, campaignId, 1, '');
    for (let n = 2; n <= 52; n += 1) await addSession(request, campaignId, n, `Night ${n} text.`);
    const fight = await endedFight(request, campaignId, session);
    await writeRecapFromFight(page, campaignId, fight);
    await expect(editBody(page, session)).toHaveValue(new RegExp(FOE));
  });

  test('typed text in an open recap survives a reload', async ({ page, request }) => {
    const session = await addSession(request, campaignId, 1, 'Saved text.');
    await page.goto(`/c/${campaignId}/sessions?session=${session}&action=edit-recap`);
    await editBody(page, session).fill('Saved text. And an hour of typing.');
    await reloadAnyway(page);
    await restoreOffer(page).getByRole('button', { name: 'Restore draft' }).click();
    await expect(editBody(page, session)).toHaveValue('Saved text. And an hour of typing.');
  });

  test('typed text can be brought back after loading a newer server copy', async ({ page, request }) => {
    const session = await addSession(request, campaignId, 1, 'Saved text.');
    await page.goto(`/c/${campaignId}/sessions?session=${session}&action=edit-recap`);
    await editBody(page, session).fill('My own ending.');
    // For example an approved AI proposal for the same session.
    await call(request, 'patch', `/sessions/${session}`, { recap: 'Text from an approved proposal.' });
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByRole('button', { name: 'Reload latest' }).click();
    await expect(editBody(page, session)).toHaveValue('Text from an approved proposal.');
    await restoreOffer(page).getByRole('button', { name: 'Restore draft' }).click();
    await expect(editBody(page, session)).toHaveValue('My own ending.');
  });

  test('typed text for a scheduled game is not replaced by the schedule notes', async ({ page, request }) => {
    await addSession(request, campaignId, 1, 'An earlier night.');
    const game = await call<{ id: number }>(request, 'post', `/campaigns/${campaignId}/schedule`, {
      title: 'Saturday game',
      scheduledAt: '2032-07-24T19:30:00.000Z',
      notes: 'Bring dice.',
    });
    const url = `/c/${campaignId}/sessions?action=new-recap&fromSchedule=${game.id}`;
    await page.goto(url);
    await expect(newBody(page)).toHaveValue('Bring dice.');
    await newBody(page).fill('What really happened.');
    await reloadAnyway(page);
    await expect(restoreOffer(page)).toBeVisible();
    await reloadAnyway(page);
    await restoreOffer(page).getByRole('button', { name: 'Restore draft' }).click();
    await expect(newBody(page)).toHaveValue('What really happened.');
  });

  test('typed text stays in its own campaign', async ({ page, request }) => {
    await addSession(request, campaignId, 1, 'An earlier night.');
    const second = await call<{ id: number }>(request, 'post', '/campaigns', { name: 'Recap kept, second campaign' });
    try {
      await addSession(request, second.id, 1, 'Second campaign night.');
      await page.goto(`/c/${campaignId}/sessions`);
      await page.getByRole('button', { name: '+ Add recap' }).click();
      await newBody(page).fill('Only for the first campaign.');
      // An in-app move from one campaign's sessions page straight to another's.
      await page.evaluate((path) => {
        window.history.pushState({}, '', path);
        window.dispatchEvent(new PopStateEvent('popstate', { state: {} }));
      }, `/c/${second.id}/sessions`);
      await expect(page.getByText('Second campaign night.').first()).toBeVisible();
      await expect(newBody(page)).toHaveCount(0);
    } finally {
      await request.delete(`/api/v1/campaigns/${second.id}`);
    }
  });
});
