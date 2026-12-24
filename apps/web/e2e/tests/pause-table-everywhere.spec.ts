/**
 * "Pause the table" is on every campaign page, for everyone, with AI never set up (#599).
 *
 * Session Zero promises this button on every campaign page. It was only on the AI Table page,
 * so a player in a fight could not stop the game, and nobody in the fight saw that it had
 * been stopped.
 *
 * The campaign is this spec's own: a hold pauses the whole table, so raising one on the shared
 * seed campaign would leak into other specs.
 */
import { expect, request, test, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import { stateFor } from './seed';

const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 320, height: 640 };

let dm: APIRequestContext;
let campaignId: number;
let encounterId: number;
let characterId: number;

test.beforeAll(async ({ baseURL }) => {
  dm = await request.newContext({ baseURL, storageState: stateFor('dm') });
  campaignId = (await (await dm.post('/api/v1/campaigns', { data: { name: 'E2E — Pause the table' } })).json()).id;
  for (const role of ['player', 'viewer'] as const) {
    const api = await request.newContext({ baseURL, storageState: stateFor(role) });
    const userId = (await (await api.get('/api/v1/me')).json()).user.id;
    await api.dispose();
    const added = await dm.post(`/api/v1/campaigns/${campaignId}/members`, { data: { userId, role } });
    expect(added.ok(), await added.text()).toBe(true);
  }
  encounterId = (await (await dm.post(`/api/v1/campaigns/${campaignId}/encounters`, {
    data: { name: 'Bridge ambush', hidden: false },
  })).json()).id;
  characterId = (await (await dm.post(`/api/v1/campaigns/${campaignId}/characters`, {
    data: { name: 'Bryn', level: 3, hpMax: 20, hpCurrent: 20 },
  })).json()).id;
});

test.afterEach(async () => {
  await dm.post(`/api/v1/campaigns/${campaignId}/safety/release`, { data: { recovery: 'resume' } });
});

test.afterAll(async () => {
  await dm.delete(`/api/v1/campaigns/${campaignId}`);
  await dm.dispose();
});

async function open(browser: Browser, role: 'dm' | 'player' | 'viewer', viewport: typeof DESKTOP, path: string) {
  const context = await browser.newContext({ storageState: stateFor(role), viewport });
  const page = await context.newPage();
  await page.goto(`/c/${campaignId}${path}`);
  return page;
}

/** The copy a person can actually press: on screen, and not underneath the fight cockpit. */
async function pressPause(page: Page) {
  await expect
    .poll(() => page.evaluate(() => {
      const hits = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="safety-hold-btn"]')).filter((el) => {
        const r = el.getBoundingClientRect();
        if (r.width === 0) return false;
        return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
      });
      document.querySelectorAll('[data-pause-hit]').forEach((el) => el.removeAttribute('data-pause-hit'));
      hits[0]?.setAttribute('data-pause-hit', '');
      return hits.length;
    }))
    .toBe(1);
  const button = page.locator('[data-pause-hit]');
  await expect(button).toHaveAccessibleName('Pause the table');
  await button.click();
}

const SHORTCUT = `${process.platform === 'darwin' ? 'Meta' : 'Control'}+Shift+KeyX`;

const pauseRequest = (url: URL) => url.pathname.endsWith('/safety/hold');

async function holdActive() {
  return (await (await dm.get(`/api/v1/campaigns/${campaignId}/safety`)).json()).active;
}

test('the keyboard shortcut pauses the table: dashboard, fight, and while typing', async ({ browser }) => {
  const page = await open(browser, 'player', DESKTOP, '');
  try {
    for (const where of ['dashboard', 'fight', 'typing'] as const) {
      await page.goto(`/c/${campaignId}${{ dashboard: '', fight: `/encounters/${encounterId}`, typing: '/search' }[where]}`);
      // The keys are lost if they are pressed before the page listens for them.
      await expect(page.getByTestId('safety-hold-btn').first()).toBeAttached();
      if (where === 'fight') await expect(page.getByTestId('encounter-vtt-header')).toBeVisible();
      const field = page.getByRole('textbox', { name: 'Search this campaign' });
      if (where === 'typing') {
        await field.fill('dragon');
        await expect(field).toBeFocused();
      }
      await page.keyboard.press(SHORTCUT);
      await expect(page.getByTestId('safety-banner'), where).toBeVisible();
      expect(await holdActive()).toBe(true);
      if (where === 'typing') {
        await expect(field).toHaveValue('dragon');
        await expect(field).toBeFocused();
      }
      await dm.post(`/api/v1/campaigns/${campaignId}/safety/release`, { data: { recovery: 'resume' } });
      await expect(page.getByTestId('safety-banner')).toHaveCount(0);
    }
  } finally {
    await page.context().close();
  }
});

