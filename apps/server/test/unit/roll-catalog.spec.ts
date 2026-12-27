import {
  Dnd5eAdapter,
  Pf2eAdapter,
  Pathfinder1eAdapter,
  Sf2eAdapter,
  listRuleSystemAdapters,
  ruleSystemAdapter,
  checkCatalogForAdapter,
  creatureCheckCatalogForAdapter,
  CreatureCheckRollRequest,
  findCheckInCatalog,
  neutralCheckCatalog,
  dnd5eProficiencyBonus,
  formatCheckBreakdown,
  checkRollExpr,
  filterCheckCatalog,
  hasInitiativeRollForAdapter,
  hasNeutralD20ChecksForAdapter,
  sortCheckCatalog,
  DND5E_SKILLS,
  type CheckCatalogCharacter,
  type RuleSystemAdapter,
} from '@campfire/schema';
import { characterInitiativeBreakdown } from '../../src/modules/encounters/encounters.logic';

describe('creature roll catalog — adapter-derived statblocks (issue #1314)', () => {
  it('uses 5e score mapping for abilities but only publishes supplied save/skill modifiers', () => {
    const catalog = creatureCheckCatalogForAdapter(Dnd5eAdapter, {
      data: { abilityScores: { strength: 8, dexterity: 14 }, saves: { dex: 4 }, skills: { stealth: 6 } },
    });
    expect(catalog.find((check) => check.id === 'ability:STR')?.modifier).toBe(-1);
    expect(catalog.find((check) => check.id === 'ability:DEX')?.modifier).toBe(2);
    expect(catalog.find((check) => check.id === 'save:dex')?.modifier).toBe(4);
    expect(catalog.find((check) => check.id === 'skill:stealth')?.modifier).toBe(6);
    expect(catalog.some((check) => check.id === 'save:str')).toBe(false);
  });

  it('accepts Open5e\'s plural skill_mods alias', () => {
    const catalog = creatureCheckCatalogForAdapter(Dnd5eAdapter, {
      data: { skill_mods: { stealth: 6 } },
    });
    expect(catalog.find((check) => check.id === 'skill:stealth')?.modifier).toBe(6);
  });

  it('uses PF2e creature modifiers directly and does not offer advantage', () => {
    const catalog = creatureCheckCatalogForAdapter(Pf2eAdapter, {
      data: { abilityMods: { strength: 4, dexterity: 2 }, perception: 11, saves: { fortitude: 11 }, skills: { athletics: 12 } },
    });
    expect(catalog.find((check) => check.id === 'ability:STR')?.modifier).toBe(4);
    expect(catalog.find((check) => check.id === 'save:fortitude')?.modifier).toBe(11);
    expect(catalog.find((check) => check.id === 'skill:athletics')?.supportsDegrees).toBe(true);
    expect(catalog.some((check) => check.id === 'ability:PERCEPTION')).toBe(false);
    expect(catalog.every((check) => !check.supportsAdvantage)).toBe(true);
  });

  it('does not turn native Pathfinder initiative metadata into an ability check', () => {
    const catalog = creatureCheckCatalogForAdapter(Pathfinder1eAdapter, {
      data: { abilityScores: { strength: 14 }, initiative: 7 },
    });
    expect(catalog.find((check) => check.id === 'ability:STR')?.modifier).toBe(2);
    expect(catalog.some((check) => check.id === 'ability:INITIATIVE')).toBe(false);
  });

  it('keeps inline statblock ability scores as scores and reads flat Open5e save fields', () => {
    const catalog = creatureCheckCatalogForAdapter(Pf2eAdapter, {
      data: { abilityScores: { strength: 10 }, dexterity_save: 4 },
      abilityRepresentation: 'score',
    });
    expect(catalog.find((check) => check.id === 'ability:STR')?.modifier).toBe(0);
    expect(catalog.find((check) => check.id === 'save:dexterity')?.modifier).toBe(4);
  });

  it('canonicalizes save aliases before preserving nested save precedence over flat fields', () => {
    const catalog = creatureCheckCatalogForAdapter(Dnd5eAdapter, {
      data: { saves: { dex: 4 }, dexterity_save: 7 },
    });
    expect(catalog.filter((check) => check.category === 'save')).toEqual([
      expect.objectContaining({ id: 'save:dex', modifier: 4 }),
    ]);
  });

  it('bounds generated creature ids so every catalog option is accepted by the roll request', () => {
    const longSkill = `ancient_${'shadow_'.repeat(12)}lore`;
    const similarlyPrefixedSkill = `${longSkill}_beyond_the_known_realm`;
    const longSave = `eldritch_${'will_'.repeat(14)}save`;
    const catalog = creatureCheckCatalogForAdapter(Dnd5eAdapter, {
      data: { skills: { [longSkill]: 9, [similarlyPrefixedSkill]: 8 }, saves: { [longSave]: 7 } },
    });

    const generated = catalog.filter((check) => check.category === 'skill' || check.category === 'save');
    expect(generated).toHaveLength(3);
    expect(new Set(generated.map((check) => check.id)).size).toBe(generated.length);
    for (const check of generated) {
      expect(check.id).toHaveLength(60);
      expect(CreatureCheckRollRequest.safeParse({ checkId: check.id }).success).toBe(true);
    }
  });

  it('deduplicates skill keys that normalize to the same id', () => {
    const catalog = creatureCheckCatalogForAdapter(Dnd5eAdapter, {
      data: { skills: { Stealth: 6, stealth: 2 } },
    });

    expect(catalog.filter((check) => check.category === 'skill')).toEqual([
      expect.objectContaining({ id: 'skill:stealth', modifier: 6 }),
    ]);
  });
});

