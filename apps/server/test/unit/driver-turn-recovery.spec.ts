import { describeDriverActionError } from '../../src/modules/ai-driver/driver-action-error';
import {
  driverStepKey,
  findRepeatedStep as findByKey,
  newDriverTurnJournal,
  nextDriverTurnJournal,
  noteAccountTold,
  noteProposalAnswers,
  noteResultsRead,
  parseDriverTurnJournal,
  renderDriverChangeAccount,
  renderDriverRecoverySection,
  startDriverTurnRecovery,
  type DriverStepOutcome,
  type DriverTurnRecovery,
  type DriverTurnStep,
} from '../../src/modules/ai-driver/driver-turn-journal';

const step = (tool: string, args: Record<string, unknown>, outcome: DriverStepOutcome): DriverTurnStep => ({
  key: driverStepKey(tool, args),
  tool,
  outcome,
  args: '{}',
  result: null,
});
const findRepeatedStep = (recovery: DriverTurnRecovery, tool: string, args: Record<string, unknown>) =>
  findByKey(recovery, tool, driverStepKey(tool, args));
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
    ['reversed', false],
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

  it('answers each earlier roll once, but never re-runs a committed action', () => {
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

  it('going on after the answers rolls anew, and never asks again for what the DM just turned down (#2381)', () => {
    const roll = { expr: '1d20' };
    const turn = { encounterId: 1 };
    const goOn = (finished: boolean, ...steps: DriverTurnStep[]) =>
      startDriverTurnRecovery({ ...newDriverTurnJournal(), finished, steps }, false, true);
    expect(findRepeatedStep(goOn(true, step('roll_dice', roll, 'applied')), 'roll_dice', roll)).toBeNull();
    // The reply broke off, so nobody has used that roll yet.
    expect(findRepeatedStep(goOn(false, step('roll_dice', roll, 'applied')), 'roll_dice', roll)).not.toBeNull();

    const refused = goOn(true, step('next_turn', turn, 'rejected'));
    for (let i = 0; i < 3; i += 1) expect(findRepeatedStep(refused, 'next_turn', turn)?.outcome).toBe('rejected');
    // After another change the turn may well be over.
    refused.journal.steps.push(step('update_character_hp', {}, 'applied'));
    findRepeatedStep(refused, 'next_turn', turn);
    expect(findRepeatedStep(refused, 'next_turn', turn)).toBeNull();
  });

  it('going on, a step stops an equal one only until the fight has moved on (#2381)', () => {
    const at = (round: number, turnIndex: number, turnVersion = round * 3 + turnIndex) => ({ encounterId: 1, round, turnIndex, turnVersion });
    const blocks = (tool: string, outcome: DriverStepOutcome, now?: ReturnType<typeof at>) => {
      const done = { ...step(tool, {}, outcome), fight: at(1, 1) };
      return findRepeatedStep(startDriverTurnRecovery({ ...newDriverTurnJournal(), steps: [done] }, false, true, now), tool, {}) !== null;
    };
    for (const outcome of ['applied', 'rejected'] as const) {
      expect(blocks('next_turn', outcome, at(1, 1))).toBe(true);
      expect(blocks('next_turn', outcome, at(1, 2))).toBe(false);
      // An attack can be made again when its turn comes round.
      for (const now of [at(1, 2), at(2, 0), { ...at(2, 1), encounterId: 2 }, undefined]) expect(blocks('resolve_action', outcome, now)).toBe(true);
      for (const now of [at(2, 1), at(3, 0)]) expect(blocks('resolve_action', outcome, now)).toBe(false);
    }
  });

  it('going on, an equal change runs only after the AI has read why it did not (#2381)', () => {
    const hit = { characterId: 1, delta: -3 };
    const turn = { encounterId: 1 };
    const goOn = (...steps: DriverTurnStep[]) => startDriverTurnRecovery({ ...newDriverTurnJournal(), finished: true, steps }, false, true);
    const recovery = goOn(step('update_character_hp', hit, 'applied'), step('next_turn', turn, 'applied'));
    for (let i = 0; i < 2; i += 1) expect(findRepeatedStep(recovery, 'update_character_hp', hit)).not.toBeNull();
    expect(findRepeatedStep(recovery, 'next_turn', turn)).not.toBeNull();
    noteResultsRead(recovery);
    for (let i = 0; i < 2; i += 1) expect(findRepeatedStep(recovery, 'update_character_hp', hit)).toBeNull();

    // What the DM turned down is not asked for again.
    const refused = goOn(step('update_character_hp', hit, 'rejected'));
    for (let i = 0; i < 2; i += 1) {
      expect(findRepeatedStep(refused, 'update_character_hp', hit)?.outcome).toBe('rejected');
      noteResultsRead(refused);
    }
  });

  it('lists the steps that were taken, not the ones that were refused', () => {
    const { journal } = recoverFrom(step('add_combatant', {}, 'failed'), step('update_character_hp', {}, 'applied'));
    const text = renderDriverRecoverySection(journal, (s) => `<${s}>`);
    expect(text).toContain('- update_character_hp: done.');
    expect(text).not.toContain('add_combatant');
    expect(renderDriverRecoverySection(recoverFrom(step('a', {}, 'failed')).journal, String)).toBe('');
    expect(renderDriverRecoverySection(newDriverTurnJournal(), String)).toBe('');
  });

  it('keeps the newest steps and says so when the list is too long', () => {
    const many = Array.from({ length: 5_000 }, (_, i) => ({ ...step('add_note', { i }, 'applied'), args: `note ${i}` }));
    const text = renderDriverRecoverySection({ ...newDriverTurnJournal(), earlier: many }, String);
    expect(text.length).toBeLessThan(26_000);
    expect(text).toContain('note 4999');
    expect(text).not.toContain('note 1"');
    expect(text).toContain('Some earlier steps are not listed');
  });

  it('reads stored journals safely', () => {
    const stored = { id: 'j', complete: true, steps: [step('end_encounter', {}, 'pending'), step('a', {}, 'unknown')] };
    const waiting = { ...stored, steps: [{ ...stored.steps[0], confirmationId: 'confirm-1' }] };
    // A step still waits only while its approval is in the restored list (#2292).
    expect(parseDriverTurnJournal(JSON.stringify(waiting), new Set(['confirm-1'])).steps[0]).toMatchObject({
      outcome: 'pending',
      confirmationId: 'confirm-1',
    });
    expect(parseDriverTurnJournal(JSON.stringify(waiting)).steps[0].outcome).toBe('failed');
    expect(parseDriverTurnJournal(JSON.stringify(stored)).steps.map((s) => s.outcome)).toEqual(['failed', 'unknown']);
    for (const bad of [null, '', '{', '[]', '{"id":"j"}']) {
      expect(parseDriverTurnJournal(bad)).toMatchObject({ complete: false, steps: [] });
    }
    expect(parseDriverTurnJournal(null).finished).toBe(true);
    expect(parseDriverTurnJournal('{').finished).toBe(false);
    const oddChain = { ...stored, steps: [{ ...stored.steps[1], chainId: 7 }], earlier: [stored.steps[0], null] };
    const odd = parseDriverTurnJournal(JSON.stringify(oddChain));
    expect(odd.steps[0].chainId).toBeUndefined();
    expect(odd).toMatchObject({ complete: false, earlier: [{ outcome: 'failed' }] });
    const damaged = { ...stored, steps: [...stored.steps, { tool: 'x', outcome: 'constructor', key: 'k' }] };
    expect(parseDriverTurnJournal(JSON.stringify(damaged))).toMatchObject({ id: 'j', complete: false });
  });
});

