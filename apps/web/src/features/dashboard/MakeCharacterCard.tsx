/**
 * A player's first step on Home (#2270). Shown until they have a character, so there is
 * nothing to dismiss. For a player the server sends only their own sheets in
 * `summary.characters`, so an empty list means they have none, even when teammates do.
 */
import { useId } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { CampaignSummary } from '@campfire/schema';
import { useCampaignAccess } from '../../app/CampaignAccessContext';
import { Card } from '../../components/ui';

export function MakeCharacterCard({
  campaignId,
  characters,
}: {
  campaignId: number;
  characters: CampaignSummary['characters'];
}) {
  const { t } = useTranslation();
  const { isPlayer, writable } = useCampaignAccess();
  const titleId = useId();

  if (!isPlayer || !writable || characters.length > 0) return null;

  return (
    <Card aria-labelledby={titleId} style={{ borderColor: 'var(--color-accent-700)' }}>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <h2 id={titleId} className="font-bold text-[var(--color-text)]" style={{ fontSize: 15, margin: 0 }}>
            {t('dashboard.makeCharacter.title')}
          </h2>
          <p className="text-muted reading-supporting" style={{ margin: '4px 0 0' }}>
            {t('dashboard.makeCharacter.body')}
          </p>
        </div>
        <Link to={`/c/${campaignId}/party?action=new`} className="btn btn-primary shrink-0" style={{ minHeight: 44 }}>
          {t('dashboard.makeCharacter.action')}
        </Link>
      </div>
    </Card>
  );
}
