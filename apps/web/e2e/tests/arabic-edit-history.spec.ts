import { expect, test, type Locator } from '@playwright/test';
import type { EntityRevision } from '@campfire/schema';
import { seed, stateFor } from './seed';

/** In Arabic a name in Latin letters pulled the day of the date behind it to its own side (#2531). */

test.use({ storageState: stateFor('dm') });

/** The date is read after the name, so all of it stands to the left of the name. */
async function dateFollowsName(line: Locator, name: string) {
  const { nameLeft, dateRight } = await line.evaluate((el, who) => {
    const nodes: Text[] = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) nodes.push(walker.currentNode as Text);
    const range = (from: number, to: number) => {
      const found = document.createRange();
      let at = 0;
      for (const node of nodes) {
        if (from >= at && from < at + node.length) found.setStart(node, from - at);
        if (to > at && to <= at + node.length) found.setEnd(node, to - at);
        at += node.length;
      }
      return found.getBoundingClientRect();
    };
    const text = nodes.map((node) => node.data).join('');
    const start = text.indexOf(who);
    const digit = start + who.length + text.slice(start + who.length).search(/\d/);
    const year = text.indexOf('2026', digit);
    return { nameLeft: range(start, start + who.length).left, dateRight: range(digit, year + 4).right };
  }, name);
  expect(dateRight).toBeLessThanOrEqual(nameLeft);
}

test('the edit history shows the name first and then the whole date', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('cf.lang', JSON.stringify({ version: 1, mode: 'language', locale: 'ar' }));
  });
  const { campaignId, navigation: { questId } } = seed();
  const version: EntityRevision = {
    id: 1, campaignId, entityType: 'quest', entityId: questId, snapshot: { body: '1' },
    authorUserId: '1', authorName: 'Morgan', authorSource: 'human', authorSourceDetail: '', createdAt: '2026-07-21T15:04:00.000Z',
    replacedByUserId: '2', replacedByName: 'Riley', replacedBySource: 'human', replacedBySourceDetail: '', replacedAt: '2026-07-22T09:00:00.000Z',
    restoredFromRevisionId: null, authorshipKnown: true,
  };
  await page.route(`**/api/v1/revisions/quest/${questId}`, (route) => route.fulfill({ json: [version] }));
  await page.goto(`/c/${campaignId}/quests/${questId}`);
  await page.getByRole('button', { name: 'سجل التعديلات' }).click();
  await dateFollowsName(page.locator('p').filter({ hasText: 'Morgan' }), 'Morgan');
  await page.getByRole('button', { name: 'معاينة نسخة كتبها Morgan' }).click();
  const dialog = page.getByRole('dialog');
  await dateFollowsName(dialog.locator('p').filter({ hasText: 'Morgan' }), 'Morgan');
  await dateFollowsName(dialog.locator('p').filter({ hasText: 'Morgan' }), 'Riley');
  await dialog.getByRole('button', { name: 'استعادة هذه النسخة' }).click();
  await dateFollowsName(dialog.locator('strong'), 'Morgan');
});
