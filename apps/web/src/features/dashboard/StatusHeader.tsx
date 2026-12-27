import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import type { CampaignSummary, Role, Campaign, Encounter } from '@campfire/schema';

type DangerLevel = Campaign['dangerLevel'];
import { api, API, ApiError } from '../../lib/api';
import { useCampaignAccess } from '../../app/CampaignAccessContext';
import { useUnsavedWork } from '../../lib/useUnsavedWork';
import { formatCampaignSessionPosition } from '../../lib/sessionPosition';
import { Card, Btn } from '../../components/ui';
import { CampaignMetadataFields, isCampaignMetadataDirty } from '../../components/CampaignMetadataFields';
import { AiModeBadge } from '../ai-dm/AiModeBadge';
import { GameIcon } from '../../components/GameIcon';
import { PageHeader } from '../../components/PageHeader';
import { TermHelp } from '../../components/TermHelp';
import { useSaveFeedback } from '../../components/SaveFeedback';
import { UI_ICON_SIZE } from '../../lib/uiIcons';

export function StatusHeader({
  campaignId,
  summary,
  role,
  onChange,
  liveEncounter,
}: {
  campaignId: number;
  summary: CampaignSummary;
  role: Role | null;
  onChange: () => void;
  liveEncounter?: Encounter | null;
}) {
  const { t } = useTranslation();
  const isDm = role === 'dm';
  const { canDmWrite } = useCampaignAccess();
  const { campaign, currentLocation } = summary;
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(campaign.name);
  const [description, setDescription] = useState(campaign.description);
  const [dangerLevel, setDangerLevel] = useState<DangerLevel>(campaign.dangerLevel);
  // Local baseline so a successful PATCH clears dirty even if the parent summary
  // reload is slow or fails (DashboardPage fires load() without awaiting it).
  const [baseline, setBaseline] = useState({
    name: campaign.name,
    description: campaign.description,
    dangerLevel: campaign.dangerLevel,
  });
  const feedback = useSaveFeedback(t('dashboard.status.details'));
  const saving = feedback.state === 'saving';

  // Inline editor and Settings share the same durable explicit-save lifecycle.
  const dirty = isCampaignMetadataDirty(baseline, { name, description, dangerLevel });
  // Issue #760: block Switch campaign while the inline dashboard editor is dirty.
  useUnsavedWork(`dashboard-metadata:${campaignId}`, editing && dirty);

  function startEdit() {
    const nextBaseline = {
      name: campaign.name,
      description: campaign.description,
      dangerLevel: campaign.dangerLevel,
    };
    setBaseline(nextBaseline);
    setName(nextBaseline.name);
    setDescription(nextBaseline.description);
    setDangerLevel(nextBaseline.dangerLevel);
    feedback.reset();
    setEditing(true);
  }

  function cancel() {
    // Reset to the live campaign prop so reopening never shows stale edits (issue #750).
    setName(campaign.name);
    setDescription(campaign.description);
    setDangerLevel(campaign.dangerLevel);
    feedback.reset();
    setEditing(false);
  }

  async function save() {
    if (!name.trim()) {
      feedback.fail(t('home.fields.nameRequired'));
      return;
    }
    if (saving) return;
    feedback.begin();
    try {
      const updated = await api.patch<Campaign>(`${API}/campaigns/${campaignId}`, {
        name: name.trim(),
        description,
        dangerLevel,
      });
      // Re-baseline from the persisted response before claiming Saved — do not
      // wait on the fire-and-forget parent reload.
      const nextBaseline = {
        name: updated.name,
        description: updated.description,
        dangerLevel: updated.dangerLevel,
      };
      setBaseline(nextBaseline);
      setName(nextBaseline.name);
      setDescription(nextBaseline.description);
      setDangerLevel(nextBaseline.dangerLevel);
      feedback.succeed();
      onChange();
    } catch (err) {
      // Preserve the in-flight values on failure so a transient 5xx doesn't
      // silently discard what the DM typed (issue #750 acceptance criterion).
      feedback.fail(err instanceof ApiError ? err.message : t('dashboard.status.saveFailed'));
    }
  }

  if (editing) {
    return (
      <Card density="compact" elev="sm" style={{ padding: 16 }} aria-label={t('dashboard.status.editDetails')}>
        <CampaignMetadataFields
          idPrefix="dashboard-campaign"
          name={name}
          description={description}
          dangerLevel={dangerLevel}
          onNameChange={(value) => { setName(value); feedback.syncDirty(isCampaignMetadataDirty(baseline, { name: value, description, dangerLevel })); }}
          onDescriptionChange={(value) => { setDescription(value); feedback.syncDirty(isCampaignMetadataDirty(baseline, { name, description: value, dangerLevel })); }}
          onDangerLevelChange={(value) => { setDangerLevel(value); feedback.syncDirty(isCampaignMetadataDirty(baseline, { name, description, dangerLevel: value })); }}
          describedBy={feedback.statusId}
          disabled={saving}
        />
        <div className="flex gap-2 justify-end items-center">
          {feedback.announcement}
          <Btn ghost onClick={cancel} disabled={saving}>
            {t('common.cancel')}
          </Btn>
          <Btn onClick={save} disabled={saving || !name.trim() || !dirty}>
            {saving ? t('common.saving') : t('common.save')}
          </Btn>
        </div>
      </Card>
    );
  }

  // Design: header row is just the campaign name + a wrapped chip row
  // (session, danger, location) — no boxed card. See Campfire.dc.html ~L417-425.
  return (
    <section className="cf-brand-scene" aria-label={t('dashboard.status.overview')}>
      <PageHeader title={campaign.name}>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
        {liveEncounter && (
          <Link
            to={`/c/${campaignId}/encounters/${liveEncounter.id}`}
            className="tag tag-accent"
            style={{ whiteSpace: 'nowrap', cursor: 'pointer', textDecoration: 'none' }}
          >
            {t('dashboard.status.live', { round: liveEncounter.round })}
          </Link>
        )}
        <span className="tag tag-neutral" style={{ whiteSpace: 'nowrap' }}>
          {formatCampaignSessionPosition(campaign, t)}
        </span>
        {/* Issue #871: "Campaign danger · X" (not bare "X danger") names the scope so this
            reads distinctly from the adjacent live "Round N" state, and the TermHelp trigger
            distinguishes it from encounter difficulty, HP danger, and Session Zero safety.
            Shown to every role — not DM-gated — since the chip itself is visible to all. */}
        {/* Chip and its `?` are ONE unit. Left as bare siblings in this wrapping row they
            floated between unrelated chips at the row's own 6px gap, so which control a
            `?` explained was positional guesswork — and on a wrap it could end up beside a
            chip it has nothing to do with. `cf-term-help-pair` binds them and lets the row
            gap separate groups instead of members. */}
        <span className="cf-term-help-pair">
          <span className="tag tag-accent" style={{ whiteSpace: 'nowrap' }}>
            {t('dashboard.status.danger', { level: t(`home.danger.${campaign.dangerLevel}`) })}
          </span>
          <TermHelp termId="dangerLevel" />
        </span>
        {/* Mode-aware chrome (#343): tells everyone an AI participates before it speaks. */}
        <AiModeBadge campaignId={campaignId} />
        <span className="tag tag-outline" style={{ whiteSpace: 'nowrap' }}>
          {currentLocation ? (
            <Link
              to={`/c/${campaignId}/locations/${currentLocation.id}`}
              style={{ color: 'inherit', textDecoration: 'none' }}
            >
              {currentLocation.name}
            </Link>
          ) : (
            t('dashboard.status.noLocation')
          )}
        </span>
        {isDm && (
          <>
            {/* No aria-label / title here: the visible word "Cast" is the
                accessible name, and the adjacent TermHelp carries the
                explanation without a hover-only tooltip (issue #518). */}
            <span className="cf-term-help-pair">
              <Link
                to={`/c/${campaignId}/screen`}
                className="btn btn-ghost"
                style={{ fontSize: 12, textDecoration: 'none' }}
              >
                <GameIcon slug="tv" size={UI_ICON_SIZE.xs} className="inline align-text-bottom mr-1" />{t('nav.playerDisplay')}
              </Link>
              <TermHelp termId="cast" />
            </span>
            {canDmWrite && (
            <Btn ghost style={{ fontSize: 12 }} title={t('common.dmOnly')} onClick={startEdit}>
              ✎ {t('common.edit')}
            </Btn>
            )}
          </>
        )}
      </div>
      {feedback.announcement}
      </PageHeader>
    </section>
  );
}
