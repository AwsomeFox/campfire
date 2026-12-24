import { describeDriverActionError } from '../../src/modules/ai-driver/driver-action-error';
import {
  driverStepKey,
  findRepeatedStep,
  newDriverTurnJournal,
  parseDriverTurnJournal,
  renderDriverRecoverySection,
  startDriverTurnRecovery,
  type DriverStepOutcome,
  type DriverTurnStep,
} from '../../src/modules/ai-driver/driver-turn-journal';

const step = (tool: string, args: Record<string, unknown>, outcome: DriverStepOutcome): DriverTurnStep => ({
  key: driverStepKey(tool, args),
  tool,
  outcome,
  args: '{}',
  result: null,
});
const recoverFrom = (...steps: DriverTurnStep[]) => startDriverTurnRecovery({ ...newDriverTurnJournal(), steps });

describe('driver turn journal (#2232)', () => {
  it('recognises the same change whatever the argument order or bookkeeping arguments', () => {
    const a = driverStepKey('add_combatant', { campaignId: 1, encounterId: 2, spec: { b: 1, a: 2 }, idempotencyKey: 'x' });
    expect(driverStepKey('add_combatant', { spec: { a: 2, b: 1 }, encounterId: 2, expectedUpdatedAt: 'now' })).toBe(a);
    expect(driverStepKey('add_combatant', { spec: { a: 2, b: 2 }, encounterId: 2 })).not.toBe(a);
    expect(driverStepKey('next_turn', { expectedCurrentCombatantId: 1 })).not.toBe(
      driverStepKey('next_turn', { expectedCurrentCombatantId: 2 }),
    );
  });

  it.each<[DriverStepOutcome, boolean]>([
    ['applied', true],
    ['proposed', true],
    ['pending', true],
    ['rejected', true],
    ['undone', true],
    ['unknown', true],
    ['failed', false],
  ])('a step that was %s blocks a repeat: %s', (outcome, blocked) => {
    const args = { characterId: 1, delta: -5 };
    const recovery = recoverFrom(step('update_character_hp', args, outcome));
    expect(findRepeatedStep(recovery, 'update_character_hp', args) !== null).toBe(blocked);
    // Not a one-off: the second try is blocked as well.
    expect(findRepeatedStep(recovery, 'update_character_hp', args) !== null).toBe(blocked);
    expect(findRepeatedStep(recovery, 'update_character_hp', { characterId: 2, delta: -5 })).toBeNull();
  });

  it('lets one turn make the same change twice on purpose, unless the first result is unknown', () => {
    const args = { characterId: 1, delta: -5 };
    const recovery = recoverFrom();
    recovery.journal.steps.push(step('update_character_hp', args, 'applied'));
    expect(findRepeatedStep(recovery, 'update_character_hp', args)).toBeNull();
    recovery.journal.steps.push(step('update_character_hp', args, 'unknown'));
    expect(findRepeatedStep(recovery, 'update_character_hp', args)?.outcome).toBe('unknown');
  });

  it('answers each earlier roll or preview once, but never re-runs a committed action', () => {
    const roll = { expr: '1d20' };
    const recovery = recoverFrom(step('roll_dice', roll, 'applied'), step('roll_dice', roll, 'applied'));
    expect(findRepeatedStep(recovery, 'roll_dice', roll)).not.toBeNull();
    expect(findRepeatedStep(recovery, 'roll_dice', roll)).not.toBeNull();
    expect(findRepeatedStep(recovery, 'roll_dice', roll)).toBeNull();
    const commit = { encounterId: 1, commit: true };
    const committed = recoverFrom(step('resolve_action', commit, 'applied'));
    expect(findRepeatedStep(committed, 'resolve_action', commit)).not.toBeNull();
    expect(findRepeatedStep(committed, 'resolve_action', commit)).not.toBeNull();
  });

  it('lists the steps that were taken, not the ones that were refused', () => {
    const { journal } = recoverFrom(step('add_combatant', {}, 'failed'), step('update_character_hp', {}, 'applied'));
    const text = renderDriverRecoverySection(journal, true, (s) => `<${s}>`);
    expect(text).toContain('1. update_character_hp: done.');
    expect(text).not.toContain('add_combatant');
    expect(renderDriverRecoverySection(recoverFrom(step('a', {}, 'failed')).journal, true, String)).toBe('');
    expect(renderDriverRecoverySection(newDriverTurnJournal(), false, String)).toBe('');
  });

  it('reads stored journals safely', () => {
    const stored = { id: 'j', complete: true, steps: [step('end_encounter', {}, 'pending'), step('a', {}, 'unknown')] };
    const waiting = { ...stored, steps: [{ ...stored.steps[0], confirmationId: 'confirm-1' }] };
    expect(parseDriverTurnJournal(JSON.stringify(waiting)).steps[0].confirmationId).toBeUndefined();
    // A restart throws queued approvals away, so the waiting step never ran.
    expect(parseDriverTurnJournal(JSON.stringify(stored)).steps.map((s) => s.outcome)).toEqual(['failed', 'unknown']);
    for (const bad of [null, '', '{', '[]', '{"id":"j"}']) {
      expect(parseDriverTurnJournal(bad)).toMatchObject({ complete: false, steps: [] });
    }
    const damaged = { ...stored, steps: [...stored.steps, { tool: 'x', outcome: 'constructor', key: 'k' }] };
    expect(parseDriverTurnJournal(JSON.stringify(damaged))).toMatchObject({ id: 'j', complete: false });
  });
});

