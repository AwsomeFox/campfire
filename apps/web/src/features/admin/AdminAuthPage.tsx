import { useTranslation } from 'react-i18next';
/**
 * /admin/auth — OIDC/SSO configuration and API tokens. Part of the /admin/*
 * page split (issue #350); see AdminPage.tsx for the full route map.
 *
 * TokensCard is shared with the per-user /tokens page (apps/web/src/features/
 * admin/TokensPage.tsx) — tokens are per-user, not admin-scoped, so an admin
 * viewing this page manages their own tokens same as anyone at /tokens.
 */
import { RequireServerAdmin } from './RequireServerAdmin';
import { OidcCard } from './OidcCard';
import { TokensCard } from './TokensCard';
import { PageHeader } from '../../components/PageHeader';

export default function AdminAuthPage() {
  const { t } = useTranslation();
  return (
    <RequireServerAdmin>
      <div className="max-w-4xl cf-page space-y-5 pb-20 md:pb-10">
        <PageHeader title={t('nav.adminAuth')} />
        <OidcCard />
        <TokensCard />
      </div>
    </RequireServerAdmin>
  );
}
