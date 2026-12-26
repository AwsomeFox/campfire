import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';

/**
 * The AI suggested changes to the world, and they hold its story back (#2452). A DM answers those on
 * the Proposals page, not here.
 */
export function ProposalsWaiting({ campaignId }: { campaignId: number }) {
  const { t } = useTranslation();
  return (
    <div className="cf-inset p-3 flex flex-col gap-2" data-testid="ai-proposals-waiting">
      <p role="status" className="text-sm m-0">{t('table.proposalsWaiting.text')}</p>
      <div className="cf-ai-table__need">
        <Link to={`/c/${campaignId}/proposals`} className="cf-btn cf-density-compact inline-flex no-underline">
          {t('table.proposalsWaiting.link')}
        </Link>
      </div>
    </div>
  );
}
