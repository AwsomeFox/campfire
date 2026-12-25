import { useTranslation } from 'react-i18next';
/**
 * /admin/audit — full server admin audit log. Part of the /admin/* page split
 * (issue #350); see AdminPage.tsx for the full route map (the overview page
 * shows only the 10 most recent entries and links here for the rest).
 */
import { RequireServerAdmin } from './RequireServerAdmin';
import { AuditLogCard } from './AuditLogCard';
import { PageHeader } from '../../components/PageHeader';

export default function AdminAuditPage() {
  const { t } = useTranslation();
  return (
    <RequireServerAdmin>
      <div className="max-w-4xl cf-page space-y-5 pb-20 md:pb-10">
        <PageHeader title={t('nav.adminAudit')} />
        <AuditLogCard />
      </div>
    </RequireServerAdmin>
  );
}
