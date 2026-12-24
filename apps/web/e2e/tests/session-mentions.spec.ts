/**
 * Mentions in session recaps (issue #2218), for what only a real browser shows: undo,
 * caret moves, composition, layout on a small phone, and rendered links. The rules of the
 * picker itself are covered in test/component/MarkdownEditorMention.spec.tsx.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { assertAxeClean, createAxeBuilder } from '../lib/axe';
import { stateFor } from './seed';

test.use({ storageState: stateFor('dm') });

let campaignId: number;
const npcIds: Record<string, number> = {};

async function post(page: Page, path: string, data: object) {
  const res = await page.request.post(`/api/v1${path}`, { data });
  expect(res.ok(), `POST ${path} -> ${res.status()}: ${await res.text()}`).toBe(true);
  return res.json();
}

test.beforeAll(async ({ browser }) => {
  const page = await browser.newPage({ storageState: stateFor('dm') });
  campaignId = (await post(page, '/campaigns', { name: 'Mentions' })).id;
  const names = ['Captain Varos', 'Captain Zell', ...Array.from({ length: 13 }, (_, i) => `Guard ${String(i).padStart(2, '0')}`)];
  for (const name of names) npcIds[name] = (await post(page, `/campaigns/${campaignId}/npcs`, { name, hidden: false })).id;
  await post(page, `/campaigns/${campaignId}/npcs`, { name: 'Shadow King', hidden: true });
  await page.close();
});

/** Opens the recap form with `before` in front of the caret and `after` behind it. */
async function openRecap(page: Page, before = '', after = ''): Promise<Locator> {
  const loaded = page.waitForResponse((res) => res.url().endsWith(`/campaigns/${campaignId}/mentions`));
  await page.goto(`/c/${campaignId}/sessions`);
  await loaded;
  await page.getByRole('button', { name: /^\+ Add recap$/ }).click();
  const recap = page.locator('.new-recap-form').getByRole('textbox', { name: /Recap/i });
  await recap.fill(before + after);
  await setCaret(recap, before.length);
  return recap;
}

const setCaret = (recap: Locator, start: number, end = start) =>
  recap.evaluate((el: HTMLTextAreaElement, [from, to]) => el.setSelectionRange(from, to), [start, end]);
const options = (page: Page) => page.getByRole('listbox', { name: 'Mention suggestions' }).getByRole('option');
const varos = () => `[Captain Varos](/.cf/npc/${npcIds['Captain Varos']})`;
const undo = 'ControlOrMeta+z';

test('undo takes back a picked name, and then what was typed before it', async ({ page }) => {
  const recap = await openRecap(page);
  await recap.pressSequentially('We met @Cap');
  await expect(options(page)).toHaveCount(2);
  await recap.press('Enter');
  await expect(recap).toHaveValue(`We met ${varos()}`);
  await recap.pressSequentially(' at dawn');
  await expect(recap).toHaveValue(`We met ${varos()} at dawn`);

  for (let i = 0; i < 10 && (await recap.inputValue()) !== 'We met @Cap'; i++) await recap.press(undo);
  await expect(recap).toHaveValue('We met @Cap');
  for (let i = 0; i < 20 && (await recap.inputValue()) !== ''; i++) await recap.press(undo);
  await expect(recap).toHaveValue('');
});

test.describe('a caret move closes the list, and the next key does its normal job', () => {
  const after = ' and then the party rested here.\nLINE TWO stays.';
  const typed = `Start @Cap${after}`;
  const lineEnd = typed.indexOf('\n');
  const moves: [string, (recap: Locator) => Promise<void>, string][] = [
    ['to the end of the line', (recap) => setCaret(recap, lineEnd), `${typed.slice(0, lineEnd)}\n${typed.slice(lineEnd)}`],
    ['three characters on', (recap) => setCaret(recap, 13), `${typed.slice(0, 13)}\n${typed.slice(13)}`],
    ['to a selection of everything', (recap) => setCaret(recap, 0, typed.length), '\n'],
  ];
  if (process.platform === 'darwin') {
    moves.push(['with Ctrl+E', (recap) => recap.press('Control+e'), `${typed.slice(0, lineEnd)}\n${typed.slice(lineEnd)}`]);
  }
  for (const [name, move, expected] of moves) {
    test(name, async ({ page }) => {
      const recap = await openRecap(page, 'Start ', after);
      await recap.pressSequentially('@Cap');
      await expect(options(page)).toHaveCount(2);
      await move(recap);
      await recap.press('Enter');
      await expect(recap).toHaveValue(expected);
      await expect(options(page)).toHaveCount(0);
      await recap.press(undo);
      await expect(recap).toHaveValue(typed);
    });
  }

  test('without any key: the list goes away by itself', async ({ page }) => {
    const recap = await openRecap(page, 'Start ', after);
    await recap.pressSequentially('@Cap');
    await expect(options(page)).toHaveCount(2);
    await setCaret(recap, 2);
    await expect(options(page)).toHaveCount(0);
  });
});

test('Enter after a bare "@", typing on after Escape, and Shift+Tab all do their normal job', async ({ page }) => {
  const recap = await openRecap(page);
  // The mouse rests where the list will appear; that must not choose a name.
  await recap.hover({ position: { x: 60, y: 60 } });
  await recap.pressSequentially('see you @');
  await expect(options(page)).toHaveCount(8);
  await recap.press('Enter');
  await expect(recap).toHaveValue('see you @\n');

  await recap.pressSequentially('Meet @Cap');
  await expect(options(page)).toHaveCount(2);
  await recap.press('Escape');
  await recap.pressSequentially('tain');
  await expect(options(page)).toHaveCount(0);
  await recap.press('Enter');
  await expect(recap).toHaveValue('see you @\nMeet @Captain\n');

  // Leaving the dismissed mention ends the dismissal.
  await setCaret(recap, 0);
  await setCaret(recap, 'see you @\nMeet @Captain'.length);
  await recap.pressSequentially(' V');
  await expect(options(page)).toHaveCount(1);
  await recap.press('Shift+Tab');
  await expect(recap).not.toBeFocused();
  await expect(recap).toHaveValue('see you @\nMeet @Captain V\n');
});

