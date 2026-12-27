import {
  Dnd5eAdapter,
  DND5E_ADAPTER_ID,
  DND5E_HP_MODEL,
  ruleSystemAdapter,
  listRuleSystemAdapters,
  hasDeathSavesForAdapter,
  groupCheckMajorityAdvisoryForAdapter,
  initiativeModelForAdapter,
  gridDistanceForAdapter,
  actionEconomyForAdapter,
  CONDITIONS,
  isKnownCondition,
  Pf2eAdapter,
  OpenLegendAdapter,
  OPEN_LEGEND_ADAPTER_ID,
  OPEN_LEGEND_PACK_SLUG,
  Pathfinder1eAdapter,
  StarfinderAdapter,
  Archmage13aAdapter,
  OsrAdapter,
  checkProficiencyBonusForAdapter,
  criticalDamageRuleForAdapter,
  hpModelForAdapter,
  NEUTRAL_HP_MODEL,
  xpProgressForCharacter,
  xpProgressionFromThresholds,
  xpProgressionSupported,
} from '@campfire/schema';

/**
 * Unit tests for the RuleSystemAdapter seam (issue #70). The 5e adapter captures the
 * previously-hardcoded 5e decisions — ability modifier, DEX-derived initiative, the d20
 * initiative die, the condition vocabulary, and the monster-statblock field mapping — and
 * the registry resolves it as the default for any campaign. These assert the seam produces
 * byte-for-byte the same values the inline 5e logic did.
 */
describe('RuleSystemAdapter — Dnd5eAdapter.abilityModifier', () => {
  it.each([
    [1, -5],
    [3, -4],
    [8, -1],
    [9, -1],
    [10, 0],
    [11, 0],
    [12, 1],
    [14, 2],
    [15, 2],
    [20, 5],
    [30, 10],
  ])('score %i -> modifier %i (floor((score-10)/2))', (score, mod) => {
    expect(Dnd5eAdapter.abilityModifier(score)).toBe(mod);
  });
});

describe('RuleSystemAdapter — 5e initiative derivation', () => {
  it('uses a d20 for the initiative die', () => {
    expect(Dnd5eAdapter.initiativeDie).toBe(20);
  });

  it('derives the init modifier from canonical character stats (DEX key)', () => {
    expect(Dnd5eAdapter.initiativeModifier({ STR: 10, DEX: 14, CON: 12 })).toBe(2);
    expect(Dnd5eAdapter.initiativeModifier({ DEX: 7 })).toBe(-2);
  });

  it('derives the init modifier from a raw monster abilityScores object (dexterity key)', () => {
    expect(Dnd5eAdapter.initiativeModifier({ strength: 16, dexterity: 18, constitution: 14 })).toBe(4);
  });

  it('returns 0 when the governing (DEX) score is absent or non-numeric', () => {
    expect(Dnd5eAdapter.initiativeModifier({ STR: 16 })).toBe(0);
    expect(Dnd5eAdapter.initiativeModifier({ DEX: 'nope' as unknown as number })).toBe(0);
    expect(Dnd5eAdapter.initiativeModifier({})).toBe(0);
    expect(Dnd5eAdapter.initiativeModifier(null)).toBe(0);
    expect(Dnd5eAdapter.initiativeModifier(undefined)).toBe(0);
  });
});

describe('RuleSystemAdapter — 5e initiativeTiebreak (issue #611)', () => {
  it('orders higher initMod (DEX) before lower on a tie', () => {
    expect(
      Dnd5eAdapter.initiativeTiebreak(
        { initMod: 1, sortOrder: 0 },
        { initMod: 3, sortOrder: 1 },
      ),
    ).toBeGreaterThan(0);
    expect(
      Dnd5eAdapter.initiativeTiebreak(
        { initMod: 4, sortOrder: 5 },
        { initMod: 2, sortOrder: 0 },
      ),
    ).toBeLessThan(0);
  });

  it('falls back to sortOrder ascending when initMod is equal (stable / no roll-off UI)', () => {
    expect(
      Dnd5eAdapter.initiativeTiebreak(
        { initMod: 2, sortOrder: 0 },
        { initMod: 2, sortOrder: 3 },
      ),
    ).toBeLessThan(0);
    expect(
      Dnd5eAdapter.initiativeTiebreak(
        { initMod: 2, sortOrder: 3 },
        { initMod: 2, sortOrder: 0 },
      ),
    ).toBeGreaterThan(0);
  });
});

