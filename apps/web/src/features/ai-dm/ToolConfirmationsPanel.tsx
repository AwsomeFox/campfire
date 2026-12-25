import { useCallback, useEffect, useId, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { api, API, ApiError } from '../../lib/api';
import {
  invalidateAiDmToolConfirmations,
  useAiDmToolConfirmations,
  type AiDmToolConfirmation,
} from '../../lib/query';
import { Btn, ErrorNote } from '../../components/ui';
import { useAnnounce } from '../../components/Announcer';
import { buildToolArgNameLookup, summariseToolConfirmation } from './toolConfirmationSummary';

/** An answer that did not work, and the change it was for. It can come after the DM went to another campaign. */
export type ConfirmationFailure = {
  campaignId: number;
  confirmation: AiDmToolConfirmation;
  action: 'approve' | 'reject';
  message: string;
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
 * WHAT IS SHOWN. A sentence per call ({@link summariseToolConfirmation}), built only from names
 * the client already holds, with the raw arguments one disclosure away — compact by default,
 * complete on request, never silently partial. See that module for why an unresolvable id stays
 * an id.
 */
export function ToolConfirmationsPanel({
  campaignId,
  isDm,
  failures,
  onFailures,
  /** Character/combatant rows the page already loaded, for name resolution. */
  knownEntities,
}: {
  campaignId: number | undefined;
  isDm: boolean;
  /**
   * Answers that did not work. Each stays until the DM closes it or answers that change again. They
   * belong to the page: this panel can be gone while the list is empty or folded away, and the DM
   * must still learn of them (#2292).
   */
  failures: readonly ConfirmationFailure[];
  onFailures: Dispatch<SetStateAction<ConfirmationFailure[]>>;
  knownEntities?: ReadonlyArray<{ id?: unknown; name?: unknown } | null | undefined>;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const announce = useAnnounce();
  const { data: pending } = useAiDmToolConfirmations(campaignId, isDm);
  const [busyId, setBusyId] = useState<string | null>(null);
  const headingId = useId();

  const lookup = useMemo(() => buildToolArgNameLookup(knownEntities), [knownEntities]);

  const forget = useCallback(
    (id: string) => onFailures((all) => all.filter((failure) => failure.confirmation.id !== id)),
    [onFailures],
  );

  const resolve = useCallback(
    async (confirmation: AiDmToolConfirmation, action: 'approve' | 'reject', change: string) => {
      if (campaignId === undefined) return;
      const fail = (message: string, refused = false) => (
        onFailures((all) => [...all, { campaignId, confirmation, action, message, change, refused }])
      );
      setBusyId(confirmation.id);
      forget(confirmation.id);
      try {
        const { confirmation: answered, result } = await api.post<{ confirmation: AiDmToolConfirmation | null; result?: { isError: boolean } }>(
          `${API}/campaigns/${campaignId}/ai-dm/tool-confirmation`,
          { action, confirmationId: confirmation.id },
        );
        // The story says "result unknown" when nobody can tell, so this must not say "failed" (#2309).
        if (result?.isError) fail(t(answered?.mayHaveHappened ? 'table.confirmations.mayHaveHappened' : 'table.confirmations.notDone'));
        else announce(t(action === 'approve' ? 'table.confirmations.approved' : 'table.confirmations.rejected'));
      } catch (err) {
        // A code means that Campfire itself answered, not a proxy in front of it. After any other
        // answer, and after a crash (500), the change may have been made all the same.
        if (err instanceof ApiError && err.code && (err.status < 500 || err.status === 503)) {
          // 400: it does not wait any more, for example because another DM answered it.
          fail(err.message, err.status !== 400);
        } else {
          fail(t('table.confirmations.failed'));
        }
      } finally {
        setBusyId(null);
        invalidateAiDmToolConfirmations(queryClient, campaignId);
      }
    },
    [announce, campaignId, forget, onFailures, queryClient, t],
  );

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

  return (
    <section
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

      <ul className="flex flex-col gap-2 list-none p-0 m-0">
        {[...waiting, ...gone]
          // Oldest first — the order the AI proposed them in.
          .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt))
          .map((c) => (
            <ConfirmationRow
              key={c.id}
              confirmation={c}
              waits={!gone.includes(c)}
              failure={failed.find((failure) => failure.confirmation.id === c.id)}
              onForget={forget}
              lookup={lookup}
              busy={busyId === c.id}
              disabled={busyId !== null}
              onResolve={resolve}
            />
          ))}
      </ul>
    </section>
  );
}

function ConfirmationRow({
  confirmation,
  waits,
  failure,
  onForget,
  lookup,
  busy,
  disabled,
  onResolve,
}: {
  confirmation: AiDmToolConfirmation;
  /** False once it has left the list; then only its failure is shown. */
  waits: boolean;
  failure: ConfirmationFailure | undefined;
  onForget: (id: string) => void;
  lookup: Readonly<Record<number, string>>;
  busy: boolean;
  disabled: boolean;
  onResolve: (confirmation: AiDmToolConfirmation, action: 'approve' | 'reject', change: string) => void;
}) {
  const { t } = useTranslation();
  const summary = useMemo(
    () => summariseToolConfirmation(confirmation.tool, confirmation.args ?? {}, lookup),
    [confirmation.tool, confirmation.args, lookup],
  );
  const rowId = useId();
  // Cut off while it was being applied (#2292): the server never runs it again, so there is nothing to approve.
  const uncertain = confirmation.mayHaveHappened === true;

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
      <ErrorNote message={failure.message} context={failure.change} onDismiss={() => onForget(confirmation.id)} />
    </div>
  );
  if (!waits) return <li>{note}</li>;

  return (
    <li className="flex flex-col gap-1" data-testid="ai-tool-confirmation-row" data-tool={confirmation.tool}>
      <p className="text-sm m-0" id={`${rowId}-headline`}>
        {summary.headline}
      </p>
      {/* That says all there is to know about an approval, whatever became of the answer. */}
      {uncertain && <p className="text-sm m-0">{t('table.confirmations.mayHaveHappened')}</p>}
      {(!uncertain || failure?.action === 'reject') && note}
      {/* Straight after what they decide: wherever this is cut off, nobody sees one without the
          other. */}
      <div className="flex gap-1.5 cf-ai-table__need">
        {!uncertain && (
          <Btn
            density="compact"
            busy={busy}
            disabled={disabled && !busy}
            aria-describedby={`${rowId}-headline`}
            onClick={() => onResolve(confirmation, 'approve', summary.headline)}
            data-testid="ai-tool-confirmation-approve"
          >
            {t('table.confirmations.approve')}
          </Btn>
        )}
        <Btn
          ghost
          danger
          density="compact"
          disabled={disabled}
          aria-describedby={`${rowId}-headline`}
          onClick={() => onResolve(confirmation, 'reject', summary.headline)}
          data-testid="ai-tool-confirmation-reject"
        >
          {t(uncertain ? 'table.confirmations.dismiss' : 'table.confirmations.reject')}
        </Btn>
      </div>
      {/* Provenance the DM needs to judge staleness: which turn proposed it, and when. A queued
          call from three turns ago may be about a fight that has since ended. */}
      <p className="text-xs text-muted m-0">
        {t('table.confirmations.meta', { tool: confirmation.tool, turn: confirmation.turnNumber })}
      </p>
      <details className="text-xs">
        <summary className="cursor-pointer">
          {summary.omittedKeys.length > 0
            ? t('table.confirmations.showArgsMore', { count: summary.omittedKeys.length })
            : t('table.confirmations.showArgs')}
        </summary>
        <pre className="overflow-x-auto text-[11px] m-0 mt-1">
          {JSON.stringify(confirmation.args ?? {}, null, 2)}
        </pre>
      </details>
    </li>
  );
}
