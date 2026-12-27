import { expect, test } from '@playwright/test';
import { creatureCheckCatalogForAdapter, ruleSystemAdapter } from '@campfire/schema';
import { creatureFormFor, editedHomebrewData, homebrewFormFields, importExpectedUpdatedAt, ruleEntryIconEndpoint, serializeHomebrewEditor, shouldRenderCompendiumResults } from '../../src/features/compendium/homebrewEditor';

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

test('an edit in the form keeps the rest of the data, and a field is saved under one name', () => {
  const edit = (ruleSystem: string, type: string, data: object, changes: Record<string, string>) => {
    const campaign = { ruleSystem };
    const shown = homebrewFormFields(data as Record<string, unknown>, campaign);
    const result = serializeHomebrewEditor({ ...base, type, dataJson: JSON.stringify(data) }, { ...shown, ...changes }, false, campaign);
    expect(result.ok, JSON.stringify(result)).toBe(true);
    return { shown, data: result.ok ? JSON.parse(JSON.stringify(result.value.data)) : null };
  };
  for (const [game, type, before, shown, changes, after] of [
    // Nothing changed: also what the form could not have saved itself stays as it was.
    ['', 'monster', { armorClass: null, hp: '3d8', actions: [{ name: 'Gaze', damage: 'half your hit points' }], senses: 'sight' }, { ac: '', hp: '3d8' }, {}, null],
    // Except damage written as text: a fight needs the list, also when the DM changed something else.
    ['', 'monster', { hp: 10, actions: [{ name: 'Claw', damage: '1d6+1 slashing' }] }, {}, { hp: '11' }, { hp: 11, actions: [{ name: 'Claw', damage: [{ expression: '1d6+1', type: 'slashing' }] }] }],
    ['osric', 'monster', { attacks: [{ name: 'Claw', damage: '1d6' }] }, {}, {}, { attacks: [{ name: 'Claw', damage: [{ expression: '1d6', type: '' }] }] }],
    ['', 'other', { prerequisite: 'Elf' }, {}, {}, null],
    // Two names for one field: the form shows the one the game reads, and only one is left.
    ['', 'monster', { ac: 12, armorClass: 15 }, { ac: '15' }, { ac: '16' }, { armorClass: 16 }],
    ['pf2e-srd', 'monster', { ac: 12, armorClass: 15 }, { ac: '12' }, { ac: '' }, {}],
    ['osric', 'monster', { actions: [{ name: 'Bite' }], attacks: [{ name: 'Claw' }], morale: 8 }, { actions: '[{"name":"Bite"}]' }, { actions: '' }, { attacks: [{ name: 'Claw' }], morale: 8 }],
    // Attacks or special abilities that the form did not show are not another name for what it showed.
    ['pf2e-srd', 'monster', { actions: [{ name: 'Grab' }], attacks: [{ name: 'Claw' }] }, { actions: '[{"name":"Grab"}]' }, { actions: '[{"name":"Trip"}]' }, { actions: [{ name: 'Trip' }], attacks: [{ name: 'Claw' }] }],
    ['pf2e-srd', 'monster', { abilityMods: { str: 5 }, abilities: [{ name: 'Rend' }] }, { abilities: '{"str":5}' }, { abilities: '{"str":6}' }, { abilityMods: { str: 6 }, abilities: [{ name: 'Rend' }] }],
    ['pf2e-srd', 'monster', { abilityMods: { str: 5 }, abilities: [{ name: 'Rend' }] }, {}, { abilities: '' }, { abilities: [{ name: 'Rend' }] }],
    ['osric', 'monster', { abilities: [{ name: 'Rend' }] }, { abilities: '[{"name":"Rend"}]' }, { abilities: '[{"name":"Tear"}]' }, { abilities: [{ name: 'Tear' }] }],
    ['osric', 'monster', { abilityScores: { str: 12 }, abilities: [{ name: 'Rend' }] }, { abilities: '{"str":12}' }, { abilities: '{"str":13}' }, { abilityScores: { str: 13 }, abilities: [{ name: 'Rend' }] }],
    // Ability scores left under a name the game does not read.
    ['', 'monster', { abilities: { dexterity: 8 }, abilityScores: { dexterity: 18 } }, { abilities: '{"dexterity":18}' }, { abilities: '' }, {}],
    ['', 'monster', { abilities: { dexterity: 8 } }, { abilities: '{"dexterity":8}' }, { abilities: '{"dexterity":18}' }, { abilityScores: { dexterity: 18 } }],
    ['pathfinder-1e', 'monster', { abilityScores: { str: 14, dex: 16, init: 7 } }, {}, { abilities: '{"str":18,"dex":16,"init":7}' }, { abilityScores: { str: 18, dex: 16, init: 7 } }],
    // The page of a spell or item lists every name.
    ['', 'spell', { casting_time: '1 action', range_text: '60 feet' }, { castingTime: '1 action', range: '60 feet' }, { castingTime: '1 bonus action' }, { casting_time: '1 bonus action', range_text: '60 feet' }],
    ['pf2e-srd', 'spell', { rank: 2, cast: 'Two Actions' }, { level: '2', castingTime: 'Two Actions' }, { level: '3', castingTime: '' }, { rank: 3 }],
    ['pf2e-srd', 'item', { category: 'weapon', itemCategory: 'Weapons' }, { category: 'Weapons' }, { category: 'Armor' }, { itemCategory: 'Armor' }],
    // Hit dice and level are the rating in some games only.
    ['', 'monster', { hitDice: '8d8', cr: 3 }, { cr: '3' }, { cr: '1/2' }, { hitDice: '8d8', cr: '1/2' }],
    ['', 'monster', { hitDice: '8d8', level: 2 }, { cr: '' }, { cr: '1' }, { hitDice: '8d8', level: 2, cr: 1 }],
    ['osric', 'monster', { hitDice: '3+1' }, { cr: '3+1' }, { cr: '4+1' }, { hitDice: '4+1' }],
    ['pf2e-srd', 'monster', { level: 5, abilityMods: { str: 4 } }, { cr: '5', abilities: '{"str":4}' }, { cr: '6', abilities: '{"str":5}' }, { level: 6, abilityMods: { str: 5 } }],
    // Armor class stored the other way round is shown, and saved, the way the game counts.
    ['swords-wizardry', 'monster', { armorClass: 5, armorClassAscending: 14 }, { ac: '14' }, { ac: '15' }, { ac: 15 }],
    ['swords-wizardry', 'monster', { armorClass: 5 }, { ac: '14' }, { ac: '15' }, { ac: 15 }],
    ['osric', 'monster', { armorClass: 5, armorClassAscending: 14 }, { ac: '5' }, { ac: '4' }, { armorClass: 4 }],
    ['starfinder-1e', 'monster', { eac: 11, kac: 13, stamina: 10, hp: 20 }, { ac: '13', hp: '20' }, { ac: '14', hp: '25' }, { eac: 11, kac: 14, stamina: 10, hp: 25 }],
    ['open-legend', 'monster', { defenses: { guard: 14, toughness: 12 } }, { ac: '14' }, { ac: '15' }, { defenses: { toughness: 12 }, ac: 15 }],
    ['open-legend', 'monster', { defenses: { guard: '14', toughness: 12 } }, { ac: '14' }, { ac: '15' }, { defenses: { toughness: 12 }, ac: 15 }],
    // Hit points and armor class written as text become the number the form shows, also when nobody typed. Other text stays.
    ['', 'monster', { hitPoints: '45', armorClass: '15', cr: '3', hp: 30 }, { hp: '45', ac: '15', cr: '3' }, { hp: '45' }, { hitPoints: 45, armorClass: 15, cr: '3' }],
    ['osric', 'monster', { ac: '5', hp: '9' }, { ac: '5', hp: '9' }, {}, { ac: 5, hp: 9 }],
    ['', 'monster', { hp: '45', hitPoints: '45' }, { hp: '45' }, {}, { hp: 45 }],
    ['starfinder-1e', 'monster', { kac: '', armorClass: 13, hp: '20' }, { ac: '13', hp: '20' }, {}, { armorClass: 13, hp: '20' }],
    // So do ability scores that an earlier version of the form saved where the game does not read them.
    ['', 'monster', { abilities: { dexterity: 18 }, hp: 9 }, { abilities: '{"dexterity":18}' }, {}, { abilityScores: { dexterity: 18 }, hp: 9 }],
    ['ironsworn-starforged', 'monster', { abilities: { edge: 2 } }, { abilities: '{"edge":2}' }, {}, null],
    ['', 'monster', { hp: '45 (6d8+18)', ac: '' }, { hp: '45 (6d8+18)', ac: '' }, {}, null],
    // Ability scores and modifiers have different names in Pathfinder 2e and Starfinder 2e.
    ['pf2e-srd', 'monster', { abilityMods: { dexterity: 3 } }, {}, { abilities: '{"dexterity":16}' }, { abilities: { dexterity: 16 } }],
    ['sf2e-srd', 'monster', { abilityScores: { dexterity: 16 } }, {}, { abilities: '{"dexterity":4}' }, { abilities: { dexterity: 4 } }],
    ['pf2e-srd', 'monster', { abilityMods: { str: 4, dex: 3 }, abilities: [{ name: 'Rend' }] }, {}, { abilities: '{"str":18,"dex":16}' }, { abilityScores: { str: 18, dex: 16 }, abilities: [{ name: 'Rend' }] }],
    // A small change is not a change from one to the other.
    ['pf2e-srd', 'monster', { abilityMods: { str: 9, dex: 5, con: 8, perception: 20 } }, {}, { abilities: '{"str":10,"dex":5,"con":8,"perception":20}' }, { abilityMods: { str: 10, dex: 5, con: 8, perception: 20 } }],
    ['pf2e-srd', 'monster', { abilityScores: { dexterity: 12 } }, {}, { abilities: '{"dexterity":8}' }, { abilityScores: { dexterity: 8 } }],
    // What the game cannot use under another name does not hide the new value.
    ['pf2e-srd', 'monster', { abilityMods: {}, level: 1 }, { abilities: '' }, { abilities: '{"str":4}' }, { abilities: { str: 4 }, level: 1 }],
    ['osric', 'monster', { armorClass: '5', hp: 9 }, {}, { ac: '4' }, { ac: 4, hp: 9 }],
    // In Starforged the rating is a rank, which is a word.
    ['ironsworn-starforged', 'monster', { rank: 'dangerous', nature: 'Monster' }, { cr: 'dangerous' }, { cr: '4' }, { rank: 4, nature: 'Monster' }],
    ['ironsworn-starforged', 'monster', { rank: 'dangerous', nature: 'Monster' }, {}, { cr: 'formidable' }, { rank: 'formidable', nature: 'Monster' }],
    ['ironsworn-starforged', 'monster', { nature: 'Monster' }, { cr: '' }, { cr: 'epic' }, { nature: 'Monster', challengeRating: 'epic' }],
    ['', 'monster', { rank: 'captain', cr: 3 }, { cr: '3' }, { cr: '4' }, { rank: 'captain', cr: 4 }],
    ['ironsworn-starforged', 'monster', { tactics: ['Hide'], actions: ['Hide'] }, { actions: '["Hide"]' }, { actions: '["Leap"]' }, { tactics: ['Leap'], actions: ['Hide'] }],
  ] as const) {
    const result = edit(game, type, before, changes);
    expect.soft(result.shown, JSON.stringify(before)).toMatchObject(shown);
    expect.soft(result.data, JSON.stringify(before)).toEqual(after ?? before);
  }
});