describe('RuleSystemAdapter — 5e condition vocabulary', () => {
  it('is the canonical schema CONDITIONS list (single source of truth, issue #234)', () => {
    expect(Dnd5eAdapter.conditions).toEqual(CONDITIONS);
  });
});

describe('isKnownCondition (issue #495)', () => {
  it('matches adapter vocabulary case-insensitively and rejects arbitrary labels', () => {
    expect(isKnownCondition(Dnd5eAdapter.conditions, 'Prone')).toBe(true);
    expect(isKnownCondition(Dnd5eAdapter.conditions, 'prone')).toBe(true);
    expect(isKnownCondition(Dnd5eAdapter.conditions, '  POISONED  ')).toBe(true);
    expect(isKnownCondition(Dnd5eAdapter.conditions, 'god_mode')).toBe(false);
    expect(isKnownCondition(Dnd5eAdapter.conditions, 'invulnerable')).toBe(false);
    expect(isKnownCondition(Dnd5eAdapter.conditions, '')).toBe(false);
    expect(isKnownCondition(Dnd5eAdapter.conditions, '   ')).toBe(false);
  });

  it('uses the active system vocabulary (PF2e Off-Guard is known; 5e Charmed is not)', () => {
    expect(isKnownCondition(Pf2eAdapter.conditions, 'Off-Guard')).toBe(true);
    expect(isKnownCondition(Pf2eAdapter.conditions, 'off-guard')).toBe(true);
    expect(isKnownCondition(Pf2eAdapter.conditions, 'Charmed')).toBe(false);
    expect(isKnownCondition(Dnd5eAdapter.conditions, 'Off-Guard')).toBe(false);
  });
});

describe('RuleSystemAdapter — 5e statblock mapping', () => {
  it('maps camelCase (stored/importer) statblock fields', () => {
    const mapped = Dnd5eAdapter.mapStatblock({
      size: 'Large',
      type: 'dragon',
      challengeRating: 5,
      armorClass: 17,
      hitPoints: 84,
      speed: 40,
      abilityScores: { dexterity: 14 },
      specialAbilities: [{ name: 'Keen Sight', desc: '...' }],
      actions: [{ name: 'Bite', desc: '...' }],
    });
    expect(mapped.creatureType).toBe('dragon');
    expect(mapped.challengeRating).toBe(5);
    expect(mapped.armorClass).toBe(17);
    expect(mapped.hitPoints).toBe(84);
    expect(mapped.abilityScores).toEqual({ dexterity: 14 });
    expect(mapped.abilityRepresentation).toBe('score');
  });

  it('falls back to snake_case / short raw-Open5e keys', () => {
    const mapped = Dnd5eAdapter.mapStatblock({
      creatureType: 'beast',
      challenge_rating: '1/4',
      armor_class: 13,
      hit_points: 22,
      ability_scores: { dexterity: 12 },
      special_abilities: [{ name: 'Pack Tactics', desc: '...' }],
    });
    expect(mapped.creatureType).toBe('beast');
    expect(mapped.challengeRating).toBe('1/4');
    expect(mapped.armorClass).toBe(13);
    expect(mapped.hitPoints).toBe(22);
    expect(mapped.abilityScores).toEqual({ dexterity: 12 });
    expect(mapped.abilityRepresentation).toBe('score');
  });

  it('resolves a monster max HP (rounded), or null when unavailable/non-positive', () => {
    expect(Dnd5eAdapter.monsterHitPoints({ hitPoints: 45 })).toBe(45);
    expect(Dnd5eAdapter.monsterHitPoints({ hit_points: 10.6 })).toBe(11);
    expect(Dnd5eAdapter.monsterHitPoints({ hp: 7 })).toBe(7);
    expect(Dnd5eAdapter.monsterHitPoints({ hitPoints: 0 })).toBeNull();
    expect(Dnd5eAdapter.monsterHitPoints({ hitPoints: -3 })).toBeNull();
    expect(Dnd5eAdapter.monsterHitPoints({})).toBeNull();
    expect(Dnd5eAdapter.monsterHitPoints({ hitPoints: 'lots' })).toBeNull();
  });
});

