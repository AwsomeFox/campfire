import { createHash, randomUUID } from 'node:crypto';

/**
 * Turn journal (#2232): what the AI already did while answering the current message.
 *
 * Retry, nudge and flag run the same message again. Without this record the model started from
 * nothing and repeated changes that were already saved (a trap damaged a character twice). The
 * journal is written BEFORE each change is dispatched and updated after it, so it is still right
 * if the server dies in between: a step that never got its result stays `unknown`.
 *
 * It holds tool arguments and results read with DM authority, so it is server-only. It is never
 * part of the session object, which every member can read.
 */
export type DriverStepOutcome =
  | 'applied'
  | 'proposed' // filed for review
  | 'pending' // waiting for a DM to approve it
  | 'rejected' // a DM said no
  | 'undone' // applied, then undone by a person: leave it
  | 'reversed' // applied, then taken back by the AI itself: free to run again
  | 'failed' // refused; nothing changed
  | 'unknown'; // dispatched, but the result was never seen

/** Whose turn it is in the running fight. */
export interface DriverFightTurn {
  encounterId: number;
  round: number;
  turnIndex: number;
  combatantId: number | null;
}

export interface DriverTurnStep {
  /** Same tool with the same meaningful arguments. See {@link driverStepKey}. */
  key: string;
  tool: string;
  outcome: DriverStepOutcome;
  /** Short, secret-free argument summary for the prompt. */
  args: string;
  /** Bounded, redacted result. */
  result: string | null;
  /** Why the DM rejected this change, in the DM's own words (#2366). */
  note?: string;
  confirmationId?: string;
  /** The proposal this step filed; its answer is read from there (#2310). */
  proposalId?: number;
  /** Undo chain of an action commit, or the chain an `undo_action` step took back. */
  chainId?: string;
  /** Id of what an approved change created, taken from its result (#2310). */
  created?: Record<string, number>;
  /** The answer to this change that the AI has already been told (#2310). */
  told?: DriverStepOutcome;
  /** A DM has answered this change and the AI has not taken it up since, so it may go on from it (#2381). */
  answered?: boolean;
  /** Where the running fight stood when the AI asked for this step (#2381). */
  fight?: DriverFightTurn;
  /** How many turns on this message have ended normally since this step was taken, its own included (#2381). */
  ended?: number;
}

export interface DriverTurnJournal {
  /** Identifies the message being answered; the same across every retry of it. */
  id: string;
  /** False when some steps are not known, e.g. they ran on a version that kept no journal. */
  complete: boolean;
  /** Whether the turn ended normally. Anything else (failure, pause, crash) leaves it false. */
  finished: boolean;
  /** A DM let the AI go on, that turn did not end normally, and no DM has answered anything since (#2381). */
  goingOn?: boolean;
  /** Steps taken for this message. A retry never repeats them. */
  steps: DriverTurnStep[];
  /** Steps of the unfinished messages before this one. Information for the AI, never a block. */
  earlier: DriverTurnStep[];
  /**
   * Changes from earlier messages that still wait for a DM, or whose answer the AI had not been told
   * when this message began (#2310). A step in here can also be in `earlier`; it is then one object.
   */
  changes: DriverTurnStep[];
}

/** The journal as one attempt sees it. */
export interface DriverTurnRecovery {
  journal: DriverTurnJournal;
  /** Steps from earlier attempts at the same message that stood when this attempt began. */
  carried: ReadonlySet<DriverTurnStep>;
  /** Steps that no longer stop an equal call; see {@link ANSWER_ONCE_TOOLS} and {@link noteResultsRead}. */
  answered: Set<DriverTurnStep>;
  /** True when a player disputed the outcome, so the AI may take a step back and redo it. */
  redecide: boolean;
  /** True when a DM let the AI go on (#2381): what comes next can look just like what was done. */
  goesOn: boolean;
  /** Keys refused once while re-deciding; the next identical call may run. */
  refused: Set<string>;
  /** While going on: steps that stopped an equal call whose refusal the AI has not read yet. */
  stopped: Set<DriverTurnStep>;
  /** While going on: the last change the AI sent was a new one, so the turn may well be over after it. */
  movedOn: boolean;
  /** Previewed actions of this attempt: chain id to the key of committing that action. */
  previews: Map<string, string>;
}

