import { expect, request, test } from '@playwright/test';
import { assertAxeClean, createAxeBuilder } from '../lib/axe';
import { seed, stateFor } from './seed';

/**
 * A player reports a DM's comment; a server admin is told, opens the report and settles it.
 * Runs at phone size with the keyboard where a dialog opens and closes.
 */
test.use({ viewport: { width: 375, height: 812 }, storageState: stateFor('admin') });

test('a report about a DM reaches the server admin and can be settled on a phone', async ({ page, browser }) => {
  const { baseURL } = seed();
  const words = `Unkind words ${Date.now()}`;
  const dm = await request.newContext({ baseURL: baseURL || undefined, storageState: stateFor('dm') });
  const playerContext = await browser.newContext({ baseURL: baseURL || undefined, storageState: stateFor('player') });
  const me = await playerContext.request.get('/api/v1/me');
  const playerId = ((await me.json()) as { user: { id: number } }).user.id;
  // A long word in the campaign's name must not make the admin's page wider than the phone.
  const created = await dm.post('/api/v1/campaigns', { data: { name: `Unterweltenwanderungen ${'Drache'.repeat(10)}` } });
  expect(created.ok()).toBe(true);
  const campaignId = ((await created.json()) as { id: number }).id;
  const joined = await dm.post(`/api/v1/campaigns/${campaignId}/members`, { data: { userId: playerId, role: 'player' } });
  expect(joined.ok()).toBe(true);
  const session = await dm.post(`/api/v1/campaigns/${campaignId}/sessions`, { data: { title: words } });
  expect(session.ok()).toBe(true);
  const sessionId = ((await session.json()) as { id: number }).id;
  const comment = await dm.post(`/api/v1/campaigns/${campaignId}/comments`, {
    data: { entityType: 'session', entityId: sessionId, body: words },
  });
  expect(comment.ok()).toBe(true);

  try {
    const player = await playerContext.newPage();
    await player.goto(`/c/${campaignId}/sessions?session=${sessionId}`);
    await player.getByRole('button', { name: 'Report', exact: true }).click();
    await player.getByRole('button', { name: 'Send report' }).click();
    await expect(player.getByRole('dialog')).toContainText('it went to the server administrators');

    await page.goto('/notifications');
    await page.getByText('A report is waiting for a server administrator').first().click();
    await expect(page).toHaveURL(/\/admin\/reports$/);

    // Newest first, so the report just filed is on top.
    const card = page.getByRole('main').getByRole('listitem').first();
    const open = card.getByRole('button', { name: 'Open report' });
    await expect(open).toBeVisible();
    await expect(page.getByText(words)).toHaveCount(0);
    // The pointer still rests where the notification was; scan the page without a hover state.
    await page.mouse.move(0, 0);
    assertAxeClean(await createAxeBuilder(page).analyze());

    await open.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Open this report?' });
    await expect(dialog.getByRole('button', { name: 'Open report' })).toBeDisabled();
    await dialog.getByRole('textbox').fill('A player asked for help.');
    await dialog.getByRole('button', { name: 'Open report' }).press('Enter');
    await expect(card.getByText(words)).toBeVisible();
    await expect(card.getByRole('button', { name: 'Close report' })).toBeFocused();
    assertAxeClean(await createAxeBuilder(page).analyze());
    for (const width of [320, 375]) {
      await page.setViewportSize({ width, height: 812 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    }

    await card.getByRole('button', { name: 'Settle report' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Resolve', exact: true }).click();
    await expect(page.getByText(words)).toHaveCount(0);
    await expect(page.getByRole('heading', { level: 1, name: 'Reports' })).toBeFocused();
  } finally {
    await playerContext.close();
    await dm.delete(`/api/v1/campaigns/${campaignId}`);
    await dm.dispose();
  }
});