test('ability scores typed in the form are read by the game', () => {
  const typed = { strength: 18, dexterity: 18 };
  for (const ruleSystem of ['', 'pathfinder-1e', 'starfinder-1e', 'pf2e-srd', 'archmage', 'open-legend', 'osric', 'swords-wizardry']) {
    const result = serializeHomebrewEditor({ ...base, type: 'monster' }, { abilities: JSON.stringify(typed) }, false, { ruleSystem });
    expect(result.ok && ruleSystemAdapter(ruleSystem).mapStatblock(result.value.data as Record<string, unknown>).abilityScores, ruleSystem).toEqual(typed);
  }
});

test('scores typed over modifiers, and modifiers over scores, give the right bonus', () => {
  for (const ruleSystem of ['pf2e-srd', 'sf2e-srd']) {
    for (const [before, dexterity, bonus] of [
      [{ abilityMods: { dexterity: 3 } }, 16, 3],
      [{ abilityMods: { dexterity: 3 } }, 4, 4],
      [{ abilityScores: { dexterity: 16 } }, 4, 4],
      [{ abilityScores: { dexterity: 16 } }, 18, 4],
      [{}, 16, 3],
    ] as const) {
      const result = serializeHomebrewEditor({ ...base, type: 'monster', dataJson: JSON.stringify(before) }, { abilities: JSON.stringify({ dexterity }) }, false, { ruleSystem });
      const data = result.ok ? (result.value.data as Record<string, unknown>) : {};
      const checks = creatureCheckCatalogForAdapter(ruleSystemAdapter(ruleSystem), { data });
      expect(checks.find((check) => check.id === 'ability:DEX')?.modifier, `${JSON.stringify(before)} -> ${dexterity}`).toBe(bonus);
    }
  }
});

test('switching between the raw text and the fields loses nothing typed in either', () => {
  const typed = editedHomebrewData({ type: 'monster', dataJson: '{"ac":12,"senses":"sight"}' }, { ac: '13' }, false, undefined);
  expect(typed.ok && typed.data).toEqual({ ac: 13, senses: 'sight' });
  expect(homebrewFormFields({ ac: 14 }, undefined)).toMatchObject({ ac: '14', hp: '' });
  expect(editedHomebrewData({ type: 'monster', dataJson: '{' }, {}, true, undefined).ok).toBe(false);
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
