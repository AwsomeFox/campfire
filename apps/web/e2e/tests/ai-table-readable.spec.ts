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
  // Pausing the whole table stays in reach, wherever the layout of this width puts it.
  await expect(page.getByTestId('safety-hold-btn').filter({ visible: true }).first()).toBeVisible();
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

/** Every line of the text itself is on screen and not under anything else. */
async function expectReadable(target: Locator, what: string) {
  await expect(target, what).toBeVisible();
  await expect
    .poll(
      () =>
        target.evaluate((el) => {
          const range = document.createRange();
          range.selectNodeContents(el);
          const lines = Array.from(range.getClientRects()).filter((r) => r.width > 4 && r.height > 4);
          return lines.length > 0 && lines.every((r) =>
            [r.left + 2, r.left + r.width / 2, r.right - 2].every((x) =>
              [r.top + 3, r.bottom - 3].every((y) => {
                const hit = document.elementFromPoint(x, y);
                return hit !== null && el.contains(hit);
              })));
        }),
      { message: `${what} can be read` },
    )
    .toBe(true);
}

/** The first line and the buttons of each thing that can wait, as its panel shows them. */
const WAITING = {
  stopped: { name: 'AI stopped', headline: 'The AI provider failed', buttons: ['Retry'] },
  human: { name: 'Human control', headline: 'is running the table', buttons: ['Hand back to the AI'] },
  approval: { name: 'Approvals 2', headline: 'Deal 7 damage', buttons: ['Approve', 'Reject'] },
  takeover: { name: 'Takeover request', headline: 'asked for a human', buttons: ['Grant human takeover'] },
  vote: { name: 'Vote', headline: "Vote: override the AI DM's last ruling", buttons: ['Vote yes', 'Vote no'] },
} as const;
type Waiting = keyof typeof WAITING;

async function expectOpen(page: Page, item: Waiting, at: string) {
  await expectReadable(page.getByText(WAITING[item].headline).filter({ visible: true }).first(), `${at}: ${item}`);
  for (const name of WAITING[item].buttons) await expectPressable(button(page, name), `${at}: ${name}`);
}

