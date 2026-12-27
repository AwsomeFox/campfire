import { test, expect } from '@playwright/test';
import {
  formatCastingTime,
  formatLevelName,
  filterSpells,
  groupSpellsByLevel,
  isResolvableSpell,
  hasSpellbookContent,
  buildSpellCastContext,
  type SpellItem,
} from '../../src/features/encounters/SpellbookPanel';
import { deriveTurnSpells, TurnWorkspace as TurnWorkspaceSchema, type TurnSuggestedAction, type ActionSpec } from '@campfire/schema';
import { applyOptimisticSpellSlotDelta } from '../../src/features/encounters/optimisticSpellSlots';
import { enText as t } from '../lib/enText';

/** Minimal-but-valid ActionSpec builder for spell-derivation fixtures. */
function spec(overrides: { spellLevel?: number; concentration?: boolean; slot?: string } = {}): ActionSpec {
  return {
    mode: 'none',
    attack: { bonus: '', ability: '', proficient: true, vs: 'ac' },
    save: { ability: '', dc: { kind: 'none', dc: 10, ability: '', proficient: true, bonus: 0, base: 8 } },
    cost: { slot: overrides.slot ?? 'action', count: 1 },
    uses: {
      max: 0,
      recharge: '',
      concentration: overrides.concentration ?? false,
      repeatSave: false,
      spellLevel: overrides.spellLevel ?? 0,
      resourceKey: '',
      resourceCost: 0,
    },
    range: { range: '', shape: '', size: '' },
    targets: { count: 1, allow: 'any' },
    outcomes: {},
    provenance: { ruleSystem: '', source: '', ref: '' },
  } as unknown as ActionSpec;
}

function suggestedAction(overrides: Partial<TurnSuggestedAction>): TurnSuggestedAction {
  return {
    name: 'Action',
    source: 'action',
    summary: '',
    toHit: '',
    damage: '',
    resolvable: false,
    spec: null,
    ...overrides,
  } as TurnSuggestedAction;
}