const OUTCOMES: Record<DriverStepOutcome, true> = {
  applied: true,
  proposed: true,
  pending: true,
  rejected: true,
  undone: true,
  reversed: true,
  failed: true,
  unknown: true,
};

/** Enough to recognise what was done; the current state is read again when more is needed. */
const MAX_STEP_TEXT = 800;

/** Upper bound for the step lists in one prompt; the newest steps are kept. */
const MAX_SECTION_TEXT = 24_000;

/** Arguments that differ between two attempts at the same change, or never affect it. */
const IGNORED_ARGS = new Set(['campaignId', 'propose', 'idempotencyKey', 'expectedUpdatedAt']);

const ROLL_TOOLS = ['roll_dice', 'roll_action_dice', 'roll_check', 'roll_creature_check', 'saving_throw'];

const TURN_TOOLS = ['next_turn', 'end_turn'];

/** What a creature does when its turn comes round again. */
const CREATURE_TOOLS = ['resolve_action', 'apply_action', ...ROLL_TOOLS];

/**
 * Calls that are normal to make several times with the same arguments in one turn. The recorded
 * result answers the first repeat (so a retry cannot fish for a better roll) and later ones run.
 * Every other change is never made twice by a retry.
 */
const ANSWER_ONCE_TOOLS = new Set([...ROLL_TOOLS, ...TURN_TOOLS]);

export function newDriverTurnJournal(): DriverTurnJournal {
  return { id: randomUUID(), complete: true, finished: false, steps: [], earlier: [], changes: [] };
}

/** The journal of a message nothing is known about: it ran on a version that kept no journal. */
export function unknownDriverTurnJournal(): DriverTurnJournal {
  return { ...newDriverTurnJournal(), complete: false, finished: true };
}

/** Every change that had to wait for a DM, as an approval or as a proposal, oldest first. */
function confirmedSteps(journal: DriverTurnJournal): DriverTurnStep[] {
  return [...new Set([...journal.changes, ...journal.earlier, ...journal.steps])].filter(
    (step) => step.confirmationId || step.proposalId,
  );
}

function isWaiting(step: DriverTurnStep): boolean {
  return step.outcome === 'pending' || step.outcome === 'proposed';
}

/** The step of a change that waited for a DM, while it is still being kept track of. */
export function findConfirmedStep(journal: DriverTurnJournal, confirmationId: string): DriverTurnStep | undefined {
  return confirmedSteps(journal).find((step) => step.confirmationId === confirmationId);
}

/** The changes the AI must still be told about, whatever becomes of the message (#2310). */
function carriedOver(previous: DriverTurnJournal): DriverTurnStep[] {
  return confirmedSteps(previous).filter((step) => isWaiting(step) || step.outcome !== step.told);
}

/** The journal for a new message. Steps of messages that never finished come along with it. */
export function nextDriverTurnJournal(previous: DriverTurnJournal | undefined): DriverTurnJournal {
  const journal = newDriverTurnJournal();
  if (!previous) return journal;
  const next = { ...journal, changes: carriedOver(previous) };
  if (previous.finished) return next;
  return { ...next, complete: previous.complete, earlier: [...previous.earlier, ...previous.steps] };
}

/** What is left when the AI DM is switched off or changes its mode, or null when that is nothing (#2310). */
export function driverJournalAfterReset(previous: DriverTurnJournal | undefined): DriverTurnJournal | null {
  if (!previous) return null;
  const changes = carriedOver(previous);
  if (changes.length === 0) return null;
  return { ...newDriverTurnJournal(), finished: true, changes };
}

/** How many unanswered proposals of earlier messages are followed; the newest are kept. */
const MAX_FOLLOWED_PROPOSALS = 50;

/** What the proposals table says about one proposal. */
export interface DriverProposalRecord {
  status: string;
  action: string;
  entityType: string;
  entityId: number | null;
  note: string;
}

