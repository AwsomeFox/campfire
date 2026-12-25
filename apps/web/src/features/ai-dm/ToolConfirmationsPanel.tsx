import { useCallback, useId, useMemo, useState } from 'react';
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

/** What went wrong, and with which change: others may be waiting beside the message. An answer can come after the DM went to another campaign. */
export type ConfirmationFailure = { campaignId: number; message: string; change: string };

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
  failure: lastFailure,
  onFailure,
  /** Character/combatant rows the page already loaded, for name resolution. */
  knownEntities,
}: {
  campaignId: number | undefined;
  isDm: boolean;
  /**
   * An answer that did not work. It belongs to the page: this panel can be gone while the list is
   * empty or folded away, and the DM must still learn of it (#2292).
   */
  failure: ConfirmationFailure | null;
  onFailure: (failure: ConfirmationFailure | null) => void;
  knownEntities?: ReadonlyArray<{ id?: unknown; name?: unknown } | null | undefined>;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const announce = useAnnounce();
  const { data: pending } = useAiDmToolConfirmations(campaignId, isDm);
  const [busyId, setBusyId] = useState<string | null>(null);
  const headingId = useId();

  const lookup = useMemo(() => buildToolArgNameLookup(knownEntities), [knownEntities]);

  const resolve = useCallback(
    async (confirmationId: string, action: 'approve' | 'reject', change: string) => {
      if (campaignId === undefined) return;
      setBusyId(confirmationId);
      onFailure(null);
      try {
        const { result } = await api.post<{ result?: { isError: boolean } }>(
          `${API}/campaigns/${campaignId}/ai-dm/tool-confirmation`,
          { action, confirmationId },
        );
        if (result?.isError) onFailure({ campaignId, message: t('table.confirmations.notDone'), change });
        else announce(t(action === 'approve' ? 'table.confirmations.approved' : 'table.confirmations.rejected'));
      } catch (err) {
        onFailure({
          campaignId,
          message: err instanceof ApiError && err.message ? err.message : t('table.confirmations.failed'),
          change,
        });
      } finally {
        setBusyId(null);
        invalidateAiDmToolConfirmations(queryClient, campaignId);
      }
    },
    [announce, campaignId, onFailure, queryClient, t],
  );

  // Players never see this: the endpoint is DM-only, so for anyone else the query is disabled
  // and there is nothing to render. An empty queue renders nothing at all rather than an
  // "all clear" card — the panel appearing IS the signal.
  const waiting = pending ?? [];
  const failure = lastFailure?.campaignId === campaignId ? lastFailure : null;
  if (!isDm || (waiting.length === 0 && !failure)) return null;

  const list = waiting.length > 0 && (
    <section
      className="cf-inset p-3 flex flex-col gap-2"
      aria-labelledby={headingId}
      data-testid="ai-tool-confirmations"
    >
      {/* `role="status"` so a confirmation arriving while the DM is reading elsewhere on the page
          is announced, rather than silently appearing — the stall being silent is the bug. */}
      <div role="status" className="flex items-center gap-2 cf-ai-table__waiting-title">
        <h2 id={headingId} className="text-sm font-semibold m-0">
          {t('table.confirmations.title')}
        </h2>
        <span className="cf-chip cf-chip-dm" data-testid="ai-tool-confirmations-count">
          {waiting.length}
        </span>
      </div>
      {waiting.some((c) => !c.mayHaveHappened) && (
        <p className="text-xs text-muted m-0 cf-ai-table__waiting-hint">{t('table.confirmations.blocked')}</p>
      )}

      <ul className="flex flex-col gap-2 list-none p-0 m-0">
        {[...waiting]
          // Oldest first — the order the AI proposed them in.
          .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt))
          .map((c) => (
            <ConfirmationRow
              key={c.id}
              confirmation={c}
              lookup={lookup}
              busy={busyId === c.id}
              disabled={busyId !== null}
              onResolve={resolve}
            />
          ))}
      </ul>
    </section>
  );

  return (
    <div className="flex flex-col gap-2">
      {/* Above the list, where a low window does not cut it off. */}
      {failure && (
        <div className={list ? undefined : 'cf-ai-table__need'}>
          <ErrorNote message={failure.message} context={failure.change} onDismiss={() => onFailure(null)} />
        </div>
      )}
      {list}
    </div>
  );
}

function ConfirmationRow({
  confirmation,
  lookup,
  busy,
  disabled,
  onResolve,
}: {
  confirmation: AiDmToolConfirmation;
  lookup: Readonly<Record<number, string>>;
  busy: boolean;
  disabled: boolean;
  onResolve: (id: string, action: 'approve' | 'reject', change: string) => void;
}) {
  const { t } = useTranslation();
  const summary = useMemo(
    () => summariseToolConfirmation(confirmation.tool, confirmation.args ?? {}, lookup),
    [confirmation.tool, confirmation.args, lookup],
  );
  const rowId = useId();
  // Cut off while it was being applied (#2292): the server never runs it again, so there is nothing to approve.
  const uncertain = confirmation.mayHaveHappened === true;

  return (
    <li className="flex flex-col gap-1" data-testid="ai-tool-confirmation-row" data-tool={confirmation.tool}>
      <p className="text-sm m-0" id={`${rowId}-headline`}>
        {summary.headline}
      </p>
      {uncertain && <p className="text-sm m-0">{t('table.confirmations.mayHaveHappened')}</p>}
      {/* Straight after what they decide: wherever this is cut off, nobody sees one without the
          other. */}
      <div className="flex gap-1.5 cf-ai-table__need">
        {!uncertain && (
          <Btn
            density="compact"
            busy={busy}
            disabled={disabled && !busy}
            aria-describedby={`${rowId}-headline`}
            onClick={() => onResolve(confirmation.id, 'approve', summary.headline)}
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
          onClick={() => onResolve(confirmation.id, 'reject', summary.headline)}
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