describe('RuleSystemAdapter — registry resolution', () => {
  it('resolves the default (5e) adapter for a normal campaign rule-pack slug', () => {
    expect(ruleSystemAdapter('open5e-srd')).toBe(Dnd5eAdapter);
  });

  it('resolves the 5e adapter for empty / null / undefined ruleSystem', () => {
    expect(ruleSystemAdapter('')).toBe(Dnd5eAdapter);
    expect(ruleSystemAdapter(null)).toBe(Dnd5eAdapter);
    expect(ruleSystemAdapter(undefined)).toBe(Dnd5eAdapter);
  });

  it('resolves the 5e adapter by its family id', () => {
    expect(ruleSystemAdapter(DND5E_ADAPTER_ID)).toBe(Dnd5eAdapter);
    expect(Dnd5eAdapter.id).toBe('dnd5e');
  });

  it('falls back to 5e for an unrecognized rule-system slug (PF2e is registered under pf2e-srd, not this)', () => {
    expect(ruleSystemAdapter('pathfinder-2e')).toBe(Dnd5eAdapter);
    expect(ruleSystemAdapter('some-homebrew-pack')).toBe(Dnd5eAdapter);
  });
});

/**
 * Level cap per rule system (issue #535). The cap was previously hardcoded as 5e's 20 inside
 * `CharactersService.levelUp`; it now lives on each adapter as `maxLevel`. These assert every
 * adapter reports the system-correct ceiling (5e/PF1e/PF2e/Starfinder = 20, 13th Age = 10) and
 * that a system with no hard cap (Open Legend, OSR retroclones) reports Infinity, so the
 * `level >= maxLevel` gate in `levelUp` never trips for them and the character may advance past
 * the 5e ceiling that used to wrongly block them.
 */
describe('RuleSystemAdapter — maxLevel per system (issue #535)', () => {
  it('5e-family systems cap at level 20', () => {
    expect(Dnd5eAdapter.maxLevel).toBe(20);
    expect(Pathfinder1eAdapter.maxLevel).toBe(20);
    expect(Pf2eAdapter.maxLevel).toBe(20);
    expect(StarfinderAdapter.maxLevel).toBe(20);
  });

  it('13th Age caps at level 10 (its epic-tier ceiling, where 5e uses 20)', () => {
    expect(Archmage13aAdapter.maxLevel).toBe(10);
  });

  it('systems with no hard cap report Infinity (Open Legend, OSR retroclones)', () => {
    expect(OpenLegendAdapter.maxLevel).toBe(Infinity);
    expect(OsrAdapter.maxLevel).toBe(Infinity);
    expect(Number.isFinite(OsrAdapter.maxLevel)).toBe(false);
  });

  it('resolves the cap from the campaign rule-pack slug, defaulting to 20 (5e)', () => {
    // A default / unrecognized campaign resolves to the 5e adapter → level 20.
    expect(ruleSystemAdapter('').maxLevel).toBe(20);
    expect(ruleSystemAdapter('open5e-srd').maxLevel).toBe(20);
    // A registered no-cap system resolves to Infinity, NOT 20.
    expect(ruleSystemAdapter(OPEN_LEGEND_ADAPTER_ID).maxLevel).toBe(Infinity);
    expect(ruleSystemAdapter(OPEN_LEGEND_PACK_SLUG).maxLevel).toBe(Infinity);
    expect(ruleSystemAdapter('basic-fantasy').maxLevel).toBe(Infinity); // OSR family
    // A registered 13th-Age campaign resolves to 10 — the cap the old hardcoded 20 would have
    // wrongly let a level-10 character exceed.
    expect(ruleSystemAdapter('archmage-srd').maxLevel).toBe(10);
  });

  it('the levelUp cap check (`existing.level >= maxLevel`) blocks 5e at 20 but lets a no-cap system past 20', () => {
    // This is the exact comparison `CharactersService.levelUp` makes. It is the regression: with
    // the old hardcoded `>= 20`, BOTH of these would have been true (i.e. BOTH blocked). The fix
    // means only the 5e campaign blocks a level-20 → 21 advance; the no-cap system does not.
    const blockedAtFiveE = 20 >= Dnd5eAdapter.maxLevel; // 20 >= 20 → true, correctly blocked
    const blockedAtNoCap = 20 >= OpenLegendAdapter.maxLevel; // 20 >= Infinity → false, allowed
    expect(blockedAtFiveE).toBe(true);
    expect(blockedAtNoCap).toBe(false);
  });
});

