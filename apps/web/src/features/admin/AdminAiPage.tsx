import { useTranslation } from 'react-i18next';
/**
 * /admin/ai — AI console (provider config & usage). Part of the /admin/* page
 * split (issue #350); see AdminPage.tsx for the full route map.
 */
import { RequireServerAdmin } from './RequireServerAdmin';
import { AiConsoleCard } from './AiConsoleCard';
import { PageHeader } from '../../components/PageHeader';

export default function AdminAiPage() {
  const { t } = useTranslation();
  return (
    <RequireServerAdmin>
      <div className="max-w-4xl cf-page space-y-5 pb-20 md:pb-10">
        <PageHeader title={t('nav.adminAi')} />
        <AiConsoleCard />
      </div>
    </RequireServerAdmin>
  );
}
