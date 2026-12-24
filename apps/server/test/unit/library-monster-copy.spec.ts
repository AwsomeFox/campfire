import {
  CampaignLibraryMonsterCreate,
  CombatantStatblock,
  Pf2eAdapter,
  isResolvableSpec,
  ruleSystemAdapter,
  statblockFromRuleEntry,
} from '@campfire/schema';
import open5e from '../fixtures/open5e-srd-5.2-creatures.json';
import starforged from '../fixtures/datasworn-starforged-sample.json';
import { mapCreature } from '../../src/modules/rules/open5e-importer';
import { mapDataswornSection } from '../../src/modules/rules/datasworn-importer';

type Data = Record<string, unknown>;
const quiet = { warn: () => undefined, info: () => undefined };
const dnd = ruleSystemAdapter('open5e-srd');

function importedCreature(name: string): Data {
  const row = (open5e.results as Data[]).find((r) => r.name === name);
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
    // The recharge has no working field on an action without a structured roll, so it stays in the text.
    expect(statblock.actions.find((a) => a.name === 'Acid Breath')?.notes).toMatch(/^\(Recharge 5–6\) /);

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
    expect(reasons(long.notCopied, 'missing')).toEqual(['armorClass']);
    expect(reasons(long.notCopied, 'shortened')).toEqual(['action: Rant', 'action: Odd Dice']);
    expect(long.statblock.ac).toBeNull();
    expect(long.statblock.actions[1]).toMatchObject({ name: 'Odd Dice', notes: 'Still readable.' });
    expect(long.statblock.actions[2].notes).toBe('(Costs 2 legendary actions) Whoosh.');
  });

  it('still reads library rows saved before credits existed', () => {
    const old = CombatantStatblock.parse({ ac: 15, abilityScores: { STR: 12 }, actions: [] });
    expect(old.provenance).toBeUndefined();
  });
});
