import {
  CampaignLibraryMonsterCreate,
  CombatantStatblock,
  Pf2eAdapter,
  isResolvableSpec,
  ruleSystemAdapter,
  statblockFromRuleEntry,
} from '@campfire/schema';
import open5e from '../fixtures/open5e-srd-5.2-creatures.json';
import open5e51 from '../fixtures/open5e-srd-5.1-creatures.json';
import srdActions from '../fixtures/open5e-srd-actions.json';
import starforged from '../fixtures/datasworn-starforged-sample.json';
import { mapCreature } from '../../src/modules/rules/open5e-importer';
import { mapDataswornSection } from '../../src/modules/rules/datasworn-importer';

type Data = Record<string, unknown>;
const quiet = { warn: () => undefined, info: () => undefined };
const dnd = ruleSystemAdapter('open5e-srd');

function importedCreature(name: string): Data {
  const row = ([...open5e.results, ...open5e51.results] as Data[]).find((r) => r.name === name);
  if (!row) throw new Error(`fixture has no ${name}`);
  return JSON.parse(mapCreature(row).dataJson!) as Data;
}
const reasons = (gaps: Array<{ field: string; reason: string }>, reason: string) => gaps.filter((g) => g.reason === reason).map((g) => g.field);

describe('copying a compendium monster into the campaign library (issue #2229)', () => {
  // Pins why the browser could not simply post the imported data: the two shapes differ.
  it('needs a conversion: raw imported data is not a valid library statblock', () => {
    const raw = importedCreature('Adult Black Dragon');
    expect(CampaignLibraryMonsterCreate.safeParse({ name: 'Adult Black Dragon', statblock: raw }).success).toBe(false);
  });

  it('keeps the armor class and hit points of a creature that has no attacks', () => {
    const { statblock } = statblockFromRuleEntry(importedCreature('Giant Fly'), dnd, 'open5e-srd');
    expect(statblock).toMatchObject({ ac: 11, hp: 19 });
    expect(statblock.actions).toEqual([]);
  });

  it('keeps every number, action and word of a real Open5e statblock', () => {
    const data = importedCreature('Adult Black Dragon');
    const { statblock, notCopied } = statblockFromRuleEntry(data, dnd, 'open5e-srd');

    expect(statblock).toMatchObject({
      ac: 19,
      hp: 195,
      abilityScores: { STR: 23, DEX: 14, CON: 21, INT: 14, WIS: 13, CHA: 19 },
    });
    const source = [data.actions, data.reactions, data.legendaryActions, data.specialAbilities].flat() as Array<{ name: string; desc: string }>;
    expect(statblock.actions.map((a) => a.name)).toEqual(source.map((a) => a.name));
    for (const [i, action] of source.entries()) expect(statblock.actions[i].notes).toContain(action.desc);

    const rend = statblock.actions.find((a) => a.name === 'Rend')!;
    expect(rend).toMatchObject({ toHit: '+11', damage: '2d6 + 6 Slashing + 1d8 Acid' });
    expect(rend.spec?.outcomes.hit?.damage).toEqual([
      expect.objectContaining({ formula: '2d6', flat: 6, type: 'slashing' }),
      expect.objectContaining({ formula: '1d8', flat: 0, type: 'acid' }),
    ]);
    expect(isResolvableSpec(rend.spec)).toBe(true);
    expect(statblock.actions.filter((a) => a.kind === 'legendary').map((a) => a.name)).toEqual(['Cloud of Insects', 'Frightful Presence', 'Pounce']);
    // Its damage is only in the rules text, which the importer reads (issue #2245).
    expect(statblock.actions.find((a) => a.name === 'Acid Breath')?.spec).toMatchObject({
      mode: 'save',
      uses: { recharge: 'recharge-5-6' },
      outcomes: { failure: { damage: [{ formula: '12d8', type: 'acid' }] }, success: { halfDamage: true } },
    });

    expect(reasons(notCopied, 'missing')).toEqual([]);
    expect(reasons(notCopied, 'shortened')).toEqual([]);
    expect(reasons(notCopied, 'unsupported')).toEqual(expect.arrayContaining(['size', 'speed', 'saves', 'damage_immunities']));
  });

  it('leaves blank what a real Starforged creature does not have, and says so', () => {
    const npc = mapDataswornSection(starforged as unknown as Parameters<typeof mapDataswornSection>[0], 'npcs', quiet).entries[0];
    const data = JSON.parse(npc.dataJson!) as Data;
    const { statblock, notCopied } = statblockFromRuleEntry(data, ruleSystemAdapter('ironsworn-starforged'), 'ironsworn-starforged');
    expect(statblock).toMatchObject({ ac: null, hp: null, abilityScores: {} });
    expect(reasons(notCopied, 'missing')).toEqual(['armorClass', 'hitPoints', 'abilityScores']);
    // Features and tactics are plain sentences in this game; none may be lost or renamed "Action".
    const sentences = [...(data.tactics as string[]), ...(data.features as string[])];
    expect(sentences.length).toBeGreaterThan(0);
    expect(statblock.actions.map((a) => a.notes)).toEqual(sentences);
  });

  it('turns Pathfinder 2e modifiers into scores that give the same modifier, and keeps a high armor class', () => {
    // Hand-written in the shape the PF2e importer stores; not published content.
    const data = { level: 20, ac: 47, hp: 400, perception: 36, abilityMods: { strength: 9, dexterity: -1 }, specialAbilities: [{ name: 'jaws +38', desc: '' }] };
    const { statblock, notCopied } = statblockFromRuleEntry(data, Pf2eAdapter, 'pf2e');
    expect(statblock).toMatchObject({ ac: 47, hp: 400, abilityScores: { STR: 28, DEX: 8 } });
    expect(Pf2eAdapter.abilityModifier(statblock.abilityScores.STR)).toBe(9);
    expect(Pf2eAdapter.abilityModifier(statblock.abilityScores.DEX)).toBe(-1);
    expect(statblock.actions.map((a) => a.name)).toEqual(['jaws +38']);
    expect(reasons(notCopied, 'unsupported')).toContain('perception');
    // An entry that already holds scores keeps them.
    expect(statblockFromRuleEntry({ abilityScores: { strength: 18 } }, Pf2eAdapter, 'pf2e').statblock.abilityScores).toEqual({ STR: 18 });
  });

  it('keeps a text-only attack section, and reports what does not fit instead of failing', () => {
    const archmage = statblockFromRuleEntry({ ac: 18, hp: 36, attacks: 'Club +7 vs. AC: 5 damage' }, ruleSystemAdapter('archmage-srd'), 'archmage-srd');
    expect(archmage.statblock.actions).toEqual([expect.objectContaining({ name: 'Attacks', notes: 'Club +7 vs. AC: 5 damage' })]);

    const long = statblockFromRuleEntry(
      {
        armorClass: 'see text',
        hitPoints: 10,
        abilityScores: { strength: 10 },
        actions: [
          { name: 'Rant', desc: 'x'.repeat(2500) },
          { name: 'Odd Dice', desc: 'Still readable.', attackBonus: 4, damage: [{ expression: `1d6 ${'+ 1d6 '.repeat(20)}`, type: 'fire' }] },
          { name: 'Wing Buffet', desc: 'Whoosh.', legendaryActionCost: 2 },
        ],
      },
      dnd,
      'open5e-srd',
    );
    expect(long.notCopied).toContainEqual({ field: 'armorClass', reason: 'unstorable', value: 'see text' });
    expect(reasons(long.notCopied, 'shortened')).toEqual(['action: Rant', 'action: Odd Dice']);
    expect(long.statblock.ac).toBeNull();
    expect(long.statblock.actions[1]).toMatchObject({ name: 'Odd Dice', notes: expect.stringMatching(/^Still readable\.\nAttack bonus: 4\nDamage: 1d6 \+ 1d6/) });
    expect(long.statblock.actions[2].notes).toBe('(Costs 2 legendary actions) Whoosh.');
  });

  // Shapes from the review of #2236. The Goblin is what the old-school importer stores.
  it('reads attack details printed as plain text', () => {
    const goblin = statblockFromRuleEntry({ armorClass: 14, attacks: [{ name: 'Weapon', damage: '1d6' }] }, ruleSystemAdapter('basic-fantasy'), 'basic-fantasy');
    expect(goblin.statblock.actions).toEqual([expect.objectContaining({ name: 'Weapon', damage: '1d6', notes: '' })]);

    const { statblock, notCopied } = statblockFromRuleEntry(
      { kac: 15, actions: [{ name: 'Slam', attack: '+11', damage: '1d6+7 B' }, { name: 'Claw', attack: '+9', damage: '2d4 plus grab' }, { name: 'Volley', attack: '+9/+4', damage: '1d8' }] },
      ruleSystemAdapter('starfinder'),
      'starfinder',
    );
    const [slam, claw, volley] = statblock.actions;
    expect(slam).toMatchObject({ toHit: '+11', damage: '1d6+7 bludgeoning', notes: '' });
    expect(slam.spec?.outcomes.hit?.damage).toEqual([expect.objectContaining({ formula: '1d6', flat: 7, type: 'bludgeoning' })]);
    // Not one plain roll: shown as printed, and never rolled as an attack that leaves it out.
    expect(claw).toMatchObject({ toHit: '+9', damage: '2d4 plus grab' });
    expect(claw.spec).toBeUndefined();
    expect(volley).toMatchObject({ toHit: '', damage: '1d8', notes: 'Attack: +9/+4' });
    expect(notCopied.filter((g) => g.field.startsWith('action'))).toEqual([{ field: 'action: Claw', reason: 'rollByHand' }]);
  });

  it('never drops an action field silently, whatever it is called', () => {
    const { statblock, notCopied } = statblockFromRuleEntry(
      {
        actions: [
          { name: 'Jaws', bonus: 38, damage: '4d10+18 piercing', traits: ['reach 15 feet', 'magical'], onCritical: { effect: 'bleed' } },
          { name: 'Curse', description: 'A hex.', bonus: 2, save_dc: 15, rangeText: '30 feet', empty: null },
          { name: 'Pact', desc: 'x', attackBonus: 3, usage: { type: 'MOONRISE', param: 3 }, damage: [{ expression: '1d6', type: 'fire' }, { dice: '2d6' }] },
        ],
      },
      Pf2eAdapter,
      'pf2e',
    );
    expect(statblock.actions[0]).toMatchObject({ toHit: '+38', damage: '4d10+18 piercing', notes: 'Traits: reach 15 feet, magical' });
    // A save with no stated ability is not turned into a Dexterity save.
    expect(statblock.actions[1]).toMatchObject({ toHit: '', notes: '(DC 15 save) A hex.\nBonus: 2\nRange text: 30 feet' });
    expect(statblock.actions[1].spec).toBeUndefined();
    // Half its damage is unreadable, so it is not offered as a one-click attack.
    expect(statblock.actions[2]).toMatchObject({ toHit: '+3', damage: '1d6 fire' });
    expect(statblock.actions[2].spec).toBeUndefined();
    expect(notCopied.filter((g) => g.field.startsWith('action'))).toEqual([
      { field: 'action: Jaws (On critical)', reason: 'unsupported' },
      { field: 'action: Pact', reason: 'rollByHand' },
      { field: 'action: Pact (Usage)', reason: 'unsupported' },
      { field: 'action: Pact (Damage)', reason: 'unsupported' },
    ]);
  });

  // Open5e names the Assassin's poison damage without dice, and gives no dice at all for the Acolyte.
  // The importer completes both from the rules text (issue #2245).
  it.each([
    ['Assassin', 'Shortsword', '+7', [{ formula: '1d6', flat: 4, type: 'piercing' }, { formula: '5d6', flat: 0, type: 'poison' }]],
    ['Acolyte', 'Club', '+2', [{ formula: '1d4', flat: 0, type: 'bludgeoning' }]],
  ])('keeps a complete one-click attack for the real %s', (creature, attack, toHit, damage) => {
    const { statblock, notCopied } = statblockFromRuleEntry(importedCreature(creature), dnd, 'open5e-srd');
    const copied = statblock.actions.find((a) => a.name === attack)!;
    expect(copied.toHit).toBe(toHit);
    expect(copied.spec?.outcomes.hit?.damage).toEqual(damage.map((part) => expect.objectContaining(part)));
    expect(reasons(notCopied, 'rollByHand')).toEqual([]);
  });

  it('offers no one-click attack when the importer could not complete the damage, and says so', () => {
    // Real SRD 5.2 action: poison has no dice in the data, and its text has an unusual wording.
    const row = { name: 'Swarm of Venomous Snakes', actions: [srdActions.actions['srd-2024_swarm-of-venomous-snakes/Bites']] };
    const { statblock, notCopied } = statblockFromRuleEntry(JSON.parse(mapCreature(row).dataJson!) as Data, dnd, 'open5e-srd');
    expect(statblock.actions[0]).toMatchObject({ toHit: '+6', notes: expect.stringContaining('10 (3d6) Poison damage') });
    expect(statblock.actions[0].spec).toBeUndefined();
    expect(reasons(notCopied, 'rollByHand')).toEqual(['action: Bites']);
  });

  it('offers no one-click attack when the damage is only in the rules text, and says so', () => {
    // No structured damage and no named damage type: only the text shows that something is missing.
    const action = { name: 'Crush', desc: 'Hit: The target takes 10 (3d6) force damage.', attackBonus: 5, attacks: [{ damage_type: null, extra_damage_type: null }] };
    const { statblock, notCopied } = statblockFromRuleEntry({ actions: [action] }, dnd, 'open5e-srd');
    expect(statblock.actions[0]).toMatchObject({ toHit: '+5', notes: action.desc });
    expect(statblock.actions[0].spec).toBeUndefined();
    expect(reasons(notCopied, 'rollByHand')).toEqual(['action: Crush']);
  });

  it('keeps the one-click roll of an attack that deals no damage or states all of it', () => {
    const type = { name: 'Piercing', key: 'piercing' };
    const { statblock, notCopied } = statblockFromRuleEntry(
      {
        actions: [
          { name: 'Web', desc: 'Hit: The target is restrained for 1d4 hours.', attackBonus: 5, attacks: [{ damage_type: null, extra_damage_type: null }] },
          { name: 'Bite', desc: 'Hit: 5 (1d6 + 2) piercing damage.', attackBonus: 5, damage: [{ expression: '1d6+2', type: 'Piercing' }], attacks: [{ damage_type: type, damage_die_count: 1, damage_die_type: 'D6' }] },
        ],
      },
      dnd,
      'open5e-srd',
    );
    expect(statblock.actions.map((a) => a.spec?.mode)).toEqual(['attack', 'attack']);
    expect(reasons(notCopied, 'rollByHand')).toEqual([]);
  });

  it('joins separate damage fields into one roll, or leaves the roll to the DM', () => {
    const { statblock, notCopied } = statblockFromRuleEntry(
      {
        actions: [
          { name: 'Bite', attack_bonus: 8, damage_dice: '2d6', damage_bonus: 5, damage_type: 'Piercing' },
          { name: 'Claw', attack_bonus: 8, damage: '2d6+5', damage_type: 'slashing' },
          { name: 'Flame', attackBonus: 8, damage: '2d6+5', extraDamage: '1d6 fire' },
          { name: 'Storm', attackBonus: 8, damage_dice: '2d6+1d8', damage_bonus: 5 },
        ],
      },
      dnd,
      'open5e-srd',
    );
    const [bite, claw, flame, storm] = statblock.actions;
    expect(bite.spec?.outcomes.hit?.damage).toEqual([expect.objectContaining({ formula: '2d6', flat: 5, type: 'piercing' })]);
    expect(claw.spec?.outcomes.hit?.damage).toEqual([expect.objectContaining({ formula: '2d6', flat: 5, type: 'slashing' })]);
    expect([bite.notes, claw.notes]).toEqual(['', '']);
    expect(flame).toMatchObject({ toHit: '+8', damage: '2d6+5', notes: 'Extra damage: 1d6 fire' });
    expect(storm).toMatchObject({ toHit: '+8', notes: 'Damage dice: 2d6+1d8\nDamage bonus: 5' });
    expect([flame.spec, storm.spec]).toEqual([undefined, undefined]);
    expect(reasons(notCopied, 'rollByHand')).toEqual(['action: Flame', 'action: Storm']);
  });

  it('keeps every detail of a saving throw, and never halves damage the source says a success avoids', () => {
    const poison = (name: string, savingThrow: object) => ({ name, desc: 'Poison.', damage: '2d8 poison', savingThrow: { dc: 12, ability: 'con', ...savingThrow } });
    const { statblock, notCopied } = statblockFromRuleEntry(
      {
        actions: [
          poison('Spit', { onSuccess: 'none', effect: 'Poisoned 1 hour' }),
          poison('Cloud', { onSuccess: 'half damage', area: { size: 20 } }),
          poison('Gas', {}),
          poison('Spores', { onSuccess: 'quarter damage' }),
        ],
      },
      dnd,
      'open5e-srd',
    );
    const [spit, cloud, gas, spores] = statblock.actions;
    expect(spit.notes).toBe('Poison.\nSaving throw on success: none\nSaving throw effect: Poisoned 1 hour');
    expect(spit.spec?.outcomes.failure?.damage).toHaveLength(1);
    expect(spit.spec?.outcomes.success?.halfDamage ?? false).toBe(false);
    expect(cloud.spec?.outcomes.success?.halfDamage).toBe(true);
    expect(gas.spec?.outcomes.success?.halfDamage).toBe(true);
    // A result the roll cannot show is left to the DM.
    expect(spores.spec).toBeUndefined();
    expect(notCopied.filter((g) => g.field.startsWith('action'))).toEqual([
      { field: 'action: Cloud (Saving throw area)', reason: 'unsupported' },
      { field: 'action: Spores', reason: 'rollByHand' },
    ]);
  });

  it('charges the full cost of a legendary action, as on the real Lich', () => {
    const { statblock } = statblockFromRuleEntry(importedCreature('Lich'), dnd, 'open5e-srd');
    const disrupt = statblock.actions.find((a) => a.name === 'Disrupt Life')!;
    expect(disrupt.spec?.cost).toEqual({ slot: 'legendary', count: 3 });
    expect(disrupt.notes).toMatch(/^\(Costs 3 legendary actions\) /);
  });

  it('keeps a recharge that Open5e publishes as plain RECHARGE, and marks bonus actions', () => {
    // The SRD 5.2 Medusa's usage shape; 13 live SRD 5.2 actions use it.
    const row = { name: 'Medusa', armor_class: 15, hit_points: 127, actions: [{ name: 'Petrifying Gaze', desc: 'Constitution Saving Throw: DC 13.', action_type: 'BONUS_ACTION', usage_limits: { type: 'RECHARGE', param: 5 } }] };
    const data = JSON.parse(mapCreature(row).dataJson!) as { actions: Array<Record<string, unknown>> };
    expect(data.actions[0].usage).toMatchObject({ type: 'recharge', min: 5, max: 6, label: 'Recharge 5–6' });
    // A pack installed before this fix stored the raw limit, with no label.
    const older = { ...data, actions: [{ ...data.actions[0], usage: { type: 'RECHARGE', param: 5 } }] };
    for (const source of [data, older]) {
      const { statblock, notCopied } = statblockFromRuleEntry(source, dnd, 'open5e-srd');
      expect(statblock.actions[0].notes).toMatch(/^\(Bonus action; Recharge 5–6\) Constitution/);
      expect(notCopied.filter((g) => g.field.startsWith('action'))).toEqual([]);
    }
    const rolled = statblockFromRuleEntry({ actions: [{ name: 'Breath', attackBonus: 5, usage: { type: 'RECHARGE', param: 6 } }] }, dnd, 'open5e-srd');
    expect(rolled.statblock.actions[0].spec?.uses.recharge).toBe('recharge-6-6');
  });

  it('gives the real value when the source has a number a statblock cannot hold', () => {
    const { statblock, notCopied } = statblockFromRuleEntry({ armorClass: -8, hitPoints: '9 HD', abilityScores: { strength: '18/00', dexterity: 12 } }, ruleSystemAdapter('osric'), 'osric');
    expect(statblock).toMatchObject({ ac: null, hp: null, abilityScores: { DEX: 12 } });
    expect(notCopied).toEqual([
      { field: 'armorClass', reason: 'unstorable', value: '-8' },
      { field: 'hitPoints', reason: 'unstorable', value: '9 HD' },
      { field: 'strength', reason: 'unstorable', value: '18/00' },
    ]);
    // The old-school adapter returns nothing for text, but the source still had a value.
    const text = statblockFromRuleEntry({ armorClass: '5 [14]', hitPoints: 4 }, ruleSystemAdapter('osric'), 'osric');
    expect(text.notCopied).toContainEqual({ field: 'armorClass', reason: 'unstorable', value: '5 [14]' });
  });

  it('still reads library rows saved before credits existed', () => {
    const old = CombatantStatblock.parse({ ac: 15, abilityScores: { STR: 12 }, actions: [] });
    expect(old.provenance).toBeUndefined();
  });
});
