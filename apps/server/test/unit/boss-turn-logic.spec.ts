import type { Combatant } from '@campfire/schema';
import { EMPTY_TURN_STATE, LEGENDARY_ACTION_SLOT } from '@campfire/schema';
import {
  advanceEncounterTurn,
  initialEncounterTurnState,
  lairLeadsRound,
  resetLegendaryUsage,
  resetTurnStateForStart,
  retreatEncounterTurn,
} from '../../src/modules/encounters/encounters.logic';

function combatant(id: number, initiative: number | null): Combatant {
  return {
    id,
    encounterId: 1,
    kind: 'monster',
    characterId: null,
    controllerUserId: null,
    npcId: null,
    name: `C${id}`,
    initiative,
    initMod: 0,
    initiativeBreakdown: null,
    initiativeGroup: null,
    hpCurrent: 10,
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
    sortOrder: id,
    manualOrder: null,
    tokenX: null,
    tokenY: null,
    tokenSize: 'medium',
    tokenHiddenByFog: false,
    turnState: { ...EMPTY_TURN_STATE, used: { ...EMPTY_TURN_STATE.used } },
    activeEffects: [],
    conditionInstances: [],
    legendaryActions: null,
    statblock: null,
    statblockRevealed: false,
  };
}

describe('boss turn scheduling (issue #618)', () => {
  it('inserts a lair slot after the last combatant with initiative >= 20', () => {
    const sorted = [combatant(1, 25), combatant(2, 20), combatant(3, 12)];
    const advanced = advanceEncounterTurn(sorted, 2, 1, 'combatant', true, null);
    expect(advanced).toMatchObject({
      phase: 'lair',
      currentCombatantId: null,
      lairResumeCombatantId: 3,
      round: 1,
    });
  });

  it('resumes after lair to the queued combatant', () => {
    const sorted = [combatant(1, 25), combatant(2, 20), combatant(3, 12)];
    const afterLair = advanceEncounterTurn(sorted, null, 1, 'lair', true, 3);
    expect(afterLair).toMatchObject({
      phase: 'combatant',
      currentCombatantId: 3,
      lairResumeCombatantId: null,
    });
  });

  it('starts on the lair slot when nobody rolled 20+', () => {
    const sorted = [combatant(1, 18), combatant(2, 10)];
    expect(lairLeadsRound(sorted)).toBe(true);
    expect(initialEncounterTurnState(sorted, true)).toMatchObject({
      phase: 'lair',
      currentCombatantId: null,
      lairResumeCombatantId: 1,
    });
  });

  it('preserves legendary usage across per-turn resets and clears on round wrap helper', () => {
    const state = {
      ...EMPTY_TURN_STATE,
      used: { action: 1, [LEGENDARY_ACTION_SLOT]: 2 },
    };
    const reset = resetTurnStateForStart(state);
    expect(reset.used).toEqual({ [LEGENDARY_ACTION_SLOT]: 2 });
    expect(resetLegendaryUsage(reset).used).toEqual({});
  });

  it('retreats from lair back to the combatant that triggered it in the same round', () => {
    const sorted = [combatant(1, 25), combatant(2, 20), combatant(3, 12)];
    const retreated = retreatEncounterTurn(sorted, null, 1, 'lair', true, 3);
    expect(retreated).toMatchObject({
      phase: 'combatant',
      currentCombatantId: 2,
      round: 1,
      lairResumeCombatantId: null,
    });
  });

  it('retreats from a round-starting lair slot to the previous round last combatant', () => {
    const sorted = [combatant(1, 18), combatant(2, 10)];
    const retreated = retreatEncounterTurn(sorted, null, 2, 'lair', true, 1);
    expect(retreated).toMatchObject({
      phase: 'combatant',
      currentCombatantId: 2,
      round: 1,
      roundWrapped: true,
    });
  });

  // #2544: every way the turn can stand, walked forward and back.
  it('gives every round exactly one lair action at count 20 and finds the same way back', () => {
    const rosters = [[25, 20, 12], [18, 10], [25, 20], [15], [22], [30, 20, 20, 19, 1], [20, null], [null, null]];
    for (const initiatives of rosters) {
      for (let dead = 0; dead < 2 ** initiatives.length - 1; dead++) {
        const sorted = initiatives.map((initiative, i) => ({ ...combatant(i + 1, initiative), hpCurrent: dead & (1 << i) ? 0 : 10 }));
        const alive = sorted.filter((c) => c.hpCurrent > 0);
        const expected = [
          ...alive.filter((c) => (c.initiative ?? 0) >= 20).map((c) => c.id),
          'lair',
          ...alive.filter((c) => (c.initiative ?? 0) < 20).map((c) => c.id),
        ];
        const steps: Array<{ round: number; currentCombatantId: number | null; phase: 'combatant' | 'lair'; lairResumeCombatantId: number | null; lairRound: number | null }> = [
          { round: 1, ...initialEncounterTurnState(sorted, true) },
        ];
        while (steps.length < expected.length * 3) {
          const at = steps[steps.length - 1];
          const next = advanceEncounterTurn(sorted, at.currentCombatantId, at.round, at.phase, true, at.lairResumeCombatantId, at.lairRound);
          expect(next.roundWrapped).toBe(next.round > at.round);
          steps.push(next);
        }
        expect(steps.map((s) => [s.round, s.phase === 'lair' ? 'lair' : s.currentCombatantId])).toEqual(
          [1, 2, 3].flatMap((round) => expected.map((who) => [round, who])),
        );
        for (let i = steps.length - 1; i >= 0; i--) {
          const at = steps[i];
          const back = retreatEncounterTurn(sorted, at.currentCombatantId, at.round, at.phase, true, at.lairResumeCombatantId, at.lairRound);
          const { round, currentCombatantId, phase, lairResumeCombatantId, lairRound } = steps[i - 1] ?? {};
          expect(back).toEqual(i === 0 ? null : expect.objectContaining({ round, currentCombatantId, phase, lairResumeCombatantId, lairRound }));
        }
      }
    }
  });

  it('goes on correctly from a lair action that an earlier version counted as the next round', () => {
    const sorted = [combatant(1, 25), combatant(2, 20)];
    const resumed = advanceEncounterTurn(sorted, null, 2, 'lair', true, 1, null);
    expect(resumed).toMatchObject({ round: 2, currentCombatantId: 1, roundWrapped: false, lairRound: 1 });
    expect(retreatEncounterTurn(sorted, null, 2, 'lair', true, 1, null)).toMatchObject({ round: 1, currentCombatantId: 2 });
  });
});
