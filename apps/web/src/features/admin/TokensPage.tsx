import { useTranslation } from 'react-i18next';
/**
 * Lightweight per-user API tokens page — /tokens.
 * Tokens are per-USER (not admin-gated); this reuses the same TokensCard the
 * server admin console shows, so any signed-in user can manage their own tokens.
 */
import { TokensCard } from './TokensCard';
import { PageHeader } from '../../components/PageHeader';

export default function TokensPage() {
  const { t } = useTranslation();
  return (
    <div className="max-w-4xl cf-page space-y-5 pb-20 md:pb-10">
      <PageHeader title={t('nav.apiTokens')} />
      <TokensCard />
    </div>
  );
}