/**
 * Roll catalog (issue #415). The adapter owns an encounter/sheet ROLL CATALOG so an ordinary
 * unproficient check rolls inline with the correct modifier, non-5e systems use their own
 * math, and the sheet + encounter share one authoritative source. These tests are the
 * per-ruleset fixtures the acceptance criteria call for, plus the transparent-breakdown and
 * unproficient-skill guarantees.
 */

// A representative 5e character fixture: DEX 16 (+3), STR 14 (+2), proficient in Athletics
// and Stealth (expertise), proficient in DEX + WIS saves, level 5 (proficiency bonus +3).
const FIVE_E_CHAR: CheckCatalogCharacter = {
  level: 5,
  stats: { STR: 14, DEX: 16, CON: 12, INT: 10, WIS: 13, CHA: 8 },
  saveProficiencies: ['DEX', 'WIS'],
  skills: { Athletics: 'proficient', Stealth: 'expertise' },
};

describe('roll catalog — D&D 5e', () => {
  const catalog = checkCatalogForAdapter(Dnd5eAdapter, FIVE_E_CHAR);

  it('includes EVERY 5e skill, proficient and unproficient', () => {
    const skillIds = catalog.filter((c) => c.category === 'skill').map((c) => c.label).sort();
    expect(skillIds).toEqual(DND5E_SKILLS.map((s) => s.name).sort());
    expect(skillIds).toHaveLength(18);
  });

  it('rolls an UNPROFICIENT skill at the bare ability modifier', () => {
    // Acrobatics (DEX 16 -> +3), not proficient: modifier is +3, no proficiency term.
    const acro = findCheckInCatalog(Dnd5eAdapter, FIVE_E_CHAR, 'skill:Acrobatics')!;
    expect(acro.modifier).toBe(3);
    expect(acro.proficiency).toBeNull();
    expect(acro.favorite).toBe(false);
    expect(checkRollExpr(acro, 'normal')).toBe('1d20+3');
  });

  it('adds the fixed proficiency bonus to a proficient skill with a transparent breakdown', () => {
    // Athletics (STR 14 -> +2) proficient at level 5 (pb +3): +2 +3 = +5.
    const ath = findCheckInCatalog(Dnd5eAdapter, FIVE_E_CHAR, 'skill:Athletics')!;
    expect(ath.modifier).toBe(5);
    expect(ath.favorite).toBe(true);
    expect(formatCheckBreakdown(ath)).toBe('STR +2, proficient +3 = +5');
  });

  it('doubles proficiency for expertise', () => {
    // Stealth (DEX +3) expertise at level 5 (pb +3, doubled +6): +3 +6 = +9.
    const stealth = findCheckInCatalog(Dnd5eAdapter, FIVE_E_CHAR, 'skill:Stealth')!;
    expect(stealth.modifier).toBe(9);
    expect(formatCheckBreakdown(stealth)).toBe('DEX +3, expertise +6 = +9');
  });

  it('computes saves with and without proficiency', () => {
    const dexSave = findCheckInCatalog(Dnd5eAdapter, FIVE_E_CHAR, 'save:DEX')!;
    expect(dexSave.modifier).toBe(6); // +3 DEX + 3 proficient
    expect(dexSave.favorite).toBe(true);
    const strSave = findCheckInCatalog(Dnd5eAdapter, FIVE_E_CHAR, 'save:STR')!;
    expect(strSave.modifier).toBe(2); // +2 STR, no proficiency
    expect(strSave.favorite).toBe(false);
  });

  it('offers initiative and ability checks; supports advantage; no degrees', () => {
    const init = findCheckInCatalog(Dnd5eAdapter, FIVE_E_CHAR, 'initiative')!;
    expect(init.modifier).toBe(3); // DEX +3
    expect(checkRollExpr(init, 'advantage')).toBe('2d20kh1+3');
    expect(checkRollExpr(init, 'disadvantage')).toBe('2d20kl1+3');
    expect(catalog.every((c) => c.supportsDegrees === false)).toBe(true);
    expect(catalog.every((c) => c.supportsAdvantage === true)).toBe(true);
  });

  it('matches dnd5eProficiencyBonus scaling', () => {
    expect(dnd5eProficiencyBonus(1)).toBe(2);
    expect(dnd5eProficiencyBonus(5)).toBe(3);
    expect(dnd5eProficiencyBonus(17)).toBe(6);
  });
});

