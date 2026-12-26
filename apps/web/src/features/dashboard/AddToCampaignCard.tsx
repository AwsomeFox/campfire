/**
 * Home shows no empty panels. For a DM their buttons are here instead, one for each thing the
 * campaign does not have yet. Everyone else reads one line while there is none of them. It must not
 * say that Home is empty: a shared handout can be right below it.
 */
import { useId } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { CampaignSummary } from '@campfire/schema';
import { useCampaignAccess } from '../../app/CampaignAccessContext';
import { Card } from '../../components/ui';

export function AddToCampaignCard({ campaignId, summary }: { campaignId: number; summary: CampaignSummary }) {
  const { t } = useTranslation();
  const { canDmWrite } = useCampaignAccess();
  const titleId = useId();
  const base = `/c/${campaignId}`;

  const parts = [
    {
      key: 'session',
      there: summary.sessions.length > 0 || !!summary.nextSession || !!summary.inProgressSession,
      to: `${base}/sessions?tab=schedule&action=new`,
    },
    { key: 'character', there: summary.party.length > 0, to: `${base}/party?action=new` },
    { key: 'quest', there: summary.quests.length > 0, to: `${base}/quests/new` },
    { key: 'npc', there: summary.npcs.length > 0, to: `${base}/npcs?action=new` },
    { key: 'place', there: summary.locations.length > 0, to: `${base}/locations?action=new` },
    { key: 'map', there: summary.campaign.mapAttachmentId != null, to: `${base}/locations` },
  ];
  const missing = parts.filter((part) => !part.there);

  if (!canDmWrite) {
    if (missing.length < parts.length) return null;
    return (
      <Card density="compact" elev="sm">
        <p className="text-sm text-secondary">{t('dashboard.comesHere')}</p>
      </Card>
    );
  }
  if (missing.length === 0) return null;

  return (
    <Card density="compact" elev="sm" aria-labelledby={titleId}>
      <h2 id={titleId} className="card-kicker">{t('dashboard.addToCampaign.title')}</h2>
      <div className="flex flex-wrap gap-2" style={{ marginTop: 8 }}>
        {missing.map(({ key, to }) => (
          <Link key={key} to={to} className="btn btn-ghost" style={{ fontSize: 13, minHeight: 44 }}>
            {t(`dashboard.addToCampaign.${key}`)}
          </Link>
        ))}
      </div>
    </Card>
  );
}