/** Take over what became of the proposals the AI filed (#2310). */
export function noteProposalAnswers(
  journal: DriverTurnJournal,
  lookup: (proposalId: number) => DriverProposalRecord | undefined,
): void {
  for (const step of confirmedSteps(journal)) {
    if (step.outcome !== 'proposed' || !step.proposalId) continue;
    const record = lookup(step.proposalId);
    if (!record || record.status === 'pending') continue;
    step.outcome = record.status === 'approved' ? 'applied' : record.status === 'rejected' ? 'rejected' : 'failed';
    // Until now this was the proposal as it was filed.
    step.result = record.note ? `Note from the DM: ${record.note}` : null;
    step.answered = true;
    journal.goingOn = false;
    if (step.outcome === 'applied' && record.action === 'create' && record.entityId !== null) {
      step.created = { [record.entityType === 'rule_entry' ? 'entryId' : `${record.entityType}Id`]: record.entityId };
    }
  }
  const dropped = new Set(journal.changes.filter((step) => step.outcome === 'proposed').slice(0, -MAX_FOLLOWED_PROPOSALS));
  if (dropped.size > 0) journal.changes = journal.changes.filter((step) => !dropped.has(step));
}

/** The id of the proposal a call filed. Some tools answer with the proposal itself. */
export function proposalIdFrom(resultText: string): number | undefined {
  try {
    const result = JSON.parse(resultText) as { id?: unknown; proposal?: { id?: unknown } } | null;
    const id = result?.proposal ? result.proposal.id : result?.id;
    return typeof id === 'number' ? id : undefined;
  } catch {
    return undefined;
  }
}

/** The turn ended normally: whatever was left open before it is settled. */
export function finishDriverTurn(journal: DriverTurnJournal): void {
  journal.finished = true;
  journal.goingOn = false;
  journal.earlier = [];
  for (const step of journal.steps) step.ended = (step.ended ?? 0) + 1;
}

/**
 * Whether a DM has answered what the last turn asked for, and the AI has not taken that up since (#2381).
 * That nothing is left on the list of approvals is for the caller to check. Proposals count for the last
 * turn only: an older one can wait for days, and answering it is no reason to go on.
 */
export function canGoOn(journal: DriverTurnJournal): boolean {
  const answered = confirmedSteps(journal).some((s) => s.answered && (s.confirmationId || journal.steps.includes(s)));
  return answered && !journal.steps.some(isWaiting);
}

/** The answers the AI may go on from. */
export function newAnswers(journal: DriverTurnJournal): DriverTurnStep[] {
  return confirmedSteps(journal).filter((step) => step.answered);
}

/** Whether a step counts as taken. A refused or taken-back step changed nothing in the end. */
function stands(step: DriverTurnStep): boolean {
  return step.outcome !== 'failed' && step.outcome !== 'reversed';
}

/** Whether the AI has gone on from this step already. Only its last turn can be sent all over again by mistake. */
function isOlder(step: DriverTurnStep): boolean {
  return (step.ended ?? 0) > 1;
}

/** Whether a creature's action is a whole round ago, so that an equal one is a new step (#2381). */
function isPast(step: DriverTurnStep, now: DriverFightTurn | undefined): boolean {
  const then = step.fight;
  if (!CREATURE_TOOLS.includes(step.tool) || !then || then.encounterId !== now?.encounterId) return false;
  const rounds = now.round - then.round;
  // Its place in the order changes when another creature leaves the fight.
  return rounds > 1 || (rounds === 1 && (now.turnIndex >= then.turnIndex || now.combatantId === then.combatantId));
}

export function startDriverTurnRecovery(
  journal: DriverTurnJournal,
  redecide = false,
  /** The AI goes on after a DM's answers (#2381), rather than doing the same message over. */
  goesOn = false,
  fight?: DriverFightTurn,
): DriverTurnRecovery {
  if (goesOn) {
    // An answer can be for a change from before the last message. That one is not repeated either.
    const older = new Set(journal.changes.filter((step) => !isWaiting(step)));
    const others = (steps: DriverTurnStep[]) => steps.filter((step) => !older.has(step));
    journal.steps = [...older, ...others(journal.steps)];
    journal.earlier = others(journal.earlier);
    journal.changes = others(journal.changes);
  }
  const isUsed = (step: DriverTurnStep): boolean => {
    if (TURN_TOOLS.includes(step.tool)) return isOlder(step);
    // A reply that was finished has used its rolls: what comes next is rolled anew.
    if (ROLL_TOOLS.includes(step.tool) && !step.confirmationId && step.ended) return true;
    return isPast(step, fight);
  };
  const used = goesOn ? journal.steps.filter(isUsed) : [];
  return {
    journal,
    carried: new Set(journal.steps.filter(stands)),
    answered: new Set(used),
    redecide,
    goesOn,
    refused: new Set(),
    stopped: new Set(),
    movedOn: false,
    previews: new Map(),
  };
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => [k, canonical(v)]),
  );
}

