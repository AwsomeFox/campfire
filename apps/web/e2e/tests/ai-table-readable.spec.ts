/**
 * The AI table page keeps the story readable, and can be found.
 *
 * The story used to get whatever height the page's own controls left: 32px for a DM on a
 * 1440x900 window. These measure it in a real browser, for both seats, in the states a table
 * meets, and check that the actions people need stay on screen and nothing folded away is lost.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { mockAiTable, raiseKeyboard, type AiTableState } from '../lib/aiTable';
import { assertAxeClean, createAxeBuilder } from '../lib/axe';
import { seed, stateFor } from './seed';

// The stubs must also answer after a second navigation, which a service worker would bypass.
test.use({ serviceWorkers: 'block' });

const STORY_SHARE = 0.4;
const SIZES = [
  { width: 1440, height: 900, keyboard: 0 },
  { width: 1280, height: 720, keyboard: 0 },
  { width: 375, height: 812, keyboard: 0 },
  { width: 320, height: 640, keyboard: 0 },
  { width: 375, height: 812, keyboard: 336 },
  { width: 320, height: 640, keyboard: 253 },
];
const STATES: AiTableState[] = ['empty', 'long', 'paused', 'stopped', 'approval', 'human'];

const story = (page: Page) => page.getByRole('log', { name: 'Table transcript' });
const composer = (page: Page) => page.getByTestId('ai-table-composer');
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).first();

async function openTable(page: Page, campaignId: number) {
  await page.goto(`/c/${campaignId}/table`);
  await expect(story(page)).toBeVisible();
  await expect(page.getByTestId('safety-hold-btn')).toBeVisible();
}

/** Scroll the way a phone does for a field under its keyboard; Playwright knows of none. */
async function scrollAboveKeyboard(target: Locator) {
  await target.evaluate((el) => {
    const under = el.getBoundingClientRect().bottom + 6 - window.visualViewport!.height;
    if (under > 0) window.scrollBy(0, under);
  });
}

/** The part of `target` a person can see: inside the window, above the keyboard and the tab bar. */
async function seenHeight(target: Locator): Promise<{ height: number; seen: number; windowPx: number }> {
  return target.evaluate((el) => {
    const windowPx = window.visualViewport!.height;
    const tabbar = document.querySelector('.cf-tabbar');
    const tabbarTop = tabbar && tabbar.getBoundingClientRect().height > 0
      ? tabbar.getBoundingClientRect().top
      : Infinity;
    // The phone header sticks to the top and covers whatever scrolls under it.
    const headerBottom = Math.max(
      0,
      ...Array.from(document.querySelectorAll('header'))
        .filter((h) => getComputedStyle(h).position === 'sticky')
        .map((h) => h.getBoundingClientRect().bottom),
    );
    const rect = el.getBoundingClientRect();
    return {
      height: rect.height,
      seen: Math.max(0, Math.min(rect.bottom, windowPx, tabbarTop) - Math.max(rect.top, headerBottom)),
      windowPx,
    };
  });
}

/** On screen, whole, and not under anything else. */
async function expectPressable(target: Locator, what: string) {
  await expect(target, what).toBeVisible();
  await expect
    .poll(
      () =>
        target.evaluate((el) => {
          const r = el.getBoundingClientRect();
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          const inWindow = r.top >= 0 && r.bottom <= window.visualViewport!.height + 1
            && r.left >= 0 && r.right <= window.innerWidth;
          return inWindow && hit !== null && (el.contains(hit) || hit.contains(el));
        }),
      { message: `${what} is on screen and pressable` },
    )
    .toBe(true);
}

function mainActions(role: 'dm' | 'player', state: AiTableState): string[] {
  const dm = role === 'dm';
  const names = ['More table controls'];
  if (dm && state !== 'human') names.push(state === 'paused' ? 'Resume' : 'Pause');
  if (state !== 'human') names.push('Ask to take over');
  if (state === 'stopped') names.push('Retry');
  if (state === 'approval' && dm) names.push('Approve', 'Reject');
  if (state === 'human') names.push('Hand back to the AI');
  return names;
}

