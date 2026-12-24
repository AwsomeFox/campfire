import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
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
  // By target, not by text: some tests run in Arabic.
  await page.locator('a[href*="-recap&fromEncounter="]').click();
}

/** Visible where the page stands now: fully inside the viewport and not under the bottom bar. */
async function expectOnScreen(target: Locator): Promise<void> {
  await expect(target).toBeInViewport({ ratio: 1 });
  const uncovered = await target.evaluate((el) => {
    const box = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  });
  expect(uncovered).toBe(true);
}

const newBody = (page: Page) => page.locator('#new-recap-body');
const editBody = (page: Page, sessionId: number) => page.locator(`#session-${sessionId}-recap`);
const restoreOffer = (page: Page, name = 'Draft restore') => page.getByRole('region', { name });
const fightOffer = (page: Page) => page.getByRole('region', { name: 'Recap draft from the fight' });

const PHONE = { width: 375, height: 812 };
const WIDE = { width: 1280, height: 800 };
const PHONE_LANGUAGES = [
  {
    locale: 'en',
    offerTitle: 'Recap draft from the fight',
    add: 'Add to recap',
    restoreTitle: 'Draft restore',
    restoreText: 'You have an unsaved local draft from',
    restore: 'Restore draft',
    sessionMissing: 'The session linked to this fight was not found.',
  },
  {
    locale: 'ar',
    offerTitle: 'مسودة الملخص من القتال',
    add: 'إضافة إلى الملخص',
    restoreTitle: 'المسودة غير المحفوظة',
    restoreText: 'لديك مسودة محلية غير محفوظة بتاريخ',
    restore: 'استعادة المسودة',
    sessionMissing: 'لم يتم العثور على الجلسة المرتبطة بهذا القتال.',
  },
] as const;