export function driverStepKey(tool: string, args: Record<string, unknown>): string {
  const meaningful = Object.fromEntries(Object.entries(args).filter(([k]) => !IGNORED_ARGS.has(k)));
  return createHash('sha256').update(`${tool}:${JSON.stringify(canonical(meaningful))}`).digest('hex');
}

/** Whether the step really changed something, unlike a roll. */
export function isAppliedChange(step: DriverTurnStep): boolean {
  return step.outcome === 'applied' && !ANSWER_ONCE_TOOLS.has(step.tool);
}

/** A preview rolls and shows an outcome but changes nothing, so it is neither recorded nor blocked. */
export function isDriverPreview(tool: string, args: Record<string, unknown>): boolean {
  return tool === 'resolve_action' && args.commit !== true;
}

/** Remember what a preview would commit, so applying it counts as the same step as committing it. */
export function notePreview(recovery: DriverTurnRecovery, args: Record<string, unknown>, resultText: string): void {
  try {
    const { chainId } = JSON.parse(resultText) as { chainId?: unknown };
    if (typeof chainId === 'string') {
      recovery.previews.set(chainId, driverStepKey('resolve_action', { ...args, commit: true }));
    }
  } catch {
    // Not JSON: nothing to remember.
  }
}

/** The key of a call made in this attempt. */
export function driverCallKey(recovery: DriverTurnRecovery, tool: string, args: Record<string, unknown>): string {
  const previewed = tool === 'apply_action' ? recovery.previews.get(String(args.chainId)) : undefined;
  return previewed ?? driverStepKey(tool, args);
}

/**
 * The AI writes again, so it has read why a step was not repeated. When it was going on (#2381) and still
 * sends an equal call after that, it means a new step, like a second hit of the same size. Each refusal
 * uses up one equal step of the last turn: when that made two, both can be sent again by mistake.
 */
export function noteResultsRead(recovery: DriverTurnRecovery): void {
  for (const step of recovery.stopped) recovery.answered.add(step);
  recovery.stopped.clear();
}

/** Whether a DM had to approve an equal change before. When the AI goes on, a repeat needs that too (#2381). */
export function neededApproval(recovery: DriverTurnRecovery, key: string): boolean {
  const { steps } = recovery.journal;
  return recovery.goesOn && steps.some((step) => step.key === key && !!step.confirmationId && !ANSWER_ONCE_TOOLS.has(step.tool));
}

/**
 * The earlier step this call would repeat, or null when it may run.
 *
 * A call is a repeat while as many equal steps stand as did when this attempt began. So a step the
 * AI undid may run once more, and a step no earlier attempt made is not limited here. A step of
 * THIS attempt with an unknown result also blocks: the model sees that error and would otherwise
 * naturally try the same change again.
 *
 * Not every reversal is an undo (-5 HP can be answered with +5). While re-deciding a disputed
 * outcome, the first equal call is therefore refused with an explanation, and the next one runs if
 * the AI has made another change since the step, or has asked the DM for one. A plain retry never
 * gets this exception.
 *
 * When the AI goes on (#2381), see {@link noteResultsRead}: that covers what was done, and ending a turn
 * whatever the DM said to it. Anything else the DM turned down stays refused. Right after a new change,
 * the end of a turn is a new step too.
 */