/**
 * XP progression per rule system (issue #441). Thresholds and advisory readiness badges
 * live on each adapter so PF2e/OSR campaigns don't inherit 5e PHB guidance.
 */
describe('RuleSystemAdapter — XP progression per system (issue #441)', () => {
  it('5e-family adapters opt into XP thresholds with both methods defined', () => {
    for (const adapter of [Dnd5eAdapter, Pathfinder1eAdapter, Pf2eAdapter, StarfinderAdapter]) {
      expect(adapter.supportsXpProgression).toBe(true);
      expect(typeof adapter.xpForLevel).toBe('function');
      expect(typeof adapter.levelForXp).toBe('function');
    }
  });

  it('milestone-first systems do not model XP thresholds', () => {
    expect(OpenLegendAdapter.supportsXpProgression).not.toBe(true);
    expect(OsrAdapter.supportsXpProgression).not.toBe(true);
    expect(Archmage13aAdapter.supportsXpProgression).not.toBe(true);
  });

  it('5e PHB table: level 5 requires 6,500 XP cumulative', () => {
    expect(Dnd5eAdapter.xpForLevel!(5)).toBe(6_500);
    expect(Dnd5eAdapter.levelForXp!(6_499)).toBe(4);
    expect(Dnd5eAdapter.levelForXp!(6_500)).toBe(5);
  });

  it('PF2e uses 1,000 XP per level (cumulative)', () => {
    expect(Pf2eAdapter.xpForLevel!(3)).toBe(2_000);
    expect(Pf2eAdapter.levelForXp!(2_999)).toBe(3);
    expect(Pf2eAdapter.levelForXp!(3_000)).toBe(4);
  });

  // The whole tables, each number checked against two copies of the rules: the medium column of
  // Pathfinder 1e (Core Rulebook, Table 3-1) and Starfinder 1e (Core Rulebook, Table 2-4).
  it.each([
    [Pathfinder1eAdapter, [
      0, 2_000, 5_000, 9_000, 15_000, 23_000, 35_000, 51_000, 75_000, 105_000,
      155_000, 220_000, 315_000, 445_000, 635_000, 890_000, 1_300_000, 1_800_000, 2_550_000, 3_600_000,
    ]],
    [StarfinderAdapter, [
      0, 1_300, 3_300, 6_000, 10_000, 15_000, 23_000, 34_000, 50_000, 71_000,
      105_000, 145_000, 210_000, 295_000, 425_000, 600_000, 850_000, 1_200_000, 1_700_000, 2_400_000,
    ]],
  ])('$label asks for the points of its own table, level by level', (adapter, table) => {
    expect(table).toHaveLength(adapter.maxLevel);
    table.forEach((points, i) => {
      expect(adapter.xpForLevel!(i + 1)).toBe(points);
      expect(adapter.levelForXp!(points)).toBe(i + 1);
      if (i > 0) expect(adapter.levelForXp!(points - 1)).toBe(i);
    });
  });

  it('a character ahead of the table is not ready, and its bar is empty', () => {
    expect(xpProgressForCharacter(Pathfinder1eAdapter, 5, 10_000)).toMatchObject({
      currentThreshold: 15_000, nextThreshold: 23_000, ready: false, pct: 0,
    });
  });

  it('13th Age is the one game without experience points', () => {
    expect(Archmage13aAdapter.maxLevel).toBe(10);
    expect(xpProgressionSupported(Archmage13aAdapter)).toBe(false);
    expect(listRuleSystemAdapters().filter((a) => a.usesExperiencePoints === false).map((a) => a.id)).toEqual([Archmage13aAdapter.id]);
  });

  it('xpProgressionFromThresholds rejects an empty threshold table', () => {
    expect(() => xpProgressionFromThresholds([], 20)).toThrow(/must not be empty/);
  });

  it('xpProgressionFromThresholds rejects non-monotonic thresholds', () => {
    expect(() => xpProgressionFromThresholds([0, 1000, 500, 2000], 4)).toThrow(/strictly increasing/);
  });

  it('xpProgressionFromThresholds rejects threshold tables shorter than maxLevel', () => {
    expect(() => xpProgressionFromThresholds([0, 1000], 5)).toThrow(/must be >= maxLevel/);
  });

  it('xpProgressForCharacter computes advisory progress for 5e', () => {
    const p = xpProgressForCharacter(Dnd5eAdapter, 4, 6_499);
    expect(p.supported).toBe(true);
    expect(p.ready).toBe(false);
    expect(p.pct).toBeCloseTo(99.9, 0);
  });

  it('xpProgressForCharacter returns supported:false for milestone-first adapters', () => {
    const p = xpProgressForCharacter(Archmage13aAdapter, 5, 100_000);
    expect(p.supported).toBe(false);
    expect(p.ready).toBe(false);
    expect(p.pct).toBe(0);
  });
});

