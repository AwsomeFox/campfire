import { expect, test } from '@playwright/test';
import {
  activeLifecycleStepId,
  encounterLifecycleSteps,
  ENCOUNTER_LIFECYCLE_STEPS,
  ENCOUNTER_NAME_ID,
  playerGuidance,
  preparingGuidance,
} from '../../src/features/encounters/postCreateGuidance';
import { enText } from '../lib/enText';

test.describe('post-create encounter guidance (issue #431 & #1470)', () => {
  test('auto-added party lead never asks to add the party again', () => {
    const g = preparingGuidance(enText, {
      partyCombatantCount: 3,
      enemyCombatantCount: 0,
      hasMap: false,
      campaignHasActiveParty: true,
      campaignHasCompendium: true,
    });
    expect(g.lead).toMatch(/active party was added automatically/i);
    expect(g.lead).toMatch(/enemies or reinforcements/i);
    expect(g.lead.toLowerCase()).not.toMatch(/add the party/);
    expect(g.nextSteps.some((s) => /Compendium/i.test(s))).toBe(true);
    expect(g.nextSteps.some((s) => /battle map/i.test(s))).toBe(true);
    expect(g.nextSteps.some((s) => /Preparing → Initiative → Running → Ended/i.test(s))).toBe(true);
  });

  test('tailors empty/next-step copy to party/compendium/map state', () => {
    const noParty = preparingGuidance(enText, {
      partyCombatantCount: 0,
      enemyCombatantCount: 0,
      hasMap: true,
      campaignHasActiveParty: false,
      campaignHasCompendium: false,
    });
    expect(noParty.lead).toMatch(/no active party/i);
    expect(noParty.nextSteps.some((s) => /Manual or NPC/i.test(s))).toBe(true);
    expect(noParty.nextSteps.some((s) => /Place tokens/i.test(s))).toBe(true);

    const withEnemies = preparingGuidance(enText, {
      partyCombatantCount: 2,
      enemyCombatantCount: 1,
      hasMap: true,
      campaignHasActiveParty: true,
      campaignHasCompendium: true,
    });
    expect(withEnemies.nextSteps.some((s) => /roll initiative/i.test(s))).toBe(true);
  });

  test('lifecycle checklist covers preparing → initiative → running → ended', () => {
    expect(ENCOUNTER_LIFECYCLE_STEPS.map((s) => s.id)).toEqual([
      'preparing',
      'initiative',
      'running',
      'ended',
    ]);
  });

  test('playerGuidance provides status-specific copy for non-DM viewers (issue #1470)', () => {
    expect(playerGuidance(enText, { status: 'preparing' })).toMatch(/waiting for the dm/i);
    expect(playerGuidance(enText, { status: 'running', currentCombatantName: 'Ember' })).toBe("It's Ember's turn.");
    expect(playerGuidance(enText, { status: 'running' })).toMatch(/combat in progress/i);
    expect(playerGuidance(enText, { status: 'ended' })).toBe('Combat has ended.');
  });

  test('activeLifecycleStepId maps encounter status and roster state to step ids (issue #1470)', () => {
    expect(activeLifecycleStepId('preparing', { partyCombatantCount: 3, enemyCombatantCount: 0, needsInitiativeCount: 3 })).toBe('preparing');
    expect(activeLifecycleStepId('preparing', { partyCombatantCount: 3, enemyCombatantCount: 2, needsInitiativeCount: 5 })).toBe('initiative');
    expect(activeLifecycleStepId('running')).toBe('running');
    expect(activeLifecycleStepId('ended')).toBe('ended');
  });

  /**
   * Issue #2123: for a rule system with no initiative roll the DM cockpit renders no roll
   * control and the server refuses the write, so guidance that says "then roll initiative"
   * is an instruction that cannot be carried out. Same steps, renamed to what actually
   * establishes turn order on such a table.
   */
  test('guidance for a system with no initiative roll names the roster, not a roll', () => {
    const g = preparingGuidance(enText, {
      partyCombatantCount: 2,
      enemyCombatantCount: 1,
      hasMap: true,
      campaignHasActiveParty: true,
      campaignHasCompendium: true,
      initiativeRollSupported: false,
    });
    expect(g.nextSteps.some((s) => /roll initiative/i.test(s))).toBe(false);
    expect(g.nextSteps.some((s) => /turn order is the roster order/i.test(s))).toBe(true);
    expect(g.nextSteps.some((s) => /Preparing → Turn order → Running → Ended/i.test(s))).toBe(true);

    const noParty = preparingGuidance(enText, {
      partyCombatantCount: 0,
      enemyCombatantCount: 0,
      hasMap: false,
      campaignHasActiveParty: false,
      campaignHasCompendium: false,
      initiativeRollSupported: false,
    });
    expect(noParty.lead).toMatch(/turn order/i);
    expect(noParty.lead.toLowerCase()).not.toMatch(/roll initiative/);
  });

  test('the lifecycle checklist relabels only its middle step, keeping the same four step ids', () => {
    expect(encounterLifecycleSteps(true)).toEqual([...ENCOUNTER_LIFECYCLE_STEPS]);
    expect(encounterLifecycleSteps()).toEqual([...ENCOUNTER_LIFECYCLE_STEPS]);

    const noRoll = encounterLifecycleSteps(false);
    expect(noRoll.map((s) => s.id)).toEqual(ENCOUNTER_LIFECYCLE_STEPS.map((s) => s.id));
    const middle = noRoll.find((s) => s.id === 'initiative');
    expect(middle?.labelKey).toBe('encounters.lifecycle.turnOrder');
    expect(middle?.detailKey).toBe('encounters.lifecycle.turnOrderDetail');
    // Every other step is the same object content as the rolling variant.
    expect(noRoll.filter((s) => s.id !== 'initiative')).toEqual(
      ENCOUNTER_LIFECYCLE_STEPS.filter((s) => s.id !== 'initiative'),
    );
  });

  test('encounter name has a durable label and validation help', () => {
    expect(enText('fightList.name')).toBe('Encounter name');
    expect(ENCOUNTER_NAME_ID).toBe('encounter-name');
    expect(enText('fightList.nameHelp').toLowerCase()).toMatch(/required/);
  });
});