describe('the account of answered changes (#2310)', () => {
  const change = (n: number, outcome: DriverStepOutcome, result: string | null = null): DriverTurnStep => ({
    ...step('adjust_treasury', { n }, outcome),
    args: `change ${n} ${'x'.repeat(700)}`,
    result,
    confirmationId: `c${n}`,
  });
  const account = (journal: ReturnType<typeof newDriverTurnJournal>) => renderDriverChangeAccount(journal, (text) => `<${text}>`);
  const numbers = (text: string): number[] => [...text.matchAll(/change (\d+) /g)].map((m) => Number(m[1]));

  it('is short, and tells what does not fit with the next message', () => {
    const steps = [...Array.from({ length: 30 }, (_, n) => change(n, 'failed', 'y'.repeat(5000))), change(30, 'pending')];
    let journal = nextDriverTurnJournal({ ...newDriverTurnJournal(), finished: true, steps });
    const first = account(journal);
    expect(numbers(first.text)).toEqual([...Array(20).keys(), 30]);
    expect(first.text).toContain('10 more have been answered');
    expect(first.text.length).toBeLessThan(15_000);

    noteAccountTold(first.listed);
    journal = nextDriverTurnJournal({ ...journal, finished: true });
    const second = account(journal);
    expect(numbers(second.text)).toEqual([20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30]);
    noteAccountTold(second.listed);
    expect(numbers(account(nextDriverTurnJournal({ ...journal, finished: true })).text)).toEqual([30]);
  });

  it('lists only the newest unanswered proposals, and still tells the answer to an older one', () => {
    const steps = Array.from({ length: 60 }, (_, n) => ({
      ...change(n, 'proposed', '{"proposal":{"status":"pending"}}'),
      confirmationId: undefined,
      proposalId: n + 1,
    }));
    const journal = nextDriverTurnJournal({ ...newDriverTurnJournal(), finished: true, steps });
    const reply = { action: 'update', entityType: 'quest', entityId: 4, note: '' };
    noteProposalAnswers(journal, (id) => ({ ...reply, status: id === 1 ? 'rejected' : 'pending' }));
    expect(journal.changes).toHaveLength(51);
    const { text } = account(parseDriverTurnJournal(JSON.stringify(journal)));
    expect(numbers(text)).toEqual([0, ...Array.from({ length: 10 }, (_, n) => 50 + n)]);
    expect(text).toContain('At least 40 older proposals are waiting too');
    expect(text).not.toContain('pending');
  });

  it('says nothing about steps that no DM had to answer', () => {
    const steps = [step('adjust_treasury', {}, 'applied'), step('adjust_treasury', {}, 'failed')];
    expect(account({ ...newDriverTurnJournal(), steps }).text).toBe('');
  });

  it('tells an answer that came while the AI was answering', () => {
    const waiting = change(1, 'pending');
    const journal = { ...newDriverTurnJournal(), changes: [waiting] };
    const { listed } = account(journal);
    waiting.outcome = 'applied';
    noteAccountTold(listed);
    expect(account(nextDriverTurnJournal({ ...journal, finished: true })).text).toContain('approved by the DM, and done');
  });

  it('survives being stored, with one step for a change that is in two lists', () => {
    const [known, waiting] = [{ ...change(1, 'applied'), created: { encounterId: 7 } }, change(2, 'pending')];
    const stored = { ...newDriverTurnJournal(), earlier: [known, waiting], changes: [known, waiting] };
    const read = parseDriverTurnJournal(JSON.stringify(stored), new Set(['c2']));
    expect(read.changes.map((s) => s.outcome)).toEqual(['applied', 'pending']);
    expect(read.changes[0]).toBe(read.earlier[0]);
    expect(account(read).text).toContain('"created":{"encounterId":7}');

    // A journal of an older version has none of this.
    const { changes: _changes, ...old } = stored;
    expect(parseDriverTurnJournal(JSON.stringify(old))).toMatchObject({ complete: true, changes: [] });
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
