/**
 * The AI table page keeps the story readable, and can be found.
 *
 * The story used to get whatever height the page's own controls left: 32px for a DM on a
 * 1440x900 window. These measure it in a real browser, for both seats, in the states a table
 * meets, and check that the actions people need stay on screen and nothing folded away is lost.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { liveStory, mockAiTable, raiseKeyboard, type AiTableState } from '../lib/aiTable';
import { openCockpitTab } from '../lib/encounterCockpit';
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
/** How far the story stands from its end. */
const distance = (page: Page) =>
  story(page).evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
const composer = (page: Page) => page.getByTestId('ai-table-composer');
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).first();

async function openTable(page: Page, campaignId: number, state?: AiTableState) {
  await page.goto(`/c/${campaignId}/table`);
  await expect(story(page)).toBeVisible();
  if (state !== 'empty') {
    // The box is there before its lines are. Until then there is nothing to scroll.
    await expect(story(page).getByText('Story line 60:')).toBeVisible();
    await expect.poll(() => distance(page)).toBeLessThanOrEqual(2);
  }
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
            await openTable(page, campaignId, state);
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

test.describe('all changes of one AI turn (#2366)', () => {
  test.use({ storageState: stateFor('dm') });

  test('are on screen with their two buttons; the message box is at most a scroll away', async ({ page }) => {
    test.slow();
    const { campaignId } = seed();
    await mockAiTable(page, campaignId, ['long', 'whole-turn']);
    // A phone on its side as well.
    for (const { width, height, keyboard } of [...SIZES, { width: 740, height: 360, keyboard: 0 }]) {
      if (keyboard) continue;
      const at = `${width}x${height}`;
      await page.setViewportSize({ width, height });
      await openTable(page, campaignId);
      const lines = page.getByTestId('ai-tool-confirmation-row');
      await expect(lines).toHaveCount(4);
      for (const line of await lines.all()) await expectReadable(line, `${at}: a change`);
      // Large enough for a finger; the lines give a little to the story where the window is low.
      const heightOf = async (target: Locator) => (await target.boundingBox())!.height;
      expect(await heightOf(lines.first().getByRole('button').first()), at).toBeGreaterThanOrEqual(height < 700 ? 36 : 44);
      expect(await heightOf(button(page, 'Say why not')), at).toBeGreaterThanOrEqual(44);
      for (const name of ['Approve all', 'Reject all', 'Say why not']) await expectPressable(button(page, name), `${at}: ${name}`);
      const { seen, windowPx } = await seenHeight(story(page));
      // On its side the phone has room for the decision only.
      expect(seen / windowPx, `${at}: share of the window the story shows`).toBeGreaterThanOrEqual(height < 500 ? 0 : 1 / 4);
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      await expectPressable(composer(page).getByRole('textbox', { name: 'Your action' }), `${at}: message box`);
      await expectPressable(button(page, 'Send'), `${at}: Send`);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), at)
        .toBeLessThanOrEqual(0);
    }
    assertAxeClean(await createAxeBuilder(page).include('.cf-ai-table').analyze());
  });
});

for (const role of ['dm', 'player'] as const) {
  test.describe(`the whole table is paused, ${role}`, () => {
    test.use({ storageState: stateFor(role) });

    test('the story keeps its share below the pause banner', async ({ page }) => {
      test.slow();
      const { campaignId } = seed();
      const waiting = role === 'dm' ? [[], ['approval'], ['approval', 'vote']] : [[]];
      for (const items of waiting as Waiting[][]) {
        await mockAiTable(page, campaignId, ['paused', ...items], { held: true });
        for (const { width, height, keyboard } of SIZES) {
          if (keyboard) continue;
          const at = `${role} held ${items.join('+')} ${width}x${height}`;
          await page.setViewportSize({ width, height });
          await page.goto(`/c/${campaignId}/table`);
          await expect(page.getByTestId('safety-banner')).toBeVisible();
          if (items.length > 0) await expectOpen(page, items[0], at);
          const box = composer(page).getByRole('textbox', { name: 'Your action' });
          const share = async () => {
            const { seen, windowPx } = await seenHeight(story(page));
            return seen / windowPx;
          };
          // The smallest phone cannot hold the banner, a decision, the story and the (locked)
          // message box at once: the decision comes first there and the page scrolls to the rest.
          const tight = items.length > 0 && width === 320;
          await expect.poll(share, { message: `${at}: share of the window the story shows` })
            .toBeGreaterThanOrEqual(tight ? 1 / 3 : STORY_SHARE);
          if (process.env.AI_TABLE_OUT) {
            console.log('M', at, JSON.stringify({ share: await share(), box: await seenHeight(box) }));
            await page.screenshot({ path: `${process.env.AI_TABLE_OUT}/${at.replaceAll(' ', '-')}.png` });
          }
          if (tight) await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
          await expectPressable(box, `${at}: message box`);
        }
        await page.unrouteAll({ behavior: 'ignoreErrors' });
      }
    });
  });
}