async function openAsPhone(page: Page, locale: string): Promise<void> {
  await page.setViewportSize(PHONE);
  await page.addInitScript((value) => {
    window.localStorage.setItem('cf.lang', JSON.stringify({ version: 1, mode: 'language', locale: value }));
  }, locale);
}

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

  for (const { locale, offerTitle, add, restoreTitle, restoreText, restore, sessionMissing } of PHONE_LANGUAGES) {
    test(`on a phone the fight draft is offered in view next to a written recap (${locale})`, async ({ page, request }) => {
      const session = await addSession(request, campaignId, 1, 'What the DM already wrote.');
      const fight = await endedFight(request, campaignId, session);
      await openAsPhone(page, locale);
      await writeRecapFromFight(page, campaignId, fight);
      await expect(editBody(page, session)).toHaveValue('What the DM already wrote.');

      // Before anything here focuses or scrolls: the DM must see the offer at once.
      const offer = page.getByRole('region', { name: offerTitle });
      const addButton = offer.getByRole('button', { name: add });
      await expectOnScreen(offer);
      await expectOnScreen(addButton);

      await addButton.focus();
      await page.keyboard.press('Enter');
      await expect(editBody(page, session)).toHaveValue(new RegExp(`^What the DM already wrote\\.\\n\\n[\\s\\S]*${FOE}`));
      await expect(editBody(page, session)).toBeFocused();
      await expect(offer).toHaveCount(0);
      expect(await savedRecap(request, session)).toBe('What the DM already wrote.');
    });

    test(`on a phone unsaved text is offered in view, then the fight draft (${locale})`, async ({ page, request }) => {
      const session = await addSession(request, campaignId, 1, 'Saved text.');
      const fight = await endedFight(request, campaignId, session);
      await openAsPhone(page, locale);
      await page.goto(`/c/${campaignId}/sessions?session=${session}&action=edit-recap`);
      // With nothing to decide, the recap field takes focus as before.
      await expect(editBody(page, session)).toBeFocused();
      await expect(editBody(page, session)).toHaveValue('Saved text.');
      await editBody(page, session).fill('Saved text. And an hour of typing.');
      page.once('dialog', (dialog) => void dialog.accept());
      await writeRecapFromFight(page, campaignId, fight);
      await expect(editBody(page, session)).toHaveValue('Saved text.');

      const unsaved = restoreOffer(page, restoreTitle);
      const restoreButton = unsaved.getByRole('button', { name: restore });
      await expect(unsaved).toContainText(restoreText);
      await expectOnScreen(unsaved);
      await expectOnScreen(restoreButton);
      await restoreButton.click();
      await expect(editBody(page, session)).toHaveValue('Saved text. And an hour of typing.');
      await expectOnScreen(page.getByRole('region', { name: offerTitle }));
    });

    test(`on a phone the draft of a fight whose session is in the trash opens a new recap (${locale})`, async ({ page, request }) => {
      const trashed = await addSession(request, campaignId, 1, 'In the trash.');
      await addSession(request, campaignId, 2, 'A later night.');
      const fight = await endedFight(request, campaignId, trashed);
      expect((await request.delete(`/api/v1/sessions/${trashed}`)).ok()).toBe(true);
      await openAsPhone(page, locale);
      await writeRecapFromFight(page, campaignId, fight);
      await expect(newBody(page)).toHaveValue(new RegExp(FOE));
      await expectOnScreen(page.getByText(sessionMissing));
    });
  }

  test('the draft of a fight whose session is in the trash is saved as a new session', async ({ page, request }) => {
    const trashed = await addSession(request, campaignId, 1, 'In the trash.');
    const other = await addSession(request, campaignId, 2, 'A later night.');
    const fight = await endedFight(request, campaignId, trashed);
    expect((await request.delete(`/api/v1/sessions/${trashed}`)).ok()).toBe(true);
    await writeRecapFromFight(page, campaignId, fight);
    await expect(newBody(page)).toHaveValue(new RegExp(FOE));
    await expectOnScreen(page.getByText('The session linked to this fight was not found.'));

    await page.getByRole('button', { name: 'Publish recap' }).click();
    await expect(newBody(page)).toHaveCount(0);
    const { items } = await call<{ items: { id: number }[] }>(request, 'get', `/campaigns/${campaignId}/sessions?limit=10&offset=0`);
    const created = items.map((item) => item.id).filter((id) => id !== other);
    expect(created).toHaveLength(1);
    expect(created).not.toContain(trashed);
    expect(await savedRecap(request, created[0])).toContain(FOE);
    expect(await savedRecap(request, other)).toBe('A later night.');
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

  /** Each way to a new recap, with the number of sessions the campaign already has. */
  const NEW_RECAPS: { from: string; earlier: number; open: (page: Page, request: APIRequestContext) => Promise<void> }[] = [
    {
      from: 'as the first of a campaign',
      earlier: 0,
      open: async (page) => {
        await page.goto(`/c/${campaignId}/sessions`);
      },
    },
    {
      from: 'after more sessions than the list first loads',
      earlier: 51,
      open: async (page) => {
        await page.goto(`/c/${campaignId}/sessions`);
        await page.getByRole('button', { name: '+ Add recap' }).click();
      },
    },
    {
      from: 'from a scheduled game',
      earlier: 1,
      open: async (page, request) => {
        const game = await call<{ id: number }>(request, 'post', `/campaigns/${campaignId}/schedule`, {
          title: 'Saturday game',
          scheduledAt: '2032-07-24T19:30:00.000Z',
          notes: 'Bring dice.',
        });
        await page.goto(`/c/${campaignId}/sessions?action=new-recap&fromSchedule=${game.id}`);
        await expect(newBody(page)).toHaveValue('Bring dice.');
      },
    },
    {
      from: "from a fight's draft",
      earlier: 1,
      open: async (page, request) => {
        await writeRecapFromFight(page, campaignId, await endedFight(request, campaignId));
        await expect(newBody(page)).toHaveValue(new RegExp(FOE));
      },
    },
  ];
  for (const [screen, size] of [['a wide screen', WIDE], ['a phone', PHONE]] as const) {
    for (const { from, earlier, open } of NEW_RECAPS) {
      test(`on ${screen} a recap published ${from} is open afterwards`, async ({ page, request }) => {
        for (let n = 1; n <= earlier; n += 1) await addSession(request, campaignId, n, `Night ${n} text.`);
        await page.setViewportSize(size);
        await open(page, request);
        await page.locator('#new-recap-title').fill('The newest night');
        await newBody(page).fill('What happened last.');
        const listReloaded = page.waitForResponse((res) => res.url().includes(`/campaigns/${campaignId}/sessions?limit=`));
        await page.getByRole('button', { name: 'Publish recap' }).click();
        await listReloaded;

        await expect(newBody(page)).toHaveCount(0);
        await expect(page.getByRole('heading', { name: 'The newest night' })).toBeVisible();
        const { items } = await call<{ items: { id: number; title: string }[] }>(request, 'get', `/campaigns/${campaignId}/sessions?limit=1&offset=0`);
        expect(items[0].title).toBe('The newest night');
        await expect(page).toHaveURL(new RegExp(`/sessions[?]session=${items[0].id}$`));
      });
    }
  }

  test('a link to a session that is gone opens the latest one on a wide screen', async ({ page, request }) => {
    const gone = await addSession(request, campaignId, 1, 'In the trash.');
    const latest = await addSession(request, campaignId, 2, 'A later night.');
    expect((await request.delete(`/api/v1/sessions/${gone}`)).ok()).toBe(true);
    await page.setViewportSize(WIDE);
    await page.goto(`/c/${campaignId}/sessions?session=${gone}`);
    await expect(page.getByRole('heading', { name: 'Night 2' })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`[?]session=${latest}$`));
  });

  test('typed text in an open recap survives a reload', async ({ page, request }) => {
    const session = await addSession(request, campaignId, 1, 'Saved text.');
    await page.goto(`/c/${campaignId}/sessions?session=${session}&action=edit-recap`);
    await expect(editBody(page, session)).toHaveValue('Saved text.');
    await editBody(page, session).fill('Saved text. And an hour of typing.');
    await reloadAnyway(page);
    await restoreOffer(page).getByRole('button', { name: 'Restore draft' }).click();
    await expect(editBody(page, session)).toHaveValue('Saved text. And an hour of typing.');
  });

  test('typed text can be brought back after loading a newer server copy', async ({ page, request }) => {
    const session = await addSession(request, campaignId, 1, 'Saved text.');
    await page.goto(`/c/${campaignId}/sessions?session=${session}&action=edit-recap`);
    await expect(editBody(page, session)).toHaveValue('Saved text.');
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

  test('switching campaigns with typed text asks in Arabic', async ({ page }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem('cf.lang', JSON.stringify({ version: 1, mode: 'language', locale: 'ar' }));
    });
    await page.goto(`/c/${campaignId}/sessions?action=new-recap`);
    await newBody(page).fill('Typed but not saved.');
    const asked = page.waitForEvent('dialog');
    const click = page.locator('aside a[href="/"]').first().click();
    const dialog = await asked;
    expect(dialog.message()).toBe('لديك تغييرات غير محفوظة. هل تريد مغادرة هذه الحملة وتجاهلها؟');
    await dialog.dismiss();
    await click;
    await expect(newBody(page)).toHaveValue('Typed but not saved.');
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