export function findRepeatedStep(recovery: DriverTurnRecovery, tool: string, key: string): DriverTurnStep | null {
  const { steps } = recovery.journal;
  const open = steps.filter((step) => step.key === key && stands(step) && !recovery.answered.has(step));
  const unknown = open.find((step) => step.outcome === 'unknown');
  const endsTurn = recovery.goesOn && TURN_TOOLS.includes(tool);
  const last = open.at(-1);
  if (ANSWER_ONCE_TOOLS.has(tool) && !endsTurn) {
    if (recovery.goesOn && last?.outcome === 'rejected') return last;
    const step = open.find((s) => recovery.carried.has(s) || s === unknown) ?? null;
    if (step) recovery.answered.add(step);
    return step;
  }
  const before = [...recovery.carried].filter((step) => step.key === key && !recovery.answered.has(step)).length;
  const isNew = !unknown && (open.length < before || before === 0 || (endsTurn && recovery.movedOn));
  if (!endsTurn) recovery.movedOn = isNew;
  if (!last || isNew) return null;
  if (unknown && !endsTurn) return unknown;
  if (recovery.goesOn && (endsTurn || last.outcome === 'applied')) {
    const held = open.filter((step) => !recovery.stopped.has(step));
    for (const step of [...held.filter(isOlder), ...held.filter((s) => !isOlder(s)).slice(0, 1)]) recovery.stopped.add(step);
  }
  if (recovery.redecide && last.outcome === 'applied') {
    const changedSince = steps
      .slice(steps.indexOf(last) + 1)
      .some((s) => !recovery.carried.has(s) && (isAppliedChange(s) || s.outcome === 'pending' || s.outcome === 'proposed'));
    if (changedSince && recovery.refused.delete(key)) {
      last.outcome = 'reversed';
      return null;
    }
    recovery.refused.add(key);
  }
  return last;
}

/** Recognise applied actions that have been undone since, and by whom. */
export function markUndoneSteps(journal: DriverTurnJournal, isChainUndone: (chainId: string) => boolean): void {
  const all = [...new Set([...journal.changes, ...journal.earlier, ...journal.steps])];
  const isUndo = (step: DriverTurnStep): boolean => step.tool === 'undo_action';
  for (const step of all) {
    if (step.outcome !== 'applied' || !step.chainId || isUndo(step) || !isChainUndone(step.chainId)) continue;
    const byAi = all.some(
      (s) => isUndo(s) && s.chainId === step.chainId && (s.outcome === 'applied' || s.outcome === 'unknown'),
    );
    step.outcome = byAi ? 'reversed' : 'undone';
  }
}

const OUTCOME_TEXT: Record<DriverStepOutcome, string> = {
  applied: 'done',
  proposed: 'sent to the DM as a proposal',
  pending: 'waiting for the DM to approve it',
  rejected: 'turned down by the DM',
  undone: 'done, then undone by someone. Leave it undone',
  reversed: 'done, then taken back by you',
  failed: 'refused, nothing changed',
  unknown: 'result unknown, it may or may not have happened',
};

/** Tool result for a repeat that was not run. */
export function repeatedStepResult(step: DriverTurnStep, { redecide, goesOn }: Pick<DriverTurnRecovery, 'redecide' | 'goesOn'>): string {
  const mayResend = redecide && step.outcome === 'applied' && !ANSWER_ONCE_TOOLS.has(step.tool);
  const endsTurn = goesOn && TURN_TOOLS.includes(step.tool);
  const mayBeNew = goesOn && step.outcome === 'applied' && !ANSWER_ONCE_TOOLS.has(step.tool);
  return JSON.stringify({
    status: 'not_repeated',
    earlierOutcome: step.outcome,
    message:
      `This same step was already taken while answering this message (${OUTCOME_TEXT[step.outcome]}), ` +
      'so it was not run again. Read the current state if you need it, then carry on from there.' +
      (mayResend ? ' If you have reversed it since, for example with an opposite change, send this same call again and it will run.' : '') +
      (mayBeNew ? ' If you mean a new step that only looks the same, for example a second hit of the same size, send this same call again.' : '') +
      (endsTurn ? ' If the turn that is on now is over, send this same call again.' : ''),
    ...(step.result ? { earlierResult: step.result } : {}),
  });
}

/**
 * Prompt section with the steps already taken; empty when there is nothing to say.
 *
 * Steps taken for this same message must not be repeated. Steps of earlier messages that never
 * finished are listed apart and for information only, because the player may well want the same
 * kind of thing to happen again.
 */