describe('roll catalog — PF2e (level + rank, degrees of success)', () => {
  // Level 5 PF2e char, DEX 16 (+3), trained in Acrobatics, WIS 14 (+2).
  const pf2eChar: CheckCatalogCharacter = {
    level: 5,
    stats: { STR: 10, DEX: 16, CON: 12, INT: 10, WIS: 14, CHA: 10 },
    saveProficiencies: ['DEX'],
    skills: { Acrobatics: 'proficient' },
  };
  const catalog = checkCatalogForAdapter(Pf2eAdapter, pf2eChar);

  it('adds LEVEL plus the rank bonus to a trained skill', () => {
    // Acrobatics: DEX +3, level 5, trained +2 => +10.
    const acro = findCheckInCatalog(Pf2eAdapter, pf2eChar, 'skill:Acrobatics')!;
    expect(acro.modifier).toBe(10);
    expect(formatCheckBreakdown(acro)).toBe('DEX +3, level +5, trained +2 = +10');
  });

  it('leaves an untrained skill at the bare ability modifier (no level)', () => {
    const athletics = findCheckInCatalog(Pf2eAdapter, pf2eChar, 'skill:Athletics')!;
    expect(athletics.modifier).toBe(0); // STR +0, untrained adds nothing
    expect(athletics.proficiency).toBeNull();
  });

  it('reports degrees of success and no generic advantage', () => {
    expect(catalog.every((c) => c.supportsDegrees === true)).toBe(true);
    expect(catalog.every((c) => c.supportsAdvantage === false)).toBe(true);
    const acro = findCheckInCatalog(Pf2eAdapter, pf2eChar, 'skill:Acrobatics')!;
    // Advantage requested but unsupported -> single die.
    expect(checkRollExpr(acro, 'advantage')).toBe('1d20+10');
  });

  it('SF2e inherits the PF2e catalog math', () => {
    const sf = checkCatalogForAdapter(Sf2eAdapter, pf2eChar);
    const acro = sf.find((c) => c.id === 'skill:Acrobatics')!;
    expect(acro.modifier).toBe(10);
  });

  // Issue #2538: the skills and saves of these games, not those of D&D 5e.
  const skillsOf = (adapter: RuleSystemAdapter) =>
    Object.fromEntries(checkCatalogForAdapter(adapter, { ...pf2eChar, skills: {} }).filter((c) => c.category === 'skill').map((c) => [c.label, c.ability]));
  const PF2E = {
    Acrobatics: 'DEX', Arcana: 'INT', Athletics: 'STR', Crafting: 'INT', Deception: 'CHA', Diplomacy: 'CHA', Intimidation: 'CHA',
    Lore: 'INT', Medicine: 'WIS', Nature: 'WIS', Occultism: 'INT', Perception: 'WIS', Performance: 'CHA', Religion: 'WIS',
    Society: 'INT', Stealth: 'DEX', Survival: 'WIS', Thievery: 'DEX',
  };
  it('lists the skills of each game with their abilities', () => {
    expect(skillsOf(Pf2eAdapter)).toEqual(PF2E);
    expect(skillsOf(Sf2eAdapter)).toEqual({ ...PF2E, Computers: 'INT', Piloting: 'DEX' });
  });

  it.each([Pf2eAdapter, Sf2eAdapter])('$label has three saves, each at least trained, with level and rank', (adapter) => {
    const saves = (saveRanks?: CheckCatalogCharacter['saveRanks'], saveProficiencies: string[] = []) =>
      Object.fromEntries(
        checkCatalogForAdapter(adapter, { ...pf2eChar, saveProficiencies, saveRanks }).filter((c) => c.category === 'save').map((c) => [`${c.id} ${c.label}`, c.modifier]),
      );
    const [fort, ref, will] = ['save:CON Fortitude save', 'save:DEX Reflex save', 'save:WIS Will save'];
    // CON +1, DEX +3, WIS +2; level 5, trained +2.
    expect(saves()).toEqual({ [fort]: 8, [ref]: 10, [will]: 9 });
    // What a sheet from before the ranks says changes nothing: a marked save was trained.
    expect(saves(undefined, ['STR', 'DEX'])).toEqual({ [fort]: 8, [ref]: 10, [will]: 9 });
    expect(saves({ CON: 'expert', DEX: 'master', WIS: 'legendary' })).toEqual({ [fort]: 10, [ref]: 14, [will]: 15 });
    expect(saves({ DEX: 'untrained' })).toEqual({ [fort]: 8, [ref]: 3, [will]: 9 });
  });

  it.each([['untrained', 3], ['trained', 10], ['proficient', 10], ['expert', 12], ['expertise', 12], ['master', 14], ['legendary', 16]] as const)(
    'prices a skill at rank %s as +%i at level 5',
    (rank, modifier) => {
      expect(findCheckInCatalog(Pf2eAdapter, { ...pf2eChar, skills: { Stealth: rank } }, 'skill:Stealth')!.modifier).toBe(modifier);
    },
  );

  it('uses the rank of Perception for Perception, for initiative and in a fight', () => {
    const cases: Array<[CheckCatalogCharacter['skills'], number]> = [[{}, 9], [{ Perception: 'expertise' }, 11], [{ perception: 'master' }, 13]];
    for (const [skills, modifier] of cases) {
      const sheet = { ...pf2eChar, skills };
      expect(findCheckInCatalog(Pf2eAdapter, sheet, 'skill:Perception')!.modifier).toBe(modifier);
      expect(findCheckInCatalog(Pf2eAdapter, sheet, 'initiative')!.modifier).toBe(modifier);
      expect(characterInitiativeBreakdown(Pf2eAdapter, sheet.stats, 5, skills).modifier).toBe(modifier);
    }
  });

  it('keeps a skill of another name with its rank, until it is removed', () => {
    const sheet = { ...pf2eChar, skills: { Persuasion: 'proficient', 'Warfare Lore': 'expert', Juggling: 'trained', History: 'untrained', stealth: 'trained' } } as CheckCatalogCharacter;
    const skill = (name: string) => findCheckInCatalog(Pf2eAdapter, sheet, `skill:${name}`);
    expect(skill('Persuasion')).toMatchObject({ ability: 'CHA', modifier: 7, proficiency: 'trained' });
    expect(skill('Warfare Lore')).toMatchObject({ ability: 'INT', modifier: 9 });
    // Nothing says which ability belongs to it.
    expect(skill('Juggling')).toMatchObject({ ability: null, modifier: 7, incomplete: true });
    expect(skill('History')).toBeNull();
    expect(skill('stealth')).toBeNull();
    expect(skill('Stealth')!.modifier).toBe(10);
  });
});

