import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ListDetailLink } from '../../components/ListDetailLink';
import type { Npc } from '@campfire/schema';
import { Card } from '../../components/ui';
import { NpcDispositionBadge } from '../../components/EntitySemanticBadges';

export function NpcGrid({ campaignId, npcs }: { campaignId: number; npcs: Npc[] }) {
  const { t } = useTranslation();
  if (npcs.length === 0) return null;

  return (
    <Card density="compact" elev="sm">
      <div style={{ display: 'flex', alignItems: 'center' }}>
        <span className="card-kicker">{t('nav.npcs')}</span>
        <div style={{ flex: 1 }} />
        <Link to={`/c/${campaignId}/npcs`} className="btn btn-ghost" style={{ fontSize: 12 }}>
          {t('dashboard.npcs.all')}
        </Link>
      </div>
      {npcs.map((npc) => (
        <ListDetailLink
          key={npc.id}
          to={`/c/${campaignId}/npcs/${npc.id}`}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            color: 'var(--color-text)',
            textDecoration: 'none',
            cursor: 'pointer',
            padding: '6px 0',
            minHeight: 44,
          }}
        >
          <span style={{ flex: 1, minWidth: 0 }}>
            <span style={{ fontSize: 13.5 }}>
              {npc.name}
            </span>
            <span className="text-muted" style={{ display: 'block', fontSize: 'var(--type-meta)' }}>
              {npc.role}
            </span>
          </span>
          <NpcDispositionBadge disposition={npc.disposition} className="flex-none" />
        </ListDetailLink>
      ))}
    </Card>
  );
}