describe('RuleSystemAdapter — adapter capabilities for player-visible rules', () => {
  it.each(listRuleSystemAdapters().map((a) => [a.id, a] as const))(
    '%s adapter defines explicit expectations for death saves, grid distance, initiative model, and action economy',
    (id, adapter) => {
      const hasDeathSaves = hasDeathSavesForAdapter(adapter);
      const gridDistance = gridDistanceForAdapter(adapter);
      const initiativeModel = initiativeModelForAdapter(adapter);
      const actionEconomy = actionEconomyForAdapter(adapter);
      // Issue #1943 — the group-check majority ("half or more succeeds") advisory is a 5e-only
      // table convention; every other registered adapter must default to false so the
      // group-check board shows the X/N tally with no verdict text.
      const groupCheckMajorityAdvisory = groupCheckMajorityAdvisoryForAdapter(adapter);

      if (id === 'dnd5e') {
        expect(hasDeathSaves).toBe(true);
        expect(gridDistance.square).toBe('euclidean');
        expect(initiativeModel.mode).toBe('individual');
        expect(initiativeModel.usesDexModifier).toBe(true);
        expect(actionEconomy.slots.map((s) => s.key)).toEqual(['action', 'bonus', 'reaction', 'movement']);
        expect(groupCheckMajorityAdvisory).toBe(true);
      } else if (id === 'pf2e' || id === 'sf2e') {
        expect(hasDeathSaves).toBe(false);
        expect(gridDistance.square).toBe('euclidean');
        expect(initiativeModel.mode).toBe('individual');
        expect(actionEconomy.slots.map((s) => s.key)).toEqual(['actions', 'reaction']);
        expect(groupCheckMajorityAdvisory).toBe(false);
      } else if (
        id === 'osr' ||
        id === 'basic-fantasy' ||
        id === 'osric' ||
        id === 'swords-wizardry' ||
        id === 'labyrinth-lord' ||
        id === 'old-school-essentials' ||
        id === 'ose'
      ) {
        expect(hasDeathSaves).toBe(false);
        expect(gridDistance.square).toBe('euclidean');
        expect(initiativeModel.mode).toBeDefined();
        expect(actionEconomy.slots.map((s) => s.key)).toEqual(['action']);
        expect(groupCheckMajorityAdvisory).toBe(false);
      } else {
        expect(hasDeathSaves).toBe(false);
        expect(gridDistance.square).toBe('euclidean');
        expect(initiativeModel.mode).toBe('individual');
        expect(actionEconomy.slots.map((s) => s.key)).toEqual(['action']);
        expect(groupCheckMajorityAdvisory).toBe(false);
      }
    },
  );

  it('hasDeathSavesForAdapter defaults to true when adapter is null or undefined', () => {
    expect(hasDeathSavesForAdapter(null)).toBe(true);
    expect(hasDeathSavesForAdapter(undefined)).toBe(true);
  });

  it('groupCheckMajorityAdvisoryForAdapter defaults to false when adapter is null or undefined (issue #1943)', () => {
    expect(groupCheckMajorityAdvisoryForAdapter(null)).toBe(false);
    expect(groupCheckMajorityAdvisoryForAdapter(undefined)).toBe(false);
  });
});