export function renderDriverRecoverySection(
  journal: DriverTurnJournal,
  wrapUntrusted: (input: string) => string,
  /** Changes the AI is told about by {@link renderDriverChangeAccount} in the same request. */
  accounted: ReadonlyMap<DriverTurnStep, DriverStepOutcome> = new Map(),
  /** A DM let the AI go on (#2381), and that request says what to tell. */
  goesOn = false,
): string {
  // A refused step changed nothing and may be tried again, so it is not listed.
  const taken = (steps: DriverTurnStep[]): DriverTurnStep[] => steps.filter((step) => step.outcome !== 'failed');
  let room = MAX_SECTION_TEXT;
  let leftOut = false;
  const list = (steps: DriverTurnStep[]): string[] => {
    const lines: string[] = [];
    for (const step of [...steps].reverse()) {
      const line =
        `- ${step.tool}: ${OUTCOME_TEXT[step.outcome]}.\n` +
        wrapUntrusted(
          JSON.stringify({
            arguments: step.args,
            result: step.result,
            ...(step.note ? { noteFromDm: step.note } : {}),
            // Results are shortened, and the AI needs this id to undo its own action.
            ...(step.chainId && step.outcome === 'applied' ? { chainId: step.chainId } : {}),
          }),
        );
      room -= line.length;
      if (room < 0) {
        leftOut = true;
        break;
      }
      lines.unshift(line);
    }
    return lines;
  };
  const own = taken(journal.steps);
  const earlier = taken(journal.earlier).filter((step) => !accounted.has(step));
  if (own.length === 0 && earlier.length === 0 && journal.complete) return '';

  // This message's own steps come first when there is not room for everything.
  const ownLines = list(own);
  const earlierLines = list(earlier);
  const out: string[] = [];
  if (earlier.length > 0) {
    out.push(
      '## Your previous turn stopped early',
      'These steps were already taken for messages before this one, oldest first.',
      'If you finish that work now, do not repeat them.',
      ...earlierLines,
    );
  }
  if (own.length > 0) {
    out.push(
      '## Carry on from an earlier attempt',
      'You already worked on this same message. Do not start over. Steps taken so far, oldest first:',
      ...ownLines,
      ...(goesOn
        ? [
            'These steps are over: never make one of them a second time.',
            'Something new can look just the same, for example the same attack a round later. That is a new step, so send it.',
          ]
        : ['Never repeat a step listed here, and do not roll again for something already rolled.']),
      'To correct a step, undo it or make a new opposite change.',
      goesOn ? 'Go on with what is left.' : 'Continue with what is left, then narrate the whole outcome.',
    );
  }
  out.push('## About earlier steps', 'People may have changed things since. The current state always wins over these lists.');
  if ([...own, ...earlier].some((step) => step.outcome === 'unknown')) {
    out.push('Where a result is unknown, read the current state to see whether it happened. If you cannot tell, ask the table.');
  }
  if (leftOut || !journal.complete) {
    out.push('Some earlier steps are not listed. Read the current state before you change anything.');
  }
  return out.join('\n');
}

/** The most answered changes in one account; the others follow with the next message. */
const MAX_ACCOUNT_ANSWERS = 20;

/** The most unanswered proposals in one account; they can wait for days. */
const MAX_ACCOUNT_PROPOSALS = 10;

/** The longest piece of text in one line of the account. */
const MAX_ACCOUNT_TEXT = 240;

const ANSWER_TEXT: Record<DriverStepOutcome, string> = {
  ...OUTCOME_TEXT,
  proposed: 'a proposal the DM has not answered yet',
  applied: 'approved by the DM, and done',
  undone: 'approved by the DM and done, then undone by someone. Leave it undone',
  reversed: 'approved by the DM and done, then taken back by you',
  rejected: 'rejected by the DM. It did not happen',
  failed: 'failed. It did not happen',
};

/**
 * What became of the changes that had to wait for a DM, from the server's own records (#2310): each
 * answer the AI has not been told yet, and what still waits. `listed` holds what the text says about
 * which change; pass it to {@link noteAccountTold} when the turn has ended normally.
 */