test('the list follows a word that the keyboard is still composing, and a tap picks from it', async ({ page }) => {
  const recap = await openRecap(page);
  await recap.pressSequentially('Met @');
  await expect(options(page)).toHaveCount(8);
  const cdp = await page.context().newCDPSession(page);
  for (const text of ['g', 'gu', 'gua', 'guar', 'guard', 'guard 12']) {
    await cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
  }
  await expect(recap).toHaveValue('Met @guard 12');
  await expect(options(page)).toHaveText([/Guard 12/]);

  await options(page).first().click();
  const link = `[Guard 12](/.cf/npc/${npcIds['Guard 12']})`;
  await expect(recap).toHaveValue(`Met ${link}`);
  await recap.pressSequentially(' again');
  await expect(recap).toHaveValue(`Met ${link} again`);
});

test('a failed refresh keeps offering the names already loaded', async ({ page }) => {
  const recap = await openRecap(page);
  await page.route('**/mentions', (route) => route.fulfill({ status: 503, body: '{}' }));
  const refreshed = page.waitForResponse((res) => res.url().endsWith('/mentions') && res.status() === 503);
  await recap.pressSequentially('Captain Zell met @Cap');
  await refreshed;
  await expect(options(page)).toHaveCount(2);
  await recap.press('Escape');
  await page.getByRole('tab', { name: 'Preview' }).click();
  await expect(page.getByTestId('markdown-preview').getByRole('link', { name: 'Captain Zell' })).toBeVisible();
});

test('the open list and the hidden-from-players line pass axe', async ({ page }) => {
  const recap = await openRecap(page);
  for (const [text, shown] of [
    ['@', options(page).first()],
    ['Guard', options(page).first()],
    [' and @Shadow', page.getByText('Hidden from players, so not offered here').first()],
  ] as const) {
    await recap.pressSequentially(text);
    await expect(shown).toBeVisible();
    assertAxeClean(await createAxeBuilder(page).include('.new-recap-form').analyze());
  }
  await expect(options(page)).toHaveCount(0);
  await expect(page.locator('[aria-live="polite"]').filter({ hasText: 'Hidden from players' })).toHaveCount(1);
});

for (const size of [{ width: 320, height: 640 }, { width: 320, height: 330 }]) {
  for (const [where, before] of [
    ['start', ''],
    ['end', 'A line of the recap that wraps on a phone.\n'.repeat(12)],
  ] as const) {
    test(`at ${size.width}x${size.height} the list is in reach at the ${where} of the text`, async ({ page }, testInfo) => {
      await page.setViewportSize(size);
      const recap = await openRecap(page, before);
      // The full list first, then a short one: neither may reach under the top bar or the bottom menu.
      for (const [text, count] of [['@', 8], ['Cap', 2]] as const) {
        await recap.pressSequentially(text);
        await expect(options(page)).toHaveCount(count);
        await page.screenshot({ path: testInfo.outputPath(`list-${count}.png`) });
        const list = await page.getByRole('listbox').evaluate((el) => {
          const box = el.getBoundingClientRect();
          const inReach = (y: number) => el.contains(document.elementFromPoint(box.left + 20, y));
          return { height: box.height, topInReach: inReach(box.top + 2), bottomInReach: inReach(box.bottom - 2) };
        });
        expect(list).toMatchObject({ topInReach: true, bottomInReach: true });
        expect(list.height).toBeGreaterThan(80);
      }
      await options(page).first().click();
      await expect(recap).toHaveValue(before + varos());
    });
  }
}

test('a mention links to the NPC, the NPC lists the session, and a copy never links to someone else', async ({ page }) => {
  const ghost = await post(page, `/campaigns/${campaignId}/npcs`, { name: 'Ghost', hidden: false });
  const session = await post(page, `/campaigns/${campaignId}/sessions`, {
    title: 'The Gate',
    recap: `We met ${varos()}. [Ghost](/.cf/npc/${ghost.id} "the late") fled.`,
  });

  await page.goto(`/c/${campaignId}/npcs/${npcIds['Captain Varos']}`);
  await expect(page.getByRole('heading', { name: 'Referenced in sessions' })).toBeVisible();
  await page.getByRole('link', { name: 'The Gate' }).click();
  await expect(page).toHaveURL(new RegExp(`session=${session.id}`));
  await expect(page.locator(`a.cf-mention[href*="/npcs/${npcIds['Captain Varos']}"]`).first()).toBeVisible();

  const { token } = await post(page, `/sessions/${session.id}/shares`, {
    label: 'Absent players',
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  });
  await page.goto(`/share/${token}`);
  await expect(page.getByText('We met Captain Varos. Ghost fled.')).toBeVisible();
  await expect(page.locator('.cf-prose a')).toHaveCount(0);

  expect((await page.request.delete(`/api/v1/npcs/${ghost.id}`)).ok()).toBe(true);
  const copy = await post(page, `/campaigns/${campaignId}/clone`, {});
  const [copied] = await (await page.request.get(`/api/v1/campaigns/${copy.id}/sessions`)).json();
  await page.goto(`/c/${copy.id}/sessions?session=${copied.id}`);
  const text = page.locator('.cf-prose').filter({ hasText: 'We met Captain Varos. Ghost fled.' }).first();
  await expect(text).toBeVisible();
  await expect(text.getByRole('link')).toHaveText(['Captain Varos']);
});
