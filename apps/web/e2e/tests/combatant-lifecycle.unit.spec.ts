import { expect, test } from '@playwright/test';
import type { Combatant } from '@campfire/schema';
import { hpModelForAdapter, ruleSystemAdapter } from '@campfire/schema';
import {
  canStabilizeCombatant,
  hasRestoredTrashedEncounter,
  isCurrentCombatantUndoEncounter,
  REMOVE_COMBATANT_CONFIRM_BODY,
  withOptimisticHpLifecycle,
} from '../../src/features/encounters/combatantLifecycle';
import { applyOptimisticHpDelta } from '../../src/features/encounters/optimisticHp';

function combatant(overrides: Partial<Combatant> = {}): Combatant {
  return {
    id: 1,
    encounterId: 1,
    kind: 'character',
    characterId: 1,
    controllerUserId: null,
    npcId: null,
    name: 'Ari',
    initiative: 12,
    initMod: 2,
    initiativeBreakdown: null,
    initiativeGroup: null,
    hpCurrent: 5,
    hpMax: 10,
    spCurrent: 0,
    spMax: 0,
    rpCurrent: 0,
    rpMax: 0,
    eac: null,
    kac: null,
    speed: null,
    hpTemp: 0,
    hpBand: null,
    deathState: 'none',
    deathSaveSuccesses: 0,
    deathSaveFailures: 0,
    conditions: [],
    ruleEntryId: null,
    sortOrder: 0,
    manualOrder: null,
    tokenX: null,
    tokenY: null,
    tokenSize: 'medium',
    tokenHiddenByFog: false,
    turnState: {
      used: {},
      movementUsedFt: 0,
      concentration: null,
      pendingConcentrationChecks: [],
      delaying: false,
      readied: null,
    },
    activeEffects: [],
    conditionInstances: [],
    legendaryActions: null,
    statblock: null,
    statblockRevealed: false,
    ...overrides,
  };
}

