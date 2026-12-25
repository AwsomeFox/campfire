import { useTranslation } from 'react-i18next';
/**
 * /admin/storage — storage quotas/cleanup and backup export. Part of the
 * /admin/* page split (issue #350); see AdminPage.tsx for the full route map.
 */
import { RequireServerAdmin } from './RequireServerAdmin';
import { StorageCard } from './StorageCard';
import { BackupCard } from './BackupCard';
import { ServerBackupWorkflowCard } from './ServerBackupWorkflowCard';
import { DataRepairCard } from './DataRepairCard';
import { PageHeader } from '../../components/PageHeader';

export default function AdminStoragePage() {
  const { t } = useTranslation();
  return (
    <RequireServerAdmin>
      <div className="max-w-4xl cf-page space-y-5 pb-20 md:pb-10">
        <PageHeader title={t('nav.adminStorage')} />
        <StorageCard />
        <ServerBackupWorkflowCard />
        <BackupCard />
        <DataRepairCard />
      </div>
    </RequireServerAdmin>
  );
}
