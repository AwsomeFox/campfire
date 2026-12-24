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

export interface DriverTurnStep {
  /** Same tool with the same meaningful arguments. See {@link driverStepKey}. */
  key: string;
  tool: string;
  outcome: DriverStepOutcome;
  /** Short, secret-free argument summary for the prompt. */
  args: string;
  /** Bounded, redacted result. */
  result: string | null;
  confirmationId?: string;
  /** Undo chain of an action commit, or the chain an `undo_action` step took back. */
  chainId?: string;
}

export interface DriverTurnJournal {
  /** Identifies the message being answered; the same across every retry of it. */
  id: string;
  /** False when some steps are not known, e.g. they ran on a version that kept no journal. */
  complete: boolean;
  /** Whether the turn ended normally. Anything else (failure, pause, crash) leaves it false. */
  finished: boolean;
  /** Steps taken for this message. A retry never repeats them. */
  steps: DriverTurnStep[];
  /** Steps of the unfinished messages before this one. Information for the AI, never a block. */
  earlier: DriverTurnStep[];
}

/** The journal as one attempt sees it. */
export interface DriverTurnRecovery {
  journal: DriverTurnJournal;
  /** Steps from earlier attempts at the same message that stood when this attempt began. */
  carried: ReadonlySet<DriverTurnStep>;
  /** Carried steps that have already answered one repeat; see {@link ANSWER_ONCE_TOOLS}. */
  answered: Set<DriverTurnStep>;
  /** True when a player disputed the outcome, so the AI may take a step back and redo it. */
  redecide: boolean;
  /** Keys refused once while re-deciding; the next identical call may run. */
  refused: Set<string>;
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

/**
 * Calls that are normal to make several times with the same arguments in one turn. The recorded
 * result answers the first repeat (so a retry cannot fish for a better roll) and later ones run.
 * Every other change is never made twice by a retry.
 */
const ANSWER_ONCE_TOOLS = new Set([
  'roll_dice',
  'roll_action_dice',
  'roll_check',
  'roll_creature_check',
  'saving_throw',
  'next_turn',
  'end_turn',
]);

export function newDriverTurnJournal(): DriverTurnJournal {
  return { id: randomUUID(), complete: true, finished: false, steps: [], earlier: [] };
}

/** The journal of a message nothing is known about: it ran on a version that kept no journal. */
export function unknownDriverTurnJournal(): DriverTurnJournal {
  return { ...newDriverTurnJournal(), complete: false, finished: true };
}

/** Made after a DM's approval, so the AI never saw the result and does not know the new id. */
function isApprovedCreation(step: DriverTurnStep): boolean {
  return step.outcome === 'applied' && !!step.confirmationId && ['generate_map', 'create_encounter'].includes(step.tool);
}

/**
 * The journal for a new message. Steps of messages that never finished come along with it, and so
 * does what a DM's approval created for the message just before.
 */
export function nextDriverTurnJournal(previous: DriverTurnJournal | undefined): DriverTurnJournal {
  const journal = newDriverTurnJournal();
  if (!previous) return journal;
  if (previous.finished) return { ...journal, earlier: previous.steps.filter(isApprovedCreation) };
  return { ...journal, complete: previous.complete, earlier: [...previous.earlier, ...previous.steps] };
}

/** The turn ended normally: whatever was left open before it is settled. */
export function finishDriverTurn(journal: DriverTurnJournal): void {
  journal.finished = true;
  journal.earlier = [];
}

/** Whether a step counts as taken. A refused or taken-back step changed nothing in the end. */
function stands(step: DriverTurnStep): boolean {
  return step.outcome !== 'failed' && step.outcome !== 'reversed';
}

export function startDriverTurnRecovery(journal: DriverTurnJournal, redecide = false): DriverTurnRecovery {
  return {
    journal,
    carried: new Set(journal.steps.filter(stands)),
    answered: new Set(),
    redecide,
    refused: new Set(),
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
 */
export function findRepeatedStep(recovery: DriverTurnRecovery, tool: string, key: string): DriverTurnStep | null {
  const { steps } = recovery.journal;
  const standing = steps.filter((step) => step.key === key && stands(step));
  const unknown = standing.find((step) => step.outcome === 'unknown');
  if (ANSWER_ONCE_TOOLS.has(tool)) {
    const step = standing.find((s) => (recovery.carried.has(s) || s === unknown) && !recovery.answered.has(s)) ?? null;
    if (step) recovery.answered.add(step);
    return step;
  }
  if (unknown) return unknown;
  const before = [...recovery.carried].filter((step) => step.key === key).length;
  const last = standing.at(-1);
  if (!last || standing.length < before || before === 0) return null;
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
  const all = [...journal.earlier, ...journal.steps];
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
export function repeatedStepResult(step: DriverTurnStep, redecide = false): string {
  const mayResend = redecide && step.outcome === 'applied' && !ANSWER_ONCE_TOOLS.has(step.tool);
  return JSON.stringify({
    status: 'not_repeated',
    earlierOutcome: step.outcome,
    message:
      `This same step was already taken while answering this message (${OUTCOME_TEXT[step.outcome]}), ` +
      'so it was not run again. Read the current state if you need it, then carry on from there.' +
      (mayResend ? ' If you have reversed it since, for example with an opposite change, send this same call again and it will run.' : ''),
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
  const earlier = taken(journal.earlier);
  if (own.length === 0 && earlier.length === 0 && journal.complete) return '';

  // This message's own steps come first when there is not room for everything.
  const ownLines = list(own);
  const earlierLines = list(earlier);
  const out: string[] = [];
  if (earlier.length > 0 && earlier.every(isApprovedCreation)) {
    out.push('## Approved by the DM before this message', 'You can use the ids of what was made:', ...earlierLines);
  } else if (earlier.length > 0) {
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
      'Never repeat a step listed here, and do not roll again for something already rolled.',
      'To correct a step, undo it or make a new opposite change.',
      'Continue with what is left, then narrate the whole outcome.',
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
        chainId: typeof s.chainId === 'string' ? s.chainId : undefined,
        outcome: s.outcome === 'pending' && !waitingIds.has(String(s.confirmationId)) ? 'failed' : s.outcome,
      }));
    };
    const steps = read(value.steps);
    const earlier = read(value.earlier);
    return { id: value.id, complete, finished: value.finished === true, steps, earlier };
  } catch {
    return unreadable;
  }
}
