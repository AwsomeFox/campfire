import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation, useOutletContext, useParams } from 'react-router-dom';
import { PageHeader } from '../components/PageHeader';
import { useAiRunsGame } from '../features/ai-dm/aiRunsGame';
import { useAiDmToolConfirmations } from '../lib/query';
import { isActiveNavPath, type NavGroup } from './campaignNav';
import { PlaceStrip } from './PlaceStrip';

/**
 * The top of the DM's three review pages (issue #2408): one title, and a tab for each page with the
 * number that waits there. The tabs and numbers are those of the menu, which Layout hands down.
 * Players and viewers see their own proposals and reports under a title of their own instead.
 */
export function ReviewHeader({ children }: { /** What the page is for. */ children: ReactNode }) {
  const { t } = useTranslation();
  const place = useOutletContext<NavGroup | undefined>();
  const { pathname } = useLocation();
  const campaignId = Number(useParams<{ campaignId: string }>().campaignId);
  const isOpen = (to?: string) => isActiveNavPath(pathname, to, campaignId);
  const openTab = place?.items.find((item) => isOpen(item.to))?.label;
  return (
    <>
      {/* The tabs show which one is open; the hidden half says it in the browser's title and aloud. */}
      <PageHeader title={<>{t('nav.placeReview')}{openTab && <span className="sr-only">: {openTab}</span>}</>} />
      {place?.tabs && (
        <>
          <PlaceStrip tabs place={place} isActivePath={isOpen} />
          <AiChangesLink campaignId={campaignId} />
        </>
      )}
      <div className="text-[13px] text-secondary">{children}</div>
    </>
  );
}

/** Changes the AI wants to make in a running game are answered at its table, not here. */
function AiChangesLink({ campaignId }: { campaignId: number }) {
  const { t } = useTranslation();
  const count = useAiDmToolConfirmations(campaignId, useAiRunsGame(campaignId)).data?.length;
  if (!count) return null;
  return (
    <p className="m-0 text-sm">
      <Link to={`/c/${campaignId}/table`} className="text-purple-400 hover:underline">
        {t('nav.aiChangesWaiting', { count })}
      </Link>
    </p>
  );
}
