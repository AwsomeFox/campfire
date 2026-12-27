import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import type { SessionBacklink } from '@campfire/schema';
import { Card } from './ui';
import { GameIcon } from './GameIcon';
import { entityHref } from '../lib/entityLinks';
import { UI_ICON_SIZE } from '../lib/uiIcons';

/** "Referenced in sessions" — the reverse of a session recap's @-mention (issue #2218). */
export function SessionBacklinksCard({
  campaignId,
  sessions,
}: {
  campaignId: number;
  sessions: SessionBacklink[];
}) {
  const { t } = useTranslation();
  if (sessions.length === 0) return null;

  return (
    <Card className="space-y-3">
      <h2 className="font-bold text-white text-sm">{t('common.referencedInSessions')}</h2>
      <div className="grid sm:grid-cols-2 gap-3">
        {sessions.map((session) => (
          <Link
            key={session.id}
            to={entityHref(campaignId, { type: 'session', id: session.id })}
            className="cf-inset cf-card-hover p-3"
          >
            <p className="flex items-center gap-1.5 text-sm font-bold text-amber-400">
              <GameIcon slug="open-book" size={UI_ICON_SIZE.xs} />
              {session.title || t('common.sessionNumber', { number: session.number })}
            </p>
          </Link>
        ))}
      </div>
    </Card>
  );
}
