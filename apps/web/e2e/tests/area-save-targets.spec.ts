import { expect, request, test, type APIResponse } from '@playwright/test';
import { cockpitPanel, openCockpitTab } from '../lib/encounterCockpit';
import { seed, stateFor } from './seed';

/**
 * Issue #2308: the DM aims a creature's save action at several targets, with the mouse and with a
 * finger, from the list and on the map; then undoes it, and runs it for two creatures at once.
 */
const fireBreath = {
  name: 'Fire Breath',
  kind: 'action',
  spec: {
    mode: 'save',
    // No hero can reach this DC, so everybody takes the full 10.
    save: { ability: 'DEX', dc: { kind: 'fixed', dc: 30 } },
    uses: { recharge: 'recharge-5-6' },
    targets: { count: 0, allow: 'enemy' },
    outcomes: { failure: { damage: [{ flat: 10, type: 'fire' }] }, success: { halfDamage: true } },
  },
};
type Fight = { id: number; combatants: Array<{ id: number; name: string; hpCurrent: number }> };

async function json<T>(call: Promise<APIResponse>, what: string): Promise<T> {
  const response = await call;
  expect(response.ok(), `${what}: ${await response.text()}`).toBe(true);
  return (await response.json()) as T;
}

for (const [size, device] of [
  ['computer', { viewport: { width: 1280, height: 800 } }],
  ['phone', { viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true }],
] as const) {
  test(`a breath weapon hits everyone the DM chooses (${size})`, async ({ browser }) => {
    test.setTimeout(90_000);
    const { baseURL } = seed();
    const dm = await request.newContext({ baseURL, storageState: stateFor('dm') });
    const context = await browser.newContext({ baseURL, storageState: stateFor('dm'), ...device });
    let campaignId: number | null = null;
    try {
      campaignId = (await json<{ id: number }>(dm.post('/api/v1/campaigns', { data: { name: `Breath ${size}` } }), 'campaign')).id;
      for (const name of ['Nyx', 'Bram', 'Cole']) {
        await json(dm.post(`/api/v1/campaigns/${campaignId}/characters`, { data: { name, ac: 12, hpCurrent: 50, hpMax: 50 } }), name);
      }
      const { id } = await json<Fight>(dm.post(`/api/v1/campaigns/${campaignId}/encounters`, { data: { name: 'Lair', hidden: false } }), 'fight');
      const api = `/api/v1/encounters/${id}`;
      for (const name of ['Drake', 'Wyrmling']) {
        await json(dm.post(`${api}/combatants`, { data: { kind: 'monster', name, hpMax: 40, statblock: { ac: 15, actions: [fireBreath] } } }), name);
      }
      await json(dm.post(`${api}/generate-map`, { data: { kind: 'dungeon', seed: '428' } }), 'map');
      const roster = (await json<Fight>(dm.get(api), 'roster')).combatants;
      const idOf = (name: string) => roster.find((c) => c.name === name)!.id;
      const places = { Drake: [20, 50], Nyx: [40, 50], Bram: [60, 50], Cole: [80, 50] } as Record<string, [number, number]>;
      for (const [index, name] of ['Drake', 'Wyrmling', 'Nyx', 'Bram', 'Cole'].entries()) {
        const place = places[name] ? { tokenX: places[name][0], tokenY: places[name][1] } : {};
        await json(dm.patch(`${api}/combatants/${idOf(name)}`, { data: { initiative: 20 - index, ...place } }), name);
      }
      await json(dm.post(`${api}/start`), 'start');
      const hp = async () => {
        const { combatants } = await json<Fight>(dm.get(api), 'hit points');
        return ['Nyx', 'Bram', 'Cole'].map((name) => combatants.find((c) => c.name === name)!.hpCurrent);
      };

      const page = await context.newPage();
      const press = (name: string, at = page.getByTestId('action-use-targets')) => {
        const button = at.getByRole('button', { name, exact: true });
        return size === 'phone' ? button.tap() : button.click();
      };
      await page.goto(`/c/${campaignId}/encounters/${id}`);
      await openCockpitTab(page, 'turn');
      await cockpitPanel(page, 'turn').getByTestId('suggested-action-use').click();
      const panel = page.getByTestId('action-use-panel');
      await expect(panel.getByTestId('action-use-nobody')).toHaveText('Nobody is chosen. The action will be used, but nobody will be affected.');

      await press('Nyx');
      await expect(panel.getByTestId('action-use-nobody')).toHaveCount(0);
      const token = page.getByTestId(`map-token-${idOf('Bram')}`);
      await token.evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
      const box = (await token.boundingBox())!;
      const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
      if (size === 'phone') await page.touchscreen.tap(x, y);
      else await page.mouse.click(x, y);
      await expect(token).toHaveAttribute('aria-pressed', 'true');
      await expect(panel.getByRole('button', { name: 'Bram', exact: true })).toHaveAttribute('aria-pressed', 'true');

      await panel.getByTestId('action-use-preview').click();
      await expect(panel.getByTestId('action-use-preview-text').getByRole('listitem')).toHaveText([/^Nyx: .*10 damage/, /^Bram: .*10 damage/]);
      expect(await hp()).toEqual([50, 50, 50]);
      await test.info().attach(`preview-${size}`, { body: await page.screenshot(), contentType: 'image/png' });
      await panel.getByTestId('action-use-apply').click();
      await expect.poll(hp).toEqual([40, 40, 50]);
      await page.getByTestId('undo-snackbar').getByRole('button', { name: /undo/i }).click();
      await expect.poll(hp).toEqual([50, 50, 50]);

      await openCockpitTab(page, 'party');
      await page.getByTestId(`combatant-actions-${idOf('Drake')}-use-group-0`).click();
      const group = page.getByTestId('group-action-runner');
      await expect(group.getByTestId('group-action-nobody')).toContainText('No target is chosen for Drake and Wyrmling.');
      await press('Nyx', group);
      await press('Cole', group);
      await expect(group.getByTestId('group-action-nobody')).toHaveCount(0);
      await group.getByTestId('group-action-roll').click();
      await expect.poll(hp).toEqual([30, 50, 30]);
      const sideways = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(sideways).toBeLessThanOrEqual(0);
    } finally {
      await context.close();
      if (campaignId != null) await dm.delete(`/api/v1/campaigns/${campaignId}`).catch(() => undefined);
      await dm.dispose();
    }
  });
}