for (const role of ['dm', 'player'] as const) {
  test.describe(`AI table, ${role}`, () => {
    test.use({ storageState: stateFor(role) });

    for (const state of STATES) {
      test(`the story keeps ${STORY_SHARE * 100}% of the window: ${state}`, async ({ page }) => {
        test.slow();
        const { campaignId } = seed();
        await mockAiTable(page, campaignId, state);
        for (const { width, height, keyboard } of SIZES) {
          const at = `${role} ${state} ${width}x${height}${keyboard ? ' with keyboard' : ''}`;
          await test.step(at, async () => {
            await page.setViewportSize({ width, height });
            await openTable(page, campaignId);
            const box = composer(page).getByRole('textbox', { name: 'Your action' });
            if (keyboard) {
              const typing = await box.isEnabled();
              if (typing) await box.focus();
              await raiseKeyboard(page, keyboard);
              // The page answers a keyboard once, by bringing the box above it. Let it, before
              // scrolling anywhere else.
              await expect(page.locator('.cf-ai-table')).toHaveAttribute('data-keyboard');
              if (typing) await expectPressable(box, `${at}: message box as the keyboard opens`);
            }
            for (const name of mainActions(role, state)) {
              // With a keyboard up on a short phone the bar may be a scroll away; without one,
              // everything is on screen at once.
              if (keyboard) await page.evaluate(() => window.scrollTo(0, 0));
              await expectPressable(button(page, name), `${at}: ${name}`);
            }
            // Never a decision without what it decides.
            if (state === 'approval' && role === 'dm') {
              await expectPressable(page.getByText('Deal 7 damage'), `${at}: what is being approved`);
            }
            if (state === 'stopped') {
              await expectPressable(page.getByText('The AI provider failed'), `${at}: why it stopped`);
            }
            if (keyboard) await scrollAboveKeyboard(button(page, 'Send'));
            await expectPressable(box, `${at}: message box`);
            await expectPressable(button(page, 'Send'), `${at}: Send`);
            await expect
              .poll(async () => {
                const { seen, windowPx } = await seenHeight(story(page));
                return seen / windowPx;
              }, { message: `${at}: share of the window the story shows` })
              .toBeGreaterThanOrEqual(STORY_SHARE);
            const overflow = await page.evaluate(
              () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
            );
            expect(overflow, `${at}: no sideways scrolling`).toBeLessThanOrEqual(0);
            if (process.env.AI_TABLE_OUT) {
              const { height: px, seen } = await seenHeight(story(page));
              console.log('M', at, JSON.stringify({ height: Math.round(px), seen: Math.round(seen) }));
              await page.screenshot({
                path: `${process.env.AI_TABLE_OUT}/${role}-${state}-${width}x${height}${keyboard ? '-kb' : ''}.png`,
              });
            }
          });
        }
      });
    }
  });
}

