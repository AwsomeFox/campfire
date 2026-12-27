import { expect, request, test, type APIRequestContext } from '@playwright/test';
import { stateFor } from './seed';

/**
 * Editing saved homebrew through the form fields: what the form does not show stays as it was,
 * and what the DM changes or empties there changes, once.
 */
const COMMON = {
  size: 'Large',
  saves: { dexterity: 5 },
  skills: { perception: 4 },
  damage_resistances: ['cold'],
  damage_immunities: ['poison'],
  senses: 'darkvision 60 ft.',
  speed: { walk: 30, fly: 60 },
  reactions: [{ name: 'Parry', desc: 'Adds 2 to AC.' }],
  description: 'It waits under the ice.',
};
const LAIR = { legendaryActions: [{ name: 'Tail', desc: 'One tail attack.' }], lairActions: [{ name: 'Fog', desc: 'Fog fills the lair.' }] };
const CLAW = { name: 'Claw', attackBonus: 5, damage: [{ expression: '1d6+3', type: 'slashing' }] };

async function ok(res: Awaited<ReturnType<APIRequestContext['post']>>) {
  expect(res.ok(), `${res.url()} -> ${res.status()}: ${await res.text()}`).toBe(true);
  return res.json();
}

test.describe('editing saved homebrew in the form', () => {
  test.use({ storageState: stateFor('dm') });

  for (const { game, type, before, fill, after } of [
    {
      game: '',
      type: 'monster',
      before: { ...COMMON, ...LAIR, armorClass: 15, hitPoints: 60, challengeRating: 4, abilityScores: { strength: 18, dexterity: 12 }, actions: [CLAW] },
      fill: { ac: ['15', '17'], hp: ['60', '70'], cr: ['4', ''] },
      after: { ...COMMON, ...LAIR, armorClass: 17, hitPoints: 70, abilityScores: { strength: 18, dexterity: 12 }, actions: [CLAW] },
    },
    {
      game: 'swords-wizardry',
      type: 'monster',
      before: { ...COMMON, hitDice: '3+1', armorClass: 5, armorClassAscending: null, hitPoints: 14, thac0: 16, morale: 8, attacks: [CLAW] },
      fill: { ac: ['14', '12'], cr: ['3+1', '4'] },
      after: { ...COMMON, hitDice: 4, ac: 12, armorClassAscending: null, hitPoints: 14, thac0: 16, morale: 8, attacks: [CLAW] },
    },
    {
      game: '',
      type: 'spell',
      before: { level: 2, school: 'evocation', range: '60 ft.', duration: 'Instantaneous', components: 'V, S', damage: '2d8 fire' },
      fill: { level: ['2', '3'], duration: ['Instantaneous', ''] },
      after: { level: 3, school: 'evocation', range: '60 ft.', components: 'V, S', damage: '2d8 fire' },
    },
    {
      game: '',
      type: 'item',
      before: { category: 'Weapon', rarity: 'Rare', weight: '3 lb.', damage: '1d8 slashing', properties: ['versatile'] },
      fill: { rarity: ['Rare', 'Very rare'], value: ['', '500'] },
      after: { category: 'Weapon', rarity: 'Very rare', weight: '3 lb.', value: 500, damage: '1d8 slashing', properties: ['versatile'] },
    },
  ] as const) {
    test(`${game || '5e'} ${type}`, async ({ page, baseURL }) => {
      const admin = await request.newContext({ baseURL, storageState: stateFor('admin') });
      let campaignId: number | null = null;
      try {
        if (game) {
          // A game can only be chosen when its pack is installed.
          const { id: jobId } = await ok(await admin.post('/api/v1/rules/packs/upload', {
            data: {
              source: 'upload',
              pack: { slug: game, name: `Fixture ${game}`, version: '1', license: 'CC0' },
              entries: [{ slug: 'wolf', name: 'Pack Wolf', type: 'monster', dataJson: '{}' }],
            },
          }));
          await expect
            .poll(async () => (await ok(await admin.get(`/api/v1/rules/packs/install-jobs/${jobId}`))).status)
            .toBe('completed');
        }
        campaignId = (await ok(await page.request.post('/api/v1/campaigns', { data: { name: `Edit ${type}`, ruleSystem: game } }))).id as number;
        const homebrew = `/api/v1/campaigns/${campaignId}/homebrew`;
        const entry = await ok(await page.request.post(homebrew, { data: { slug: 'thing', name: 'Thing', type, data: before } }));
        const stored = async () => JSON.parse((await ok(await page.request.get(`${homebrew}/${entry.id}`))).dataJson);

        await page.goto(`/c/${campaignId}/compendium/${entry.id}`);
        await page.getByRole('button', { name: 'Edit', exact: true }).click();
        await page.getByRole('checkbox', { name: 'Raw JSON data' }).uncheck();
        await page.getByLabel('Edit homebrew name').fill('Renamed');
        await page.getByRole('button', { name: 'Save', exact: true }).click();
        await expect(page.getByRole('heading', { name: 'Renamed' })).toBeVisible();
        expect(await stored()).toEqual(before);

        await page.getByRole('button', { name: 'Edit', exact: true }).click();
        for (const [field, [shown, typed]] of Object.entries(fill)) {
          const input = page.getByLabel(`Edit ${field}`, { exact: true });
          await expect(input).toHaveValue(shown);
          await input.fill(typed);
        }
        // The raw text has what was typed in the fields, and a change there is in the fields again.
        await page.getByRole('checkbox', { name: 'Raw JSON data' }).check();
        const raw = page.getByLabel('Edit homebrew JSON object');
        expect(JSON.parse(await raw.inputValue())).toEqual(after);
        await raw.fill(JSON.stringify({ ...after, note: 'raw' }));
        await page.getByRole('checkbox', { name: 'Raw JSON data' }).uncheck();
        await page.getByRole('button', { name: 'Save', exact: true }).click();
        await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeHidden();
        expect(await stored()).toEqual({ ...after, note: 'raw' });

        await page.getByRole('button', { name: 'Duplicate' }).click();
        await expect(page.getByRole('heading', { name: 'Renamed (copy)' })).toBeVisible();
        const copy = (await ok(await page.request.get(homebrew))).find((row: { name: string }) => row.name === 'Renamed (copy)');
        expect(JSON.parse(copy.dataJson)).toEqual({ ...after, note: 'raw' });
      } finally {
        if (campaignId !== null) await page.request.delete(`/api/v1/campaigns/${campaignId}`);
        if (game) {
          const packs: Array<{ id: number; slug: string }> = await (await admin.get('/api/v1/rules/packs')).json();
          const mine = packs.find((pack) => pack.slug === game);
          if (mine) await admin.delete(`/api/v1/rules/packs/${mine.id}`);
        }
        await admin.dispose();
      }
    });
  }

  test('hit points stored as text count in a fight after the same number is typed again', async ({ page }) => {
    const campaign = await ok(await page.request.post('/api/v1/campaigns', { data: { name: 'Text numbers', ruleSystem: '' } }));
    try {
      const entry = await ok(await page.request.post(`/api/v1/campaigns/${campaign.id}/homebrew`, { data: { slug: 'ogre', name: 'Ogre', type: 'monster', data: { hitPoints: '45', armorClass: '15', actions: [] } } }));
      const encounter = await ok(await page.request.post(`/api/v1/campaigns/${campaign.id}/encounters`, { data: { name: 'Fight' } }));
      const fighter = async () => ok(await page.request.post(`/api/v1/encounters/${encounter.id}/combatants`, { data: { kind: 'monster', name: 'Ogre', ruleEntryId: entry.id } }));
      expect((await fighter()).hpMax).toBe(0);

      await page.goto(`/c/${campaign.id}/compendium/${entry.id}`);
      await page.getByRole('button', { name: 'Edit', exact: true }).click();
      await page.getByRole('checkbox', { name: 'Raw JSON data' }).uncheck();
      const hp = page.getByLabel('Edit hp', { exact: true });
      await expect(hp).toHaveValue('45');
      await hp.fill('');
      await hp.fill('45');
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeHidden();
      expect(await fighter()).toMatchObject({ hpMax: 45, hpCurrent: 45 });
    } finally {
      await page.request.delete(`/api/v1/campaigns/${campaign.id}`);
    }
  });

  test('ability scores typed in the form count in a fight, also after they were emptied', async ({ page }) => {
    const campaign = await ok(await page.request.post('/api/v1/campaigns', { data: { name: 'Typed scores', ruleSystem: '' } }));
    try {
      await page.goto(`/c/${campaign.id}/compendium`);
      await page.getByRole('button', { name: 'Add homebrew' }).click();
      await page.getByPlaceholder('Name', { exact: true }).fill('Quick Cat');
      await page.getByRole('combobox').filter({ hasText: 'Spell' }).selectOption('monster');
      await page.getByLabel('HP', { exact: true }).fill('9');
      await page.getByLabel('Abilities', { exact: true }).fill('{"dexterity":18}');
      await page.getByRole('button', { name: 'Save homebrew' }).click();
      await page.getByText('Quick Cat').first().click();
      await expect(page.getByText('Hit Points 9')).toBeVisible();

      const [cat] = await ok(await page.request.get(`/api/v1/campaigns/${campaign.id}/homebrew`));
      const encounter = await ok(await page.request.post(`/api/v1/campaigns/${campaign.id}/encounters`, { data: { name: 'Fight' } }));
      const initMod = async () =>
        (await ok(await page.request.post(`/api/v1/encounters/${encounter.id}/combatants`, { data: { kind: 'monster', name: 'Quick Cat', ruleEntryId: cat.id } }))).initMod;
      expect(await initMod()).toBe(4);

      for (const [typed, expected] of [['', 0], ['{"dexterity":16}', 3]] as const) {
        await page.getByRole('button', { name: 'Edit', exact: true }).click();
        const raw = page.getByRole('checkbox', { name: 'Raw JSON data' });
        if (await raw.isChecked()) await raw.uncheck();
        await page.getByLabel('Edit abilities').fill(typed);
        await page.getByRole('button', { name: 'Save', exact: true }).click();
        await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeHidden();
        expect(await initMod()).toBe(expected);
      }
    } finally {
      await page.request.delete(`/api/v1/campaigns/${campaign.id}`);
    }
  });
});