test('holding Enter opens the dialog but does not confirm it, and a failed pause can be retried with Enter', async ({ browser }) => {
  const page = await open(browser, 'player', DESKTOP, '/quests');
  try {
    let requests = 0;
    await page.route(pauseRequest, (route) => { requests += 1; return route.abort(); });
    await page.getByTestId('safety-hold-btn').first().focus();
    // Playwright marks every `down` after the first as a repeat, as a held key does.
    for (let i = 0; i < 4; i += 1) await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    const dialog = page.getByRole('dialog', { name: 'Pause the table?' });
    const pause = dialog.getByRole('button', { name: 'Pause the table' });
    await expect(pause).toBeFocused();
    expect(requests).toBe(0);

    await page.keyboard.press('Enter');
    await expect(dialog.getByTestId('safety-problem')).toContainText('say it out loud and try again');
    expect(requests).toBe(1);
    await expect(pause).toBeFocused();

    await page.unroute(pauseRequest);
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('safety-banner')).toBeFocused();
  } finally {
    await page.context().close();
  }
});

test('a lost answer: after a DM resumes, nothing false is shown and the table can be paused again', async ({ browser }) => {
  const page = await open(browser, 'player', PHONE, '/quests');
  try {
    let requests = 0;
    let loseAnswer = () => {};
    const waiting = new Promise<void>((resolve) => { loseAnswer = resolve; });
    await page.route(pauseRequest, async (route) => {
      requests += 1;
      if (requests > 1) return route.continue();
      await route.fetch();
      await waiting;
      return route.abort();
    });
    await pressPause(page);
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('safety-banner')).toBeVisible();
    await dm.post(`/api/v1/campaigns/${campaignId}/safety/release`, { data: { recovery: 'resume' } });
    await expect(page.getByTestId('safety-bar')).toHaveCount(0);
    // Past the 5 seconds after which an unanswered request is reported.
    await page.waitForTimeout(5_500);
    await expect(page.getByTestId('safety-bar')).toHaveCount(0);
    loseAnswer();

    await page.keyboard.press(SHORTCUT);
    await expect(page.getByTestId('safety-banner')).toBeVisible();
    expect(requests).toBe(2);
  } finally {
    await page.context().close();
  }
});

test('a pause that fails while a dialog is open is still announced, and its message can be closed', async ({ browser }) => {
  const page = await open(browser, 'player', PHONE, '/quests');
  try {
    await page.route(pauseRequest, (route) => route.abort());
    const dialog = page.getByRole('dialog', { name: 'Quick capture' });
    await expect(async () => {
      await page.keyboard.press(SHORTCUT.replace('KeyX', 'KeyN'));
      await expect(dialog).toBeVisible({ timeout: 500 });
    }).toPass();
    await page.keyboard.press(SHORTCUT);
    const announcer = page.getByTestId('app-announcer-assertive');
    await expect(announcer).toContainText('say it out loud and try again');
    expect(await announcer.evaluate((el) => el.closest('[inert]'))).toBeNull();
    await page.keyboard.press('Escape');
    await page.getByTestId('safety-bar').getByRole('button', { name: 'Close' }).click();
    await expect(page.getByTestId('safety-bar')).toHaveCount(0);
  } finally {
    await page.context().close();
  }
});

test('a pause that hangs can be closed, says so, and still pauses when it gets through', async ({ browser }) => {
  const page = await open(browser, 'player', PHONE, '/quests');
  try {
    let letThrough = () => {};
    const waiting = new Promise<void>((resolve) => { letThrough = resolve; });
    await page.route(pauseRequest, async (route) => { await waiting; await route.continue(); });
    await pressPause(page);
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Pause the table?' });
    await expect(dialog.getByTestId('safety-problem')).toContainText('hasn’t gone through yet', { timeout: 8_000 });
    await expect(dialog.getByRole('button', { name: 'Close' })).toBeEnabled();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId('safety-bar')).toContainText('say it out loud');
    letThrough();
    await expect(page.getByTestId('safety-banner')).toBeVisible();
  } finally {
    await page.context().close();
  }
});