describe('roll catalog — fixtures for every supported ruleset', () => {
  const char: CheckCatalogCharacter = {
    level: 3,
    stats: { STR: 12, DEX: 14, CON: 12, INT: 10, WIS: 11, CHA: 13 },
    saveProficiencies: ['DEX'],
    skills: { Stealth: 'proficient' },
  };

  const everyAdapter = listRuleSystemAdapters();
  /**
   * Split, rather than one blanket assertion, because "every ruleset has ability checks and
   * saves" is only true of the d20 systems. Ironsworn: Starforged resolves moves on a d6
   * action die and Open Legend rolls an exploding attribute pool, so the neutral
   * `d20 + modifier` entries this used to require were 5e-shaped rolls those games never
   * make — and the server resolves the catalog, so offering them PERSISTED wrong numbers to
   * the shared dice log. They now declare `hasNeutralD20Checks: false` and contribute
   * nothing until they have an adapter-owned `buildCheckCatalog`; this file's own premise is
   * that non-5e systems use their own math, so an honest empty catalog is that premise
   * enforced, not relaxed.
   */
  const d20Adapters = everyAdapter.filter((a) => hasNeutralD20ChecksForAdapter(a));
  const nonD20Adapters = everyAdapter.filter((a) => !hasNeutralD20ChecksForAdapter(a));

  it('covers every registered adapter between the two groups', () => {
    expect(d20Adapters.length + nonD20Adapters.length).toBe(everyAdapter.length);
    expect(d20Adapters.length).toBeGreaterThan(0);
    expect(nonD20Adapters.length).toBeGreaterThan(0);
  });

  it.each(d20Adapters.map((adapter) => [adapter.label, adapter] as const))(
    '%s produces a non-empty catalog with initiative, ability checks, and saves',
    (_name, adapter) => {
      const catalog = checkCatalogForAdapter(adapter, char);
      expect(catalog.length).toBeGreaterThan(0);
      expect(catalog.some((c) => c.category === 'initiative')).toBe(hasInitiativeRollForAdapter(adapter));
      expect(catalog.some((c) => c.category === 'ability')).toBe(true);
      expect(catalog.some((c) => c.category === 'save')).toBe(true);
      // Every entry carries a transparent breakdown that sums to its modifier (unless flagged incomplete).
      for (const c of catalog) {
        if (c.incomplete) continue;
        const sum = c.breakdown.reduce((acc, b) => acc + b.value, 0);
        expect(sum).toBe(c.modifier);
      }
    },
  );

  it.each(nonD20Adapters.map((adapter) => [adapter.label, adapter] as const))(
    '%s offers no d20 ability checks or saves — its own roll is not a d20',
    (_name, adapter) => {
      const catalog = checkCatalogForAdapter(adapter, char);
      expect(catalog.some((c) => c.category === 'ability')).toBe(false);
      expect(catalog.some((c) => c.category === 'save')).toBe(false);
      expect(catalog.some((c) => c.category === 'skill')).toBe(false);
      // Initiative is governed separately: a system that HAS one keeps it (Open Legend is
      // Agility-monotonic), a system with none (Starforged) contributes nothing at all.
      expect(catalog.some((c) => c.category === 'initiative')).toBe(hasInitiativeRollForAdapter(adapter));
      for (const c of catalog) {
        if (c.incomplete) continue;
        const sum = c.breakdown.reduce((acc, b) => acc + b.value, 0);
        expect(sum).toBe(c.modifier);
      }
    },
  );
});