test.describe('AI table controls', () => {
  test.use({ storageState: stateFor('dm') });

  test('everything folded away is behind More, by keyboard, and Escape returns', async ({ page }) => {
    const { campaignId } = seed();
    const mock = await mockAiTable(page, campaignId, 'long');
    await page.setViewportSize({ width: 375, height: 812 });
    await openTable(page, campaignId);
    const more = page.getByTestId('ai-table-more');
    await more.focus();
    await page.keyboard.press('Enter');
    const tools = page.getByTestId('ai-table-tools');
    await expect(tools).toBeVisible();
    await expect(tools.getByText('12 turns')).toBeVisible();
    await expect(tools.getByRole('progressbar')).toBeVisible();
    for (const name of ['Start Session', 'Wrap Up', 'Flag a ruling', 'Call a vote', 'Rules lookup', 'Send request', 'Close']) {
      await tools.getByRole('button', { name, exact: true }).scrollIntoViewIfNeeded();
      await expect(tools.getByRole('button', { name, exact: true }), name).toBeVisible();
    }
    await expect(tools.getByTestId('ai-run-cost-estimate')).toBeVisible();
    await expect(tools.getByRole('checkbox', { name: 'Remember this transcript on this device' })).toBeVisible();
    assertAxeClean(await createAxeBuilder(page).include('[data-testid="ai-table-tools"]').analyze());

    // A scene typed here is sent with the next message, and the page says so until then.
    await tools.getByRole('textbox', { name: /scene/i }).fill('The flooded crypt');
    await page.keyboard.press('Escape');
    await expect(tools).toBeHidden();
    await expect(more).toBeFocused();
    await expect(page.getByTestId('ai-table-scene-queued')).toContainText('The flooded crypt');
    await composer(page).getByRole('textbox', { name: 'Your action' }).fill('We go down.');
    await button(page, 'Send').click();
    await expect
      .poll(() => mock.posts.map((p) => JSON.stringify(p.body)).join('\n'))
      .toContain('The flooded crypt');
    await expect(page.getByTestId('ai-table-scene-queued')).toBeHidden();
  });

  test('a stopped table keeps its other recovery steps behind More', async ({ page }) => {
    const { campaignId } = seed();
    await mockAiTable(page, campaignId, 'stopped');
    await openTable(page, campaignId);
    await page.getByTestId('ai-table-more').click();
    const tools = page.getByTestId('ai-table-tools');
    for (const name of ['Nudge', 'Flag a ruling', 'Call a vote', 'Rules lookup']) {
      await expect(tools.getByRole('button', { name, exact: true }), name).toBeVisible();
    }
  });

  test('Asking to take over and Approve act from the page itself', async ({ page }) => {
    const { campaignId } = seed();
    const mock = await mockAiTable(page, campaignId, 'approval');
    await page.setViewportSize({ width: 320, height: 640 });
    await openTable(page, campaignId);
    await button(page, 'Approve').click();
    await expect.poll(() => JSON.stringify(mock.posts)).toContain('"c1"');
    await button(page, 'Ask to take over').click();
    await expect.poll(() => mock.posts.map((p) => p.path)).toContain('/ai-dm/request-takeover');
  });

  test('reads right to left in Arabic, and passes the accessibility scan', async ({ page }) => {
    const { campaignId } = seed();
    await mockAiTable(page, campaignId, 'approval');
    await page.addInitScript(() =>
      localStorage.setItem('cf.lang', JSON.stringify({ version: 1, mode: 'language', locale: 'ar' })));
    for (const size of [{ width: 1280, height: 720 }, { width: 320, height: 640 }]) {
      await page.setViewportSize(size);
      await page.goto(`/c/${campaignId}/table`);
      await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
      const more = page.getByTestId('ai-table-more');
      await expect(more).toHaveText('المزيد');
      await expect(button(page, 'اطلب تولّي الإدارة')).toBeVisible();
      const log = page.locator('.cf-ai-table__log');
      await expect
        .poll(async () => {
          const { seen, windowPx } = await seenHeight(log);
          return seen / windowPx;
        })
        .toBeGreaterThanOrEqual(STORY_SHARE);
      // The last control of the bar sits at the reading end: the left edge.
      const moreBox = (await more.boundingBox())!;
      const barBox = (await page.locator('.cf-ai-table__bar').boundingBox())!;
      expect(Math.abs(moreBox.x - barBox.x)).toBeLessThanOrEqual(2);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth))
        .toBeLessThanOrEqual(0);
      assertAxeClean(await createAxeBuilder(page).include('.cf-ai-table').analyze());
      if (process.env.AI_TABLE_OUT) {
        await page.screenshot({ path: `${process.env.AI_TABLE_OUT}/ar-approval-${size.width}x${size.height}.png` });
      }
    }
  });

  test('new text scrolls into view unless the reader has scrolled up', async ({ page }) => {
    const { campaignId } = seed();
    await mockAiTable(page, campaignId, 'long');
    await page.setViewportSize({ width: 375, height: 812 });
    await openTable(page, campaignId);
    const distance = () => story(page).evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
    await expect.poll(distance).toBeLessThanOrEqual(2);

    const send = async (text: string) => {
      await composer(page).getByRole('textbox', { name: 'Your action' }).fill(text);
      await button(page, 'Send').click();
      await expect(story(page)).toContainText(text);
    };
    await send('I light a torch.');
    await expect.poll(distance).toBeLessThanOrEqual(2);
    // The keyboard opening shrinks the page; the newest line stays in view.
    await composer(page).getByRole('textbox', { name: 'Your action' }).focus();
    const storyPx = async () => (await story(page).boundingBox())!.height;
    const full = await storyPx();
    await raiseKeyboard(page, 336);
    await expect.poll(storyPx).toBeLessThan(full);
    await expect.poll(distance).toBeLessThanOrEqual(2);
    await raiseKeyboard(page, 0);
    await expect.poll(storyPx).toBe(full);
    await expect.poll(distance).toBeLessThanOrEqual(2);

    await story(page).evaluate((el) => { el.scrollTop = 0; });
    await expect(page.getByTestId('transcript-jump-latest')).toBeVisible();
    await raiseKeyboard(page, 336);
    await expect.poll(storyPx).toBeLessThan(full);
    await expect.poll(() => story(page).evaluate((el) => el.scrollTop)).toBeLessThanOrEqual(2);
  });
});

