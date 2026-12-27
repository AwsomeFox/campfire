import { codeForStatus, type FieldError } from '../../common/api-error.envelope';

/**
 * Turns a failed action into an error the model can act on (#2232).
 *
 * The model may repeat what it reads to the players. Calls made with DM authority can fail with
 * text that names a hidden fight, creature or item, so for those only messages known to be safe
 * pass through; everything else becomes fixed advice based on the status. Reads made with player
 * authority already carry only what a player may see.
 */
export interface DriverActionError {
  text: string;
  /** True when the change may have happened even though the call failed. */
  outcomeUnknown: boolean;
}

/** Whole messages that contain fixed text, ids or counts, and nothing from the campaign. */
const SAFE_MESSAGES: readonly RegExp[] = [
  /^No such tool: [\w-]{1,80}$/,
  /^(Encounter|Combatant|Character|Quest|Objective|NPC|Location|Faction|Item|Map object|Check request) \d+ not found( in (encounter|campaign) \d+)?\.?$/,
  /^(Character|NPC) \d+ is already a combatant in encounter \d+$/,
  /^Encounter \d+ has ended — reopen it before making changes$/,
  /^Encounter must be '?[a-z ]+'? (status )?to [a-z]+ \(currently '[a-z]+'\)$/,
  /^Encounter must be in 'preparing' status to start \(currently '[a-z]+'\)$/,
  /^(This encounter has|Cannot start an encounter with) no combatants — [a-z ]+\.?$/,
  /^All combatants must have initiative rolled before starting the encounter$/,
  /^Encounter is not running$/,
  /^No combatant currently has the turn$/,
  /^This combatant already has an initiative — the DM can pass overwrite to re-roll\.$/,
  /^The turn already advanced — refresh the encounter before ending the turn again\.$/,
  /^Unable to resolve (initiative|a name|hpMax) for this combatant — provide "\w+" explicitly( \(statblock has no native Init or DEX\))?$/,
  /^Pass exactly one of delta or set$/,
  /^Pass at least one field to update$/,
  /^Must supply either spellLevel or key to adjust$/,
  /^Spell slot level \d+ overspend\/overrestore: used \(-?\d+\) must be in \[0, max \(\d+\)\]$/,
  /^This resolution is unknown or has already been applied\.$/,
  /^This action was already undone\.$/,
  /^Action preview is from a previous turn\.$/,
  /^Provide qty or qtyDelta, not both$/,
  /^qtyDelta requires idempotencyKey$/,
  // The name is the caller's own.
  /^remove: ".+" is not on this sheet in \w+\. Nothing was changed\.$/,
  /^remove needs characterId: a new character has nothing to take off\.$/,
];

/** Common mistakes whose own message names a creature or an action, with fixed advice instead. */
const HINTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/ (cannot target the actor|may only target (the actor|enemies|allies))\.$/, 'That is not a valid target for this action. Choose another target.'],
  [/ needs at least one target\.$/, 'This action needs at least one target.'],
  [/ targets at most \d+/, 'Too many targets for this action. Choose fewer.'],
  [/( overspend\/overrestore: | has no uses remaining| remain this turn\.$)/, 'There are not enough uses, slots or actions left for this.'],
  [/^Action .* not found on this (character|combatant)\.$/, 'That action is not available to this creature. List its usable actions first.'],
  [/ changed or moved before it could be applied\.$/, 'The action changed in the meantime. Resolve it again.'],
  [/ (has no known AC|has no resolvable) /, 'This action cannot be worked out automatically. Roll the dice and set the result yourself.'],
];

const UNKNOWN_OUTCOME =
  'This action failed part-way, so it may or may not have taken effect. Read the current state before you do anything else. Do not repeat it blindly.';

function adviceForStatus(status: number): string {
  if (status === 403) return 'This action is not allowed here. Do not try it again; continue without it.';
  if (status === 404) return 'Nothing with that id is available. Look up the right id before trying again.';
  if (status === 409) return 'The current state does not allow this action. Read the current state, then decide what to do.';
  if (status === 429) return 'Too many requests. Continue without this action for now.';
  return 'The action was refused. Check its arguments and the current state, then try something different.';
}

export function describeDriverActionError(
  raw: string,
  ctx: { dmScoped: boolean; mutating: boolean; argNames: ReadonlySet<string> },
): DriverActionError {
  let error: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(raw) as { error?: unknown } | null;
    if (parsed?.error && typeof parsed.error === 'object') error = parsed.error as Record<string, unknown>;
  } catch {
    // Not an error envelope: treated as an internal failure below.
  }
  const status = typeof error.status === 'number' ? error.status : 500;
  const outcomeUnknown = ctx.mutating && status >= 500;
  const envelope = (code: string, message: string, extra: Record<string, unknown> = {}): DriverActionError => ({
    text: JSON.stringify({ error: { status, code, message, ...extra } }),
    outcomeUnknown,
  });
  if (outcomeUnknown) return envelope('outcome_unknown', UNKNOWN_OUTCOME);

  const code = typeof error.code === 'string' ? error.code : codeForStatus(status);
  const message = typeof error.message === 'string' ? error.message : '';
  const errors = Array.isArray(error.errors) ? (error.errors as FieldError[]) : [];
  // The version stamps are what a caller needs to resolve a stale write, and are only timestamps.
  const versions = Object.fromEntries(
    ['expectedUpdatedAt', 'currentUpdatedAt'].filter((k) => typeof error[k] === 'string').map((k) => [k, error[k]]),
  );
  if (!ctx.dmScoped) return envelope(code, message || adviceForStatus(status), { ...versions, ...(errors.length ? { errors } : {}) });

  if (code === 'validation_failed') {
    // Only complaints about the call's own arguments. Validation of STORED data can fail too, and
    // would describe that data.
    const own = errors.filter((e) => e.field === '(root)' || ctx.argNames.has(e.field.split('.')[0]));
    return envelope(code, 'Some arguments are not valid. Fix them and try again.', own.length ? { errors: own } : {});
  }
  if (SAFE_MESSAGES.some((safe) => safe.test(message))) return envelope(code, message, versions);
  const hint = HINTS.find(([pattern]) => pattern.test(message));
  if (hint) return envelope(code, hint[1]);
  if (message.startsWith('Content violates session-zero safety charter')) {
    return envelope(code, "This text crosses one of the table's agreed limits. Choose different content.");
  }
  return envelope(codeForStatus(status), adviceForStatus(status), versions);
}