describe('roll catalog — characterizes synthetic adapters with no buildCheckCatalog', () => {
  const homebrew: RuleSystemAdapter = {
    id: 'homebrew',
    label: 'Homebrew',
    abilityModifier: (score) => Math.floor((score - 10) / 2),
    initiativeDie: 20,
    maxLevel: Infinity,
    initiativeModifier: () => 1,
    initiativeTiebreak: () => 0,
    conditions: [],
    mapStatblock: () => ({
      size: undefined,
      creatureType: undefined,
      challengeRating: undefined,
      armorClass: undefined,
      hitPoints: undefined,
      speed: undefined,
      abilityScores: undefined,
      abilityRepresentation: 'score',
      specialAbilities: undefined,
      actions: undefined,
    }),
    monsterHitPoints: () => null,
    // no buildCheckCatalog -> falls back to neutralCheckCatalog
  };

  const char: CheckCatalogCharacter = {
    level: 2,
    stats: { MIGHT: 14, GRACE: 12 },
    saveProficiencies: ['MIGHT'],
    skills: { Climbing: 'proficient' },
  };

  it('derives ability checks from the character\'s OWN attributes (not a fixed 5e list)', () => {
    const catalog = checkCatalogForAdapter(homebrew, char);
    const abilities = catalog.filter((c) => c.category === 'ability').map((c) => c.ability).sort();
    expect(abilities).toEqual(['GRACE', 'MIGHT']);
  });

  it('flags a homebrew skill as incomplete (no governing-ability math) but still rollable', () => {
    const catalog = neutralCheckCatalog(homebrew, char);
    const climb = catalog.find((c) => c.id === 'skill:Climbing')!;
    expect(climb.incomplete).toBe(true);
    expect(checkRollExpr(climb, 'normal')).toMatch(/^1d20/);
  });

  it('uses the adapter initiative modifier', () => {
    const init = neutralCheckCatalog(homebrew, char).find((c) => c.category === 'initiative')!;
    expect(init.modifier).toBe(1);
  });

  it('characterizes real unregistered/unknown slugs: ruleSystemAdapter("homebrew") resolves to Dnd5eAdapter and produces 5e catalog', () => {
    const adapter = ruleSystemAdapter('homebrew');
    expect(adapter.id).toBe('dnd5e');
    const catalog = checkCatalogForAdapter(adapter, char);
    const abilities = catalog.filter((c) => c.category === 'ability').map((c) => c.ability).sort();
    expect(abilities).toEqual(['CHA', 'CON', 'DEX', 'INT', 'STR', 'WIS']);
  });
});

describe('roll catalog — search + ordering helpers', () => {
  const catalog = checkCatalogForAdapter(Dnd5eAdapter, FIVE_E_CHAR);

  it('filters by label, ability, or category (favorites are not the only matches)', () => {
    const stealthy = filterCheckCatalog(catalog, 'stea');
    expect(stealthy.some((c) => c.label === 'Stealth')).toBe(true);
    // A DEX search returns unproficient DEX skills too (searchable, not proficient-only).
    const dex = filterCheckCatalog(catalog, 'DEX');
    expect(dex.some((c) => c.label === 'Acrobatics')).toBe(true);
  });

  it('orders favorites (trained/proficient) first', () => {
    const sorted = sortCheckCatalog(catalog);
    const firstSkillIdx = sorted.findIndex((c) => c.category === 'skill');
    // The first skill shown must be a favorite (Athletics/Stealth), never an unproficient one.
    expect(sorted[firstSkillIdx].favorite).toBe(true);
  });
});
