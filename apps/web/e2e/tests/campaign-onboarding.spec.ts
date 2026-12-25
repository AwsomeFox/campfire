import AxeBuilder from '@axe-core/playwright';
import { expect, request, test, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import { stateFor } from './seed';

const PHONE = { width: 390, height: 844 };

/** What the server answers when it breaks: its text does not name the sample fight. */
const SERVER_BROKE = {
  status: 500,
  json: { statusCode: 500, code: 'internal_error', message: 'Something went wrong. Please try again later.' },
};

/** The map is made last, so a full storage refuses it when the characters and the fight exist. */
const STORAGE_FULL = {
  status: 413,
  json: { statusCode: 413, code: 'payload_too_large', message: "Upload would exceed this campaign's storage quota." },
};

let dm: APIRequestContext;
let campaignId: number;

async function ok(path: string, data?: object) {
  const res = await dm.post(`/api/v1${path}`, { data });
  expect(res.ok(), await res.text()).toBe(true);
  return res.json();
}

async function addPlayer(baseURL: string) {
  const player = await request.newContext({ baseURL, storageState: stateFor('player') });
  const userId = (await (await player.get('/api/v1/me')).json()).user.id;
  await player.dispose();
  await ok(`/campaigns/${campaignId}/members`, { userId, role: 'player' });
}

test.beforeEach(async ({ baseURL }) => {
  dm = await request.newContext({ baseURL, storageState: stateFor('dm') });
  campaignId = (await ok('/campaigns', { name: `Campaign setup ${Date.now()}` })).id;
});

test.afterEach(async () => {
  await dm.delete(`/api/v1/campaigns/${campaignId}`);
  await dm.dispose();
});

async function openHome(
  browser: Browser,
  { role = 'dm', viewport = PHONE, storage = {} }: {
    role?: 'dm' | 'player';
    viewport?: { width: number; height: number };
    storage?: Record<string, object>;
  } = {},
): Promise<Page> {
  const context = await browser.newContext({ storageState: stateFor(role), viewport });
  await context.addInitScript((items) => {
    for (const [key, value] of Object.entries(items)) {
      if (localStorage.getItem(key) === null) localStorage.setItem(key, JSON.stringify(value));
    }
  }, storage);
  const page = await context.newPage();
  // The card waits for the member list, so its absence means nothing before that has loaded.
  const members = role === 'dm'
    ? page.waitForResponse((res) => res.url().endsWith(`/campaigns/${campaignId}/members`))
    : null;
  await page.goto(`/c/${campaignId}`);
  await expect(page.getByTestId('dashboard-session-rail')).toBeVisible();
  await members;
  return page;
}

test.describe('campaign setup card (#507, #2301)', () => {
  test('phone: three steps with their links, playing alone, skip, resume and the AI line', async ({ browser }) => {
    const page = await openHome(browser);
    const card = page.getByTestId('campaign-onboarding-card');
    const step = (id: string) => card.getByTestId(`campaign-onboarding-step-${id}`);
    await expect(card).toBeVisible();
    await expect(card.getByRole('listitem')).toHaveCount(3);
    await expect(step('invite')).toHaveAttribute('aria-current', 'step');
    await expect(step('invite')).toContainText('Invite people');
    await expect(card.getByRole('link', { name: 'Create an invite' })).toHaveAttribute('href', `/c/${campaignId}/members#invite`);
    await expect(card.getByRole('link', { name: 'Add a character' })).toHaveAttribute('href', `/c/${campaignId}/party?action=new`);
    await expect(card.getByRole('link', { name: 'Set up a fight' })).toHaveAttribute('href', `/c/${campaignId}/encounters?action=new`);
    await expect(page.getByText('Try the AI Dungeon Master')).toHaveCount(0);

    const box = await card.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);

    const accessibilityScan = await new AxeBuilder({ page })
      .include('[data-testid="campaign-onboarding-card"]')
      .analyze();
    expect(accessibilityScan.violations).toEqual([]);

    await card.getByRole('button', { name: "I'm playing alone" }).click();
    await expect(step('party')).toHaveAttribute('aria-current', 'step');
    await expect(step('party')).toContainText('Add characters');
    await expect(step('invite')).toHaveCount(0);

    await card.getByRole('button', { name: 'Skip setup' }).click();
    await expect(page.getByTestId('campaign-onboarding-resume')).toBeVisible();
    await expect(card).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Set up AI' })).toHaveCount(0);
    const polite = page.locator('div[aria-live="polite"][aria-atomic="true"]');
    await expect(polite).toContainText(/guide skipped/i);

    await page.getByTestId('campaign-onboarding-resume').getByRole('button', { name: 'Resume setup' }).click();
    await expect(card).toBeVisible();
    await expect(step('party')).toBeVisible();
    await expect(polite).toContainText(/guide resumed/i);

    await card.getByRole('link', { name: 'Set up AI' }).click();
    await expect(page).toHaveURL(new RegExp(`/c/${campaignId}/settings#ai-dm-mode$`));
    await expect(page.locator('#ai-dm-mode')).toBeFocused();
    await page.context().close();
  });

  test('a DM who skipped the six-step guide does not get the new one', async ({ browser }) => {
    const page = await openHome(browser, {
      storage: { [`cf.campaignOnboarding.${campaignId}`]: { skipped: true, checklistOpen: true, soloMode: false } },
    });
    await expect(page.getByTestId('campaign-onboarding-resume')).toBeVisible();
    await expect(page.getByTestId('campaign-onboarding-card')).toHaveCount(0);
    await page.context().close();
  });

  test('a blank character counts as added and the card asks to finish the sheet', async ({ browser }) => {
    const page = await openHome(browser);
    await page.getByTestId('campaign-onboarding-card').getByRole('link', { name: 'Add a character' }).click();
    await page.getByRole('radio', { name: 'Blank sheet' }).check();
    await page.getByLabel('Character name').fill('Wren');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('link', { name: 'Wren' }).first()).toBeVisible();

    await page.goto(`/c/${campaignId}`);
    const party = page.getByTestId('campaign-onboarding-step-party');
    await expect(party).toHaveAttribute('data-done', 'true');
    await expect(party).toContainText('Wren is added, but the sheet is not finished yet.');
    await party.getByRole('link', { name: 'Finish the sheet' }).click();
    await expect(page.getByTestId('character-draft-banner')).toBeVisible();
    await page.context().close();
  });

  test('a sample fight says what it adds, adds it and opens it', async ({ browser }) => {
    const page = await openHome(browser);
    const sample = page.getByTestId('campaign-onboarding-sample');
    await expect(sample).toContainText('Adds four sample characters and a fight with four bandits and a map to this campaign.');
    await sample.getByRole('button', { name: 'Try a sample fight' }).click();
    await expect(page).toHaveURL(new RegExp(`/c/${campaignId}/encounters/\\d+$`));

    const summary = await (await dm.get(`/api/v1/campaigns/${campaignId}/summary`)).json();
    expect(summary.party).toHaveLength(4);
    expect(summary.encounters).toHaveLength(1);

    await page.goto(`/c/${campaignId}`);
    await expect(page.getByTestId('campaign-onboarding-step-play')).toHaveAttribute('data-done', 'true');
    await expect(sample).toHaveCount(0);
    await page.context().close();
  });

  test('a sample fight that fails says so and can be tried again', async ({ browser }) => {
    const page = await openHome(browser);
    await page.route('**/sample-encounter', (route) => route.fulfill(SERVER_BROKE));
    const card = page.getByTestId('campaign-onboarding-card');
    const button = card.getByRole('button', { name: 'Try a sample fight' });
    await button.click();
    await expect(card.getByRole('alert')).toBeVisible();
    await expect(button).toBeEnabled();

    await page.unroute('**/sample-encounter');
    let finish = () => {};
    const held = new Promise<void>((resolve) => { finish = resolve; });
    await page.route('**/sample-encounter', async (route) => {
      await held;
      await route.continue();
    });
    await button.click();
    await expect(card.getByRole('alert')).toHaveCount(0);
    finish();
    await expect(page).toHaveURL(new RegExp(`/c/${campaignId}/encounters/\\d+$`));
    await page.context().close();
  });

  test('the error of a half-made sample fight stays until it is dismissed, and a deleted fight does not count', async ({ browser, baseURL }) => {
    await addPlayer(baseURL!);
    await ok(`/campaigns/${campaignId}/catch-up/mark`, {});
    await ok(`/campaigns/${campaignId}/quests`, { title: 'Find the fox' });
    const page = await openHome(browser);
    let fightId = 0;
    await page.route('**/sample-encounter', async (route) => {
      await ok(`/campaigns/${campaignId}/characters`, { name: 'Sample: Torvald', level: 1, hpMax: 12, hpCurrent: 12 });
      fightId = (await ok(`/campaigns/${campaignId}/encounters`, { name: 'Sample Fight' })).id;
      await route.fulfill(STORAGE_FULL);
    });
    const card = page.getByTestId('campaign-onboarding-card');
    const play = page.getByTestId('campaign-onboarding-step-play');
    await card.getByRole('button', { name: 'Try a sample fight' }).click();
    await expect(card.getByRole('alert')).toContainText(
      'Part or all of it may have been made, so look in Encounters and Party before you try again. '
      + "The server answered: Upload would exceed this campaign's storage quota.",
    );

    // The refresh finds the fight. That finishes the setup, which would take the card away.
    await expect(play).toHaveAttribute('data-done', 'true', { timeout: 15_000 });
    // The refresh must not leave a second copy of the list above the card.
    await expect(page.getByText(/^Refreshing/)).toHaveCount(0);
    await expect(page.locator('.catch-up-panel')).toHaveCount(1);
    await expect(page.getByTestId('campaign-onboarding-sample')).toHaveCount(0);
    await expect(card).toContainText('3 of 3 steps done');
    await expect(card.getByRole('alert')).toBeVisible();

    await card.getByRole('button', { name: 'Skip setup' }).click();
    const strip = page.getByTestId('campaign-onboarding-resume');
    await expect(strip.getByRole('alert')).toBeVisible();
    await strip.getByRole('button', { name: 'Resume setup' }).click();
    await card.getByRole('button', { name: 'Dismiss' }).click();
    await expect(page.locator('[data-testid^="campaign-onboarding"]')).toHaveCount(0);

    expect((await dm.delete(`/api/v1/encounters/${fightId}`)).ok()).toBe(true);
    await expect(play).toHaveAttribute('data-done', 'false', { timeout: 15_000 });
    await expect(card.getByRole('button', { name: 'Try a sample fight' })).toBeVisible();
    await expect(card.getByRole('alert')).toHaveCount(0);
    await page.context().close();
  });

  test('only a DM who can still change the campaign sees the card, and only until setup is done', async ({ browser, baseURL }) => {
    await addPlayer(baseURL!);
    const card = '[data-testid^="campaign-onboarding"]';

    const player = await openHome(browser, { role: 'player' });
    await expect(player.getByRole('region', { name: 'Make your character' })).toBeVisible();
    await expect(player.locator(card)).toHaveCount(0);
    await player.context().close();

    const setStatus = async (status: string) => {
      const res = await dm.patch(`/api/v1/campaigns/${campaignId}`, { data: { status } });
      expect(res.ok(), await res.text()).toBe(true);
    };
    const page = await openHome(browser);
    await expect(page.getByTestId('campaign-onboarding-step-invite')).toHaveAttribute('data-done', 'true');
    await setStatus('paused');
    await expect(page.locator(card)).toHaveCount(0, { timeout: 15_000 });
    await setStatus('active');
    await expect(page.getByTestId('campaign-onboarding-card')).toBeVisible({ timeout: 15_000 });

    await ok(`/campaigns/${campaignId}/characters`, { name: 'Bryn', level: 3, hpMax: 20, hpCurrent: 20 });
    await ok(`/campaigns/${campaignId}/encounters`, { name: 'First fight' });
    await expect(page.locator(card)).toHaveCount(0, { timeout: 15_000 });
    await expect(page.getByRole('link', { name: 'Set up AI' })).toHaveCount(0);
    await page.context().close();
  });

  test('the card is in Arabic and fits a 320px phone', async ({ browser }) => {
    const page = await openHome(browser, {
      viewport: { width: 320, height: 640 },
      storage: { 'cf.lang': { version: 1, mode: 'language', locale: 'ar' } },
    });
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    const card = page.getByRole('region', { name: 'جهّز طاولتك للعب' });
    await expect(card.getByRole('link', { name: 'إنشاء دعوة' })).toBeVisible();
    await expect(card.getByRole('button', { name: 'جرّب قتالًا تجريبيًا' })).toBeVisible();
    expect(await card.innerText()).not.toMatch(/[A-Za-z]/);

    await page.route('**/sample-encounter', (route) => route.fulfill(SERVER_BROKE));
    await card.getByRole('button', { name: 'جرّب قتالًا تجريبيًا' }).click();
    await expect(card.getByRole('alert')).toContainText('ربما أُنشئ جزء منه أو كله');
    await expect(card.getByRole('button', { name: 'تجاهل', exact: true })).toBeVisible();

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
    const scan = await new AxeBuilder({ page }).include('[data-testid="campaign-onboarding-card"]').analyze();
    expect(scan.violations.map((v) => v.id)).toEqual([]);
    await page.context().close();
  });
});