for (const role of ['dm', 'player', 'viewer'] as const) {
  test.describe(`way to the AI table, ${role}`, () => {
    test.use({ storageState: stateFor(role) });

    test('the menu and the fight page link to it, and it links back', async ({ page }) => {
      const { campaignId, encounterId } = seed();
      await mockAiTable(page, campaignId, 'long');
      await page.setViewportSize({ width: 1280, height: 720 });
      await page.goto(`/c/${campaignId}`);
      await page.getByRole('link', { name: 'AI table', exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`/c/${campaignId}/table$`));

      for (const size of [{ width: 1280, height: 720 }, { width: 320, height: 640 }]) {
        await page.setViewportSize(size);
        await page.goto(`/c/${campaignId}/encounters/${encounterId}`);
        const toTable = page.getByTestId('encounter-ai-table-link');
        await expectPressable(toTable, `${size.width}: link on the fight page`);
        if (process.env.AI_TABLE_OUT) {
          await page.screenshot({ path: `${process.env.AI_TABLE_OUT}/${role}-fight-${size.width}x${size.height}.png` });
        }
        await toTable.click();
        await expect(story(page)).toBeVisible();
        const back = page.getByTestId('ai-table-fight-link');
        await expectPressable(back, `${size.width}: link back to the fight`);
        await back.click();
        await expect(page).toHaveURL(new RegExp(`/c/${campaignId}/encounters/${encounterId}$`));
      }

      // Phones: the menu is the More sheet.
      await page.goto(`/c/${campaignId}/party`);
      await page.locator('.cf-tabbar').getByRole('button', { name: /more/i }).click();
      await page.getByRole('link', { name: 'AI table', exact: true }).click();
      await expect(story(page)).toBeVisible();
    });

    for (const [name, seat] of [
      ['only assists', { mode: 'co_dm' }],
      ['is switched off', { mode: 'off' }],
      ['has its seat disabled', { enabled: false }],
    ] as const) {
      test(`no link when the AI ${name}`, async ({ page }) => {
        const { campaignId, encounterId } = seed();
        await mockAiTable(page, campaignId, 'long', { seat });
        await page.setViewportSize({ width: 1280, height: 720 });
        const seatRead = page.waitForResponse((r) => r.url().endsWith(`/campaigns/${campaignId}/ai-dm`));
        await page.goto(`/c/${campaignId}`);
        await seatRead;
        await expect(page.getByRole('link', { name: 'Encounters', exact: true }).first()).toBeVisible();
        await expect(page.getByRole('link', { name: 'AI table', exact: true })).toHaveCount(0);
        await page.goto(`/c/${campaignId}/encounters/${encounterId}`);
        await expect(page.getByTestId('encounter-vtt-header')).toBeVisible();
        await expect(page.getByTestId('encounter-ai-table-link')).toHaveCount(0);
      });
    }
  });
}
