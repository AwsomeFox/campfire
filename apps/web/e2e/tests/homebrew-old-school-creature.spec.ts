import { expect, request, test, type APIRequestContext } from '@playwright/test';
import { stateFor } from './seed';

/**
 * A creature typed into "Add homebrew": in every old-school game, the fight uses the numbers the
 * DM typed, and a creature from an installed pack keeps the numbers its importer meant.
 */
const GAMES = [
  { slug: 'swords-wizardry', ac: 12, hint: 'Campfire counts AC up for this game', packAc: 14 },
  { slug: 'old-school-essentials', ac: 12, hint: 'Campfire counts AC up for this game', packAc: 14 },
  { slug: 'ose', ac: 12, hint: 'Campfire counts AC up for this game', packAc: 14 },
  { slug: 'osr', ac: 7, hint: 'Campfire counts AC down for this game', packAc: 5 },
  { slug: 'basic-fantasy', ac: 7, hint: 'Campfire counts AC down for this game', packAc: 5 },
  { slug: 'osric', ac: 7, hint: 'Campfire counts AC down for this game', packAc: 5 },
  { slug: 'labyrinth-lord', ac: 7, hint: 'Campfire counts AC down for this game', packAc: 5 },
];

const attack = {
  mode: 'attack',
  attack: { bonus: '+5', ability: '' },
  cost: { slot: 'action', count: 1 },
  targets: { count: 1, allow: 'any' },
  outcomes: { hit: { damage: [{ flat: 1, type: 'slashing' }] } },
};

async function ok(res: Awaited<ReturnType<APIRequestContext['post']>>) {
  expect(res.ok(), `${res.url()} -> ${res.status()}: ${await res.text()}`).toBe(true);
  return res.json();
}

test.describe('homebrew creatures in old-school games', () => {
  test.use({ storageState: stateFor('dm') });

  for (const { slug, ac, hint, packAc } of GAMES) {
    test(`${slug}: the fight uses what the DM typed`, async ({ page, baseURL }) => {
      const admin = await request.newContext({ baseURL, storageState: stateFor('admin') });
      let campaignId: number | null = null;
      try {
        // A game can only be chosen when its pack is installed. This one has the fields the importer writes.
        const wolf = { hitDice: '2+2', armorClass: 5, armorClassAscending: null, hitPoints: 11 };
        const { id: jobId } = await ok(await admin.post('/api/v1/rules/packs/upload', {
          data: {
            source: 'upload',
            pack: { slug, name: `Fixture ${slug}`, version: '1', license: 'CC0' },
            entries: [{ slug: 'wolf', name: 'Pack Wolf', type: 'monster', dataJson: JSON.stringify(wolf) }],
          },
        }));
        await expect
          .poll(async () => (await ok(await admin.get(`/api/v1/rules/packs/install-jobs/${jobId}`))).status)
          .toBe('completed');
        campaignId = (await ok(await page.request.post('/api/v1/campaigns', { data: { name: `Old school ${slug}`, ruleSystem: slug } }))).id as number;
        await ok(await page.request.post(`/api/v1/campaigns/${campaignId}/characters`, {
          data: { name: 'Hero', className: 'Fighter', level: 1, ac, hpCurrent: 20, hpMax: 20 },
        }));

        await page.goto(`/c/${campaignId}/compendium`);
        await page.getByRole('button', { name: 'Add homebrew' }).click();
        await page.getByPlaceholder('Name', { exact: true }).fill('Marsh Ghoul');
        await page.getByRole('combobox').filter({ hasText: 'Spell' }).selectOption('monster');
        await expect(page.getByText(hint)).toBeVisible();
        await page.getByLabel('AC', { exact: true }).fill(String(ac));
        await page.getByLabel('HP', { exact: true }).fill('9');
        await page.getByLabel('Hit Dice').fill('2+1');
        await page.getByLabel('Actions (JSON array)').fill('[{"name":"Claw","attackBonus":2,"damage":"1d6","damageBonus":2,"damageType":"slashing"}]');
        await page.getByRole('button', { name: 'Save homebrew' }).click();

        // What the DM reads back, on the page and in the form for editing.
        await page.getByText('Marsh Ghoul').first().click();
        await expect(page.getByText(`Armor Class ${ac}`)).toBeVisible();
        await expect(page.getByText('Hit Dice 2+1')).toBeVisible();
        await expect(page.getByText('Damage 1d6+2 slashing')).toBeVisible();
        await page.getByRole('button', { name: 'Edit', exact: true }).click();
        await page.getByRole('checkbox', { name: 'Raw JSON data' }).uncheck();
        await expect(page.getByLabel('Edit ac', { exact: true })).toHaveValue(String(ac));
        await expect(page.getByLabel('Edit cr')).toHaveValue('2+1');
        await expect(page.getByText(hint)).toBeVisible();

        // What the fight uses.
        const encounter = await ok(await page.request.post(`/api/v1/campaigns/${campaignId}/encounters`, { data: { name: 'Fight' } }));
        const [hero] = encounter.combatants;
        const add = async (name: string, ruleEntryId: number) =>
          ok(await page.request.post(`/api/v1/encounters/${encounter.id}/combatants`, { data: { kind: 'monster', name, ruleEntryId, initMod: 0 } }));
        const resolve = async (actorCombatantId: number, targetId: number, action: object) =>
          (await ok(await page.request.post(`/api/v1/encounters/${encounter.id}/actions/resolve`, {
            data: { actorCombatantId, targetIds: [targetId], ...action },
          }))).resolution.targets[0];
        const [homebrew] = await ok(await page.request.get(`/api/v1/campaigns/${campaignId}/homebrew`));
        const ghoul = await add('Marsh Ghoul', homebrew.id);
        expect(ghoul.hpMax).toBe(9);
        expect((await resolve(hero.id, ghoul.id, { spec: attack })).vsValue).toBe(ac);
        expect((await resolve(ghoul.id, hero.id, { actionIndex: 0 })).vsValue).toBe(ac);
        const [claw] = await ok(await page.request.get(`/api/v1/encounters/${encounter.id}/combatants/${ghoul.id}/actions`));
        expect(claw).toMatchObject({ name: 'Claw', spec: { attack: { bonus: '+2' }, outcomes: { hit: { damage: [{ formula: '1d6', flat: 2, type: 'slashing' }] } } } });

        const { items } = await ok(await page.request.get(`/api/v1/rules/search?campaignId=${campaignId}&q=Pack%20Wolf`));
        const packWolf = await add('Pack Wolf', items[0].id);
        expect((await resolve(hero.id, packWolf.id, { spec: attack })).vsValue).toBe(packAc);
      } finally {
        if (campaignId !== null) await page.request.delete(`/api/v1/campaigns/${campaignId}`);
        const packs: Array<{ id: number; slug: string }> = await (await admin.get('/api/v1/rules/packs')).json();
        const mine = packs.find((pack) => pack.slug === slug);
        if (mine) await admin.delete(`/api/v1/rules/packs/${mine.id}`);
        await admin.dispose();
      }
    });
  }
});
