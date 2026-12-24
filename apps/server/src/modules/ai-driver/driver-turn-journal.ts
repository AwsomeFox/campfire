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
  | 'undone' // applied, then reversed by someone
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
  /** Undo chain of an action commit, so a later undo can be recognised. */
  chainId?: string;
}

export interface DriverTurnJournal {
  /** Identifies the message being answered; the same across every retry of it. */
  id: string;
  /** False when the attempt ran on a version that kept no journal, so its steps are not known. */
  complete: boolean;
  steps: DriverTurnStep[];
}

/** The journal as one attempt sees it. */
export interface DriverTurnRecovery {
  journal: DriverTurnJournal;
  /** Steps from earlier attempts at the same message. */
  carried: ReadonlySet<DriverTurnStep>;
  /** Carried steps that have already answered one repeat; see {@link ANSWER_ONCE_TOOLS}. */
  answered: Set<DriverTurnStep>;
}

const OUTCOMES: Record<DriverStepOutcome, true> = {
  applied: true,
  proposed: true,
  pending: true,
  rejected: true,
  undone: true,
  failed: true,
  unknown: true,
};

/** Enough to recognise what was done; the current state is read again when more is needed. */
const MAX_STEP_TEXT = 800;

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
  'saving_throw',
  'next_turn',
  'end_turn',
]);

export function newDriverTurnJournal(complete = true): DriverTurnJournal {
  return { id: randomUUID(), complete, steps: [] };
}

export function startDriverTurnRecovery(journal: DriverTurnJournal): DriverTurnRecovery {
  return { journal, carried: new Set(journal.steps), answered: new Set() };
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

/**
 * The earlier step this call would repeat, or null when it may run.
 *
 * Covers steps of earlier attempts, plus a step of THIS attempt whose result is unknown: the
 * model sees that error and would otherwise naturally try the same change again.
 */
export function findRepeatedStep(
  recovery: DriverTurnRecovery,
  tool: string,
  args: Record<string, unknown>,
): DriverTurnStep | null {
  const key = driverStepKey(tool, args);
  // A preview changes nothing, so it is repeatable like a dice roll.
  const answerOnce = ANSWER_ONCE_TOOLS.has(tool) || (tool === 'resolve_action' && args.commit !== true);
  const matches = recovery.journal.steps.filter(
    (step) =>
      step.key === key && step.outcome !== 'failed' && (recovery.carried.has(step) || step.outcome === 'unknown'),
  );
  if (!answerOnce) return matches.at(-1) ?? null;
  const step = matches.find((s) => !recovery.answered.has(s)) ?? null;
  if (step) recovery.answered.add(step);
  return step;
}

const OUTCOME_TEXT: Record<DriverStepOutcome, string> = {
  applied: 'done',
  proposed: 'sent to the DM as a proposal',
  pending: 'waiting for the DM to approve it',
  rejected: 'turned down by the DM',
  undone: 'done, then undone by someone. Leave it undone',
  failed: 'refused, nothing changed',
  unknown: 'result unknown, it may or may not have happened',
};

/** Tool result for a repeat that was not run. */
export function repeatedStepResult(step: DriverTurnStep): string {
  return JSON.stringify({
    status: 'not_repeated',
    earlierOutcome: step.outcome,
    message:
      `This same step was already taken while answering this message (${OUTCOME_TEXT[step.outcome]}), ` +
      'so it was not run again. Read the current state if you need it, then carry on from there.',
    ...(step.result ? { earlierResult: step.result } : {}),
  });
}

/**
 * Prompt section listing the steps already taken; empty when there is nothing to say.
 *
 * `replay` is true when the same message runs again. Otherwise this is a new message after a turn
 * that stopped early: the steps are listed for information, because the player may well want the
 * same kind of thing to happen again.
 */
export function renderDriverRecoverySection(
  journal: DriverTurnJournal,
  replay: boolean,
  wrapUntrusted: (input: string) => string,
): string {
  // A refused step changed nothing and may be tried again, so it is not listed.
  const taken = journal.steps.filter((step) => step.outcome !== 'failed');
  if (taken.length === 0 && journal.complete) return '';
  const lines = replay
    ? [
        '## Carry on from an earlier attempt',
        'You already worked on this same message once. Do not start over.',
        '- Never repeat a step listed below, and do not roll again for something already rolled.',
        '- To correct a step, make a new opposite change. Do not repeat it.',
        '- Continue with what is left, then narrate the whole outcome.',
      ]
    : [
        '## Your previous turn stopped early',
        'These steps were already taken while answering the message before this one.',
        '- If you finish that turn now, do not repeat them.',
      ];
  lines.push('- People may have changed things since. The current state always wins over this list.');
  if (taken.some((step) => step.outcome === 'unknown')) {
    lines.push('- Where a result is unknown, read the current state to see whether it happened. If you cannot tell, ask the table.');
  }
  if (!journal.complete) {
    lines.push('- Some earlier steps were not recorded. Read the current state before you change anything.');
  }
  taken.forEach((step, i) => {
    lines.push(
      `${i + 1}. ${step.tool}: ${OUTCOME_TEXT[step.outcome]}.`,
      wrapUntrusted(JSON.stringify({ arguments: step.args, result: step.result })),
    );
  });
  return lines.join('\n');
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
 * Read a stored journal. A restart discards every queued approval (#1042), so a step that was
 * waiting for one never ran. Anything unreadable becomes "steps not known", never "no steps".
 */
export function parseDriverTurnJournal(raw: string | null | undefined): DriverTurnJournal {
  try {
    const value = JSON.parse(raw ?? 'null') as Partial<DriverTurnJournal> | null;
    if (!value || typeof value.id !== 'string' || !Array.isArray(value.steps)) return newDriverTurnJournal(false);
    const steps = value.steps.filter(
      (s): s is DriverTurnStep =>
        !!s && typeof s.key === 'string' && typeof s.tool === 'string' && Object.hasOwn(OUTCOMES, s.outcome),
    );
    return {
      id: value.id,
      complete: value.complete === true && steps.length === value.steps.length,
      // Approval ids start again after a restart, so an old one must not match a new approval.
      steps: steps.map((s) => ({
        ...s,
        confirmationId: undefined,
        outcome: s.outcome === 'pending' ? 'failed' : s.outcome,
      })),
    };
  } catch {
    return newDriverTurnJournal(false);
  }
}
