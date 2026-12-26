import { useCallback, useEffect, useId, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { Link } from 'react-router-dom';
import type { AiDmToolConfirmationsAnswer } from '@campfire/schema';
import { api, API, ApiError, translateApiError } from '../../lib/api';
import {
  aiTurnProposalsQuery,
  invalidateAiDmToolConfirmations,
  queryKeys,
  useAiDmToolConfirmations,
  useAiTurnProposals,
  type AiDmToolConfirmation,
  type AiTurnProposal,
} from '../../lib/query';
import { Btn, ErrorNote, TextInput } from '../../components/ui';
import { useAnnounce } from '../../components/Announcer';
import { DeleteView, DiffView, proposalGist, proposalTitle } from '../proposals/ProposalParts';
import { summariseToolConfirmation } from './toolConfirmationSummary';

type Action = 'approve' | 'reject';

/** A press on a decision counts only when the list has been the same for this long. */
export const SETTLE_MS = 700;

/** A proposal of the turn, with what the card needs to list it among the other changes (#2484). */
type WaitingProposal = {
  id: string;
  proposal: AiTurnProposal;
  requestedAt: string;
  turnId: string;
  turnNumber?: undefined;
  mayHaveHappened?: undefined;
};

/** One thing that a DM decides here. */
type WaitingChange = AiDmToolConfirmation | WaitingProposal;

const isProposal = (change: WaitingChange): change is WaitingProposal => 'proposal' in change;
const isCall = (change: WaitingChange): change is AiDmToolConfirmation => !isProposal(change);

function asChange(proposal: AiTurnProposal): WaitingProposal {
  return { id: `proposal-${proposal.id}`, proposal, requestedAt: proposal.createdAt, turnId: proposal.aiTurnId };
}

/** An answer that did not work, and the change it was for. It can come after the DM went to another campaign. */
export type ConfirmationFailure = {
  campaignId: number;
  confirmation: WaitingChange;
  action: Action;
  message: string;
  /** Set when some changes of the same answer were made before this one stopped it. */
  progress: string;
  change: string;
  /** The server said that nothing was changed and the change still waits. Out of date once it does not. */
  refused: boolean;
};

/**
 * Pending AI tool confirmations, on the AI Table (issue #1558).
 *
 * THE BUG THIS CLOSES. The server half of confirm-policy tools shipped in #1423 and has been
 * tested ever since; the client half was never picked up. So `begin_encounter` — confirm-policy
 * in every profile since #474 — could only be approved with a direct API call. A safety control
 * the user cannot reach is arguably worse than one that does not exist: the DM was told the
 * mechanism protects them, and its failure mode is a SILENT STALL rather than an error. The AI
 * narrates an action, the action never happens, and nothing anywhere says why.
 *
 * WHY IT LIVES HERE and not on a settings page: this is a thing a DM must answer DURING PLAY,
 * within seconds, while the table waits. A confirmations screen nobody navigates to reproduces
 * the original bug with extra steps.
 *
 * A LIST, NOT A PROMPT. Under collaborative handoff (#1051) one ordinary combat turn is four
 * confirmations — resolve, apply, condition, next turn — so multiple pending items is the NORMAL
 * case, not an edge case. Rendering one-at-a-time would be wrong the first time anyone used it.
 * Oldest first, because that is the order the AI proposed them and approving out of order can
 * apply damage to a turn that has moved on.
 *
 * A TURN IS ONE DECISION (#2366). The changes of one AI turn stand together, a line each, with one
 * answer for all of them; a line opens to answer that change by itself. The request names the
 * changes on screen, and a press counts only once the list has stood still for a moment, so one that
 * the AI adds meanwhile is not approved unseen.
 *
 * ALL OF THE TURN (#2484). What the AI proposed for the world in that turn stands here as well, read and
 * answered as on the Proposals page, where it stays too.
 *
 * WHAT IS SHOWN. A sentence per call ({@link summariseToolConfirmation}), with the names the server
 * sent, and the raw arguments one disclosure away — compact by default, complete on request, never
 * silently partial.
 */
export function ToolConfirmationsPanel({
  campaignId,
  isDm,
  fightOnScreen,
  failures,
  onFailures,
}: {
  campaignId: number | undefined;
  isDm: boolean;
  /** The one fight that the page shows, if any. A change in another fight says in which (#2371). */
  fightOnScreen: number | undefined;
  /**
   * Answers that did not work. Each stays until the DM closes it or answers that change again. They
   * belong to the page: this panel can be gone while the list is empty or folded away, and the DM
   * must still learn of them (#2292).
   */
  failures: readonly ConfirmationFailure[];
  onFailures: Dispatch<SetStateAction<ConfirmationFailure[]>>;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const announce = useAnnounce();
  const { data: calls } = useAiDmToolConfirmations(campaignId, isDm);
  const { data: proposals } = useAiTurnProposals(campaignId, isDm);
  const pending = useMemo<WaitingChange[] | undefined>(
    () => (calls || proposals) && [...(calls ?? []), ...(proposals ?? []).map(asChange)],
    [calls, proposals],
  );
  /** The answer on its way, as `<action> <what it answers>`. Nothing else can be pressed meanwhile. */
  const [busy, setBusy] = useState<string | null>(null);
  const headingId = useId();
  const sectionRef = useRef<HTMLElement>(null);
  const hadFocus = useRef(false);

  // The buttons move when the list changes. The second tap of a double tap, or a press already on its
  // way, must not decide on something that has only just come under it (#2366).
  const shown = pending
    ?.map((c) => (isProposal(c) ? `${c.id}@${c.proposal.updatedAt}` : c.mayHaveHappened ? `${c.id}?` : c.id))
    .join(' ');
  const [settled, setSettled] = useState(shown);
  if (settled === undefined && shown !== undefined) setSettled(shown);
  useEffect(() => {
    if (settled === shown) return;
    const timer = setTimeout(() => setSettled(shown), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [settled, shown]);
  const moving = settled !== shown;

  const forget = useCallback(
    (ids: string[]) => onFailures((all) => all.filter((failure) => !ids.includes(failure.confirmation.id))),
    [onFailures],
  );

  const answer: AnswerFn = async (key, changes, action, reason) => {
    if (campaignId === undefined) return false;
    const total = changes.length;
    const calls = changes.filter(isCall);
    const suggested = changes.filter(isProposal);
    const nameOf = (c: WaitingChange) => (
      isProposal(c) ? proposalTitle(t, c.proposal) : summariseToolConfirmation(c.tool, c.args ?? {}, c.names, fightOnScreen).headline
    );
    const nameOfAll = (all: WaitingChange[]) => (all.length > 1 ? turnTitle(t, all) : nameOf(all[0]));
    const fail = (confirmation: WaitingChange, change: string, message: string, refused = false, progress = '') => (
      onFailures((all) => [...all, { campaignId, confirmation, action, message, progress, change, refused }])
    );
    const leaveList = (ids: string[]) => queryClient.setQueryData<AiDmToolConfirmation[]>(
      queryKeys.aiDmToolConfirmations(campaignId),
      (list) => list?.filter((c) => !ids.includes(c.id)),
    );
    // A code means that Campfire itself answered, not a proxy in front of it. After any other
    // answer, and after a crash (500), the change may have been made all the same.
    const refusal = (err: unknown) => (
      err instanceof ApiError && err.code && (err.status < 500 || err.status === 503) ? err : null
    );

    /** How many of the calls were answered. Null when nobody can tell, or none was. */
    const answerCalls = async (): Promise<{ done: number | null; stopped: boolean }> => {
      if (calls.length === 0) return { done: 0, stopped: false };
      const ids = calls.map((c) => c.id);
      const because = action === 'reject' && reason ? { reason } : {};
      try {
        if (calls.length > 1) {
          const { answered, failed, waiting: left } = await api.post<AiDmToolConfirmationsAnswer>(
            `${API}/campaigns/${campaignId}/ai-dm/tool-confirmations`,
            { action, confirmationIds: ids, ...because },
          );
          leaveList(ids.filter((id) => !left.includes(id)));
          const stopped = calls.find((c) => c.id === failed?.confirmationId);
          if (failed && stopped) {
            const message = failed.outcome === 'unknown'
              ? t('table.confirmations.mayHaveHappened')
              : failed.outcome === 'failed' ? `${t('table.confirmations.notDone')} ${failed.message}` : failed.message;
            const progress = action === 'approve' && answered.length > 0
              ? `${t('table.confirmations.stoppedAt', { done: answered.length, total })} `
              : '';
            fail(stopped, nameOf(stopped), message, failed.outcome === 'waiting', progress);
          }
          return { done: answered.length, stopped: failed !== null };
        }
        const { confirmation: answered, result } = await api.post<{ confirmation: AiDmToolConfirmation | null; result?: { isError: boolean } }>(
          `${API}/campaigns/${campaignId}/ai-dm/tool-confirmation`,
          { action, confirmationId: ids[0], ...because },
        );
        if (!answered?.mayHaveHappened) leaveList(ids);
        // The story says "result unknown" when nobody can tell, so this must not say "failed" (#2309).
        if (result?.isError) fail(calls[0], nameOf(calls[0]), t(answered?.mayHaveHappened ? 'table.confirmations.mayHaveHappened' : 'table.confirmations.notDone'));
        return { done: result?.isError ? 0 : 1, stopped: result?.isError === true };
      } catch (err) {
        const refused = refusal(err);
        // 400: it does not wait any more, for example because another DM answered it.
        if (refused) fail(calls[0], nameOfAll(calls), refused.message, refused.status !== 400);
        else fail(calls[0], nameOfAll(calls), t('table.confirmations.failed'));
        return { done: null, stopped: true };
      }
    };

    /** The same for the proposals, through the answer of the Proposals page. Each stands for itself. */
    const answerProposals = async (): Promise<number | null> => {
      try {
        const { results } = await api.post<{ results: Array<{ id: number; ok: boolean; error?: string; code?: string }> }>(
          `${API}/proposals/batch/${action}`,
          {
            ids: suggested.map(({ proposal }) => proposal.id),
            ...(action === 'approve'
              // Only the versions that stand here: whoever sent one can still change it.
              ? { expectedUpdatedAt: Object.fromEntries(suggested.map(({ proposal }) => [proposal.id, proposal.updatedAt])) }
              : reason ? { note: reason } : {}),
          },
        );
        const done = results.filter((result) => result.ok).map((result) => result.id);
        const notDone = results.filter((result) => !result.ok);
        if (notDone.length > 0) {
          const left = await queryClient.fetchQuery(aiTurnProposalsQuery(campaignId)).catch(() => null);
          for (const { id, code, error } of notDone) {
            const change = suggested.find(({ proposal }) => proposal.id === id);
            if (!change) continue;
            if (left && !left.some((p) => p.id === id)) fail(change, nameOf(change), t('table.confirmations.elsewhere'));
            else fail(change, nameOf(change), translateApiError(new ApiError(409, error ?? '', [], code), t), true);
          }
        }
        queryClient.setQueryData(aiTurnProposalsQuery(campaignId).queryKey, (list) => list?.filter((p) => !done.includes(p.id)));
        return done.length;
      } catch (err) {
        const refused = refusal(err);
        fail(suggested[0], nameOfAll(suggested), refused ? translateApiError(refused, t) : t('table.confirmations.failed'), refused !== null);
        return null;
      }
    };

    setBusy(`${action} ${key}`);
    forget(changes.map((c) => c.id));
    try {
      const made = await answerCalls();
      // They come last. When a change of the game cannot be made, the rest of the turn keeps waiting for
      // the DM, as it does without proposals; a proposal that cannot be applied stops nothing.
      const agreed = suggested.length === 0 || (made.stopped && action === 'approve') ? 0 : await answerProposals();
      const done = (made.done ?? 0) + (agreed ?? 0);
      if (total > 1) {
        if (done > 0 || (made.done !== null && agreed !== null)) {
          announce(t(action === 'approve' ? 'table.confirmations.approvedOf' : 'table.confirmations.rejectedOf', { done, total }));
        }
      } else if (done > 0) {
        announce(t(action === 'approve' ? 'table.confirmations.approved' : 'table.confirmations.rejected'));
      }
      return done > 0;
    } finally {
      setBusy(null);
      setSettled('');
      invalidateAiDmToolConfirmations(queryClient, campaignId);
    }
  };

  // A button that had the focus can be gone: it was pressed, another DM answered, or a second change
  // made a line of the first. The next Tab then goes on from here instead of from the top of the page.
  useEffect(() => {
    if (busy !== null) return;
    if (hadFocus.current && document.activeElement === document.body) sectionRef.current?.focus({ preventScroll: true });
    hadFocus.current = sectionRef.current?.contains(document.activeElement) ?? false;
  });

  // Players never see this: the endpoint is DM-only, so for anyone else the query is disabled
  // and there is nothing to render. An empty queue renders nothing at all rather than an
  // "all clear" card — the panel appearing IS the signal.
  const waiting = pending ?? [];
  const failed = failures.filter((failure) => (
    failure.campaignId === campaignId && (!failure.refused || waiting.some((c) => c.id === failure.confirmation.id))
  ));
  if (!isDm || (waiting.length === 0 && failed.length === 0)) return null;

  // A change that has left the list keeps its place while its failure is there to read.
  const gone = failed.map((failure) => failure.confirmation).filter((c) => !waiting.some((w) => w.id === c.id));
  const someWait = waiting.length > 0;
  // Oldest first — the order the AI proposed them in.
  const turns = new Map<string, WaitingChange[]>();
  for (const c of [...waiting, ...gone].sort((a, b) => a.requestedAt.localeCompare(b.requestedAt))) {
    const key = c.turnId ?? c.id;
    turns.set(key, [...(turns.get(key) ?? []), c]);
  }

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      onFocus={() => { hadFocus.current = true; }}
      // While an answer is on its way the browser itself takes the focus from the disabled button.
      onBlur={(e) => { if (busy === null || e.relatedTarget) hadFocus.current = false; }}
      className={someWait ? 'cf-inset p-3 flex flex-col gap-2' : 'cf-ai-table__need'}
      aria-labelledby={someWait ? headingId : undefined}
      data-testid="ai-tool-confirmations"
    >
      {/* `role="status"` so a confirmation arriving while the DM is reading elsewhere on the page
          is announced, rather than silently appearing — the stall being silent is the bug. */}
      {someWait && (
        <div role="status" className="flex items-center gap-2 cf-ai-table__waiting-title">
          <h2 id={headingId} className="text-sm font-semibold m-0">
            {t('table.confirmations.title')}
          </h2>
          <span className="cf-chip cf-chip-dm" data-testid="ai-tool-confirmations-count">
            {waiting.length}
          </span>
        </div>
      )}
      {waiting.some((c) => !c.mayHaveHappened) && (
        <p className="text-xs text-muted m-0 cf-ai-table__waiting-hint">{t('table.confirmations.blocked')}</p>
      )}

      <div className="flex flex-col gap-2 cf-ai-table__turns">
        {[...turns].map(([key, changes]) => (
          <Turn
            key={key}
            campaignId={campaignId}
            turnKey={key}
            changes={changes}
            fightOnScreen={fightOnScreen}
            gone={gone}
            failed={failed}
            onForget={forget}
            busy={busy}
            moving={moving}
            onAnswer={answer}
          />
        ))}
      </div>
    </section>
  );
}

/** True when at least one change was made or turned down. */
type AnswerFn = (key: string, changes: WaitingChange[], action: Action, reason: string | null) => Promise<boolean>;

function turnTitle(t: TFunction, changes: WaitingChange[]): string {
  const turn = changes.find((c) => c.turnNumber !== undefined)?.turnNumber;
  const total = changes.length;
  return turn === undefined ? t('table.confirmations.lastTurn', { total }) : t('table.confirmations.turn', { total, turn });
}

/** What one AI turn asked for. With one change left to decide it is just that change. */
function Turn({
  campaignId,
  turnKey,
  changes,
  fightOnScreen,
  gone,
  failed,
  onForget,
  busy,
  moving,
  onAnswer,
}: {
  campaignId: number | undefined;
  turnKey: string;
  changes: WaitingChange[];
  fightOnScreen: number | undefined;
  /** Those that have left the list; of them only the failure is shown. */
  gone: WaitingChange[];
  failed: ConfirmationFailure[];
  onForget: (ids: string[]) => void;
  busy: string | null;
  /** The list has just changed, so a press may be meant for what stood here before. */
  moving: boolean;
  onAnswer: AnswerFn;
}) {
  const { t } = useTranslation();
  const titleId = useId();
  // One for the turn: it goes with the next rejection, of one change or of all, and survives when a
  // change is added or answered while the DM types.
  const [reason, setReason] = useState<string | null>(null);
  const decide: AnswerFn = async (key, about, action, why) => {
    const done = await onAnswer(key, about, action, why);
    if (done && why !== null && action === 'reject') setReason(null);
    return done;
  };
  // One that may have happened has to be looked at by itself.
  const open = changes.filter((c) => !gone.includes(c) && !c.mayHaveHappened);
  const together = open.length > 1;
  const allKey = `all ${turnKey}`;

  return (
    <div
      role={together ? 'group' : undefined}
      aria-labelledby={together ? titleId : undefined}
      className={together ? 'cf-ai-table__turn' : undefined}
      data-testid={together ? 'ai-tool-confirmation-turn' : undefined}
    >
      {together && (
        <h3 id={titleId} className="text-xs text-muted m-0">
          {turnTitle(t, open)}
        </h3>
      )}
      <ul className="flex flex-col gap-2 list-none p-0 m-0">
        {changes.map((c) => (
          <ConfirmationRow
            key={c.id}
            campaignId={campaignId}
            change={c}
            fightOnScreen={fightOnScreen}
            waits={!gone.includes(c)}
            asLine={together && !c.mayHaveHappened}
            failure={failed.find((failure) => failure.confirmation.id === c.id)}
            onForget={onForget}
            busy={busy}
            moving={moving}
            reason={reason}
            onReason={setReason}
            onAnswer={decide}
          />
        ))}
      </ul>
      {together && (
        <Answer
          large
          describedBy={titleId}
          busyWith={busy === `approve ${allKey}` ? 'approve' : busy === `reject ${allKey}` ? 'reject' : null}
          disabled={busy !== null}
          moving={moving}
          reason={reason}
          onReason={setReason}
          onAnswer={(action) => void decide(allKey, open, action, reason)}
        />
      )}
    </div>
  );
}

/** The two buttons, and the reason for a rejection for a DM who wants to give one. */
function Answer({
  large = false,
  dismissOnly = false,
  describedBy,
  busyWith,
  disabled,
  moving,
  reason,
  onReason,
  onAnswer,
}: {
  /** For all changes of a turn. */
  large?: boolean;
  /** Nothing to approve: it may have happened already. */
  dismissOnly?: boolean;
  describedBy: string;
  busyWith: Action | null;
  disabled: boolean;
  moving: boolean;
  /** Null until the DM asks for the field. */
  reason: string | null;
  /** Left out where the reason is asked for elsewhere, or not at all. */
  onReason?: (reason: string) => void;
  onAnswer: (action: Action) => void;
}) {
  const { t } = useTranslation();
  // Not `disabled`: that would take the focus away.
  const decision = (action: Action) => ({ 'aria-disabled': moving || undefined, onClick: () => { if (!moving) onAnswer(action); } });
  const density = large ? 'default' : 'compact';
  return (
    // Straight after what they decide: wherever this is cut off, nobody sees one without the other.
    <div className={`flex flex-wrap items-center gap-1.5 cf-ai-table__need${large ? ' cf-ai-table__all' : ''}`}>
      {!dismissOnly && (
        <Btn
          density={density}
          busy={busyWith === 'approve'}
          disabled={disabled}
          aria-describedby={describedBy}
          {...decision('approve')}
          data-testid={large ? 'ai-tool-confirmation-approve-all' : 'ai-tool-confirmation-approve'}
        >
          {t(large ? 'table.confirmations.approveAll' : 'table.confirmations.approve')}
        </Btn>
      )}
      <Btn
        ghost
        danger
        density={density}
        busy={busyWith === 'reject'}
        disabled={disabled}
        aria-describedby={describedBy}
        {...decision('reject')}
        data-testid={large ? 'ai-tool-confirmation-reject-all' : 'ai-tool-confirmation-reject'}
      >
        {t(dismissOnly ? 'table.confirmations.dismiss' : large ? 'table.confirmations.rejectAll' : 'table.confirmations.reject')}
      </Btn>
      {onReason && reason === null && (
        <Btn
          unstyled
          className="cf-ai-table__why text-xs"
          disabled={disabled}
          aria-describedby={describedBy}
          onClick={() => onReason('')}
          data-testid="ai-tool-confirmation-why"
        >
          {t('table.confirmations.sayWhy')}
        </Btn>
      )}
      {/* Below the buttons, so that a phone's keyboard does not cover them. */}
      {onReason && reason !== null && <ReasonField value={reason} disabled={disabled} onChange={onReason} />}
    </div>
  );
}

function ReasonField({ value, disabled, onChange }: { value: string; disabled: boolean; onChange: (value: string) => void }) {
  const { t } = useTranslation();
  const ref = useRef<HTMLInputElement>(null);
  // It takes the place of the button that asked for it, or of itself in another place. Whoever has
  // gone on to type somewhere else keeps their place.
  useEffect(() => {
    if (document.activeElement === document.body) ref.current?.focus();
  }, []);
  return (
    <label className="flex flex-col gap-1 w-full text-xs text-muted">
      {t('table.confirmations.why')}
      <TextInput ref={ref} density="compact" maxLength={500} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}

function ConfirmationRow({
  campaignId,
  change,
  fightOnScreen,
  waits,
  asLine,
  failure,
  onForget,
  busy,
  moving,
  reason,
  onReason,
  onAnswer,
}: {
  campaignId: number | undefined;
  change: WaitingChange;
  fightOnScreen: number | undefined;
  /** False once it has left the list; then only its failure is shown. */
  waits: boolean;
  /** One line among others of its turn. It opens to answer this change by itself. */
  asLine: boolean;
  failure: ConfirmationFailure | undefined;
  onForget: (ids: string[]) => void;
  busy: string | null;
  moving: boolean;
  reason: string | null;
  onReason: (reason: string) => void;
  onAnswer: AnswerFn;
}) {
  const { t } = useTranslation();
  const { id } = change;
  const proposal = isProposal(change) ? change.proposal : null;
  const call = isProposal(change) ? null : change;
  const summary = useMemo(
    () => call && summariseToolConfirmation(call.tool, call.args ?? {}, call.names, fightOnScreen),
    [call, fightOnScreen],
  );
  const rowId = useId();
  // Where an answer did not work the DM has to decide again, so that line is open.
  const [opened, setOpened] = useState<boolean | null>(null);
  const showAll = !asLine || (opened ?? failure !== undefined);
  // Cut off while it was being applied (#2292): the server never runs it again, so there is nothing to approve.
  const uncertain = change.mayHaveHappened === true;

  // In the place of the change it is about, because that is where the DM is looking: several wait at
  // once, and the list scrolls. The change leaving the list can move it, so it is shown again then,
  // unless the DM has gone on to type somewhere.
  const noteRef = useRef<HTMLDivElement>(null);
  useEffect(() => noteRef.current?.scrollIntoView({ block: 'nearest' }), [failure]);
  useEffect(() => {
    if (!waits && !document.activeElement?.matches('input, textarea')) noteRef.current?.scrollIntoView({ block: 'nearest' });
  }, [waits]);
  // The key keeps it one element when the change leaves the list, so it is read out only once.
  const note = failure && (
    <div key="failure" ref={noteRef}>
      <ErrorNote message={`${failure.progress}${failure.message}`} context={failure.change} onDismiss={() => onForget([id])} />
    </div>
  );
  if (!waits) return <li>{note}</li>;

  // The server knows the exact result of an action that was rolled: on whom, and how much damage. A
  // proposal says what is new or what changes. Where that is not all, a line says that there is more to
  // see before all are approved.
  const gist = proposal && proposalGist(proposal);
  const result = call?.summary ?? gist?.text;
  const moreToSee = gist ? !gist.complete : !call?.summary && summary !== null && summary.omittedKeys.length > 0;
  const what = (
    <>
      {proposal ? proposalTitle(t, proposal) : summary?.headline}
      {result && <> <span dir="auto" className="block text-xs text-muted">{result}</span></>}
      {asLine && moreToSee && <> <span className="text-xs text-muted">{t('table.confirmations.notAllShown')}</span></>}
    </>
  );

  return (
    <li className="flex flex-col gap-1" data-testid="ai-tool-confirmation-row" data-tool={call?.tool} data-proposal={proposal?.id}>
      {asLine ? (
        <button
          type="button"
          id={`${rowId}-headline`}
          className="cf-ai-table__line text-sm"
          aria-expanded={showAll}
          onClick={() => setOpened(!showAll)}
        >
          <span className="flex-1 min-w-0">{what}</span>
          <span aria-hidden="true" className="cf-ai-table__line-mark" />
        </button>
      ) : (
        <p className="text-sm m-0" id={`${rowId}-headline`}>
          {what}
        </p>
      )}
      {/* That says all there is to know about an approval, whatever became of the answer. */}
      {uncertain && <p className="text-sm m-0">{failure?.progress}{t('table.confirmations.mayHaveHappened')}</p>}
      {(!uncertain || failure?.action === 'reject') && note}
      {showAll && (
        <>
          <Answer
            dismissOnly={uncertain}
            describedBy={`${rowId}-headline`}
            busyWith={busy === `approve ${id}` ? 'approve' : busy === `reject ${id}` ? 'reject' : null}
            disabled={busy !== null}
            moving={moving}
            reason={reason}
            onReason={asLine || uncertain ? undefined : onReason}
            onAnswer={(action) => void onAnswer(id, [change], action, uncertain ? null : reason)}
          />
          {proposal && <ProposalDetails campaignId={campaignId} proposal={proposal} />}
          {call && summary && (
            <>
              {/* Provenance the DM needs to judge staleness: which turn proposed it, and when. A queued
                  call from three turns ago may be about a fight that has since ended. */}
              <p className="text-xs text-muted m-0">
                {t('table.confirmations.meta', { tool: call.tool, turn: call.turnNumber })}
              </p>
              <details className="text-xs">
                <summary className="cursor-pointer">
                  {summary.omittedKeys.length > 0
                    ? t('table.confirmations.showArgsMore', { count: summary.omittedKeys.length })
                    : t('table.confirmations.showArgs')}
                </summary>
                <pre className="overflow-x-auto text-[11px] m-0 mt-1">
                  {JSON.stringify(call.args ?? {}, null, 2)}
                </pre>
              </details>
            </>
          )}
        </>
      )}
    </li>
  );
}

/** What is new or what changes, as on the Proposals page. Only there can it be edited first. */
function ProposalDetails({ campaignId, proposal }: { campaignId: number | undefined; proposal: AiTurnProposal }) {
  const { t } = useTranslation();
  if (proposal.action === 'delete') return <DeleteView snapshot={proposal.snapshot} />;
  return (
    <>
      <DiffView payload={proposal.payload} snapshot={proposal.snapshot} />
      <Link to={`/c/${campaignId}/proposals`} className="text-xs self-start">{t('table.confirmations.editProposal')}</Link>
    </>
  );
}