describe('errors given back to the AI (#2232)', () => {
  const dmWrite = { dmScoped: true, mutating: true, argNames: new Set(['characterId', 'delta']) };
  const raw = (status: number, message: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ error: { status, message, requestId: 'r', ...extra } });

  it('passes on messages that hold only fixed text and ids', () => {
    for (const message of [
      'Character 4 is already a combatant in encounter 9',
      'All combatants must have initiative rolled before starting the encounter',
      "Encounter must be in 'preparing' status to start (currently 'running')",
      'Pass exactly one of delta or set',
    ]) {
      expect(describeDriverActionError(raw(409, message), dmWrite).text).toContain(message);
    }
  });

  it.each([
    ['Target "Vashra" has no known AC — resolve manually rather than inventing one.', 'Roll the dice'],
    ['"Vashra\'s Curse" cannot target the actor.', 'Choose another target'],
    ['"Vashra\'s Curse" has no uses remaining (0/3)', 'not enough uses'],
    ['Encounter "Vashra" is already the live fight for this campaign', 'Check its arguments'],
    ['Encounter 3 not found near Vashra', 'Check its arguments'],
  ])('keeps names out of: %s', (message, advice) => {
    const { text, outcomeUnknown } = describeDriverActionError(raw(400, message), dmWrite);
    expect(text).toContain(advice);
    expect(text).not.toContain('Vashra');
    expect(outcomeUnknown).toBe(false);
  });

  it('explains wrong arguments, but not complaints about stored data', () => {
    const { text } = describeDriverActionError(
      raw(400, 'Validation failed', {
        code: 'validation_failed',
        errors: [
          { field: 'delta', message: 'Expected number, received string' },
          { field: 'dmSecret', message: 'Vashra is too long' },
        ],
      }),
      dmWrite,
    );
    expect(text).toContain('Expected number, received string');
    expect(text).not.toContain('Vashra');
  });

  it('reports a server fault during a change as an unknown result, without its text', () => {
    for (const text of [raw(500, 'Vashra'), 'Vashra']) {
      const out = describeDriverActionError(text, dmWrite);
      expect(out.outcomeUnknown).toBe(true);
      expect(out.text).not.toContain('Vashra');
    }
  });

  it('leaves errors from player-level reads as a player would see them', () => {
    const read = { dmScoped: false, mutating: false, argNames: new Set<string>() };
    expect(describeDriverActionError(raw(400, 'Mira has no spellbook'), read).text).toContain('Mira has no spellbook');
  });
});