export function renderDriverChangeAccount(
  journal: DriverTurnJournal,
  wrapUntrusted: (input: string) => string,
): { text: string; listed: Map<DriverTurnStep, DriverStepOutcome> } {
  const all = confirmedSteps(journal);
  const proposed = all.filter((step) => step.outcome === 'proposed');
  const waiting = [...all.filter((step) => step.outcome === 'pending'), ...proposed.slice(-MAX_ACCOUNT_PROPOSALS)];
  // A repeat of a message is told again what that message was told at first.
  const answered = all.filter(
    (step) => !isWaiting(step) && (step.outcome !== step.told || journal.changes.includes(step)),
  );
  const shown = answered.slice(0, MAX_ACCOUNT_ANSWERS);
  const listed = new Map([...shown, ...waiting].map((step) => [step, step.outcome]));
  if (listed.size === 0) return { text: '', listed };

  const short = (text: string): string => (text.length > MAX_ACCOUNT_TEXT ? `${text.slice(0, MAX_ACCOUNT_TEXT)}…` : text);
  const line = (step: DriverTurnStep): string => {
    const about: Record<string, unknown> = { arguments: short(step.args) };
    if (step.created) about.created = step.created;
    // Left out where it would only repeat the arguments.
    const plain = step.proposalId ? step.outcome === 'proposed' : step.created || step.outcome === 'rejected';
    if (step.result && !plain) {
      // A DM's note is told whole: the AI has no other way to read it.
      about[step.outcome === 'failed' ? 'reason' : 'result'] = step.proposalId ? step.result : short(step.result);
    }
    if (step.note) about.noteFromDm = step.note;
    return `- ${step.tool}: ${ANSWER_TEXT[step.outcome]}.\n${wrapUntrusted(JSON.stringify(about))}`;
  };

  const out = ['## What became of the changes you asked for', 'This comes from the server and is exact.'];
  if (shown.length > 0) out.push('Answered since your last turn, oldest first:', ...shown.map(line));
  if (answered.length > shown.length) {
    out.push(`${answered.length - shown.length} more have been answered. You are told about them next time.`);
  }
  if (waiting.length > 0) out.push('Still waiting. These have NOT happened:', ...waiting.map(line));
  if (proposed.length > MAX_ACCOUNT_PROPOSALS) {
    // Not every older proposal is followed.
    out.push(`At least ${proposed.length - MAX_ACCOUNT_PROPOSALS} older proposals are waiting too.`);
  }
  out.push('Never send an approved or a waiting change again. Never tell something as real that did not happen.');
  if (shown.some((step) => step.proposalId && step.outcome === 'applied')) {
    out.push('The DM may have edited a proposal before approving it.');
  }
  if (shown.some((step) => step.note)) {
    out.push('noteFromDm says why the DM rejected a change. Take it into account before you ask for something like it.');
  }
  if (shown.some((step) => step.outcome === 'unknown')) {
    out.push('Where a result is unknown, read the current state to see whether it happened.');
  }
  out.push('This list is only for you: keep ids, and anything the players cannot see, out of what you tell them.');
  return { text: out.join('\n'), listed };
}

/** The AI has answered a request with this account in it, so the next one does not repeat it. */
export function noteAccountTold(listed: ReadonlyMap<DriverTurnStep, DriverStepOutcome>): void {
  for (const [step, outcome] of listed) step.told = outcome;
}

/** What the id in the result of these tools belongs to. */
const CREATED_ID: ReadonlyMap<string, string> = new Map([
  ['create_encounter', 'encounterId'],
  ['commit_encounter', 'encounterId'],
  ['add_combatant', 'combatantId'],
  ['add_inventory_item', 'itemId'],
  ['add_note', 'noteId'],
  ['whisper_to_player', 'noteId'],
  ['generate_map', 'attachmentId'],
]);

/** The id of what a call created, or undefined when it created nothing with an id. */
export function createdIdFrom(
  tool: string,
  resultText: string,
  args: Record<string, unknown> = {},
): Record<string, number> | undefined {
  // Adding several creatures at once answers with the first of them only.
  const name = tool === 'add_combatant' && Number(args.count) > 1 ? 'firstCombatantId' : CREATED_ID.get(tool);
  if (!name) return undefined;
  try {
    const result = JSON.parse(resultText) as { id?: unknown; attachmentId?: unknown; encounter?: { id?: unknown } } | null;
    const id = tool === 'generate_map' ? result?.attachmentId : tool === 'commit_encounter' ? result?.encounter?.id : result?.id;
    return typeof id === 'number' ? { [name]: id } : undefined;
  } catch {
    return undefined;
  }
}