test.describe('In-combat Spellbook — real data, no fabrication (issue #1900)', () => {
  test('formatCastingTime converts verbose strings to standard abbreviations', () => {
    expect(formatCastingTime('1 Action')).toBe('1A');
    expect(formatCastingTime('action')).toBe('1A');
    expect(formatCastingTime('1 Bonus Action')).toBe('1BA');
    expect(formatCastingTime('bonus action')).toBe('1BA');
    expect(formatCastingTime('1 Reaction')).toBe('1R');
    expect(formatCastingTime('reaction')).toBe('1R');
    expect(formatCastingTime('10 Minutes')).toBe('10 Minutes');
    // The real derivation feeds the raw adapter slot key straight in — must format cleanly.
    expect(formatCastingTime('bonus')).toBe('1BA');
  });

  test('formatLevelName formats levels accurately', () => {
    expect(formatLevelName(t, 0)).toBe('Cantrips');
    expect(formatLevelName(t, 1)).toBe('1st Level');
    expect(formatLevelName(t, 2)).toBe('2nd Level');
    expect(formatLevelName(t, 3)).toBe('3rd Level');
    expect(formatLevelName(t, 4)).toBe('4th Level');
  });

  test('filterSpells filters by name, school, or casting time', () => {
    const sampleSpells: SpellItem[] = [
      { id: '1', name: 'Fireball', level: 3, school: 'Evocation', castingTime: '1 Action', range: '150 ft' },
      { id: '2', name: 'Shield', level: 1, school: 'Abjuration', castingTime: '1 Reaction', range: 'Self' },
      { id: '3', name: 'Healing Word', level: 1, school: 'Evocation', castingTime: '1 Bonus Action', range: '60 ft' },
    ];

    expect(filterSpells(sampleSpells, 'fire')).toHaveLength(1);
    expect(filterSpells(sampleSpells, 'fire')[0].name).toBe('Fireball');

    expect(filterSpells(sampleSpells, 'Abjuration')).toHaveLength(1);
    expect(filterSpells(sampleSpells, 'Abjuration')[0].name).toBe('Shield');

    expect(filterSpells(sampleSpells, '1BA')).toHaveLength(1);
    expect(filterSpells(sampleSpells, '1BA')[0].name).toBe('Healing Word');

    expect(filterSpells(sampleSpells, '')).toHaveLength(3);
  });

  test('filterSpells tolerates spells with no castingTime/range data (no fabrication to fall back on)', () => {
    const sampleSpells: SpellItem[] = [
      { id: '1', name: 'Guidance', level: 0 },
      { id: '2', name: 'Fireball', level: 3, castingTime: 'bonus' },
    ];
    expect(filterSpells(sampleSpells, 'guidance')).toHaveLength(1);
    expect(filterSpells(sampleSpells, '1ba')).toHaveLength(1);
    expect(filterSpells(sampleSpells, '')).toHaveLength(2);
  });

  test('groupSpellsByLevel groups spells by level accurately', () => {
    const sampleSpells: SpellItem[] = [
      { id: '1', name: 'Fire Bolt', level: 0, castingTime: '1A', range: '120 ft' },
      { id: '2', name: 'Magic Missile', level: 1, castingTime: '1A', range: '120 ft' },
      { id: '3', name: 'Shield', level: 1, castingTime: '1R', range: 'Self' },
      { id: '4', name: 'Misty Step', level: 2, castingTime: '1BA', range: 'Self' },
    ];

    const grouped = groupSpellsByLevel(sampleSpells);
    expect(grouped.get(0)).toHaveLength(1);
    expect(grouped.get(1)).toHaveLength(2);
    expect(grouped.get(2)).toHaveLength(1);
    expect(grouped.get(3)).toBeUndefined();
  });

  test('deriveTurnSpells picks a leveled spell (spec.uses.spellLevel >= 1) off the same rows as suggestedActions', () => {
    const actions: TurnSuggestedAction[] = [
      suggestedAction({ name: 'Fireball', source: 'spell', actionIndex: 0, resolvable: true, spec: spec({ spellLevel: 3, slot: 'action' }) }),
      suggestedAction({ name: 'Attack', source: 'action', actionIndex: 1, resolvable: true, spec: spec({ spellLevel: 0 }) }),
    ];
    const spells = deriveTurnSpells(actions);
    expect(spells).toHaveLength(1);
    expect(spells[0]).toMatchObject({ name: 'Fireball', level: 3, castingSlot: 'action', actionIndex: 0 });
  });

  test('deriveTurnSpells picks a level-0 row only when its source/kind reads as spell or cantrip', () => {
    const actions: TurnSuggestedAction[] = [
      suggestedAction({ name: 'Fire Bolt', source: 'cantrip', actionIndex: 0, spec: spec({ spellLevel: 0 }) }),
      suggestedAction({ name: 'Guidance', source: 'Spell', actionIndex: 1, spec: spec({ spellLevel: 0 }) }),
      suggestedAction({ name: 'Unarmed Strike', source: 'action', actionIndex: 2, spec: spec({ spellLevel: 0 }) }),
    ];
    const spells = deriveTurnSpells(actions);
    expect(spells.map((s) => s.name)).toEqual(['Fire Bolt', 'Guidance']);
  });

  test('deriveTurnSpells never invents school/range/casting-time — only real spec-derived fields', () => {
    const actions: TurnSuggestedAction[] = [
      suggestedAction({ name: 'Bless', source: 'spell', actionIndex: 0, spec: spec({ spellLevel: 1, concentration: true, slot: 'bonus' }) }),
    ];
    const [entry] = deriveTurnSpells(actions);
    expect(entry).toMatchObject({ name: 'Bless', level: 1, castingSlot: 'bonus', concentration: true, actionIndex: 0 });
    expect(entry).not.toHaveProperty('school');
    expect(entry).not.toHaveProperty('range');
  });

  test('TurnWorkspace schema parses real spellSlots + derived spells, and null/empty for a non-character actor', () => {
    const base = {
      encounterId: 1,
      status: 'running' as const,
      round: 1,
      current: null,
      next: null,
      isYourTurn: false,
      canEndTurn: false,
      dmControlsTurns: false,
      requireDmTurnConfirmation: false,
      actionEconomy: [],
      movement: null,
      reactionAvailable: false,
      concentration: null,
      activeEffects: [],
      suggestedActions: [],
      startPrompts: [],
      endPrompts: [],
    };

    const withSpells = TurnWorkspaceSchema.parse({
      ...base,
      spellSlots: { '1': { max: 2, used: 1 } },
      spells: [{ name: 'Bless', level: 1, castingSlot: 'bonus', concentration: true, actionIndex: 0, resolvable: true, spec: null }],
    });
    expect(withSpells.spellSlots).toEqual({ '1': { max: 2, used: 1 } });
    expect(withSpells.spells).toHaveLength(1);

    const nonCharacter = TurnWorkspaceSchema.parse({ ...base, spellSlots: null, spells: [] });
    expect(nonCharacter.spellSlots).toBeNull();
    expect(nonCharacter.spells).toEqual([]);
  });

  test('applyOptimisticSpellSlotDelta clamps used to [0, max], matching the server clamp', () => {
    const slots = { '1': { max: 2, used: 1 } };
    expect(applyOptimisticSpellSlotDelta(slots, 1, 1)).toEqual({ '1': { max: 2, used: 2 } });
    // Spending past max clamps rather than overshoots.
    expect(applyOptimisticSpellSlotDelta({ '1': { max: 2, used: 2 } }, 1, 1)).toEqual({ '1': { max: 2, used: 2 } });
    // Restoring below 0 clamps rather than undershoots.
    expect(applyOptimisticSpellSlotDelta({ '1': { max: 2, used: 0 } }, 1, -1)).toEqual({ '1': { max: 2, used: 0 } });
    // A level with no configured pool is left alone (nothing to estimate).
    expect(applyOptimisticSpellSlotDelta(slots, 9, 1)).toBe(slots);
    expect(applyOptimisticSpellSlotDelta(null, 1, 1)).toBeNull();
  });

  // Review fix (copilot + devin threads on PR #1952): a spec can exist but be purely
  // descriptive — no attack bonus/ability, no DC source — and must NOT be treated as
  // resolver-eligible, or the Cast button either errors or silently spends nothing while the
  // upcast picker for its real spell level stays permanently unreachable dead code.
  test('isResolvableSpell distinguishes a resolvable spec from a descriptive/spec-less one', () => {
    const attackResolvable = spec({ spellLevel: 2 });
    attackResolvable.mode = 'attack';
    attackResolvable.attack = { bonus: '+5', ability: '', proficient: true, vs: 'ac' };
    expect(isResolvableSpell({ spec: attackResolvable })).toBe(true);

    const saveDescriptive = spec({ spellLevel: 3 });
    saveDescriptive.mode = 'save';
    saveDescriptive.save = { ability: 'wis', dc: { kind: 'none', dc: 10, ability: '', proficient: true, bonus: 0, base: 8 } };
    expect(isResolvableSpell({ spec: saveDescriptive })).toBe(false);

    expect(isResolvableSpell({ spec: null })).toBe(false);
    expect(isResolvableSpell({})).toBe(false);
  });

  // Review fix: a persisted slots map can legitimately hold a level entry with `max: 0`
  // (a slot tier the character hasn't reached yet) — that must not count as "has slots" for
  // the Spellbook toggle-visibility acceptance criterion.
  test('hasSpellbookContent ignores zero-max slot pools and requires either a spell or a usable pool', () => {
    expect(hasSpellbookContent([], undefined)).toBe(false);
    expect(hasSpellbookContent([], {})).toBe(false);
    expect(hasSpellbookContent([], { '1': { max: 0, used: 0 }, '2': { max: 0, used: 0 } })).toBe(false);
    expect(hasSpellbookContent([], { '1': { max: 2, used: 0 } })).toBe(true);
    expect(hasSpellbookContent([{ id: '1', name: 'Fire Bolt', level: 0 }], undefined)).toBe(true);
  });

  // Review fix (P1, chatgpt-codex-connector on PR #1952): a descriptive-but-structured spec
  // never reaches the resolve/apply flow, so its action-economy cost and concentration have
  // no other write path than this direct slot-patch branch. `buildSpellCastContext` must
  // source both fields from the spec itself — never invent a cost/concentration the spec
  // doesn't declare — and return `undefined` for a genuinely spec-less row.
  test('buildSpellCastContext derives cost slot / concentration only from real spec data', () => {
    const descriptiveConcentration = spec({ spellLevel: 2, concentration: true, slot: 'action' });
    expect(buildSpellCastContext({ spec: descriptiveConcentration, isConcentration: true, name: 'Bane' })).toEqual({
      costSlot: 'action',
      concentrationName: 'Bane',
    });

    const descriptiveNoConcentration = spec({ spellLevel: 1, slot: 'bonus' });
    expect(buildSpellCastContext({ spec: descriptiveNoConcentration, isConcentration: false, name: 'Guidance' })).toEqual({
      costSlot: 'bonus',
      concentrationName: undefined,
    });

    // Spec-less row: nothing to derive, nothing invented.
    expect(buildSpellCastContext({ spec: null, isConcentration: false, name: 'Whatever' })).toBeUndefined();
    expect(buildSpellCastContext({ isConcentration: false, name: 'Whatever' })).toBeUndefined();
  });
});