function mainActions(role: 'dm' | 'player', state: AiTableState): string[] {
  const dm = role === 'dm';
  const names = ['More table controls'];
  if (dm && state !== 'human') names.push(state === 'paused' ? 'Resume AI' : 'Pause AI');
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
              await expectReadable(page.getByText('Deal 7 damage'), `${at}: what is being approved`);
            }
            if (state === 'stopped') {
              await expectReadable(page.getByText('The AI provider failed'), `${at}: why it stopped`);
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

// Two or more things wait at once, most urgent first.
const TOGETHER: { role: 'dm' | 'player'; items: [Waiting, Waiting, ...Waiting[]] }[] = [
  { role: 'dm', items: ['stopped', 'approval'] },
  { role: 'dm', items: ['human', 'approval'] },
  { role: 'dm', items: ['approval', 'takeover'] },
  { role: 'dm', items: ['approval', 'vote'] },
  { role: 'dm', items: ['stopped', 'vote'] },
  { role: 'dm', items: ['stopped', 'approval', 'takeover', 'vote'] },
  { role: 'player', items: ['stopped', 'vote'] },
];

for (const { role, items } of TOGETHER) {
  test.describe(`waiting together, ${role}`, () => {
    test.use({ storageState: stateFor(role) });

    test(items.join(' and '), async ({ page }) => {
      test.slow();
      const { campaignId } = seed();
      await mockAiTable(page, campaignId, items);
      for (const { width, height, keyboard } of SIZES) {
        if (keyboard) continue;
        const at = `${role} ${items.join('+')} ${width}x${height}`;
        await test.step(at, async () => {
          await page.setViewportSize({ width, height });
          await openTable(page, campaignId);
          const room = width >= 1024 ? 2 : 1;
          const folded = items.slice(room);
          for (const item of items.slice(0, room)) await expectOpen(page, item, at);
          const also = page.getByTestId('ai-table-also-waiting');
          for (const item of folded) {
            await expectPressable(also.getByRole('button', { name: WAITING[item].name, exact: true }), `${at}: ${item} is named`);
          }
          if (items.includes('approval') && !folded.includes('approval')) {
            await expectReadable(page.getByTestId('ai-tool-confirmations-count'), `${at}: how many approvals`);
          }
          const box = composer(page).getByRole('textbox', { name: 'Your action' });
          // Three names need a second line on the smallest phone: there the box is a scroll away.
          if (width < 375 && folded.length > 2) {
            await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
          }
          await expectPressable(box, `${at}: message box`);
          await expectPressable(button(page, 'Send'), `${at}: Send`);
          await page.evaluate(() => window.scrollTo(0, 0));
          await expect
            .poll(async () => {
              const { seen, windowPx } = await seenHeight(story(page));
              return seen / windowPx;
            }, { message: `${at}: share of the window the story shows` })
            .toBeGreaterThanOrEqual(STORY_SHARE);

          // One press opens a folded one, whole, and the most urgent stays open or named.
          for (const item of folded) {
            await also.getByRole('button', { name: WAITING[item].name, exact: true }).click();
            await expectOpen(page, item, `${at}, opened`);
            await expect(page.locator('[data-waiting]:focus')).toContainText(WAITING[item].headline);
            if (room === 2) await expectOpen(page, items[0], `${at}, ${item} opened`);
            else await expectPressable(also.getByRole('button', { name: WAITING[items[0]].name, exact: true }), `${at}: ${items[0]} is named`);
          }
        });
      }
    });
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

  test('what is approved can be read beside its buttons at every laptop height', async ({ page }) => {
    test.slow();
    const { campaignId } = seed();
    for (const items of [['approval'], ['stopped', 'approval']] as Waiting[][]) {
      await mockAiTable(page, campaignId, items);
      await page.setViewportSize({ width: 1280, height: 900 });
      await openTable(page, campaignId);
      for (let height = 900; height >= 600; height -= 15) {
        await page.setViewportSize({ width: 1280, height });
        for (const item of items) await expectOpen(page, item, `1280x${height} ${items.join('+')}`);
      }
      await page.unrouteAll({ behavior: 'ignoreErrors' });
    }
  });

  test('a stopped table says that a message carries on, on every size', async ({ page }) => {
    const { campaignId } = seed();
    await mockAiTable(page, campaignId, 'stopped');
    for (const [width, height, text] of [
      [1280, 720, 'The AI stopped before it finished.'],
      [1280, 590, 'Or send a message to carry on.'],
      [375, 812, 'Or send a message to carry on.'],
      [320, 640, 'Or send a message to carry on.'],
    ] as const) {
      await page.setViewportSize({ width, height });
      await openTable(page, campaignId);
      await expectReadable(page.getByText(text).filter({ visible: true }).first(), `${width}x${height}: ${text}`);
    }
  });

  test('the AI cannot be resumed while the whole table is paused, and the page says why', async ({ page }) => {
    const { campaignId } = seed();
    const mock = await mockAiTable(page, campaignId, 'paused');
    await page.setViewportSize({ width: 375, height: 812 });
    await openTable(page, campaignId);
    const resume = button(page, 'Resume AI');
    await expect(resume).toBeEnabled();

    // Someone pauses the table before this page has heard of it: the refusal explains itself.
    mock.held = true;
    await resume.click();
    await expect(resume).toBeDisabled();
    const reason = 'The whole table is paused. The AI can resume once that pause is over.';
    await expect(resume).toHaveAccessibleDescription(reason);
    await expectReadable(page.getByText(reason), 'why the AI cannot resume');
    await expect(page.getByTestId('ai-table-alerts').getByRole('alert')).toHaveCount(0);

    // Coming back to the window asks again, as the live event does.
    mock.held = false;
    await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
    await expect(resume).toBeEnabled();
    await expect(page.getByText(reason)).toHaveCount(0);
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
      await expect(button(page, 'اطلب التولّي')).toBeVisible();
      const log = page.locator('.cf-ai-table__log');
      await expect
        .poll(async () => {
          const { seen, windowPx } = await seenHeight(log);
          return seen / windowPx;
        })
        .toBeGreaterThanOrEqual(STORY_SHARE);
      // The last control of the bar sits at the reading end: the left edge.
      const lastControl = page.locator('.cf-ai-table__bar > *').filter({ visible: true }).last();
      await expect
        .poll(async () => {
          const lastBox = (await lastControl.boundingBox())!;
          const barBox = (await page.locator('.cf-ai-table__bar').boundingBox())!;
          return Math.abs(lastBox.x - barBox.x);
        })
        .toBeLessThanOrEqual(2);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth))
        .toBeLessThanOrEqual(0);
      assertAxeClean(await createAxeBuilder(page).include('.cf-ai-table').analyze());
      if (process.env.AI_TABLE_OUT) {
        await page.screenshot({ path: `${process.env.AI_TABLE_OUT}/ar-approval-${size.width}x${size.height}.png` });
      }
    }
  });

  test('the controls stay on one row whatever the AI is doing', async ({ page }) => {
    const { campaignId } = seed();
    await page.setViewportSize({ width: 320, height: 640 });
    for (const locale of ['en', 'ar'] as const) {
      await page.addInitScript((lang) =>
        localStorage.setItem('cf.lang', JSON.stringify({ version: 1, mode: 'language', locale: lang })), locale);
      for (const state of ['long', 'paused', 'human'] as const) {
        await mockAiTable(page, campaignId, state);
        await page.goto(`/c/${campaignId}/table`);
        const bar = page.locator('.cf-ai-table__bar');
        await expect(bar).toBeVisible();
        // The page answers its stream's reconnect by reading the session again: while the AI has
        // the turn, the status then changes from idle to the longer narrating.
        if (state === 'long') await expect(page.locator('.cf-ai-table__log')).toHaveAttribute('aria-busy', 'true');
        const rows = await bar.locator('> :visible:not(.cf-ai-table__fight)').evaluateAll((els) =>
          els.map((el) => { const r = el.getBoundingClientRect(); return Math.round(r.top + r.height / 2); }));
        expect(Math.max(...rows) - Math.min(...rows), `${locale} ${state}`).toBeLessThanOrEqual(2);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth))
          .toBeLessThanOrEqual(0);
        await page.unrouteAll({ behavior: 'ignoreErrors' });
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
    // Going back down, and up again at once: the reader wins while the page is still following.
    for (const up of ['wheel', 'key'] as const) {
      await page.getByTestId('transcript-jump-latest').click();
      if (up === 'wheel') {
        await story(page).hover();
        await page.mouse.wheel(0, -400);
      } else {
        await story(page).focus();
        await page.keyboard.press('Home');
      }
      await expect(page.getByTestId('transcript-jump-latest'), up).toBeVisible();
      await expect.poll(distance, up).toBeGreaterThan(100);
    }
    await story(page).evaluate((el) => { el.scrollTop = 0; });
    await raiseKeyboard(page, 336);
    await expect.poll(storyPx).toBeLessThan(full);
    await expect.poll(() => story(page).evaluate((el) => el.scrollTop)).toBeLessThanOrEqual(2);
  });
});

