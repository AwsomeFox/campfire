import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import type { TFunction } from 'i18next';
import { api, API, translateApiError } from '../../lib/api';

const defaultFailure = (err: unknown, t: TFunction) =>
  translateApiError(err, t, { fallbackKey: 'encounters.errors.sampleFight' });

/**
 * Issue #1932: one-click seeded demo — 4 pregens, 4 monsters, and a generated map,
 * composed server-side from the same write paths a DM would use manually. Opens the
 * fight when it is ready.
 */
export function useSampleFight(
  campaignId: number,
  setError: (message: string | null) => void,
  describeFailure: (err: unknown, t: TFunction) => string = defaultFailure,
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
      setError(describeFailure(err, t));
      setLoading(false);
    }
  }, [campaignId, navigate, setError, t, describeFailure]);

  return { start, loading };
}
