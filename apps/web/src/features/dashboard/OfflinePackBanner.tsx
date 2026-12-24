/**
 * Per-campaign offline pack status + explicit download (issue #879).
 *
 * Accidental SW caching of every API GET is unsafe; instead the table opts into
 * a bounded manifest. This banner surfaces ready / stale / missing and offers a
 * single action to (re)download the pack.
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  downloadCampaignOfflinePack,
  inspectCampaignOfflineManifest,
  offlinePackIndicator,
  type OfflineManifestInspection,
  type OfflinePackIndicator,
} from '../../lib/offlineCampaignManifest';
import { subscribeToCachePurges } from '../../lib/swCache';

export function OfflinePackBanner({ campaignId }: { campaignId: number }) {
  const { t } = useTranslation();
  const [inspection, setInspection] = useState<OfflineManifestInspection | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!Number.isFinite(campaignId)) return;
    try {
      setInspection(await inspectCampaignOfflineManifest(campaignId));
    } catch {
      setInspection(null);
    }
  }, [campaignId]);

  useEffect(() => {
    void refresh();
    return subscribeToCachePurges(() => {
      setError(null);
      void refresh();
    });
  }, [refresh]);

  const rawIndicator = inspection ? offlinePackIndicator(inspection) : 'missing';
  // A failed refresh must not keep advertising "ready" from leftover cache/meta.
  const indicator: OfflinePackIndicator =
    error && rawIndicator === 'ready' ? 'incomplete' : rawIndicator;

  async function download() {
    setBusy(true);
    setError(null);
    try {
      const result = await downloadCampaignOfflinePack(campaignId);
      if (!result.ok && result.failed.length > 0) {
        setError(
          result.quotaExceeded
            ? t('dashboard.offlinePack.quotaExceeded')
            : t('dashboard.offlinePack.partialFailure', { failed: result.failed.length }),
        );
      }
      await refresh();
    } catch {
      setError(t('dashboard.offlinePack.downloadFailed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        padding: '10px 12px',
        border: '1px solid var(--color-neutral-700)',
        borderRadius: 'var(--radius-md)',
        fontSize: 13,
      }}
      data-offline-pack={indicator}
    >
      <div style={{ flex: 1, minWidth: 0 }}>
        <div>{t(`dashboard.offlinePack.${indicator}`)}</div>
        {error ? <div className="text-muted reading-supporting">{error}</div> : null}
        {inspection && indicator !== 'ready' ? (
          <div className="text-muted reading-supporting">
            {t('dashboard.offlinePack.gaps', { missing: inspection.missingCount, stale: inspection.staleCount })}
          </div>
        ) : null}
      </div>
      <button className="btn btn-ghost" style={{ fontSize: 12 }} disabled={busy} onClick={() => void download()}>
        {t(
          busy
            ? 'dashboard.offlinePack.saving'
            : indicator === 'ready'
              ? 'dashboard.offlinePack.refresh'
              : 'dashboard.offlinePack.download',
        )}
      </button>
    </div>
  );
}