/**
 * Issue #1503 — the adapter owns the HP/death, proficiency, and crit/fumble models the server's
 * resolution layer applies. Sections 2 (proficiency, #1599) and 3 (crit/fumble, #1598/#1053)
 * landed before this issue; this block is the parity test the issue asked for, asserting each
 * registered adapter's death/proficiency/crit model is the one the server honours rather than
 * hardcoded 5e math.
 */
describe('RuleSystemAdapter — adapter-owned death/proficiency/crit model (issue #1503)', () => {
  it('only D&D 5e carries 5e death saves + massive damage; Starfinder models its own dying state', () => {
    for (const adapter of listRuleSystemAdapters()) {
      const model = hpModelForAdapter(adapter);
      const fiveSaves = hasDeathSavesForAdapter(adapter);
      // The resolution-layer death flag agrees with the UI capability for every shipped adapter,
      // so the server never computes a death save a system does not track.
      expect(model.deathSaves).toBe(fiveSaves);
      expect(model.massiveDamageInstantDeath).toBe(fiveSaves);
      if (adapter.id === DND5E_ADAPTER_ID) {
        expect(model).toEqual(DND5E_HP_MODEL);
        expect(model.dyingAtZeroHp).toBe(true);
      } else if (adapter.id === StarfinderAdapter.id) {
        // Starfinder has no 5e death saves but DOES model 0 HP as dying (Resolve-Point recovery,
        // not a 3-success/3-failure tracker), so the hpSet/sheet path agrees with its damage
        // path instead of leaving a 0-HP combatant at deathState 'none' (#1503, Devin #1812).
        expect(model.deathSaves).toBe(false);
        expect(model.massiveDamageInstantDeath).toBe(false);
        expect(model.dyingAtZeroHp).toBe(true);
      } else {
        expect(model).toEqual(NEUTRAL_HP_MODEL);
        expect(model.dyingAtZeroHp).toBe(false);
      }
    }
  });

  it('proficiency is adapter-owned: PF2e gets level + rank, unaudited systems add nothing', () => {
    // 5e: its own level-based curve (level 1 -> +2), declared explicitly.
    expect(checkProficiencyBonusForAdapter(Dnd5eAdapter, 1)).toBe(2);
    // PF2e: level + a trained-floor rank bonus — non-zero (not the old silent 0), and it GROWS
    // with level (the level term), so a PF2e save no longer silently loses proficiency.
    expect(checkProficiencyBonusForAdapter(Pf2eAdapter, 1)).toBeGreaterThan(0);
    expect(checkProficiencyBonusForAdapter(Pf2eAdapter, 5) - checkProficiencyBonusForAdapter(Pf2eAdapter, 1)).toBe(4);
    // OSR / Open Legend / 13th Age have no proficiency term in this slot -> 0, never 5e's curve.
    expect(checkProficiencyBonusForAdapter(OsrAdapter, 1)).toBe(0);
    expect(checkProficiencyBonusForAdapter(OpenLegendAdapter, 1)).toBe(0);
    expect(checkProficiencyBonusForAdapter(Archmage13aAdapter, 1)).toBe(0);
  });

  it('crit/fumble reach the adapter, not a hardcoded 20/1', () => {
    // Crit DAMAGE follows the adapter (#1053): 5e doubles the dice, PF2e doubles the total.
    expect(criticalDamageRuleForAdapter(Dnd5eAdapter)).toBe('double-dice');
    expect(criticalDamageRuleForAdapter(Pf2eAdapter)).toBe('double-total');
    // Crit/FUMBLE CLASSIFICATION follows the adapter (#1598): PF2e reports its own degrees of
    // success (a function on the adapter) rather than the resolver's hardcoded nat-20/nat-1.
    expect(typeof Pf2eAdapter.degreeOfSuccess).toBe('function');
  });
});