for (const role of ['dm', 'player'] as const) {
  test.describe(`a turn that uses tools, ${role}`, () => {
    test.use({ storageState: stateFor(role) });

    test('the text after a tool line still scrolls into view', async ({ page }) => {
      test.slow();
      const { campaignId } = seed();
      await mockAiTable(page, campaignId, 'long');
      const live = await liveStory(page, campaignId);
      const toEnd = () => story(page).evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
      for (const size of [{ width: 375, height: 812 }, { width: 1280, height: 720 }]) {
        await page.setViewportSize(size);
        await openTable(page, campaignId);
        await live.start(30, { tools: true });
        for (const stone of [15, 45, 95]) {
          await expect(story(page)).toContainText(`past stone ${stone}.`);
          await expect.poll(toEnd, `${size.width}: following at stone ${stone}`).toBeLessThanOrEqual(2);
        }
        await live.stop();
        await expect.poll(toEnd, `${size.width}: after the turn`).toBeLessThanOrEqual(2);
        await expect(page.getByTestId('transcript-jump-latest')).toHaveCount(0);
      }
    });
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
          await expectPressable(box, `${at}: message box`);
          await expectPressable(button(page, 'Send'), `${at}: Send`);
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
    // The banner every page shows is the one place that says it on screen.
    await expectReadable(page.getByTestId('safety-banner').locator('p'), 'why the AI cannot resume');
    await expect(page.getByTestId('ai-table-alerts').getByRole('alert')).toHaveCount(0);

    // Coming back to the window asks again, as the live event does.
    mock.held = false;
    await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
    await expect(resume).toBeEnabled();
    await expect(page.getByText(reason)).toHaveCount(0);
  });

  for (const [state, start, confirm, path] of [
    ['human', 'Hand back to the AI', 'Hand back the seat', '/ai-dm/handback'],
    ['takeover', 'Grant human takeover', 'Grant the seat', '/ai-dm/grant-takeover'],
  ] as const) {
    test(`${start}: the step that completes it is whole on every size`, async ({ page }) => {
      test.slow();
      const { campaignId } = seed();
      // Approvals open beside a human in the seat; a takeover request then waits behind them.
      for (const states of [[state], [state, 'approval']] as AiTableState[][]) {
        const mock = await mockAiTable(page, campaignId, states);
        for (const [width, height] of [[1280, 720], [1024, 768], [375, 812], [320, 640]] as const) {
          const at = `${width}x${height} ${states.join('+')}`;
          await page.setViewportSize({ width, height });
          await openTable(page, campaignId);
          const folded = page.getByTestId('ai-table-also-waiting').getByRole('button', { name: 'Takeover request' });
          if (state === 'takeover' && states.length > 1 && width < 1024) await folded.click();

          await button(page, start).click();
          await expectPressable(button(page, 'Cancel'), `${at}: Cancel`);
          const done = button(page, confirm);
          await expectPressable(done, `${at}: ${confirm}`);
          const { height: px, seen } = await seenHeight(done);
          expect(seen, `${at}: ${confirm} is whole`).toBeGreaterThanOrEqual(px - 1);
          if (process.env.AI_TABLE_OUT) {
            await page.screenshot({ path: `${process.env.AI_TABLE_OUT}/${states.join('+')}-note-${width}x${height}.png` });
          }
          await page.keyboard.press('Escape');
          await expect(done).toBeHidden();
          await expect(button(page, start)).toBeFocused();

          await button(page, start).click();
          await page.getByRole('dialog').getByRole('textbox').fill('The ferry sank.');
          await done.click();
          await expect(done).toBeHidden();
          await expect.poll(() => mock.posts, at).toEqual([{ path, body: { note: 'The ferry sank.' } }]);
          mock.posts.length = 0;
        }
        await page.unrouteAll({ behavior: 'ignoreErrors' });
      }
    });
  }

  test('a correction to what the AI claimed is typed and saved in a dialog', async ({ page }) => {
    const { campaignId } = seed();
    const claim = {
      id: 7, turn: 12, kind: 'rule', claimText: 'Fire heals trolls.', citations: [], status: 'unsupported',
      reason: 'no_retrieval', provider: 'test', model: 'test', createdAt: '2026-12-20T10:00:00.000Z',
      correction: null, correctedBy: null, correctedAt: null,
    };
    const others = (ids: number[]) => ids.map((id) => ({ ...claim, id, claimText: `Claim ${id}.` }));
    const mock = await mockAiTable(page, campaignId, 'stopped', { claims: [...others([11, 10, 9, 8]), claim, ...others([6])] });
    const live = await liveStory(page, campaignId);
    await page.setViewportSize({ width: 320, height: 640 });
    await openTable(page, campaignId);
    const claims = page.getByRole('region', { name: 'AI claims to check' });
    await claims.getByRole('button').first().click();
    await expect(claims.getByRole('listitem')).toHaveCount(5);
    await claims.getByRole('button', { name: 'Correct this' }).last().click();
    const dialog = page.getByRole('dialog', { name: 'Correct this' });
    // Nothing to save without the text, so that is where typing starts.
    await expect(dialog.getByRole('textbox')).toBeFocused();
    const save = dialog.getByRole('button', { name: 'Save correction' });
    await expect(save).toBeDisabled();
    await page.keyboard.type('Fire stops trolls healing.');
    // The AI's next turn pushes this claim off the short list. The half-done correction stays.
    mock.claims = [...others([12]), ...mock.claims];
    await live.say({ type: 'grounding' });
    await expect(page.getByText('Claim 12.')).toBeVisible();
    await expectPressable(save, 'Save correction');
    await save.click();
    await expect(dialog).toBeHidden();
    expect(mock.posts).toEqual([
      { path: '/ai-dm/grounding/correct', body: { claimId: 7, correction: 'Fire stops trolls healing.' } },
    ]);
  });

  test('a hand back the server refuses says so in the dialog, and can be tried again', async ({ page }) => {
    const { campaignId } = seed();
    const mock = await mockAiTable(page, campaignId, 'human');
    await page.setViewportSize({ width: 320, height: 640 });
    await openTable(page, campaignId);
    let refuse = true;
    await page.route('**/ai-dm/handback', (route) => refuse
      ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"statusCode":500,"message":"No."}' })
      : route.fallback());
    await button(page, 'Hand back to the AI').click();
    const dialog = page.getByRole('dialog', { name: 'Hand back to the AI' });
    // The note is optional, so Enter completes it and no phone keyboard opens by itself.
    await expect(dialog.getByRole('button', { name: 'Hand back the seat' })).toBeFocused();
    assertAxeClean(await createAxeBuilder(page).include('[data-testid="ai-note-modal"]').analyze());
    await page.keyboard.press('Enter');
    await expectReadable(dialog.getByRole('alert'), 'the refusal');
    refuse = false;
    await expect(dialog.getByRole('button', { name: 'Hand back the seat' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(dialog).toBeHidden();
    expect(mock.posts.map((p) => p.path)).toEqual(['/ai-dm/handback']);
  });

  test('on the fight page the state of the AI is not cut short, and the buttons keep one row', async ({ page }) => {
    const { campaignId, encounterId } = seed();
    await mockAiTable(page, campaignId, 'paused');
    for (const width of [1280, 375]) {
      await page.setViewportSize({ width, height: 812 });
      await page.goto(`/c/${campaignId}/encounters/${encounterId}`);
      await openCockpitTab(page, 'driver');
      const bar = page.getByRole('group', { name: 'Table controls' });
      const state = bar.getByText('Paused', { exact: true });
      await expect(state).toBeVisible();
      expect(await state.evaluate((el) => el.scrollWidth - el.clientWidth), `${width}px`).toBeLessThanOrEqual(0);
      const seen = await bar.evaluate((el) => {
        const top = (part: Element) => Math.round(part.getBoundingClientRect().top);
        return {
          scene: el.querySelector('.cf-ai-table__scene')!.getBoundingClientRect().width,
          rows: new Set(Array.from(el.querySelectorAll('button'), top)).size,
        };
      });
      expect(seen.scene, `${width}px: the scene`).toBeGreaterThan(100);
      expect(seen.rows, `${width}px: rows of buttons`).toBe(1);
    }
  });

  test('on the fight page asking to take over opens the folded panel where a DM grants it', async ({ page }) => {
    const { campaignId, encounterId } = seed();
    const mock = await mockAiTable(page, campaignId, 'long');
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`/c/${campaignId}/encounters/${encounterId}`);
    await openCockpitTab(page, 'driver');
    await expect(page.getByTestId('encounter-ai-driver-toggle')).toHaveAttribute('aria-expanded', 'false');
    mock.states = ['long', 'takeover'];
    await button(page, 'Ask to take over').click();
    await expectOpen(page, 'takeover', 'the fight page');
  });

  test('on the fight page an answer about the rules is on screen, also when the panel was folded', async ({ page }) => {
    const { campaignId, encounterId } = seed();
    await mockAiTable(page, campaignId, 'long');
    await liveStory(page, campaignId);
    await page.route('**/ai-dm/rules-lookup', (route) => route.fulfill({ json: { query: 'prone', result: 'You can only crawl.' } }));
    for (const size of [{ width: 1280, height: 800 }, { width: 375, height: 812 }]) {
      await page.setViewportSize(size);
      await page.goto(`/c/${campaignId}/encounters/${encounterId}`);
      await openCockpitTab(page, 'driver');
      await button(page, 'More table controls').click();
      await button(page, 'Rules lookup').click();
      await page.getByTestId('ai-table-tools').getByPlaceholder(/./).last().fill('prone');
      await button(page, 'Look it up').click();
      await expect(page.getByTestId('ai-table-tools')).toHaveCount(0);
      await expect(page.getByRole('log', { name: 'AI DM transcript' }).getByText('You can only crawl.')).toBeInViewport({ ratio: 1 });
    }
  });

  test('on a phone the closed box says in full what to do when the character did not load', async ({ browser }) => {
    test.slow();
    const context = await browser.newContext({ storageState: stateFor('player'), serviceWorkers: 'block' });
    const page = await context.newPage();
    try {
      const { campaignId, encounterId } = seed();
      await mockAiTable(page, campaignId, 'long');
      // An event stream that stays open: each new connection reads the characters again.
      await liveStory(page, campaignId);
      await page.route('**/api/v1/me', async (route) => {
        const response = await route.fetch();
        const me = await response.json();
        for (const membership of me.memberships) membership.characterId = 1;
        await route.fulfill({ response, json: me });
      });
      await page.route(`**/api/v1/campaigns/${campaignId}/characters`, (route) => route.fulfill({ status: 500, json: {} }));
      for (const width of [375, 320]) {
        await page.setViewportSize({ width, height: 812 });
        for (const place of ['table', `encounters/${encounterId}`]) {
          await page.goto(`/c/${campaignId}/${place}`);
          if (place !== 'table') {
            await openCockpitTab(page, 'driver');
            await page.getByTestId('encounter-ai-driver-toggle').click();
          }
          const box = composer(page).getByRole('textbox');
          await expect(box).toHaveAttribute('placeholder', 'Reload the page to get your character.', { timeout: 15_000 });
          const cut = await box.evaluate((el: HTMLTextAreaElement) => {
            const copy = el.cloneNode() as HTMLTextAreaElement;
            copy.value = el.placeholder;
            copy.style.width = `${el.offsetWidth}px`;
            el.after(copy);
            const missing = copy.scrollHeight - el.clientHeight;
            copy.remove();
            return missing;
          });
          expect(cut, `${width}px, ${place}`).toBeLessThanOrEqual(0);
        }
      }
    } finally {
      await context.close();
    }
  });

  test('on the fight page a dialog goes with what it was about, and never comes back unasked', async ({ page }) => {
    test.slow();
    const { campaignId, encounterId } = seed();
    const claim = {
      id: 7, turn: 12, kind: 'rule', claimText: 'Fire heals trolls.', citations: [], status: 'unsupported',
      reason: 'no_retrieval', provider: 'test', model: 'test', createdAt: '2026-12-20T10:00:00.000Z',
      correction: null, correctedBy: null, correctedAt: null,
    };
    const mock = await mockAiTable(page, campaignId, 'long');
    const live = await liveStory(page, campaignId);
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto(`/c/${campaignId}/encounters/${encounterId}`);
    await openCockpitTab(page, 'driver');
    await page.getByTestId('encounter-ai-driver-toggle').click();
    const box = page.getByRole('textbox', { name: 'Your action' });
    await expect(box).toBeVisible();

    const become = async (state: AiTableState, claims: unknown[]) => {
      mock.states = [state];
      mock.claims = claims;
      await live.say({ type: 'state', state: 'running' });
      await live.say({ type: 'grounding' });
    };
    for (const [name, state, claims] of [
      ['Grant human takeover', 'takeover', []],
      ['Hand back to the AI', 'human', []],
      ['Correct this', 'long', [claim]],
    ] as const) {
      await become(state, [...claims]);
      await button(page, name).click();
      await expect(page.getByRole('dialog', { name }), name).toBeVisible();
      // Someone else settles it, and later it is asked again.
      await become('long', []);
      await expect(page.getByRole('dialog'), `${name}: settled elsewhere`).toHaveCount(0);
      await box.fill('I am typing');
      await become(state, [...claims]);
      await expect(button(page, name), `${name}: asked again`).toBeVisible();
      await page.waitForTimeout(300);
      await expect(page.getByRole('dialog'), `${name}: stays closed`).toHaveCount(0);
      await page.keyboard.type(' on');
      // Asking for it still works.
      await button(page, name).click();
      await expect(page.getByRole('dialog', { name })).toBeVisible();
      await page.keyboard.press('Escape');
      await become('long', []);
      await expect(button(page, name)).toHaveCount(0);
    }
    expect(mock.posts).toEqual([]);
  });

  test('one press of the Up arrow keeps its place while text streams in', async ({ page }) => {
    test.slow();
    const { campaignId } = seed();
    await mockAiTable(page, campaignId, 'long');
    const live = await liveStory(page, campaignId);
    await page.setViewportSize({ width: 1280, height: 720 });
    await openTable(page, campaignId);
    const at = () => story(page).evaluate((el) => ({
      top: el.scrollTop,
      end: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight),
    }));
    await live.start(60);
    await story(page).focus();
    for (let press = 1; press <= 12; press += 1) {
      await expect.poll(async () => (await at()).end, `press ${press}: at the end`).toBeLessThanOrEqual(2);
      await page.keyboard.press('ArrowUp');
      // Long enough for the smooth scroll to end and more text to come in.
      await page.waitForTimeout(500);
      const { top, end } = await at();
      expect(end, `press ${press}`).toBeGreaterThan(20);
      await page.waitForTimeout(200);
      expect((await at()).top, `press ${press}: stays put`).toBe(top);
      // Coming back down to the end follows again.
      await page.keyboard.press('End');
      await expect(page.getByTestId('transcript-jump-latest')).toHaveCount(0);
    }
    await live.stop();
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
        await mockAiTable(page, campaignId, state === 'long' ? ['long', 'turn'] : state);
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
    // The keyboard closes and new text comes in before the page looks at the story again.
    await story(page).evaluate((el) => { el.style.marginBottom = '200px'; });
    await expect.poll(storyPx).toBeLessThan(full - 150);
    await expect.poll(distance).toBeLessThanOrEqual(2);
    const moved = await story(page).evaluate((el) => {
      const before = el.scrollTop;
      el.style.marginBottom = '';
      const moved = before - el.scrollTop;
      const line = document.createElement('p');
      line.style.height = '300px';
      el.firstElementChild!.append(line);
      return moved;
    });
    expect(moved, 'the browser moved the story to its new end').toBeGreaterThan(150);
    await expect.poll(distance).toBeLessThanOrEqual(2);
    await expect(page.getByTestId('transcript-jump-latest')).toHaveCount(0);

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

for (const role of ['dm', 'player'] as const) {
  test.describe(`only the height of the window changes, ${role}`, () => {
    test.use({ storageState: stateFor(role) });

    test('a reader at the end stays there, and one who reads further up keeps the place (#2461)', async ({ page }) => {
      test.slow();
      const { campaignId } = seed();
      // Below 700 px the page closes up. For a moment the story is then taller and the browser moves it
      // to its new end; its report of that may come only after the page has sized the story again.
      await page.addInitScript(() => {
        const passedOn = new WeakSet<Event>();
        window.addEventListener('scroll', (event) => {
          const { target } = event;
          if (passedOn.has(event) || !(target instanceof Element) || !target.matches('.cf-ai-table__log')) return;
          event.stopImmediatePropagation();
          requestAnimationFrame(() => requestAnimationFrame(() => {
            const late = new Event('scroll');
            passedOn.add(late);
            target.dispatchEvent(late);
          }));
        }, { capture: true });
      });
      await mockAiTable(page, campaignId, 'long');
      await page.setViewportSize({ width: 1280, height: 780 });
      await openTable(page, campaignId);
      const jump = page.getByTestId('transcript-jump-latest');
      const resize = async (height: number) => {
        const before = (await story(page).boundingBox())!.height;
        await page.setViewportSize({ width: 1280, height });
        await expect.poll(async () => (await story(page).boundingBox())!.height).not.toBe(before);
        await page.waitForTimeout(150);
      };
      const heights = [680, 780, 590, 710, 690, 900, 500, 780];
      for (const height of [...heights, ...heights]) {
        await resize(height);
        expect(await distance(page), `at the end, ${height} px high`).toBeLessThanOrEqual(2);
        await expect(jump, `at the end, ${height} px high`).toHaveCount(0);
      }
      await story(page).evaluate((el) => { el.scrollTop -= 400; });
      await expect(jump).toBeVisible();
      /** How far one line stands below the top of the story: the padding differs between windows. */
      const line = async () =>
        (await story(page).getByText('Story line 55:').boundingBox())!.y - (await story(page).boundingBox())!.y;
      const read = await line();
      for (const height of heights) {
        await resize(height);
        expect(Math.abs(await line() - read), `reading back, ${height} px high`).toBeLessThanOrEqual(2);
        await expect(jump, `reading back, ${height} px high`).toBeVisible();
      }
    });

    test('a reader at the start of a short story stays there, also when all of it fits for a moment (#2461)', async ({ page }) => {
      test.slow();
      const { campaignId } = seed();
      let fitted = 0;
      for (const [from, to] of [
        [{ width: 1280, height: 780 }, { width: 1280, height: 590 }],
        [{ width: 375, height: 812 }, { width: 812, height: 375 }],
      ]) {
        for (const lines of [5, 6, 7, 8, 9]) {
          const at = `${lines} lines, ${from.width}x${from.height} to ${to.width}x${to.height}`;
          await mockAiTable(page, campaignId, 'long', { lines });
          await page.setViewportSize(from);
          await page.goto(`/c/${campaignId}/table`);
          await expect(story(page).getByText(`Story line ${lines}:`)).toBeVisible();
          await expect.poll(() => distance(page)).toBeLessThanOrEqual(2);
          const jump = page.getByTestId('transcript-jump-latest');
          const scrolls = await story(page).evaluate((el) => {
            window.addEventListener('resize', () => {
              el.toggleAttribute('data-fitted', el.scrollHeight <= el.clientHeight + 1);
            }, { once: true });
            el.scrollTop = 0;
            return el.scrollHeight > el.clientHeight + 60;
          });
          if (scrolls) {
            await expect(jump, at).toBeVisible();
            await page.setViewportSize(to);
            await page.waitForTimeout(300);
            if (await story(page).getAttribute('data-fitted') !== null) fitted += 1;
            expect(await story(page).evaluate((el) => el.scrollTop), at).toBeLessThanOrEqual(4);
            await expect(jump, at).toBeVisible();
          }
          await page.unrouteAll({ behavior: 'ignoreErrors' });
        }
      }
      expect(fitted, 'stories that fitted for a moment').toBeGreaterThan(0);
    });
  });
}

test('a screen with a fractional scale goes on following after a message is sent', async ({ playwright, baseURL }) => {
  test.slow();
  const { campaignId } = seed();
  // The scale of a common phone, for real: Playwright's own `deviceScaleFactor` keeps every scroll
  // position a whole pixel, and the end of the story is not one here.
  const browser = await playwright.chromium.launch({
    args: ['--force-device-scale-factor=2.625', '--window-size=412,780'],
  });
  try {
    const context = await browser.newContext({
      baseURL, storageState: stateFor('dm'), serviceWorkers: 'block', viewport: null, deviceScaleFactor: undefined,
    });
    const page = await context.newPage();
    await mockAiTable(page, campaignId, 'long');
    const live = await liveStory(page, campaignId);
    await openTable(page, campaignId);
    expect(await page.evaluate(() => window.devicePixelRatio)).toBeCloseTo(2.625, 3);
    const storyPx = async () => (await story(page).boundingBox())!.height;
    const distance = () => story(page).evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
    const box = composer(page).getByRole('textbox', { name: 'Your action' });
    // Where the end falls between two pixels differs from one height to the next.
    for (let i = 0; i < 12; i += 1) {
      const full = await storyPx();
      await box.focus();
      await raiseKeyboard(page, 300 + i / 2.625);
      await expect.poll(storyPx).toBeLessThan(full);
      await box.fill(`I light torch ${i}.`);
      await button(page, 'Send').click();
      await expect(story(page)).toContainText(`I light torch ${i}.`);
      await raiseKeyboard(page, 0);
      await expect.poll(storyPx).toBeGreaterThan(full - 2);
      const before = await story(page).evaluate((el) => el.scrollHeight);
      await live.start(30);
      await expect.poll(() => story(page).evaluate((el) => el.scrollHeight)).toBeGreaterThan(before + 100);
      await expect(page.getByTestId('transcript-jump-latest'), `message ${i}`).toHaveCount(0);
      expect(await distance(), `message ${i}`).toBeLessThan(60);
      await live.stop();
    }
  } finally {
    await browser.close();
  }
});

test.describe('AI table under a finger', () => {
  test.use({ storageState: stateFor('dm'), hasTouch: true, isMobile: true, viewport: { width: 375, height: 812 } });

  /** A point on the last paragraph, well above the end so that a drag down has room. */
  const onLastLine = (page: Page) =>
    story(page).evaluate((el) => {
      const box = el.getBoundingClientRect();
      const text = Array.from(el.querySelectorAll('p')).at(-1)!;
      return { x: box.left + 60, y: Math.max(text.getBoundingClientRect().top, box.top) + 12 };
    });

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

  test('a step of the swipe that lands after Jump to latest does not undo it', async ({ page }) => {
    const { campaignId } = seed();
    await mockAiTable(page, campaignId, 'long');
    const live = await liveStory(page, campaignId);
    await openTable(page, campaignId);
    await expect.poll(() => distance(page)).toBeLessThanOrEqual(2);
    const jump = page.getByTestId('transcript-jump-latest');
    const swipe = (px: number) => story(page).evaluate((el, by) => {
      el.dispatchEvent(new TouchEvent('touchstart', { bubbles: true }));
      el.scrollTop -= by;
      el.dispatchEvent(new TouchEvent('touchend', { bubbles: true }));
    }, px);
    await swipe(250);
    await jump.tap();
    await expect(jump).toHaveCount(0);
    // However late the steps come, and while the story grows as well.
    await live.start(60);
    for (let step = 1; step <= 5; step += 1) {
      await page.waitForTimeout(100);
      const followed = await story(page).evaluate(async (el) => {
        const frame = () => new Promise((done) => { requestAnimationFrame(done); });
        el.scrollTop -= 40;
        await frame();
        await frame();
        return el.scrollHeight - el.scrollTop - el.clientHeight;
      });
      expect(followed, `late step ${step}`).toBeLessThanOrEqual(30);
      await expect(jump, `late step ${step}`).toHaveCount(0);
    }
    // A new touch is the reader again, at once and to stay.
    await swipe(250);
    await expect(jump).toBeVisible();
    await expect.poll(() => distance(page)).toBeGreaterThan(200);
    await live.stop();
    await expect(jump).toBeVisible();
  });

  test('touching the text the AI is writing keeps following it', async ({ page }) => {
    const { campaignId } = seed();
    await mockAiTable(page, campaignId, 'long');
    const live = await liveStory(page, campaignId);
    await openTable(page, campaignId);
    await live.start(60);
    await expect(story(page)).toContainText('past stone 20.');
    const cdp = await page.context().newCDPSession(page);
    for (let i = 1; i <= 3; i += 1) {
      // Each new piece replaces the paragraph under the finger, so its touch ends out of our sight.
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [await onLastLine(page)] });
      await page.waitForTimeout(150);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      const before = await story(page).evaluate((el) => el.scrollHeight);
      await expect.poll(() => story(page).evaluate((el) => el.scrollHeight)).toBeGreaterThan(before + 60);
      await expect.poll(() => distance(page), `tap ${i}`).toBeLessThanOrEqual(2);
    }
    await expect(page.getByTestId('transcript-jump-latest')).toHaveCount(0);
    await live.stop();
  });

  test('a slow drag wins over text that arrives fast', async ({ page }) => {
    test.slow();
    const { campaignId } = seed();
    await mockAiTable(page, campaignId, 'long');
    const live = await liveStory(page, campaignId);
    await openTable(page, campaignId);
    await live.start(20);
    await expect(story(page)).toContainText('past stone 20.');
    const cdp = await page.context().newCDPSession(page);
    const jump = page.getByTestId('transcript-jump-latest');
    for (let i = 1; i <= 3; i += 1) {
      const { x, y } = await onLastLine(page);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      // One pixel at a time, so that no step between two pieces of text is large.
      for (let dy = 1; dy <= 90; dy += 1) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y + dy }] });
        await page.waitForTimeout(20);
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await expect(jump, `drag ${i}`).toBeVisible();
      await expect.poll(() => distance(page), `drag ${i}`).toBeGreaterThan(60);
      await jump.tap();
      await expect(jump).toHaveCount(0);
      await expect.poll(() => distance(page), `jump ${i}`).toBeLessThanOrEqual(2);
    }
    await live.stop();
  });

  test('turning the phone keeps the place, reading back or at the end', async ({ page }) => {
    test.slow();
    const { campaignId } = seed();
    await mockAiTable(page, campaignId, 'long');
    await openTable(page, campaignId);
    const jump = page.getByTestId('transcript-jump-latest');
    /** The line at the top of the window. */
    const topLine = () => story(page).evaluate((el) => {
      const top = el.getBoundingClientRect().top;
      return Array.from(el.querySelectorAll('*'))
        .filter((node) => node.childElementCount === 0 && node.textContent?.startsWith('Story line'))
        .find((node) => node.getBoundingClientRect().bottom > top + 1)?.textContent;
    });
    const turn = async (width: number, height: number) => {
      const before = await story(page).evaluate((el) => el.clientWidth);
      await page.setViewportSize({ width, height });
      await expect.poll(() => story(page).evaluate((el) => el.clientWidth)).not.toBe(before);
      await page.waitForTimeout(300);
    };
    for (const back of [300, 900, 3500]) {
      await story(page).evaluate((el, px) => { el.scrollTop = el.scrollHeight - el.clientHeight - px; }, back);
      await expect(jump).toBeVisible();
      const reading = await topLine();
      await turn(812, 375);
      await expect(jump, `${back} px back, turned`).toBeVisible();
      expect(await topLine(), `${back} px back, turned`).toBe(reading);
      await turn(375, 812);
      await expect(jump, `${back} px back, and back again`).toBeVisible();
      expect(await topLine(), `${back} px back, and back again`).toBe(reading);
    }
    await jump.tap();
    await turn(812, 375);
    await expect.poll(() => distance(page), 'at the end, turned').toBeLessThanOrEqual(2);
    await turn(375, 812);
    await expect.poll(() => distance(page), 'at the end, and back again').toBeLessThanOrEqual(2);
    await expect(jump).toHaveCount(0);
  });

  test('turning the phone keeps the place in the text the AI is still writing', async ({ page }) => {
    test.slow();
    const { campaignId } = seed();
    await mockAiTable(page, campaignId, 'long');
    const live = await liveStory(page, campaignId);
    await openTable(page, campaignId);
    await live.start(30);
    await expect(story(page)).toContainText('past stone 100.');
    await story(page).evaluate((el) => { el.scrollTop -= 350; });
    await expect(page.getByTestId('transcript-jump-latest')).toBeVisible();
    /** How far below the top of the window `stone` is written; without one, the first that is. */
    const written = (stone?: number) => story(page).evaluate((el, n) => {
      const top = el.getBoundingClientRect().top;
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        for (const match of node.textContent!.matchAll(/past stone (\d+)\./g)) {
          const range = document.createRange();
          range.setStart(node, match.index);
          range.setEnd(node, match.index + match[0].length);
          const below = range.getBoundingClientRect().top - top;
          if (n === undefined ? below >= 0 : Number(match[1]) === n) return { stone: Number(match[1]), below };
        }
      }
      throw new Error('no such line');
    }, stone);
    const { stone, below } = await written();
    // The reader stays where they are while the entry grows to several times its size.
    await expect(story(page)).toContainText('past stone 400.');
    expect((await written(stone)).below, 'before turning').toBeCloseTo(below, 0);
    for (const [width, height] of [[812, 375], [375, 812]] as const) {
      const before = await story(page).evaluate((el) => el.clientWidth);
      await page.setViewportSize({ width, height });
      await expect.poll(() => story(page).evaluate((el) => el.clientWidth)).not.toBe(before);
      await page.waitForTimeout(300);
      // A line is about 24 pixels, and where it breaks changes with the width.
      expect(Math.abs((await written(stone)).below - below), `turned to ${width}`).toBeLessThan(75);
      await expect(page.getByTestId('transcript-jump-latest')).toBeVisible();
    }
    await live.stop();
  });

  for (const end of ['lifted', 'cancelled', 'lost'] as const) {
    test(`nothing moves under a resting finger, and following resumes once it is ${end}`, async ({ page }) => {
      const { campaignId } = seed();
      await mockAiTable(page, campaignId, 'long');
      const live = await liveStory(page, campaignId);
      await openTable(page, campaignId);
      await live.start(30);
      await expect(story(page)).toContainText('past stone 20.');
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [await onLastLine(page)] });
      const top = await story(page).evaluate((el) => el.scrollTop);
      await expect.poll(() => distance(page)).toBeGreaterThan(100);
      expect(await story(page).evaluate((el) => el.scrollTop)).toBe(top);
      // Nor when the story gets narrower under it.
      const behind = await distance(page);
      await story(page).evaluate((el) => { el.style.marginRight = '40px'; });
      await expect.poll(() => distance(page)).toBeGreaterThan(behind + 50);
      expect(await story(page).evaluate((el) => el.scrollTop)).toBe(top);
      // They have not moved up, so there is nothing to jump from.
      await expect(page.getByTestId('transcript-jump-latest')).toHaveCount(0);
      if (end === 'lost') await page.evaluate(() => window.dispatchEvent(new Event('blur')));
      else await cdp.send('Input.dispatchTouchEvent', { type: end === 'lifted' ? 'touchEnd' : 'touchCancel', touchPoints: [] });
      await expect.poll(() => distance(page)).toBeLessThanOrEqual(2);
      await live.stop();
    });
  }

  test('Jump to latest works when the browser uses up the tap to stop a rolling swipe', async ({ page }) => {
    const { campaignId } = seed();
    await mockAiTable(page, campaignId, 'long');
    await openTable(page, campaignId);
    const jump = page.getByTestId('transcript-jump-latest');
    await story(page).evaluate((el) => { el.scrollTop = 0; });
    await expect(jump).toBeVisible();
    // Chromium on Linux then sends the touch but no click. Other systems send both, so leave it out here.
    await page.evaluate(() => window.addEventListener('click', (event) => event.stopImmediatePropagation(), { capture: true }));
    const box = (await jump.boundingBox())!;
    const on = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    const cdp = await page.context().newCDPSession(page);
    const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', at?: { x: number; y: number }) =>
      cdp.send('Input.dispatchTouchEvent', { type, touchPoints: at ? [at] : [] });
    // A finger that slides off the button has changed its mind.
    await touch('touchStart', on);
    await touch('touchMove', { x: on.x, y: on.y - 150 });
    await touch('touchEnd');
    await page.waitForTimeout(500);
    await expect(jump).toBeVisible();
    await touch('touchStart', on);
    await touch('touchEnd');
    // A new swipe right after the tap belongs to the reader.
    const { x, y } = (await story(page).boundingBox())!;
    await touch('touchStart', { x: x + 40, y: y + 40 });
    for (let dy = 25; dy <= 250; dy += 25) await touch('touchMove', { x: x + 40, y: y + 40 + dy });
    await touch('touchEnd');
    await page.waitForTimeout(1000);
    expect(await distance(page)).toBeGreaterThan(100);
    await expect(jump).toBeVisible();
    // Left alone, the tap has done its work.
    await touch('touchStart', on);
    await touch('touchEnd');
    await expect.poll(() => distance(page)).toBeLessThanOrEqual(2);
    await expect(jump).toHaveCount(0);
  });

  test('a scroll that no hand made works again a few seconds after Jump to latest', async ({ page }) => {
    const { campaignId } = seed();
    await mockAiTable(page, campaignId, 'long');
    await openTable(page, campaignId);
    const jump = page.getByTestId('transcript-jump-latest');
    await story(page).focus();
    await page.keyboard.press('Home');
    await expect(jump).toBeVisible();
    await jump.focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => distance(page)).toBeLessThanOrEqual(2);
    await page.waitForTimeout(5500);
    // As a screen reader does when it moves to an older line.
    await story(page).evaluate((el) => { el.scrollTop = 0; });
    await expect(jump).toBeVisible();
    await page.waitForTimeout(300);
    expect(await story(page).evaluate((el) => el.scrollTop)).toBe(0);
  });

  test('a tap on Jump to latest while the story rolls never presses the link that comes under it', async ({ page }) => {
    const { campaignId } = seed();
    await mockAiTable(page, campaignId, 'long');
    const live = await liveStory(page, campaignId);
    await openTable(page, campaignId);
    // The last line is a link in the middle: at the end of the story it stands under the button.
    await live.say({
      type: 'transcript',
      event: {
        eventId: 'live-link', seq: 9000, campaignId, kind: 'tool', actorUserId: null, actorName: null,
        clientRef: null, turnId: 'turn-live', payload: { name: 'create_npc', isError: false, proposed: true },
        at: new Date().toISOString(),
      },
    });
    await expect(story(page).locator('a').last()).toBeVisible();
    const jump = page.getByTestId('transcript-jump-latest');
    const cdp = await page.context().newCDPSession(page);
    const table = page.url();
    for (let i = 1; i <= 4; i += 1) {
      const { x, y } = (await story(page).boundingBox())!;
      const at = (dy: number) => [{ x: x + 40, y: y + 40 + dy }];
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(0) });
      for (let dy = 20; dy <= 200; dy += 20) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(dy) });
        await page.waitForTimeout(16);
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      const box = (await jump.boundingBox())!;
      const on = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      await page.touchscreen.tap(on.x, on.y);
      // An impatient second one, that ends after the button would have gone.
      await page.waitForTimeout(500);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [on] });
      await page.waitForTimeout(300);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await expect(jump, `tap ${i}`).toHaveCount(0);
      await expect.poll(() => distance(page), `tap ${i}`).toBeLessThanOrEqual(2);
      await page.waitForTimeout(400);
      expect(page.url(), `tap ${i}`).toBe(table);
    }
  });

  test('moving the page with a finger that starts on Jump to latest does not press it', async ({ page }) => {
    const { campaignId } = seed();
    await page.setViewportSize({ width: 568, height: 320 });
    await mockAiTable(page, campaignId, 'long');
    await openTable(page, campaignId);
    const jump = page.getByTestId('transcript-jump-latest');
    await story(page).evaluate((el) => { el.scrollTop = 0; });
    await jump.scrollIntoViewIfNeeded();
    // Down, so that the page has somewhere to go wherever it stands: back towards its top.
    await page.evaluate(() => window.scrollBy(0, 30));
    const box = (await jump.boundingBox())!;
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: y - 10 }] });
    for (let dy = 10; dy <= 60; dy += 10) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - 10 + dy }] });
      await page.waitForTimeout(16);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.waitForTimeout(500);
    await expect(jump).toBeVisible();
  });

  test('dragging back in the text the AI is writing keeps the place, and Jump to latest returns', async ({ page }) => {
    const { campaignId } = seed();
    await mockAiTable(page, campaignId, 'long');
    const live = await liveStory(page, campaignId);
    await openTable(page, campaignId);
    await live.start(60);
    await expect(story(page)).toContainText('past stone 20.');
    const cdp = await page.context().newCDPSession(page);
    const jump = page.getByTestId('transcript-jump-latest');
    for (let i = 1; i <= 6; i += 1) {
      const from = await onLastLine(page);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] });
      for (let dy = 20; dy <= 200; dy += 20) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: from.x, y: from.y + dy }] });
        await page.waitForTimeout(16);
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await expect(jump, `drag ${i}`).toBeVisible();
      await expect.poll(() => distance(page), `drag ${i}`).toBeGreaterThan(100);
      // The swipe rolls on for a while, only ever further back, and then stays there. Every
      // other time the button is pressed while it still rolls.
      if (i % 2 === 1) {
        const top = () => story(page).evaluate((el) => el.scrollTop);
        let last = await top();
        await expect.poll(async () => {
          await page.waitForTimeout(300);
          const now = await top();
          expect(now, `drag ${i}: never pulled down`).toBeLessThanOrEqual(last);
          const settled = now === last;
          last = now;
          return settled;
        }).toBe(true);
      }
      await jump.tap();
      await expect(jump).toHaveCount(0);
      await expect.poll(() => distance(page), `jump ${i}`).toBeLessThanOrEqual(2);
      // and it goes on following from there
      await page.waitForTimeout(400);
      await expect.poll(() => distance(page), `after jump ${i}`).toBeLessThanOrEqual(2);
    }
    await live.stop();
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
      await page.getByRole('link', { name: 'Play', exact: true }).click();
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

      // Phones: the fight has the bar's Play slot, so the More sheet lists the table.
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
        await page.goto(`/c/${campaignId}/encounters`);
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