/** Compact, bounded text for the journal. */
export function summarizeForJournal(text: string): string {
  let compact = text;
  try {
    compact = JSON.stringify(JSON.parse(text));
  } catch {
    // Not JSON: keep as is.
  }
  return compact.length > MAX_STEP_TEXT ? `${compact.slice(0, MAX_STEP_TEXT)}…` : compact;
}

/** Undo chain id from an action result, or undefined when nothing undoable was committed. */
export function undoChainIdFrom(resultText: string): string | undefined {
  try {
    const parsed = JSON.parse(resultText) as { undoToken?: { chainId?: unknown } | null };
    const chainId = parsed?.undoToken?.chainId;
    return typeof chainId === 'string' && chainId ? chainId : undefined;
  } catch {
    return undefined;
  }
}

function isFightTurn(value: unknown): value is DriverFightTurn {
  const turn = value as DriverFightTurn | null | undefined;
  return !!turn && [turn.encounterId, turn.round, turn.turnIndex, turn.combatantId ?? 0].every(Number.isInteger);
}

function isIdMap(value: unknown): value is Record<string, number> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.values(value).every(Number.isInteger);
}

/**
 * Read a stored journal. A step that waits for a DM keeps waiting while its approval is still in the
 * list (#2292); without one it never ran. Anything unreadable becomes "steps not known", never "no
 * steps".
 */
export function parseDriverTurnJournal(
  raw: string | null | undefined,
  waitingIds: ReadonlySet<string> = new Set(),
): DriverTurnJournal {
  if (!raw) return unknownDriverTurnJournal();
  const unreadable: DriverTurnJournal = { ...newDriverTurnJournal(), complete: false };
  try {
    const value = JSON.parse(raw) as Partial<DriverTurnJournal> | null;
    if (!value || typeof value.id !== 'string' || !Array.isArray(value.steps)) return unreadable;
    let complete = value.complete === true;
    const read = (stored: unknown): DriverTurnStep[] => {
      const all = Array.isArray(stored) ? (stored as Array<DriverTurnStep | null>) : [];
      const steps = all.filter(
        (s): s is DriverTurnStep =>
          !!s && typeof s.key === 'string' && typeof s.tool === 'string' && Object.hasOwn(OUTCOMES, s.outcome),
      );
      if (steps.length !== all.length) complete = false;
      return steps.map((s) => ({
        ...s,
        confirmationId: typeof s.confirmationId === 'string' ? s.confirmationId : undefined,
        proposalId: Number.isInteger(s.proposalId) ? s.proposalId : undefined,
        args: typeof s.args === 'string' ? s.args : '',
        result: typeof s.result === 'string' ? s.result : null,
        note: typeof s.note === 'string' ? s.note : undefined,
        chainId: typeof s.chainId === 'string' ? s.chainId : undefined,
        created: isIdMap(s.created) ? s.created : undefined,
        answered: s.answered === true ? true : undefined,
        fight: isFightTurn(s.fight) ? s.fight : undefined,
        ended: Number.isInteger(s.ended) ? s.ended : undefined,
        told: s.told && Object.hasOwn(OUTCOMES, s.told) ? s.told : undefined,
        outcome: s.outcome === 'pending' && !waitingIds.has(String(s.confirmationId)) ? 'failed' : s.outcome,
      }));
    };
    const steps = read(value.steps);
    const earlier = read(value.earlier);
    const sameChange = (change: DriverTurnStep): DriverTurnStep =>
      [...earlier, ...steps].find(
        (s) =>
          (s.confirmationId !== undefined && s.confirmationId === change.confirmationId) ||
          (s.proposalId !== undefined && s.proposalId === change.proposalId),
      ) ?? change;
    const changes = read(value.changes).map(sameChange);
    return { id: value.id, complete, finished: value.finished === true, goingOn: value.goingOn === true, steps, earlier, changes };
  } catch {
    return unreadable;
  }
}
