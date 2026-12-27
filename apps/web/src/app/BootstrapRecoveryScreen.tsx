/**
 * Single recovery surface for cold-load bootstrap failures (issue #801).
 *
 * Shown when GET /auth/status and/or GET /me cannot be classified yet — Retry
 * re-runs both promises. Shared by AuthedLayout, LoginPage, SetupPage, and
 * SignupPage so partial failures never pick setup vs login from an unknown status.
 */
import { useTranslation } from 'react-i18next';
import { Card } from '../components/ui';
import { GameIcon } from '../components/GameIcon';

export function BootstrapRecoveryScreen({ onRetry }: { onRetry: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="min-h-screen flex items-center justify-center px-4">
      <Card density="compact" elev="sm" className="text-center space-y-2" style={{ maxWidth: 380 }}>
        <p className="flex justify-center text-[var(--color-neutral-400)]"><GameIcon slug="campfire" size={28} /></p>
        <p className="font-bold text-white">{t('auth.unreachable.title')}</p>
        <p className="text-sm text-slate-400">{t('auth.unreachable.body')}</p>
        <button type="button" className="btn btn-primary" style={{ marginTop: 4 }} onClick={onRetry}>
          {t('common.retry')}
        </button>
      </Card>
    </div>
  );
}
