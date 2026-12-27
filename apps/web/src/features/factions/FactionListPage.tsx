/**
 * Faction/organization roster (issue #221) — mirrors NpcListPage: a compact card
 * grid with name/kind, a party-standing badge (hostile→allied + numeric reputation),
 * and DM-only hidden/secret chips. DM can inline-create (name + kind); everyone can
 * browse & open a detail page.
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router-dom';
import { EntityCard } from '../../components/EntityCard';
import { useRestoreListOriginScroll } from '../../hooks/useRestoreListOriginScroll';
import type { Faction } from '@campfire/schema';
import { api, API, ApiError } from '../../lib/api';
import { useCampaignAccess } from '../../app/CampaignAccessContext';
import { Card, Chip, Btn, TextInput, Skeleton, ErrorNote, EmptyState } from '../../components/ui';
import { AudienceField, audienceToHidden, type AudienceValue } from '../../components/AudienceField';
import { PageHeader } from '../../components/PageHeader';
import { GameIcon } from '../../components/GameIcon';
import { formatStandingChip, standingVariant } from './standing';
import { UI_ICON_SIZE } from '../../lib/uiIcons';

export default function FactionListPage() {
  const { t } = useTranslation();
  const { campaignId } = useParams<{ campaignId: string }>();
  const id = Number(campaignId);
  const navigate = useNavigate();
  const { isDm, canDmWrite } = useCampaignAccess();
  useRestoreListOriginScroll();

  const [factions, setFactions] = useState<Faction[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [newKind, setNewKind] = useState('');
  // #754: quick-create defaults to DM-only.
  const [audience, setAudience] = useState<AudienceValue>('dm');
  const [saving, setSaving] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await api.get<Faction[]>(`${API}/campaigns/${id}/factions`);
      setFactions(data);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('factions.loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [id, t]);

  useEffect(() => {
    if (Number.isFinite(id)) void load();
  }, [id, load]);

  async function createFaction() {
    if (!newName.trim()) return;
    setSaving(true);
    setCreateError(null);
    try {
      const hidden = audienceToHidden(audience);
      const faction = await api.post<Faction>(`${API}/campaigns/${id}/factions`, {
        name: newName.trim(),
        kind: newKind.trim(),
        hidden,
      });
      setNewName('');
      setNewKind('');
      setAudience('dm');
      setCreating(false);
      await load();
      navigate(`/c/${id}/factions/${faction.id}`);
    } catch (err) {
      setCreateError(err instanceof ApiError ? err.message : t('factions.createFailed'));
    } finally {
      setSaving(false);
    }
  }

  if (!Number.isFinite(id)) {
    return (
      <div className="max-w-7xl cf-page">
        <ErrorNote message={t('common.noCampaign')} />
      </div>
    );
  }

  if (loading && factions.length === 0 && !error) {
    return (
      <div className="max-w-7xl cf-page">
        <Card>
          <Skeleton lines={5} />
        </Card>
      </div>
    );
  }

  if (error && factions.length === 0) {
    return (
      <div className="max-w-7xl cf-page">
        <ErrorNote message={error} onRetry={load} />
      </div>
    );
  }

  return (
    <div className="max-w-7xl cf-page space-y-5 pb-20 md:pb-10">
      <PageHeader
        title={t('nav.factions')}
        primaryAction={
          canDmWrite && !creating ? (
            <Btn ghost type="button" className="cf-page-header__action" onClick={() => setCreating(true)}>
              {t('factions.new')}
            </Btn>
          ) : undefined
        }
      />

      {canDmWrite && creating && (
        <div className="cf-inset p-3.5 space-y-2">
          {createError && <ErrorNote message={createError} />}
          <TextInput aria-label={t('factions.nameLabel')} placeholder={t('factions.namePlaceholder')} value={newName} onChange={(e) => setNewName(e.target.value)} maxLength={120} autoFocus />
          <TextInput aria-label={t('factions.kindLabel')} placeholder={t('factions.kindPlaceholder')} value={newKind} onChange={(e) => setNewKind(e.target.value)} maxLength={60} />
          <AudienceField value={audience} onChange={setAudience} entityLabel="faction" name="faction-audience" />
          <div className="flex items-center justify-end gap-2">
            <Btn density="xs"
              ghost
              className="text-xs"
              onClick={() => {
                setCreating(false);
                setNewName('');
                setNewKind('');
                setAudience('dm');
                setCreateError(null);
              }}
            >
              {t('common.cancel')}
            </Btn>
            <Btn density="xs" className="text-xs" disabled={saving || !newName.trim()} onClick={createFaction}>
              {saving ? t('common.creating') : t('common.create')}
            </Btn>
          </div>
        </div>
      )}

      {factions.length === 0 ? (
        <EmptyState icon="black-flag" title={t('factions.emptyTitle')} hint={isDm ? t('factions.emptyHintDm') : t('factions.emptyHintPlayer')} />
      ) : (
        <div className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(250px, 1fr))' }}>
          {factions.map((faction) => (
            <EntityCard
              key={faction.id}
              to={`/c/${id}/factions/${faction.id}`}
              className="cf-card-hover"
              title={faction.name}
              aria-label={t('factions.cardLabel', { name: faction.name })}
              nameClassName="font-bold text-slate-200 text-sm truncate cf-name-reveal"
              /* className="font-bold text-slate-200 text-sm truncate cf-name-reveal" */
              subtitle={faction.kind}
              portraitUrl={faction.portraitUrl}
              badges={
                <>
                  <Chip variant={standingVariant(faction.standing)}>
                    {formatStandingChip(faction.standing, faction.reputation, t)}
                  </Chip>
                  {isDm && faction.hidden && <Chip variant="failed"><span className="inline-flex items-center gap-1"><GameIcon slug="sight-disabled" size={UI_ICON_SIZE.xs} /> {t('common.hidden')}</span></Chip>}
                  {isDm && faction.dmSecret && <Chip variant="proposal">{t('common.dmSecret')}</Chip>}
                </>
              }
            />
          ))}
        </div>
      )}
    </div>
  );
}
