import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { api, API, ApiError, translateApiError } from '../../lib/api';

/**
 * Issue #1932: one-click seeded demo — 4 pregens, 4 monsters, and a generated map,
 * composed server-side from the same write paths a DM would use manually. Opens the
 * fight when it is ready.
 *
 * `unfinishedKey` names the text for a server failure or a lost answer. The server does not
 * undo what it already made, and its own text for a 500 does not name the sample fight.
 */
export function useSampleFight(
  campaignId: number,
  setError: (message: string | null) => void,
  unfinishedKey?: string,
) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [loading, setLoading] = useState(false);

  const start = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await api.post<{ encounterId: number }>(`${API}/campaigns/${campaignId}/sample-encounter`);
      navigate(`/c/${campaignId}/encounters/${result.encounterId}`);
    } catch (err) {
      const refused = err instanceof ApiError && err.status < 500;
      setError(
        unfinishedKey && !refused
          ? t(unfinishedKey)
          : translateApiError(err, t, { fallbackKey: 'encounters.errors.sampleFight' }),
      );
      setLoading(false);
    }
  }, [campaignId, navigate, setError, t, unfinishedKey]);

  return { start, loading };
}
