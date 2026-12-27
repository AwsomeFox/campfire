import { expect, test } from '@playwright/test';
import { creatureFormFor, importExpectedUpdatedAt, ruleEntryIconEndpoint, serializeHomebrewEditor, shouldRenderCompendiumResults } from '../../src/features/compendium/homebrewEditor';

const base = { name: 'Spark', slug: 'spark', type: 'spell', summary: '', body: '', rightsStatus: 'private_original', license: '', attribution: '', sourceUrl: '', dataJson: '{}' };

test('serializes typed numeric and JSON fields and drops stale fields after type switch', () => {
  const spell = serializeHomebrewEditor(base, { level: '2', school: 'evocation', ac: '99' }, false);
  expect(spell.ok && spell.value.data).toEqual({ level: 2, school: 'evocation' });
  const monster = serializeHomebrewEditor({ ...base, type: 'monster' }, { level: '8', ac: '14', actions: '[{"name":"Bite"}]' }, false);
  expect(monster.ok && monster.value.data).toEqual({ ac: 14, actions: [{ name: 'Bite' }] });
});

test('typed damage takes the bonus and type written beside it, and letters become type names', () => {
  const saved = (action: object) => {
    const result = serializeHomebrewEditor({ ...base, type: 'monster' }, { actions: JSON.stringify([action]) }, false);
    return result.ok && (result.value.data as { actions: unknown[] }).actions[0];
  };
  for (const [typed, expression, type] of [
    [{ damage: '1d6', damageBonus: 2, damageType: 'slashing' }, '1d6+2', 'slashing'],
    [{ damage: '1d6', damage_bonus: '-1', damage_type: 'cold iron' }, '1d6-1', 'cold iron'],
    [{ damage: '1d6 fire', damageBonus: 2 }, '1d6+2', 'fire'],
    [{ damage: '1d6+2', damageBonus: 0, damageType: 'S' }, '1d6+2', 'slashing'],
    [{ damage: '1d8 + 1d6', damageType: 'fire' }, '1d8+1d6', 'fire'],
    [{ damage: '1d8+4 S' }, '1d8+4', 'slashing'],
    [{ damage: '1d6', damageBonus: 20, damageType: 'slashing damage' }, '1d6+20', 'slashing'],
    [{ damage: '1d6 slashing', damageType: 'Slashing damage' }, '1d6', 'slashing'],
  ] as const) {
    expect(saved({ name: 'Claw', ...typed })).toEqual({ name: 'Claw', damage: [{ expression, type }] });
  }
  // It is unclear what these mean, so they stay as typed.
  for (const typed of [
    { damage: '1d6+2', damageBonus: 2 },
    { damage: '1d6 fire', damageType: 'cold' },
    { damage: '1d6 slashing + 1d4 fire', damageBonus: 2 },
    { damage: '1d6', damageBonus: 'STR' },
    // A type a fight cannot hold, and the same field twice.
    { damage: '1d6+20', damageType: 'bludgeoning/piercing/slashing' },
    { damage: '1d6', damageType: '', damage_type: 'slashing' },
    { damage: '1d6', damageBonus: 0, damage_bonus: 2 },
  ]) {
    expect(saved(typed)).toEqual(typed);
  }
});

test('keeps hit dice as written and turns typed damage into the list a fight reads', () => {
  const creature = { ...base, type: 'monster' };
  for (const [typed, saved] of [['3', 3], ['3+1', '3+1'], ['1-1', '1-1'], ['1/2', '1/2']] as const) {
    const result = serializeHomebrewEditor(creature, { cr: typed }, false);
    expect(result.ok && result.value.data).toEqual({ cr: saved });
  }
  expect(serializeHomebrewEditor(creature, { cr: 'three' }, false).ok).toBe(false);
  expect(serializeHomebrewEditor(creature, { hp: '3d8' }, false).ok).toBe(false);

  const actions = [
    { name: 'Claw', attackBonus: 2, damage: '1d6+1 slashing' },
    { name: 'Bite', damage: [{ expression: '1d4', type: '' }] },
    { name: 'Gaze', damage: 'half your hit points' },
  ];
  const result = serializeHomebrewEditor(creature, { actions: JSON.stringify(actions) }, false);
  expect(result.ok && result.value.data).toEqual({
    actions: [{ name: 'Claw', attackBonus: 2, damage: [{ expression: '1d6+1', type: 'slashing' }] }, actions[1], actions[2]],
  });
});

test('says which way armor class counts in old-school games only', () => {
  expect(creatureFormFor({ ruleSystem: 'swords-wizardry' })).toEqual({ ratingLabel: 'Hit Dice', acHint: 'compendium.homebrewAc.ascending' });
  expect(creatureFormFor({ ruleSystem: 'osric' })).toEqual({ ratingLabel: 'Hit Dice', acHint: 'compendium.homebrewAc.descending' });
  for (const campaign of [undefined, { ruleSystem: '' }, { ruleSystem: 'open5e-srd' }, { ruleSystem: 'pf2e-srd' }]) {
    expect(creatureFormFor(campaign)).toEqual({ ratingLabel: 'CR', acHint: null });
  }
});

test('validates raw objects and rights provenance', () => {
  expect(serializeHomebrewEditor({ ...base, dataJson: '[]' }, {}, true)).toEqual({ ok: false, error: 'Raw data must be a JSON object.' });
  expect(serializeHomebrewEditor({ ...base, rightsStatus: 'permission_granted' }, {}, false).ok).toBe(false);
  expect(serializeHomebrewEditor({ ...base, rightsStatus: 'open_licensed', license: 'CC-BY-4.0', attribution: 'Creator', sourceUrl: 'not-a-url' }, {}, false).ok).toBe(false);
});

test('builds replacement CAS versions and chooses campaign icon route', () => {
  expect(importExpectedUpdatedAt([{ slug: 'a', conflict: { updatedAt: 'v1' } }, { slug: 'b', conflict: null }])).toEqual({ a: 'v1' });
  expect(ruleEntryIconEndpoint('/api/v1', 7, { id: 3, campaignId: 7 })).toBe('/api/v1/campaigns/7/homebrew/3');
  expect(ruleEntryIconEndpoint('/api/v1', 7, { id: 3, campaignId: null })).toBe('/api/v1/rules/entries/3');
});

test('homebrew-only campaign renders results without a global pack', () => {
  expect(shouldRenderCompendiumResults({ campaignResolved: true, homebrewCount: 1, hasGlobalPack: false })).toBe(true);
  expect(shouldRenderCompendiumResults({ campaignResolved: true, homebrewCount: 0, hasGlobalPack: false })).toBe(false);
  expect(shouldRenderCompendiumResults({ campaignResolved: true, homebrewCount: 0, hasGlobalPack: true })).toBe(true);
});
