/**
 * Faction/organization detail (issue #221) — mirrors NpcPage. Header (name/kind +
 * party-standing badge), a two-column body (description + goals + DM-secret panel on
 * the left, Facts + reputation control + member NPCs + Notes on the right). DM: edit
 * everything, bump reputation, reveal/hide, delete. Everyone: read the visible parts.
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router-dom';
import { DetailPageWayfinding } from '../../components/DetailPageWayfinding';
import type { Attachment, Faction, FactionStanding, FactionWithMembers, Npc } from '@campfire/schema';
import { api, API, ApiError } from '../../lib/api';
import { useCampaignAccess } from '../../app/CampaignAccessContext';
import { Card, Chip, Btn, Skeleton, ErrorNote, DmPanel, EmptyState } from '../../components/ui';
import { NotFoundState } from '../../components/NotFoundState';
import { Markdown } from '../../components/Markdown';
import { NotesRail } from '../../components/NotesRail';
import { EntityDiscussion } from '../comments/EntityDiscussion';
import { SessionBacklinksCard } from '../../components/SessionBacklinksCard';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { UndoSnackbar } from '../../components/UndoSnackbar';
import { RevisionHistoryPanel } from '../../components/RevisionHistoryPanel';
import { VisibleToPlayersBar } from '../../components/VisibleToPlayersBar';
import { EntitySecrecyControls } from '../../components/EntitySecrecyControls';
import { buildFactionRevealPreview } from '../../components/entityRevealPreview';
import { GameIcon } from '../../components/GameIcon';
import { parseLocalizedInteger } from '../../lib/i18nNumbers';
import { ImageUpload, attachmentFileUrl } from '../../components/ImageUpload';
import { AiPortraitButton } from '../ai-portrait/AiPortraitWizard';
import {
  DmPrivacyGroup,
  FACTION_EDITOR_ID_PREFIX,
  FACTION_FIELD_NAMES,
  LabeledField,
  labeledFieldIds,
} from '../../components/LabeledField';
import { entityTargetProps } from '../../lib/entityLinks';
import { initials } from '../../lib/avatarText';
import {
  factionStandingLabel,
  factionStandingOptions,
  formatStandingChip,
  standingVariant,
} from './standing';
import { UI_ICON_SIZE } from '../../lib/uiIcons';
import { PageHeader } from '../../components/PageHeader';
import { useKeptPageHeight } from '../../hooks/useKeptPageHeight';

export default function FactionPage() {
  const { t } = useTranslation();
  const { campaignId, factionId } = useParams<{ campaignId: string; factionId: string }>();
  const cid = Number(campaignId);
  const id = Number(factionId);
  const navigate = useNavigate();
  const { isDm, canDmWrite } = useCampaignAccess();
  const standingOptions = factionStandingOptions(t);

  const [faction, setFaction] = useState<FactionWithMembers | null>(null);
  const [loading, setLoading] = useState(true);
  const placeholderHeight = useKeptPageHeight();
  const [error, setError] = useState<string | null>(null);
  const [notFound, setNotFound] = useState(false);

  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState({ name: '', kind: '', body: '', goals: '', dmSecret: '', hidden: false, standing: 'neutral' as FactionStanding, reputation: 0, reputationText: '0' });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [deleting, setDeleting] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [pendingUndo, setPendingUndo] = useState(false);
  const [bumping, setBumping] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  // Optimistic-concurrency guard (#157/#440): a stale save 409s instead of clobbering a
  // co-DM's or a connected AI's interleaved edit. `conflict` shows a Reload-latest
  // affordance; `historyNonce` refetches the edit-history panel after each save.
  const [conflict, setConflict] = useState(false);
  const [historyNonce, setHistoryNonce] = useState(0);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    setNotFound(false);
    try {
      const data = await api.get<FactionWithMembers>(`${API}/factions/${id}`);
      setFaction(data);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        setNotFound(true);
      } else {
        setError(err instanceof ApiError ? err.message : t('factions.loadOneFailed'));
      }
    } finally {
      setLoading(false);
    }
  }, [id, t]);

  useEffect(() => {
    if (Number.isFinite(cid) && Number.isFinite(id)) void load();
  }, [cid, id, load]);

  function startEdit() {
    if (!faction) return;
    setForm({
      name: faction.name,
      kind: faction.kind,
      body: faction.body,
      goals: faction.goals,
      dmSecret: faction.dmSecret,
      hidden: faction.hidden,
      standing: faction.standing,
      reputation: faction.reputation,
      reputationText: String(faction.reputation),
    });
    setSaveError(null);
    setFieldErrors({});
    setConflict(false);
    setEditing(true);
  }

  async function adjustReputation(patch: { delta?: number; standing?: FactionStanding }) {
    if (!faction) return;
    setBumping(true);
    try {
      const updated = await api.patch<FactionWithMembers>(`${API}/factions/${id}/reputation`, patch);
      setFaction((prev) => (prev ? { ...updated, members: prev.members, referencedInSessions: prev.referencedInSessions } : prev));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('factions.reputationFailed'));
    } finally {
      setBumping(false);
    }
  }

  async function savePortrait(attachment: Attachment) {
    setActionError(null);
    try {
      await api.patch(`${API}/factions/${id}`, {
        portraitUrl: attachmentFileUrl(attachment.id, { hidden: attachment.hidden, updatedAt: attachment.updatedAt }),
      });
      await load();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : t('factions.emblemFailed'));
    }
  }

  async function save() {
    if (!form.name.trim()) {
      setFieldErrors({ name: t('common.nameRequired') });
      document.getElementById(labeledFieldIds(FACTION_EDITOR_ID_PREFIX, FACTION_FIELD_NAMES.name).controlId)?.focus();
      return;
    }
    const repParsed = parseLocalizedInteger(form.reputationText, undefined, { min: -100, max: 100 });
    if (!repParsed.ok) {
      setFieldErrors({ reputation: repParsed.error });
      document.getElementById(labeledFieldIds(FACTION_EDITOR_ID_PREFIX, FACTION_FIELD_NAMES.reputation).controlId)?.focus();
      return;
    }
    setSaving(true);
    setSaveError(null);
    setFieldErrors({});
    setConflict(false);
    try {
      const updated = await api.patch<Faction>(`${API}/factions/${id}`, {
        name: form.name.trim(),
        kind: form.kind.trim(),
        body: form.body,
        goals: form.goals,
        dmSecret: form.dmSecret,
        hidden: form.hidden,
        standing: form.standing,
        reputation: repParsed.value,
        // Echo back the updatedAt we loaded so a concurrent edit 409s (#157/#440) instead
        // of silently overwriting the other author's work.
        ...(faction?.updatedAt ? { expectedUpdatedAt: faction.updatedAt } : {}),
      });
      setFaction((prev) => (prev ? { ...updated, members: prev.members, referencedInSessions: prev.referencedInSessions } : prev));
      setEditing(false);
      setHistoryNonce((n) => n + 1);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        // Someone saved between our load and this save — keep the draft, block the
        // clobber, and prompt a reload of the latest before saving again.
        setConflict(true);
        setSaveError(err.message || t('factions.conflict'));
      } else if (err instanceof ApiError) {
        setFieldErrors(err.fieldMessages());
        setSaveError(err.message);
      } else {
        setSaveError(t('common.saveChangesFailed'));
      }
    } finally {
      setSaving(false);
    }
  }

  async function reloadLatest() {
    if (!faction) return;
    setSaveError(null);
    setFieldErrors({});
    setConflict(false);
    try {
      const fresh = await api.get<FactionWithMembers>(`${API}/factions/${id}`);
      setFaction(fresh);
      setForm({
        name: fresh.name,
        kind: fresh.kind,
        body: fresh.body,
        goals: fresh.goals,
        dmSecret: fresh.dmSecret,
        hidden: fresh.hidden,
        standing: fresh.standing,
        reputation: fresh.reputation,
        reputationText: String(fresh.reputation),
      });
    } catch (err) {
      setSaveError(err instanceof ApiError ? err.message : t('factions.reloadFailed'));
    }
  }

  async function remove() {
    setDeleting(true);
    try {
      await api.delete(`${API}/factions/${id}`);
      setConfirmingDelete(false);
      setPendingUndo(true);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('factions.deleteFailed'));
    } finally {
      setDeleting(false);
    }
  }

  async function undoDelete() {
    await api.post(`${API}/factions/${id}/restore`);
    setPendingUndo(false);
    await load();
  }

  if (!Number.isFinite(cid) || !Number.isFinite(id)) {
    return (
      <div className="max-w-5xl cf-page">
        <ErrorNote message={t('factions.noneSelected')} />
      </div>
    );
  }

  if (loading && !faction) {
    return (
      <div className="max-w-5xl cf-page" style={{ minHeight: placeholderHeight }}>
        <Card>
          <Skeleton lines={6} />
        </Card>
      </div>
    );
  }

  if (notFound && !faction) {
    return (
      <div className="max-w-5xl cf-page">
        <NotFoundState title={t('factions.notFound')} backTo={`/c/${cid}/factions`} backLabel={t('common.backTo.factions')} />
      </div>
    );
  }

  if (error && !faction) {
    return (
      <div className="max-w-5xl cf-page">
        <ErrorNote message={error} onRetry={load} />
      </div>
    );
  }

  if (!faction) return null;

  const revealPreview = buildFactionRevealPreview(t, {
    name: faction.name,
    kind: faction.kind,
    body: faction.body,
    goals: faction.goals,
    memberNames: faction.members.map((m) => m.name),
  });

  return (
    <div className="max-w-5xl cf-page space-y-4 pb-20 md:pb-10" {...entityTargetProps('faction', faction.id)}>
      <DetailPageWayfinding
        campaignId={cid}
        defaultPath={`/c/${cid}/factions`}
        defaultLabel={t('common.backTo.factions')}
      />

      {error && <ErrorNote message={error} onRetry={load} />}
      {actionError && <ErrorNote message={actionError} onRetry={() => setActionError(null)} />}

      {canDmWrite && (
        <VisibleToPlayersBar
          visible={!faction.hidden}
          onHide={async () => {
            await api.patch(`${API}/factions/${id}`, { hidden: true });
            setFaction({ ...faction, hidden: true });
          }}
          onUndoHide={async () => {
            await api.patch(`${API}/factions/${id}`, { hidden: false });
            setFaction({ ...faction, hidden: false });
          }}
        />
      )}

      {!editing && (
        <>
          <PageHeader
            title={faction.name}
            subtitle={faction.kind}
            picture={canDmWrite ? (
              <div className="flex items-center gap-2">
                <ImageUpload
                  campaignId={cid}
                  kind="portrait"
                  shape="circle"
                  previewUrl={faction.portraitUrl ?? undefined}
                  label={t('factions.emblem')}
                  onUploaded={savePortrait}
                  onError={setActionError}
                />
                <AiPortraitButton
                  campaignId={cid}
                  target={{ type: 'faction', id: faction.id }}
                  initialPrompt={`Heraldic emblem or banner for ${faction.name}${faction.kind ? `, ${faction.kind}` : ''}. ${faction.goals || faction.body || ''}`.trim()}
                  onAttached={load}
                />
              </div>
            ) : faction.portraitUrl ? (
              <img
                src={faction.portraitUrl}
                alt=""
                className="h-13 w-13 rounded-full object-cover border border-[var(--color-divider)] shrink-0"
                style={{ height: 52, width: 52 }}
              />
            ) : (
              <div className="rounded-full bg-[var(--color-neutral-900)] border border-[var(--color-divider)] flex items-center justify-center text-base text-[var(--color-neutral-400)] shrink-0" style={{ height: 52, width: 52 }}>
                {initials(faction.name)}
              </div>
            )}
          >
            <Chip variant={standingVariant(faction.standing)}>
              {formatStandingChip(faction.standing, faction.reputation, t)}
            </Chip>
            {isDm && faction.hidden && <Chip variant="failed"><span className="inline-flex items-center gap-1"><GameIcon slug="sight-disabled" size={UI_ICON_SIZE.xs} /> {t('common.hiddenFromPlayers')}</span></Chip>}
            {canDmWrite && (
              <div className="flex gap-2 ms-auto">
                <EntitySecrecyControls
                  entityKind="faction"
                  entityName={faction.name}
                  hidden={faction.hidden}
                  preview={revealPreview}
                  onReveal={async () => {
                    const updated = await api.patch<Faction>(`${API}/factions/${id}`, { hidden: false });
                    setFaction((prev) => (prev ? { ...updated, members: prev.members, referencedInSessions: prev.referencedInSessions } : prev));
                  }}
                  onUndoReveal={async () => {
                    const updated = await api.patch<Faction>(`${API}/factions/${id}`, { hidden: true });
                    setFaction((prev) => (prev ? { ...updated, members: prev.members, referencedInSessions: prev.referencedInSessions } : prev));
                  }}
                />
                <Btn density="xs" ghost className="text-xs" onClick={startEdit}>
                  ✎ {t('common.edit')}
                </Btn>
              </div>
            )}
          </PageHeader>

          <div className="grid grid-cols-1 lg:grid-cols-[1fr_320px] gap-4 items-start">
            <div className="space-y-4 min-w-0">
              <Card>
                {faction.body ? <Markdown>{faction.body}</Markdown> : <p className="text-sm text-secondary italic">{t('common.noDescription')}</p>}
              </Card>

              {faction.goals && (
                <Card className="space-y-2">
                  <h2 className="flex items-center gap-2 font-bold text-white text-sm"><GameIcon slug="target-arrows" size={UI_ICON_SIZE.sm} /> {t('factions.goals')}</h2>
                  <Markdown>{faction.goals}</Markdown>
                </Card>
              )}

              {isDm && faction.dmSecret && <DmPanel>{faction.dmSecret}</DmPanel>}

              {/* Body revision history + restore (#157/#440) — DM-only, so a clobbered or
                  regretted edit is recoverable. Refetches after each save. */}
              {isDm && (
                <RevisionHistoryPanel
                  entityType="faction"
                  entityId={id}
                  currentSnapshot={{ body: faction.body }}
                  expectedUpdatedAt={faction.updatedAt}
                  reloadNonce={historyNonce}
                  onRestored={() => {
                    setHistoryNonce((n) => n + 1);
                    void reloadLatest();
                  }}
                />
              )}

              <Card className="space-y-3">
                <h2 className="font-bold text-white text-sm">{t('factions.members')}</h2>
                {faction.members.length === 0 ? (
                  <EmptyState icon="shaking-hands" title={t('factions.noMembers')} hint={isDm ? t('factions.noMembersHint') : undefined} />
                ) : (
                  <div className="grid sm:grid-cols-2 gap-3">
                    {faction.members.map((npc: Npc) => (
                      <a
                        key={npc.id}
                        href={`/c/${cid}/npcs/${npc.id}`}
                        onClick={(e) => {
                          e.preventDefault();
                          navigate(`/c/${cid}/npcs/${npc.id}`);
                        }}
                        className="cf-inset cf-card-hover p-3"
                      >
                        <p className="flex items-center gap-1.5 text-sm font-bold text-amber-400"><GameIcon slug="hooded-figure" size={UI_ICON_SIZE.xs} /> {npc.name}</p>
                        {npc.role && <p className="text-[11.5px] text-secondary truncate">{npc.role}</p>}
                      </a>
                    ))}
                  </div>
                )}
              </Card>

              <SessionBacklinksCard campaignId={cid} sessions={faction.referencedInSessions ?? []} />

              <EntityDiscussion campaignId={cid} entityType="faction" entityId={id} />
            </div>

            <div className="space-y-4 min-w-0">
              <Card className="space-y-2">
                <p className="card-kicker">{t('factions.partyStanding')}</p>
                <div className="flex justify-between gap-2 text-[13px]">
                  <span className="text-muted">{t('factions.standingLabel')}</span>
                  <span>{factionStandingLabel(faction.standing, t)}</span>
                </div>
                <div className="flex justify-between gap-2 text-[13px]">
                  <span className="text-muted">{t('factions.reputation')}</span>
                  <span dir="ltr">{faction.reputation > 0 ? `+${faction.reputation}` : faction.reputation}</span>
                </div>
                {canDmWrite && (
                  <div className="space-y-2 pt-1">
                    <div className="flex items-center gap-2">
                      <Btn density="xs" ghost className="text-xs flex-1" disabled={bumping} onClick={() => adjustReputation({ delta: -10 })}>
                        <span dir="ltr">−10</span>
                      </Btn>
                      <Btn density="xs" ghost className="text-xs flex-1" disabled={bumping} onClick={() => adjustReputation({ delta: 10 })}>
                        <span dir="ltr">+10</span>
                      </Btn>
                    </div>
                    <label className="block space-y-1" htmlFor="faction-party-standing">
                      <span className="text-muted">{t('factions.partyStanding')}</span>
                      <select
                        id="faction-party-standing"
                        className="cf-select"
                        value={faction.standing}
                        disabled={bumping}
                        onChange={(e) => adjustReputation({ standing: e.target.value as FactionStanding })}
                      >
                        {standingOptions.map(({ value, label }) => (
                          <option key={value} value={value}>
                            {label}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                )}
              </Card>

              <NotesRail campaignId={cid} entityType="faction" entityId={id} />
            </div>
          </div>
        </>
      )}

      {editing && (
        <Card
          className="space-y-3"
          role="region"
          aria-label={t('factions.edit')}
          aria-describedby={saveError ? `${FACTION_EDITOR_ID_PREFIX}-form-error` : undefined}
        >
          {saveError && (
            <div id={`${FACTION_EDITOR_ID_PREFIX}-form-error`}>
              <ErrorNote message={saveError} />
            </div>
          )}
          <div className="grid sm:grid-cols-2 gap-3">
            <LabeledField
              idPrefix={FACTION_EDITOR_ID_PREFIX}
              name={FACTION_FIELD_NAMES.name}
              label={t('factions.fields.name')}
              value={form.name}
              onChange={(e) => {
                setForm({ ...form, name: e.target.value });
                setFieldErrors((current) => {
                  if (!current.name) return current;
                  const next = { ...current };
                  delete next.name;
                  return next;
                });
              }}
              error={fieldErrors.name}
              disabled={saving}
              describedBy={saveError ? `${FACTION_EDITOR_ID_PREFIX}-form-error` : undefined}
            />
            <LabeledField
              idPrefix={FACTION_EDITOR_ID_PREFIX}
              name={FACTION_FIELD_NAMES.kind}
              label={t('factions.fields.kind')}
              value={form.kind}
              onChange={(e) => setForm({ ...form, kind: e.target.value })}
              placeholder={t('factions.fields.kindPlaceholder')}
              error={fieldErrors.kind}
              disabled={saving}
            />
            <LabeledField
              idPrefix={FACTION_EDITOR_ID_PREFIX}
              name={FACTION_FIELD_NAMES.standing}
              as="select"
              label={t('factions.standingLabel')}
              value={form.standing}
              onChange={(e) => setForm({ ...form, standing: e.target.value as FactionStanding })}
              error={fieldErrors.standing}
              disabled={saving}
            >
              {standingOptions.map(({ value, label }) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </LabeledField>
            <LabeledField
              idPrefix={FACTION_EDITOR_ID_PREFIX}
              name={FACTION_FIELD_NAMES.reputation}
              type="number"
              label={t('factions.fields.reputation')}
              value={form.reputationText}
              onChange={(e) => {
                const raw = e.target.value;
                const parsed = parseLocalizedInteger(raw, undefined, { min: -100, max: 100 });
                setForm((prev) => ({
                  ...prev,
                  reputationText: raw,
                  reputation: parsed.ok ? parsed.value : prev.reputation,
                }));
                if (!parsed.ok && raw.trim() !== '') {
                  setFieldErrors((prev) => ({ ...prev, reputation: parsed.error }));
                } else {
                  setFieldErrors((prev) => {
                    const next = { ...prev };
                    delete next.reputation;
                    return next;
                  });
                }
              }}
              min={-100}
              max={100}
              help={t('factions.fields.reputationHelp')}
              error={fieldErrors.reputation}
              disabled={saving}
            />
          </div>
          <LabeledField
            idPrefix={FACTION_EDITOR_ID_PREFIX}
            name={FACTION_FIELD_NAMES.body}
            as="textarea"
            label={t('factions.fields.description')}
            value={form.body}
            onChange={(e) => setForm({ ...form, body: e.target.value })}
            error={fieldErrors.body}
            disabled={saving}
            minHeight={140}
          />
          <LabeledField
            idPrefix={FACTION_EDITOR_ID_PREFIX}
            name={FACTION_FIELD_NAMES.goals}
            as="textarea"
            label={
              <span className="inline-flex items-center gap-1">
                <GameIcon slug="target-arrows" size={UI_ICON_SIZE.xs} /> {t('factions.fields.goals')}
              </span>
            }
            value={form.goals}
            onChange={(e) => setForm({ ...form, goals: e.target.value })}
            error={fieldErrors.goals}
            disabled={saving}
            minHeight={90}
          />
          <DmPrivacyGroup
            idPrefix={FACTION_EDITOR_ID_PREFIX}
            entityLabel="faction"
            dmSecret={form.dmSecret}
            onDmSecretChange={(e) => setForm({ ...form, dmSecret: e.target.value })}
            hidden={form.hidden}
            onHiddenChange={(e) => setForm({ ...form, hidden: e.target.checked })}
            dmSecretError={fieldErrors.dmSecret}
            hiddenError={fieldErrors.hidden}
            disabled={saving}
            describedBy={saveError ? `${FACTION_EDITOR_ID_PREFIX}-form-error` : undefined}
          />
          <div className="flex items-center justify-between gap-2">
            <Btn density="xs" danger className="text-xs" busy={deleting} onClick={() => setConfirmingDelete(true)}>
              {deleting ? t('common.deleting') : t('factions.delete')}
            </Btn>
            <div className="flex gap-2">
              {conflict && (
                <Btn density="xs" ghost className="text-xs" disabled={saving} onClick={reloadLatest}>
                  {t('common.reloadLatest')}
                </Btn>
              )}
              <Btn density="xs" ghost className="text-xs" onClick={() => setEditing(false)}>
                {t('common.cancel')}
              </Btn>
              <Btn density="xs" className="text-xs" disabled={saving || !form.name.trim()} onClick={save}>
                {saving ? t('common.saving') : t('common.save')}
              </Btn>
            </div>
          </div>
        </Card>
      )}
      {confirmingDelete && (
        <ConfirmDialog
          title={t('factions.deleteTitle', { name: faction.name })}
          body={t('factions.deleteBody')}
          confirmLabel={t('factions.delete')}
          busy={deleting}
          onConfirm={remove}
          onCancel={() => setConfirmingDelete(false)}
        />
      )}
      {pendingUndo && (
        <UndoSnackbar
          message={t('factions.deleted')}
          onUndo={undoDelete}
          onExpire={() => navigate(`/c/${cid}/factions`)}
        />
      )}
    </div>
  );
}
