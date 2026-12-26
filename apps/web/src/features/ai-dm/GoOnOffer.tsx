import { useEffect, useId, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { api, API, translateApiError } from '../../lib/api';
import { invalidateAiDm, invalidateAiDmToolConfirmations } from '../../lib/query';
import { Btn } from '../../components/ui';
import { SETTLE_MS } from './ToolConfirmationsPanel';

/**
 * Lets the AI go on once its changes are answered (#2381). It stands where those changes stood, only
 * while the server offers it (`useAiDmGoOn`).
 */
export function GoOnOffer({ campaignId }: { campaignId: number }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const textId = useId();
  // It can come up under a finger that is still tapping "Approve all".
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(true), SETTLE_MS);
    return () => clearTimeout(timer);
  }, []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const goOn = async () => {
    setBusy(true);
    setError(null);
    try {
      // Answers when the turn is over. By then this is long gone: the offer ends when the turn begins.
      await api.post(`${API}/campaigns/${campaignId}/ai-dm/go-on`);
    } catch (err) {
      setError(translateApiError(err, t));
    } finally {
      setBusy(false);
      invalidateAiDmToolConfirmations(queryClient, campaignId);
      invalidateAiDm(queryClient, campaignId);
    }
  };

  return (
    <div className="cf-inset p-3 flex flex-col gap-2" data-testid="ai-go-on">
      <p id={textId} role="status" className="text-sm m-0">{t('table.goOn.text')}</p>
      <div className="cf-ai-table__need">
        <Btn
          density="compact"
          busy={busy}
          // Not `disabled`: that would take the focus away.
          aria-disabled={!settled || undefined}
          aria-describedby={textId}
          onClick={() => { if (settled) void goOn(); }}
        >
          {t('table.goOn.button')}
        </Btn>
      </div>
      {error && <p role="alert" className="text-xs text-rose-400 m-0">{error}</p>}
    </div>
  );
}