for (const viewport of [DESKTOP, PHONE]) {
  const size = `${viewport.width}px`;

  test(`a player in a fight pauses the table and everyone sees it live (${size})`, async ({ browser }) => {
    const player = await open(browser, 'player', viewport, `/encounters/${encounterId}`);
    const viewer = await open(browser, 'viewer', viewport, '/quests');
    const dmPage = await open(browser, 'dm', viewport, '/party');
    try {
      for (const page of [player, viewer, dmPage]) {
        await expect(page.getByTestId('safety-hold-btn').first()).toBeAttached();
        await expect(page.getByTestId('safety-banner')).toHaveCount(0);
      }

      await pressPause(player);
      const dialog = player.getByRole('dialog', { name: 'Pause the table?' });
      // Nothing to fill in, and the pause button already has the focus.
      await expect(dialog.getByRole('textbox')).toHaveCount(0);
      await expect(dialog.getByRole('button', { name: 'Pause the table' })).toBeFocused();
      await player.keyboard.press('Enter');

      for (const page of [player, viewer, dmPage]) {
        await expect(page.getByTestId('safety-banner')).toBeInViewport();
        await expect(page.getByTestId('safety-banner')).toContainText('Someone asked to stop.');
        await expect(page.getByTestId('safety-hold-btn')).toHaveCount(0);
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
          'no sideways scrolling',
        ).toBeLessThanOrEqual(0);
      }
      await expect(player.getByTestId('safety-banner')).toBeFocused();
      for (const page of [player, viewer]) {
        await expect(page.getByTestId('safety-banner')).toContainText('Only a DM can resume play');
        await expect(page.getByRole('button', { name: 'Resume play' })).toHaveCount(0);
      }

      await dmPage.getByRole('button', { name: 'Resume play' }).click();
      await dmPage.getByRole('dialog', { name: 'Resume play' }).getByRole('button', { name: 'Continue' }).click();
      for (const page of [player, viewer, dmPage]) {
        await expect(page.getByTestId('safety-banner')).toHaveCount(0);
        await expect(page.getByTestId('safety-hold-btn').first()).toBeAttached();
      }
    } finally {
      for (const page of [player, viewer, dmPage]) await page.context().close();
    }
  });

  test(`a viewer can pause from any campaign page, and the banner stays put on scroll (${size})`, async ({ browser }) => {
    test.setTimeout(90_000);
    const page = await open(browser, 'viewer', viewport, '');
    try {
      for (const path of ['', '/quests', '/party', '/notes', '/sessions', '/compendium', '/table', '/session-zero']) {
        await page.goto(`/c/${campaignId}${path}`);
        await pressPause(page);
        await page.keyboard.press('Escape');
        await expect(page.getByRole('dialog')).toHaveCount(0);
        await expect(page.locator('[data-pause-hit]')).toBeFocused();
      }
      await pressPause(page);
      await page.getByTestId('safety-confirm-submit').click();
      await expect(page.getByTestId('safety-banner')).toBeVisible();
      await page.evaluate(() => {
        document.getElementById('main-content')!.style.minHeight = '3000px';
        window.scrollTo(0, 1500);
      });
      expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
      await expect(page.getByTestId('safety-banner')).toBeInViewport({ ratio: 1 });
    } finally {
      await page.context().close();
    }
  });

  test(`the banner does not cover sticky tabs or what a link jumps to (${size})`, async ({ browser }) => {
    await dm.post(`/api/v1/campaigns/${campaignId}/safety/hold`, { data: { anonymous: true } });
    const page = await open(browser, 'dm', viewport, `/characters/${characterId}`);
    try {
      const banner = page.getByTestId('safety-banner');
      const bottomOf = (selector: string) =>
        page.locator(selector).evaluate((el) => el.getBoundingClientRect().bottom);
      /** Where each target ends up when it is jumped to, with room below so that it can scroll. */
      const jumpTops = (selector: string) => page.evaluate((target) => {
        document.getElementById('main-content')!.style.paddingBottom = '2000px';
        return Array.from(document.querySelectorAll<HTMLElement>(target))
          .filter((el) => el.offsetHeight > 0)
          .map((el) => { el.scrollIntoView({ block: 'start' }); return el.getBoundingClientRect().top; });
      }, selector);

      await expect(banner).toBeVisible();
      await expect(page.locator('.cf-sheet-section').first()).toBeVisible();
      const sections = await jumpTops('.cf-sheet-section');
      expect(sections.length).toBeGreaterThan(0);
      const tabs = page.getByTestId('character-sheet-tabs');
      expect(await tabs.evaluate((el) => el.getBoundingClientRect().top))
        .toBeGreaterThanOrEqual(await bottomOf('[data-testid="safety-bar"]') - 1);
      await tabs.getByRole('tab').last().click({ trial: true });
      expect(Math.min(...sections)).toBeGreaterThanOrEqual(await bottomOf('[data-testid="character-sheet-tabs"]') - 1);

      for (const section of ['campaign', 'gameplay-rules', 'ai', 'data', 'lifecycle']) {
        await page.goto(`/c/${campaignId}/settings#${section}`);
        await expect(banner).toBeVisible();
        await expect(page.locator(`#${section}`)).toBeVisible();
        const categories = await jumpTops('.settings-category');
        expect(categories).toHaveLength(1);
        expect(categories[0]).toBeGreaterThanOrEqual(await bottomOf('[data-testid="safety-bar"]'));
      }
    } finally {
      await page.context().close();
    }
  });
}
