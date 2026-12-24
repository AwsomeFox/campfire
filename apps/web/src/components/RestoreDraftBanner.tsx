/**
 * Restore prompt when a namespaced local draft exists (issue #641).
 */
import { useTranslation } from 'react-i18next';
import { Card, Btn } from './ui';
import { formatDateTime } from '../lib/format';

export function RestoreDraftBanner({
  savedAt,
  stale,
  onRestore,
  onDismiss,
}: {
  savedAt: string;
  stale: boolean;
  onRestore: () => void;
  onDismiss: () => void;
}) {
  const { t } = useTranslation();
  const when = formatDraftSavedAt(savedAt);
  return (
    <Card density="compact" elev="sm" className="space-y-2" role="region" aria-label={t('common.unsavedDraft.title')}>
      <p className="m-0 text-sm text-slate-200">
        {stale
          ? t('common.unsavedDraft.offerStale', { savedAt: when })
          : t('common.unsavedDraft.offer', { savedAt: when })}
      </p>
      <div className="flex flex-wrap gap-2">
        <Btn density="xs" className="text-xs" onClick={onRestore}>
          {t('common.unsavedDraft.restore')}
        </Btn>
        <Btn density="xs" ghost className="text-xs" onClick={onDismiss}>
          {t('common.unsavedDraft.discard')}
        </Btn>
      </div>
    </Card>
  );
}

function formatDraftSavedAt(savedAt: string): string {
  return formatDateTime(savedAt);
}