test.describe('AI table under a finger', () => {
  test.use({ storageState: stateFor('dm'), hasTouch: true, isMobile: true, viewport: { width: 375, height: 812 } });

  const distance = (page: Page) =>
    story(page).evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);

  test('dragging the story down to read back stops following it', async ({ page }) => {
    const { campaignId } = seed();
    await mockAiTable(page, campaignId, 'long');
    await openTable(page, campaignId);
    await expect.poll(() => distance(page)).toBeLessThanOrEqual(2);
    const { x, y } = (await story(page).boundingBox())!;
    const cdp = await page.context().newCDPSession(page);
    const at = (dy: number) => [{ x: x + 40, y: y + 40 + dy }];
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(0) });
    for (let dy = 25; dy <= 250; dy += 25) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(dy) });
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect(page.getByTestId('transcript-jump-latest')).toBeVisible();
    await expect.poll(() => distance(page)).toBeGreaterThan(100);
  });

  test('a finger lifted before the browser reports the scroll still wins', async ({ page }) => {
    const { campaignId } = seed();
    await mockAiTable(page, campaignId, 'long');
    await openTable(page, campaignId);
    await expect.poll(() => distance(page)).toBeLessThanOrEqual(2);
    // What a slow phone does with a quick swipe: the new position is there, its event is not yet.
    await story(page).evaluate((el) => {
      el.dispatchEvent(new TouchEvent('touchstart', { bubbles: true }));
      el.scrollTop -= 250;
      el.dispatchEvent(new TouchEvent('touchend', { bubbles: true }));
    });
    await expect(page.getByTestId('transcript-jump-latest')).toBeVisible();
    await expect.poll(() => distance(page)).toBeGreaterThan(100);
    await page.getByTestId('transcript-jump-latest').tap();
    await expect.poll(() => distance(page)).toBeLessThanOrEqual(2);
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