test.describe('combatant lifecycle (issue #1469)', () => {
  test('only a character at 0 HP, or an adapter-persisted dying creature, can stabilize', () => {
    expect(canStabilizeCombatant(combatant({ hpCurrent: 0 }))).toBe(true);
    expect(canStabilizeCombatant(combatant({ kind: 'monster', characterId: null, hpCurrent: 0 }))).toBe(false);
    expect(canStabilizeCombatant(combatant({ kind: 'monster', characterId: null, hpCurrent: 0, deathState: 'dying' }))).toBe(true);
    // A blank character is at 0 of 0 because nobody has filled its hit points in yet.
    expect(canStabilizeCombatant(combatant({ hpCurrent: 0, hpMax: 0 }))).toBe(false);
    expect(canStabilizeCombatant(combatant({ hpCurrent: 0, hpMax: 0, deathState: 'dying' }))).toBe(true);
  });

  test('damage to 0 HP immediately renders a character as dying', () => {
    expect(applyOptimisticHpDelta(combatant(), -5)).toMatchObject({
      hpCurrent: 0,
      deathState: 'dying',
    });
  });

  test('damage to an already-dead character keeps it dead optimistically', () => {
    expect(withOptimisticHpLifecycle(combatant({ hpCurrent: 0, deathState: 'dead' }), 0)).toMatchObject({
      hpCurrent: 0,
      deathState: 'dead',
    });
  });

  test('a zero or capped heal at 0 HP preserves the server-owned death state', () => {
    expect(applyOptimisticHpDelta(combatant({ hpCurrent: 0, hpMax: 0, deathState: 'none' }), 0)).toMatchObject({
      hpCurrent: 0,
      deathState: 'none',
    });
  });

  test('damage while down records the automatic failure and dies on the third', () => {
    expect(
      applyOptimisticHpDelta(combatant({ hpCurrent: 0, deathState: 'dying', deathSaveFailures: 2 }), -1),
    ).toMatchObject({
      hpCurrent: 0,
      deathState: 'dead',
      deathSaveFailures: 3,
    });
  });

  test('massive damage reducing HP to 0 with overflow >= hpMax marks character dead optimistically', () => {
    expect(applyOptimisticHpDelta(combatant({ hpCurrent: 10, hpMax: 20 }), -35)).toMatchObject({
      hpCurrent: 0,
      deathState: 'dead',
    });
  });

  test('damage to a character without a maximum says nothing about dying', () => {
    const blank = combatant({ hpCurrent: 0, hpMax: 0 });
    for (const ruleSystem of ['open5e-srd', 'pf2e', 'starfinder-1e']) {
      expect(applyOptimisticHpDelta(blank, -1, ruleSystem)).toMatchObject({ hpCurrent: 0, deathState: 'none', deathSaveFailures: 0 });
    }
  });

  test('temporary HP that absorbs damage preserves a stabilized character', () => {
    expect(
      withOptimisticHpLifecycle(combatant({ hpCurrent: 0, hpTemp: 4, deathState: 'stable' }), 0, false),
    ).toMatchObject({
      hpCurrent: 0,
      deathState: 'stable',
    });
  });

  test('temporary HP absorption leaves an existing lifecycle state untouched', () => {
    expect(
      applyOptimisticHpDelta(
        combatant({ hpCurrent: 5, hpTemp: 4, deathState: 'dead', deathSaveFailures: 3 }),
        -2,
      ),
    ).toMatchObject({
      hpCurrent: 5,
      hpTemp: 2,
      deathState: 'dead',
      deathSaveFailures: 3,
    });
  });

  test('healing clears optimistic death pips', () => {
    expect(
      applyOptimisticHpDelta(
        combatant({ hpCurrent: 0, deathState: 'dying', deathSaveSuccesses: 2, deathSaveFailures: 1 }),
        1,
      ),
    ).toMatchObject({
      hpCurrent: 1,
      deathState: 'none',
      deathSaveSuccesses: 0,
      deathSaveFailures: 0,
    });
  });

  test('non-5e system (PF2e/OSR) does not predict 5e death saves or dying state at 0 HP (issue #1829)', () => {
    // PF2e / OSR character dropping to 0 HP stays deathState: 'none' and 0 counters
    expect(applyOptimisticHpDelta(combatant(), -5, 'pf2e')).toMatchObject({
      hpCurrent: 0,
      deathState: 'none',
      deathSaveFailures: 0,
      deathSaveSuccesses: 0,
    });
    expect(applyOptimisticHpDelta(combatant(), -5, 'osr')).toMatchObject({
      hpCurrent: 0,
      deathState: 'none',
      deathSaveFailures: 0,
      deathSaveSuccesses: 0,
    });
    const pf2eAdapter = ruleSystemAdapter('pf2e');
    expect(applyOptimisticHpDelta(combatant(), -5, pf2eAdapter)).toMatchObject({
      hpCurrent: 0,
      deathState: 'none',
      deathSaveFailures: 0,
    });
    const dndAdapter = ruleSystemAdapter('dnd5e');
    expect(applyOptimisticHpDelta(combatant(), -5, dndAdapter)).toMatchObject({
      hpCurrent: 0,
      deathState: 'dying',
    });
    const customHpModel = hpModelForAdapter(pf2eAdapter);
    expect(applyOptimisticHpDelta(combatant(), -5, customHpModel)).toMatchObject({
      hpCurrent: 0,
      deathState: 'none',
    });

    // Damage while down at 0 HP in a non-5e system does not increment deathSaveFailures
    expect(
      applyOptimisticHpDelta(combatant({ hpCurrent: 0, deathState: 'none', deathSaveFailures: 0 }), -5, 'pf2e'),
    ).toMatchObject({
      hpCurrent: 0,
      deathState: 'none',
      deathSaveFailures: 0,
    });

    // Massive damage in non-5e system does not trigger 5e instant death
    expect(applyOptimisticHpDelta(combatant({ hpCurrent: 10, hpMax: 20 }), -35, 'pf2e')).toMatchObject({
      hpCurrent: 0,
      deathState: 'none',
    });

    // 5e character still predicts dying and increments death saves (default or explicit dnd5e)
    expect(applyOptimisticHpDelta(combatant(), -5, 'dnd5e')).toMatchObject({
      hpCurrent: 0,
      deathState: 'dying',
    });
    expect(
      applyOptimisticHpDelta(combatant({ hpCurrent: 0, deathState: 'dying', deathSaveFailures: 1 }), -5, 'dnd5e'),
    ).toMatchObject({
      hpCurrent: 0,
      deathState: 'dying',
      deathSaveFailures: 2,
    });
  });

  test('Starfinder: damage past 0 HP takes the death state of its own rules, not that of 5e', () => {
    const operative = combatant({ hpCurrent: 5, hpMax: 10, spCurrent: 3, spMax: 3, rpCurrent: 2, rpMax: 2 });
    // Stamina goes first, and does not put anybody down.
    expect(applyOptimisticHpDelta(operative, -3, 'starfinder-1e')).toMatchObject({ spCurrent: 0, hpCurrent: 5, deathState: 'none' });
    expect(applyOptimisticHpDelta(operative, -8, 'starfinder-1e')).toMatchObject({ spCurrent: 0, hpCurrent: 0, deathState: 'dying' });
    // Hit while down it costs a Resolve Point; the death-save marks of 5e are not touched.
    const down = { ...operative, hpCurrent: 0, spCurrent: 0, deathState: 'dying' as const, deathSaveFailures: 2 };
    expect(applyOptimisticHpDelta(down, -1, 'starfinder-1e')).toMatchObject({ rpCurrent: 1, deathState: 'dying', deathSaveFailures: 2 });
  });

  test('Starfinder: a creature at 0 HP is simply down, however often it is hit', () => {
    for (const kind of ['monster', 'npc'] as const) {
      const captain = combatant({ kind, characterId: null, hpCurrent: 5, hpMax: 10, rpCurrent: 1, rpMax: 1 });
      const down = applyOptimisticHpDelta(captain, -5, 'starfinder-1e');
      expect(down).toMatchObject({ hpCurrent: 0, rpCurrent: 1, deathState: 'none' });
      expect(canStabilizeCombatant(down)).toBe(false);
      expect(applyOptimisticHpDelta(down, -40, 'starfinder-1e')).toMatchObject({ hpCurrent: 0, rpCurrent: 1, deathState: 'none' });
    }
  });

  test('remove copy names the lost state and immediate undo recovery', () => {
    expect(REMOVE_COMBATANT_CONFIRM_BODY).toContain('HP, conditions, initiative, and turn state');
    expect(REMOVE_COMBATANT_CONFIRM_BODY).toContain('undo it immediately');
  });

  test('a changed encounter revision proves restoration after the successful local delete', () => {
    expect(hasRestoredTrashedEncounter('before-trash', 'after-restore')).toBe(true);
    expect(hasRestoredTrashedEncounter('before-trash', 'before-trash')).toBe(false);
  });

  test('an undo belongs to the fight it was made in', () => {
    expect(isCurrentCombatantUndoEncounter(11, 11)).toBe(true);
    expect(isCurrentCombatantUndoEncounter(11, 12)).toBe(false);
  });
});
