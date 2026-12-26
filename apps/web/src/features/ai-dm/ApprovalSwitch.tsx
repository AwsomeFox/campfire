import { useId, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { api, API, ApiError, translateApiError } from '../../lib/api';
import { invalidateAiDm, queryKeys, useAiDmSession, type AiDmSession } from '../../lib/query';
import { Btn } from '../../components/ui';

/** After this long without an answer the page says that it does not know what happened. */
const ANSWER_TIMEOUT_MS = 15_000;

interface Attempt {
  campaignId: number;
  enabled: boolean;
  /** Why it did not go through; null while the server has not answered. */
  problem: string | null;
}

/**
 * Whether every change the AI makes waits for a DM (#2303). What is shown is always the server's
 * own setting, never the one just asked for. The request lives with the page, not with the switch,
 * so that closing the dialog around it does not lose a failure.
 */
export function useApprovalSwitch(campaignId: number | undefined) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { data: session, isError, refetch } = useAiDmSession(campaignId);
  const [attempt, setAttempt] = useState<Attempt | null>(null);

  // The page stays open across a campaign switch; an attempt belongs to the campaign it was for.
  const current = attempt?.campaignId === campaignId ? attempt : null;
  const on = session?.collaborative;
  const busy = current !== null && current.problem === null;
  // Once the server reports the setting that was asked for, the failure no longer matters. It is
  // forgotten, not hidden, or it would come back when another DM changes the setting later.
  if (current?.problem && current.enabled === on) setAttempt(null);

  async function change(enabled: boolean) {
    if (campaignId === undefined || busy) return;
    const started: Attempt = { campaignId, enabled, problem: null };
    const settle = (next: Attempt | null) => setAttempt((now) => (now === started ? next : now));
    setAttempt(started);
    try {
      const answer = await api.post<AiDmSession>(
        `${API}/campaigns/${campaignId}/ai-dm/collaborative`,
        { enabled },
        { signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS) },
      );
      queryClient.setQueryData<AiDmSession>(queryKeys.aiDmSession(campaignId), (old) => ({ ...old, ...answer }));
      settle(null);
    } catch (err) {
      // Only a 4xx is a refusal. After anything else the change may have been made all the same.
      const refused = err instanceof ApiError && err.status < 500;
      settle({
        ...started,
        problem: refused
          ? t('table.approval.refused', { reason: translateApiError(err, t) })
          : t('table.approval.noAnswer'),
      });
    }
    invalidateAiDm(queryClient, campaignId);
  }

  return {
    /** The server's setting; undefined until it has been read. */
    on,
    busy,
    unreadable: isError,
    reload: () => void refetch(),
    change,
    problem: current?.problem ?? null,
  };
}

/** The switch itself, for a DM. {@link useApprovalSwitch}'s `problem` is shown by the page. */
export function ApprovalSwitch({ approval }: { approval: ReturnType<typeof useApprovalSwitch> }) {
  const { t } = useTranslation();
  const id = useId();
  const { on, busy, unreadable, reload, change } = approval;

  return (
    <div className="cf-inset p-3 flex flex-col gap-1.5" data-testid="ai-approval-switch">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p id={`${id}-title`} className="text-sm font-semibold m-0">{t('table.approval.title')}</p>
          <p role="status" className="text-xs text-secondary m-0">
            {busy ? t('common.saving') : on === undefined && !unreadable ? t('common.loading') : ''}
          </p>
        </div>
        {on !== undefined && (
          <Btn
            role="switch"
            aria-checked={on}
            aria-labelledby={`${id}-title`}
            aria-describedby={`${id}-help`}
            // Not `disabled`, which would take the keyboard focus away while the server answers.
            aria-disabled={busy || undefined}
            ghost={!on}
            density="compact"
            className="shrink-0"
            onClick={() => void change(!on)}
          >
            {on ? t('table.approval.on') : t('table.approval.off')}
          </Btn>
        )}
      </div>
      {unreadable && (
        <div className="flex items-center gap-2 flex-wrap">
          <p role="alert" className="text-xs text-rose-400 m-0 flex-1">
            {t(on === undefined ? 'table.approval.unread' : 'table.approval.outdated')}
          </p>
          <Btn ghost density="compact" onClick={reload}>{t('common.retry')}</Btn>
        </div>
      )}
      <div id={`${id}-help`} className="text-xs text-secondary flex flex-col gap-1">
        <p className="m-0">{t('table.approval.onMeaning')}</p>
        <p className="m-0">{t('table.approval.apps')}</p>
        <p className="m-0">{t('table.approval.offMeaning')}</p>
        <p className="m-0">{t('table.approval.waiting')}</p>
      </div>
    </div>
  );
}
