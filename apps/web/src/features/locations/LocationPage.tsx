/**
 * Location detail — mirrors design/claude-design/Campfire.dc.html "Location detail" (~670-698).
 * Layout: back link, name + status chip + DM discover action, then a two-column body —
 * body copy (+ pin map, DM-secret panel) on the left, Facts + Notes cards on the right.
 * DM: edit (name/kind/body), status cycle (POST /discover, incl. 'current' promotion),
 * move pin (numeric X/Y -> PATCH), dmSecret panel, delete.
 * Everyone: header, mini pin map, markdown body, here & connected, notes.
 */
import { useTranslation } from 'react-i18next';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { DetailPageWayfinding } from '../../components/DetailPageWayfinding';
import type { Attachment, Campaign, Location, Npc, Quest } from '@campfire/schema';
import { LocationStatus } from '@campfire/schema';
import { api, API, ApiError } from '../../lib/api';
import { usePanelData } from '../../lib/usePanelData';
import { useCampaignAccess } from '../../app/CampaignAccessContext';
import { Card, Chip, Btn, TextInput, Skeleton, ErrorNote, DmPanel, EmptyState, statusVariant } from '../../components/ui';
import { Field } from '../../components/Field';
import {
  LOCATION_EDIT_PREFIX,
  LOCATION_FIELD,
} from '../../components/formFieldLabels';
import { LocationStatusLabel } from '../../components/LocationStatusLabel';
import { NotFoundState } from '../../components/NotFoundState';
import { Markdown } from '../../components/Markdown';
import { PrintControl } from '../../components/PrintControl';
import { PrintOnly } from '../../components/PrintOnly';
import { NotesRail } from '../../components/NotesRail';
import { EntityDiscussion } from '../comments/EntityDiscussion';
import { ImageUpload, attachmentFileUrl } from '../../components/ImageUpload';
import { AiPortraitButton } from '../ai-portrait/AiPortraitWizard';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { UndoSnackbar } from '../../components/UndoSnackbar';
import { EntitySecrecyControls } from '../../components/EntitySecrecyControls';
import { buildLocationRevealPreview } from '../../components/entityRevealPreview';
import { RevisionHistoryPanel } from '../../components/RevisionHistoryPanel';
import { GameIcon } from '../../components/GameIcon';
import { EncounterBacklinksCard } from '../../components/EncounterBacklinksCard';
import { SessionBacklinksCard } from '../../components/SessionBacklinksCard';
import { QuestStatusBadge } from '../../components/EntitySemanticBadges';
import { StatusMenuButton } from '../../components/StatusMenuButton';
import { useAnnounce } from '../../components/Announcer';
import { entityTargetProps } from '../../lib/entityLinks';
import {
  assertMutationTarget,
  decideRouteBoundCommit,
  mutationsEnabledForRoute,
  RouteBoundLoadSequencer,
} from '../../lib/routeBoundRecord';
import { formAfterReload, versionOfForm } from '../../lib/formAfterReload';
import { UI_ICON_SIZE } from '../../lib/uiIcons';
import { PageHeader } from '../../components/PageHeader';


/** Design's primary "discover" action advances one step: unexplored -> explored -> current. */
const NEXT_STATUS: Record<Location['status'], Location['status'] | null> = {
  unexplored: 'explored',
  explored: 'current',
  current: null,
};
const NEXT_STATUS_LABEL_KEY: Record<Location['status'], string> = {
  unexplored: 'locations.markExplored',
  explored: 'locations.markCurrent',
  current: 'locations.statusWord.current',
};

const formOf = (location: Location) => ({
  name: location.name,
  kind: location.kind,
  body: location.body,
  dmSecret: location.dmSecret,
  parentId: location.parentId != null ? String(location.parentId) : '',
});

export default function LocationPage() {
  const { t } = useTranslation();
  const { campaignId, locationId } = useParams<{ campaignId: string; locationId: string }>();
  const cid = Number(campaignId);
  const id = Number(locationId);
  // Gate the auxiliary panels (and the core fetch) on finite ids so a route with a
  // missing/garbage param doesn't fire `/campaigns/NaN/...` on mount. Mirrors the
  // `Number.isFinite` guard the core `load()` already applies (issue #697 review).
  const idReady = Number.isFinite(cid) && Number.isFinite(id);
  const navigate = useNavigate();
  const { role, isDm, canDmWrite } = useCampaignAccess();
  const announce = useAnnounce();

  const [location, setLocationState] = useState<Location | null>(null);
  // Issue #2218 review — see NpcPage's identical comment: a PATCH response
  // never carries `referencedInSessions`, so carry the prior value forward
  // rather than letting the backlinks card vanish until the next reload.
  const setLocation = useCallback((next: Location | null) => {
    setLocationState((prev) => (next && prev && next.referencedInSessions === undefined
      ? { ...next, referencedInSessions: prev.referencedInSessions }
      : next));
  }, []);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notFound, setNotFound] = useState(false);
  // Issue #853: generation-token loads so a slow A response cannot paint (or leave
  // mutation controls armed) after the route has moved to B.
  const loadSequencerRef = useRef(new RouteBoundLoadSequencer());

  // Auxiliary panels (issue #697): the full location list (breadcrumb/children/
  // parent-picker), the NPC roster (the "Here" card), the quest list (connected
  // quests), and the campaign (the map background) all load independently. A
  // failure in any of these degrades only its own card/control with an inline
  // retry — it can NEVER set the page-level `error`/`notFound` reserved for the
  // core location fetch below.
  const locationsPanel = usePanelData<Location[]>(
    useCallback(() => api.get<Location[]>(`${API}/campaigns/${cid}/locations`), [cid]),
    idReady,
    t('locations.loadListFailed'),
  );
  const npcsPanel = usePanelData<Npc[]>(
    useCallback(() => api.get<Npc[]>(`${API}/campaigns/${cid}/npcs`), [cid]),
    idReady,
    t('locations.loadNpcsFailed'),
  );
  const questsPanel = usePanelData<Quest[]>(
    useCallback(() => api.get<Quest[]>(`${API}/campaigns/${cid}/quests`), [cid]),
    idReady,
    t('locations.loadQuestsFailed'),
  );
  const campaignPanel = usePanelData<Campaign>(
    useCallback(() => api.get<Campaign>(`${API}/campaigns/${cid}`), [cid]),
    idReady,
    t('locations.loadMapFailed'),
  );
  const allLocations = locationsPanel.data ?? [];
  const npcs = npcsPanel.data ?? [];
  const campaign = campaignPanel.data;

  const [editing, setEditing] = useState(false);
  /** What the open form was filled from. */
  const [opened, setOpened] = useState<Location | null>(null);
  // Propose mode (issue #240): a non-DM member editing this location submits the change
  // to the DM's proposal queue (PATCH ?proposed=true) instead of writing canon directly.
  const [proposeMode, setProposeMode] = useState(false);
  const [proposeDone, setProposeDone] = useState(false);
  const [form, setForm] = useState({ name: '', kind: '', body: '', dmSecret: '', parentId: '' });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [pendingUndo, setPendingUndo] = useState(false);
  // Optimistic-concurrency guard (#157/#233): a stale save 409s instead of clobbering a
  // co-DM's or a connected AI's interleaved edit. `conflict` shows a Reload-latest
  // affordance; `historyNonce` refetches the edit-history panel after each save.
  const [conflict, setConflict] = useState(false);
  const [historyNonce, setHistoryNonce] = useState(0);

  const [statusSaving, setStatusSaving] = useState(false);

  const [movingPin, setMovingPin] = useState(false);
  const [pinX, setPinX] = useState('50');
  const [pinY, setPinY] = useState('50');
  const [pinSaving, setPinSaving] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  // Reset editor chrome tied to the prior record whenever the route identity changes
  // (issue #853) — parent/child links reuse this component instance.
  function resetEditorChrome() {
    setEditing(false);
    setProposeMode(false);
    setProposeDone(false);
    setForm({ name: '', kind: '', body: '', dmSecret: '', parentId: '' });
    setSaving(false);
    setSaveError(null);
    setDeleting(false);
    setConfirmingDelete(false);
    setPendingUndo(false);
    setConflict(false);
    setMovingPin(false);
    setPinX('50');
    setPinY('50');
    setPinSaving(false);
    setStatusSaving(false);
  }

  // Core fetch: ONLY the location can set the page-level error/not-found state.
  // The auxiliary panels above own their own error/retry and never reach here (#697).
  const load = useCallback(async () => {
    const { generation, signal } = loadSequencerRef.current.begin(id);
    setLoading(true);
    setError(null);
    setNotFound(false);
    // Clear immediately so A's canon/dmSecret never stays painted on B's URL while
    // B loads — and so mutation controls unmount until the new record matches.
    setLocation(null);
    resetEditorChrome();
    try {
      const locData = await api.get<Location>(`${API}/locations/${id}`, { signal });
      const decision = decideRouteBoundCommit(loadSequencerRef.current, generation, id, locData);
      if (decision.kind !== 'commit') return;
      setLocation(decision.record);
    } catch (err) {
      if (!loadSequencerRef.current.isCurrent(generation, id)) return;
      setLocation(null);
      if (err instanceof ApiError && err.status === 404) {
        setNotFound(true);
      } else if ((err as { name?: string } | undefined)?.name === 'AbortError') {
        // Superseded by a newer navigation — ignore.
      } else {
        setError(err instanceof ApiError ? err.message : t('locations.loadOneFailed'));
      }
    } finally {
      if (loadSequencerRef.current.isCurrent(generation, id)) setLoading(false);
    }
  }, [id, setLocation]);

  useEffect(() => {
    if (!Number.isFinite(cid) || !Number.isFinite(id)) return;
    void load();
    const sequencer = loadSequencerRef.current;
    return () => sequencer.invalidate();
  }, [cid, id, load]);

  // Block every mutation until the painted record is the route's record (#853).
  const recordReady = mutationsEnabledForRoute(location, id, loading);

  const hereNpcs = useMemo(() => npcs.filter((n) => n.locationId === id), [npcs, id]);
  const hereNpcIds = useMemo(() => new Set(hereNpcs.map((n) => n.id)), [hereNpcs]);
  const connectedQuests = useMemo(
    () => (questsPanel.data ?? []).filter((q) => q.giverNpcId != null && hereNpcIds.has(q.giverNpcId)),
    [questsPanel.data, hereNpcIds],
  );

  // "Here & connected" empty-state guard (#697 review): the combined list is empty
  // both while the panels are still loading AND after they fail (a failed panel
  // yields null data -> empty filtered list). Without distinguishing those from a
  // genuine "nothing is connected" we'd show the cheerful empty state over a load
  // failure. Only treat it as truly empty once both panels have settled
  // successfully with no results.
  const panelsLoading = (npcsPanel.loading && !npcsPanel.data) || (questsPanel.loading && !questsPanel.data);
  const panelsFailed = (!!npcsPanel.error && !npcsPanel.data) || (!!questsPanel.error && !questsPanel.data);
  const nothingConnected = hereNpcs.length === 0 && connectedQuests.length === 0;

  const locById = useMemo(() => new Map(allLocations.map((l) => [l.id, l])), [allLocations]);

  /** Ancestor chain from outermost to the direct parent, for the breadcrumb (#99). */
  const ancestors = useMemo(() => {
    const chain: Location[] = [];
    const seen = new Set<number>([id]);
    let cursor = location?.parentId ?? null;
    while (cursor != null && !seen.has(cursor)) {
      seen.add(cursor);
      const parent = locById.get(cursor);
      if (!parent) break;
      chain.unshift(parent);
      cursor = parent.parentId ?? null;
    }
    return chain;
  }, [location, locById, id]);

  const children = useMemo(() => allLocations.filter((l) => l.parentId === id), [allLocations, id]);

  /**
   * Candidate parents for the DM's move control: any location that isn't this one and
   * isn't one of its descendants (which would create a cycle the API rejects anyway).
   */
  const parentOptions = useMemo(() => {
    const descendants = new Set<number>([id]);
    let added = true;
    while (added) {
      added = false;
      for (const l of allLocations) {
        if (l.parentId != null && descendants.has(l.parentId) && !descendants.has(l.id)) {
          descendants.add(l.id);
          added = true;
        }
      }
    }
    return allLocations.filter((l) => !descendants.has(l.id));
  }, [allLocations, id]);

  function fillForm() {
    if (!location) return;
    setOpened(location);
    setForm(formOf(location));
    setSaveError(null);
  }

  function startEdit() {
    fillForm();
    setProposeMode(false);
    setEditing(true);
  }

  // Non-DM members suggest an edit (issue #240): same form, minus the DM secret,
  // and Save routes the change through the proposal queue.
  function startPropose() {
    fillForm();
    setProposeDone(false);
    setProposeMode(true);
    setEditing(true);
  }

  function cancelEdit() {
    setEditing(false);
    setProposeMode(false);
  }

  async function savePortrait(attachment: Attachment) {
    setActionError(null);
    try {
      await api.patch(`${API}/locations/${id}`, {
        portraitUrl: attachmentFileUrl(attachment.id, { hidden: attachment.hidden, updatedAt: attachment.updatedAt }),
      });
      await load();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : t('locations.portraitFailed'));
    }
  }

  async function save() {
    if (!location || !opened || !form.name.trim()) return;
    // Issue #853: never write form values loaded for A into B's route id.
    const gate = assertMutationTarget(location.id, id);
    if (!gate.ok) return;
    setSaving(true);
    setSaveError(null);
    setConflict(false);
    try {
      if (proposeMode) {
        // Route through the proposal queue — omit the DM-only dmSecret field.
        await api.patch(`${API}/locations/${id}?proposed=true`, {
          name: form.name.trim(),
          kind: form.kind.trim(),
          body: form.body,
          parentId: form.parentId ? Number(form.parentId) : null,
          // As below: a suggestion from an older page would ask the DM to undo what was saved since.
          expectedUpdatedAt: versionOfForm(opened, location, formOf),
        });
        setEditing(false);
        setProposeMode(false);
        setProposeDone(true);
      } else {
        const updated = await api.patch<Location>(`${API}/locations/${id}`, {
          name: form.name.trim(),
          kind: form.kind.trim(),
          body: form.body,
          dmSecret: form.dmSecret,
          parentId: form.parentId ? Number(form.parentId) : null,
          // Echo back the version the form was filled from so a concurrent edit 409s (#157/#233) instead
          // of silently overwriting the other author's work.
          expectedUpdatedAt: versionOfForm(opened, location, formOf),
        });
        setLocation(updated);
        // Fold the saved edit into the auxiliary locations panel's cache so the
        // breadcrumb/children/parent-picker reflect it without a full reload.
        locationsPanel.setData((prev) => (prev ?? []).map((l) => (l.id === updated.id ? updated : l)));
        setEditing(false);
        setHistoryNonce((n) => n + 1);
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        // Someone saved between our load and this save — keep the draft, block the
        // clobber, and prompt a reload of the latest before saving again.
        setConflict(true);
        setSaveError(t('locations.conflict'));
      } else {
        setSaveError(err instanceof ApiError ? err.message : t('locations.saveFailed'));
      }
    } finally {
      setSaving(false);
    }
  }

  async function reloadLatest() {
    if (!location) return;
    setSaveError(null);
    setConflict(false);
    try {
      const fresh = await api.get<Location>(`${API}/locations/${id}`);
      const [before, latest] = [formOf(opened ?? location), formOf(fresh)];
      setLocation(fresh);
      setOpened(fresh);
      setForm((f) => formAfterReload(f, before, latest));
    } catch (err) {
      setSaveError(err instanceof ApiError ? err.message : t('locations.reloadFailed'));
    }
  }

  async function remove() {
    if (!assertMutationTarget(location?.id, id).ok) return;
    setDeleting(true);
    try {
      // Soft-delete (issue #116) — reversible; offer an Undo instead of navigating away.
      await api.delete(`${API}/locations/${id}`);
      setConfirmingDelete(false);
      setPendingUndo(true);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('locations.deleteFailed'));
    } finally {
      setDeleting(false);
    }
  }

  async function undoDelete() {
    await api.post(`${API}/locations/${id}/restore`);
    setPendingUndo(false);
    // Not load(): that closes an open form, with what was typed in it.
    const restored = await api.get<Location>(`${API}/locations/${id}`);
    // Another place may be open by now.
    setLocationState((page) => (page?.id === restored.id ? restored : page));
  }

  async function setStatus(status: Location['status']) {
    if (!assertMutationTarget(location?.id, id).ok) return;
    setStatusSaving(true);
    try {
      const updated = await api.post<Location>(`${API}/locations/${id}/discover`, { status });
      setLocation(updated);
      announce(t('locations.statusSaved', { status: t(`locations.statusWord.${status}`) }));
    } catch {
      // Selection is preserved (location.status is unchanged). Surface the
      // failure both visually (page-level ErrorNote) and to the screen reader
      // so the user learns the save did not stick. Use the stable generic
      // message so the assertion holds regardless of the server's response.
      setError(t('locations.updateStatusFailed'));
      throw new Error('status save failed');
    } finally {
      setStatusSaving(false);
    }
  }

  function startMovePin() {
    if (!location) return;
    setPinX(location.mapX != null ? String(location.mapX) : '50');
    setPinY(location.mapY != null ? String(location.mapY) : '50');
    setMovingPin(true);
  }

  async function savePin() {
    if (!assertMutationTarget(location?.id, id).ok) return;
    const x = Number(pinX);
    const y = Number(pinY);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    const clampedX = Math.max(0, Math.min(100, x));
    const clampedY = Math.max(0, Math.min(100, y));
    // Keep the form in sync with the clamped values that will be submitted.
    setPinX(String(clampedX));
    setPinY(String(clampedY));
    setPinSaving(true);
    try {
      const updated = await api.patch<Location>(`${API}/locations/${id}`, { mapX: clampedX, mapY: clampedY });
      setLocation(updated);
      setMovingPin(false);
      announce(t('locations.pin.saved', { x: clampedX, y: clampedY }));
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : t('locations.movePinFailed');
      setError(msg);
      announce(t('locations.pin.saveFailed', { reason: msg }), { assertive: true });
    } finally {
      setPinSaving(false);
    }
  }

  if (!Number.isFinite(cid) || !Number.isFinite(id)) {
    return (
      <div className="max-w-5xl cf-page">
        <ErrorNote message={t('locations.noLocation')} />
      </div>
    );
  }

  if (loading && !location) {
    return (
      <div className="max-w-5xl cf-page">
        <Card>
          <Skeleton lines={6} />
        </Card>
      </div>
    );
  }

  if (notFound && !location) {
    return (
      <div className="max-w-5xl cf-page">
        <NotFoundState title={t('locations.notFound')} backTo={`/c/${cid}/locations`} backLabel={t('locations.backToLocations')} />
      </div>
    );
  }

  if (error && !location) {
    return (
      <div className="max-w-5xl cf-page">
        <ErrorNote message={error} onRetry={load} />
      </div>
    );
  }

  // After a route change we clear `location` immediately; until the new record
  // matches the route, never paint prior content or arm mutation controls (#853).
  if (!location || !recordReady) {
    if (loading) {
      return (
        <div className="max-w-5xl cf-page">
          <Card>
            <Skeleton lines={6} />
          </Card>
        </div>
      );
    }
    return null;
  }

  const px = location.mapX ?? 50;
  const py = location.mapY ?? 50;
  const nextStatus = NEXT_STATUS[location.status];
  const revealPreview = buildLocationRevealPreview(t, {
    name: location.name,
    kind: location.kind,
    body: location.body,
    hereNpcNames: hereNpcs.map((n) => n.name),
    connectedQuestTitles: connectedQuests.map((q) => q.title),
    childLocationNames: children.map((c) => c.name),
  });

  return (
    <div className="cf-print-root cf-print-reference max-w-5xl cf-page space-y-4 pb-20 md:pb-10" {...entityTargetProps('location', location.id)}>
      <div className="cf-print-chrome"><DetailPageWayfinding
        campaignId={cid}
        defaultPath={`/c/${cid}/locations`}
        defaultLabel={t('locations.backToLocations')}
        trail={
          !editing && ancestors.length > 0
            ? ancestors.map((a) => ({
                label: a.name,
                to: `/c/${cid}/locations/${a.id}`,
              }))
            : undefined
        }
        currentLabel={!editing ? location.name : undefined}
      /></div>
      <PrintOnly>
        <section className="cf-print-only cf-print-paper">
          <h1>{location.name}</h1>
          <p>{location.kind || t('locations.locationFallback')} · {t(`locations.statusWord.${location.status}`)}</p>
          <Markdown>{location.body || t('locations.noDescription')}</Markdown>
          <p><strong>{t('locations.factsWithin')}:</strong> {ancestors.length > 0 ? ancestors[ancestors.length - 1].name : '—'}</p>
          {isDm && location.dmSecret && <div className="cf-print-secret"><DmPanel>{location.dmSecret}</DmPanel></div>}
        </section>
      </PrintOnly>

      {/* A failed button, never a failed load: that leaves no place to show. load() would close an open form. */}
      {error && <div className="cf-print-hide"><ErrorNote message={error} onDismiss={() => setError(null)} /></div>}
      {actionError && <div className="cf-print-hide"><ErrorNote message={actionError} onRetry={() => setActionError(null)} /></div>}

      {proposeDone && !editing && (
        <Card density="compact" className="cf-print-hide flex items-center justify-between gap-3 border border-[var(--color-accent-700)] text-sm">
          <span className="text-slate-200">{t('proposals.suggest.sent')}</span>
          <Link to={`/c/${cid}/proposals`} className="text-purple-400 hover:underline shrink-0">
            {t('proposals.suggest.viewMine')}
          </Link>
        </Card>
      )}

      {!editing && (
        <>
          <PageHeader
            title={location.name}
            subtitle={location.kind}
            picture={canDmWrite ? (
              <div className="flex items-center gap-2 shrink-0">
                <div className="w-32 shrink-0">
                  <ImageUpload
                    campaignId={cid}
                    kind="portrait"
                    shape="rect"
                    previewUrl={location.portraitUrl ?? undefined}
                    label={t('locations.landmark')}
                    onUploaded={savePortrait}
                    onError={setActionError}
                  />
                </div>
                <AiPortraitButton
                  campaignId={cid}
                  target={{ type: 'location', id: location.id }}
                  initialPrompt={`Fantasy landmark landscape illustration of ${location.name}${location.kind ? `, ${location.kind}` : ''}. ${(location.body || '').split('\n')[0] || ''}`.trim()}
                  onAttached={load}
                />
              </div>
            ) : location.portraitUrl ? (
              <img
                src={location.portraitUrl}
                alt=""
                className="h-20 w-32 rounded-xl object-cover border border-[var(--color-divider)] shrink-0"
              />
            ) : (
              <div className="h-20 w-32 rounded-xl bg-[var(--color-neutral-900)] border border-[var(--color-divider)] flex items-center justify-center shrink-0">
                <GameIcon slug="position-marker" size={28} className="text-[var(--color-accent)]" />
              </div>
            )}
          >
            <Chip variant={statusVariant(location.status)}><LocationStatusLabel status={location.status} /></Chip>
            {/* One right-aligned action cluster — a second ml-auto would split the row. */}
            <div className="ms-auto flex items-center gap-2 flex-wrap">
              <PrintControl
                resetKey={location.id}
                allowSecrets={isDm && Boolean(location.dmSecret)}
              />
              {isDm && location.status === 'unexplored' && (
                <Chip variant="failed"><span className="inline-flex items-center gap-1"><GameIcon slug="sight-disabled" size={UI_ICON_SIZE.xs} /> {t('locations.hiddenFromPlayers')}</span></Chip>
              )}
              {canDmWrite && (
                <div className="cf-print-hide"><EntitySecrecyControls
                  entityKind="location"
                  entityName={location.name}
                  hidden={location.status === 'unexplored'}
                  preview={revealPreview}
                  onReveal={async () => {
                    await setStatus('explored');
                  }}
                  onUndoReveal={async () => {
                    await setStatus('unexplored');
                  }}
                /></div>
              )}
              {canDmWrite && nextStatus && location.status !== 'unexplored' && (
                <Btn density="xs" className="cf-print-hide text-xs"
                  disabled={statusSaving}
                  onClick={() => setStatus(nextStatus)}
                  title={t(NEXT_STATUS_LABEL_KEY[location.status])}
                >
                  {t(NEXT_STATUS_LABEL_KEY[location.status])}
                </Btn>
              )}
              {!isDm && role !== null && (
                <div className="cf-print-hide flex gap-2 shrink-0">
                  <Btn density="xs"
                    ghost
                    className="text-xs"
                    onClick={startPropose}
                    title={t('proposals.suggest.title')}
                  >
                    {t('proposals.suggest.button')}
                  </Btn>
                </div>
              )}
              {canDmWrite && (
                <div className="cf-print-hide flex gap-2 shrink-0">
                  <Btn density="xs" ghost className="text-xs" onClick={startEdit}>
                    {t('locations.edit')}
                  </Btn>
                  <StatusMenuButton
                    ghost
                    density="compact"
                    className="text-xs"
                    triggerLabel={t('locations.statusLabel', { status: t(`locations.statusWord.${location.status}`) })}
                    triggerDescription={t('locations.statusMenuTitle')}
                    value={location.status}
                    options={(LocationStatus.options as Location['status'][]).map((s) => ({
                      value: s,
                      label: <LocationStatusLabel status={s} />,
                    }))}
                    disabled={statusSaving}
                    triggerText={t('locations.statusMenu')}
                    onSelect={(s) => setStatus(s)}
                    announceFailure={announce}
                    failureMessage={t('locations.updateStatusFailed')}
                  />
                </div>
              )}
            </div>
          </PageHeader>

          <div className="cf-print-columns grid grid-cols-1 lg:grid-cols-[1fr_320px] gap-4 items-start">
            <div className="space-y-4 min-w-0">
              <Card className="space-y-4">
                {/* Mini pin map */}
                <div className="cf-print-hide relative cf-inset overflow-hidden h-36">
                  {campaign?.mapAttachmentId ? (
                    <img
                      src={attachmentFileUrl(campaign.mapAttachmentId)}
                      alt={t('locations.mapAlt')}
                      className="absolute inset-0 w-full h-full object-cover"
                    />
                  ) : (
                    <div className="absolute inset-0 bg-[radial-gradient(#334155_1px,transparent_1px)] [background-size:16px_16px] opacity-35" />
                  )}
                  <svg className="w-full h-full" viewBox="0 0 100 100" preserveAspectRatio="none">
                    <g transform={`translate(${px},${py})`}>
                      <circle r="4.4" fill="#f59e0b" fillOpacity=".25" vectorEffect="non-scaling-stroke" />
                      <circle r="2" fill="#f59e0b" vectorEffect="non-scaling-stroke" />
                    </g>
                  </svg>
                  <span
                    className="absolute text-[10px] font-bold text-amber-400 -translate-x-1/2"
                    style={{ left: `${px}%`, top: `calc(${py}% + 10px)` }}
                  >
                    {location.name}
                  </span>
                  {canDmWrite && !movingPin && (
                    <Btn density="xs" ghost className="absolute bottom-2 right-2 text-[10px]" onClick={startMovePin}>
                      {t('locations.pin.move')}
                    </Btn>
                  )}
                  {canDmWrite && movingPin && (
                    <Card density="compact" className="absolute bottom-2 right-2 flex flex-col gap-1.5" role="group" aria-labelledby="pin-position-heading">
                      <span id="pin-position-heading" className="text-[9px] text-slate-400 font-bold uppercase">
                        {t('locations.pin.heading', { name: location.name })}
                      </span>
                      <div className="flex items-end gap-2">
                        <div className="space-y-0.5">
                          <label htmlFor="pin-x-input" className="text-[9px] text-secondary font-bold uppercase">
                            {t('locations.pin.horizontal')}
                          </label>
                          <TextInput
                            id="pin-x-input"
                            type="number"
                            min={0}
                            max={100}
                            density="compact"
                            className="!w-16 text-xs"
                            value={pinX}
                            onChange={(e) => setPinX(e.target.value)}
                            aria-describedby="pin-position-help"
                          />
                        </div>
                        <div className="space-y-0.5">
                          <label htmlFor="pin-y-input" className="text-[9px] text-secondary font-bold uppercase">
                            {t('locations.pin.vertical')}
                          </label>
                          <TextInput
                            id="pin-y-input"
                            type="number"
                            min={0}
                            max={100}
                            density="compact"
                            className="!w-16 text-xs"
                            value={pinY}
                            onChange={(e) => setPinY(e.target.value)}
                            aria-describedby="pin-position-help"
                          />
                        </div>
                        <Btn density="compact" ghost className="text-[10px]" onClick={() => setMovingPin(false)}>
                          {t('locations.cancel')}
                        </Btn>
                        <Btn density="compact" className="text-[10px]" disabled={pinSaving} onClick={savePin}>
                          {pinSaving ? '…' : t('locations.save')}
                        </Btn>
                      </div>
                      <p id="pin-position-help" className="text-[9px] text-secondary m-0">
                        {t('locations.pin.help')}
                      </p>
                    </Card>
                  )}
                </div>

                {location.body ? <Markdown>{location.body}</Markdown> : <p className="text-sm text-secondary italic">{t('locations.noDescription')}</p>}
              </Card>

              {isDm && location.dmSecret && <div className="cf-print-secret"><DmPanel>{location.dmSecret}</DmPanel></div>}

              {/* Body revision history + restore (#157/#233) — DM-only, so a clobbered or
                  regretted edit is recoverable. Refetches after each save. */}
              {isDm && (<div className="cf-print-hide">
                <RevisionHistoryPanel
                  entityType="location"
                  entityId={id}
                  currentSnapshot={{ body: location.body }}
                  expectedUpdatedAt={location.updatedAt}
                  reloadNonce={historyNonce}
                  onRestored={() => {
                    setHistoryNonce((n) => n + 1);
                    void reloadLatest();
                  }}
                />
              </div>)}

              <Card className="space-y-3">
                <h2 className="font-bold text-white text-sm">{t('locations.hereConnected')}</h2>
                {/* NPCs + quests are auxiliary (#697): a failure degrades only this card
                    with an inline retry — the location above stays fully rendered. */}
                {npcsPanel.error && !npcsPanel.data && (
                  <ErrorNote message={npcsPanel.error} onRetry={npcsPanel.retry} />
                )}
                {questsPanel.error && !questsPanel.data && (
                  <ErrorNote message={questsPanel.error} onRetry={questsPanel.retry} />
                )}
                {/* Distinguish "still loading", "failed to load", and "genuinely empty"
                    (#697 review): previously the empty state rendered whenever the
                    combined list was empty, which is also true mid-load and post-failure.
                    Now the empty state only shows once both panels settled successfully
                    with no results. A failure shows just the inline alerts above (no
                    misleading "Nothing connected here yet"); a pending load shows a
                    skeleton. */}
                {nothingConnected && panelsFailed ? null : nothingConnected && panelsLoading ? (
                  <Skeleton lines={2} />
                ) : nothingConnected ? (
                  <EmptyState icon="shaking-hands" title={t('locations.nothingConnected')} />
                ) : (
                  <div className="grid sm:grid-cols-2 gap-3">
                    {hereNpcs.map((npc) => (
                      <a
                        key={`npc-${npc.id}`}
                        href={`/c/${cid}/npcs/${npc.id}`}
                        onClick={(e) => {
                          e.preventDefault();
                          navigate(`/c/${cid}/npcs/${npc.id}`);
                        }}
                        className="cf-inset cf-card-hover p-3"
                      >
                        <p className="flex items-center gap-1.5 text-sm font-bold text-purple-400"><GameIcon slug="hooded-figure" size={UI_ICON_SIZE.xs} /> {npc.name}</p>
                        <p className="text-xs text-slate-400">{npc.role || t('locations.npcFallback')}</p>
                      </a>
                    ))}
                    {connectedQuests.map((q) => (
                      <a
                        key={`quest-${q.id}`}
                        href={`/c/${cid}/quests/${q.id}`}
                        onClick={(e) => {
                          e.preventDefault();
                          navigate(`/c/${cid}/quests/${q.id}`);
                        }}
                        className="cf-inset cf-card-hover p-3"
                      >
                        <p className="flex items-center gap-1.5 text-sm font-bold text-amber-400"><GameIcon slug="scroll-unfurled" size={UI_ICON_SIZE.xs} /> {q.title}</p>
                        <QuestStatusBadge status={q.status} className="mt-1" />
                      </a>
                    ))}
                  </div>
                )}
              </Card>

              {children.length > 0 && (
                <Card className="space-y-3">
                  <h2 className="font-bold text-white text-sm">{t('locations.contains')}</h2>
                  <div className="grid sm:grid-cols-2 gap-3">
                    {children.map((child) => (
                      <a
                        key={child.id}
                        href={`/c/${cid}/locations/${child.id}`}
                        onClick={(e) => {
                          e.preventDefault();
                          navigate(`/c/${cid}/locations/${child.id}`);
                        }}
                        className="cf-inset cf-card-hover p-3"
                      >
                        <p className="flex items-center gap-1.5 text-sm font-bold text-amber-400"><GameIcon slug="treasure-map" size={UI_ICON_SIZE.xs} /> {child.name}</p>
                        <p className="text-xs text-slate-400">{child.kind || t('locations.locationFallback')}</p>
                      </a>
                    ))}
                  </div>
                </Card>
              )}

              <EncounterBacklinksCard campaignId={cid} encounters={location.linkedEncounters ?? []} />
              <SessionBacklinksCard campaignId={cid} sessions={location.referencedInSessions ?? []} />

              <div className="cf-print-hide"><EntityDiscussion campaignId={cid} entityType="location" entityId={id} /></div>
            </div>

            <div className="space-y-4 min-w-0">
              <Card className="space-y-2">
                <p className="card-kicker">{t('locations.facts')}</p>
                <div className="flex justify-between gap-2 text-[13px]">
                  <span className="text-muted">{t('locations.factsStatus')}</span>
                  <LocationStatusLabel status={location.status} />
                </div>
                <div className="flex justify-between gap-2 text-[13px]">
                  <span className="text-muted">{t('locations.factsKind')}</span>
                  <span>{location.kind || '—'}</span>
                </div>
                <div className="flex justify-between gap-2 text-[13px]">
                  <span className="text-muted">{t('locations.factsWithin')}</span>
                  <span>{ancestors.length > 0 ? ancestors[ancestors.length - 1].name : '—'}</span>
                </div>
              </Card>

              <div className="cf-print-hide"><NotesRail campaignId={cid} entityType="location" entityId={id} /></div>
            </div>
          </div>
        </>
      )}

      {editing && (
        <Card className="cf-print-editor space-y-3" data-testid="location-editor-fields">
          {proposeMode && (
            <p className="text-xs text-slate-400 m-0 rounded-[var(--radius-md)] bg-[var(--color-accent)]/10 border border-[var(--color-accent-700)] px-3 py-2">
              <GameIcon slug="light-bulb" size={UI_ICON_SIZE.xs} className="inline align-text-bottom me-1" />{t('proposals.suggest.hint')}
            </p>
          )}
          {saveError && <ErrorNote message={saveError} />}
          <div className="grid sm:grid-cols-2 gap-3">
            <Field
              idPrefix={LOCATION_EDIT_PREFIX}
              name={LOCATION_FIELD.name}
              label={t('locations.formName')}
              labelClassName="text-[10px] text-slate-300 font-bold uppercase tracking-wide"
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              required
            />
            <Field
              idPrefix={LOCATION_EDIT_PREFIX}
              name={LOCATION_FIELD.kind}
              label={t('locations.formKind')}
              labelClassName="text-[10px] text-slate-300 font-bold uppercase tracking-wide"
              value={form.kind}
              onChange={(e) => setForm({ ...form, kind: e.target.value })}
              optional
            />
          </div>
          <Field
            idPrefix={LOCATION_EDIT_PREFIX}
            name={LOCATION_FIELD.parentId}
            as="select"
            label={t('locations.formParent')}
            labelClassName="text-[10px] text-slate-300 font-bold uppercase tracking-wide"
            selectClassName="cf-input text-sm w-full"
            value={form.parentId}
            onChange={(e) => setForm({ ...form, parentId: e.target.value })}
            optional
          >
            <option value="">{t('locations.noParent')}</option>
            {parentOptions.map((loc) => (
              <option key={loc.id} value={loc.id}>
                {t('locations.insideOption', { name: loc.name })}
              </option>
            ))}
          </Field>
          <Field
            idPrefix={LOCATION_EDIT_PREFIX}
            name={LOCATION_FIELD.body}
            as="textarea"
            label={t('locations.formDescription')}
            labelClassName="text-[10px] text-slate-300 font-bold uppercase tracking-wide"
            value={form.body}
            onChange={(e) => setForm({ ...form, body: e.target.value })}
            help={t('locations.bodyHelp')}
            minHeight={140}
            optional
          />
          {!proposeMode && (
            <Field
              idPrefix={LOCATION_EDIT_PREFIX}
              name={LOCATION_FIELD.dmSecret}
              as="textarea"
              label={
                <span className="inline-flex items-center gap-1">
                  <GameIcon slug="padlock" size={UI_ICON_SIZE.xs} /> {t('locations.dmSecret')}
                </span>
              }
              labelClassName="text-[10px] text-amber-400 font-bold uppercase tracking-wide"
              value={form.dmSecret}
              onChange={(e) => setForm({ ...form, dmSecret: e.target.value })}
              help={t('locations.secretHelp')}
              minHeight={90}
              optional
            />
          )}
          <div className="flex items-center justify-between gap-2">
            {!proposeMode ? (
              <Btn density="xs" danger className="text-xs" busy={deleting} onClick={() => setConfirmingDelete(true)}>
                {deleting ? t('locations.deleting') : t('locations.deleteLocation')}
              </Btn>
            ) : (
              <span />
            )}
            <div className="flex gap-2">
              {conflict && (
                <Btn density="xs" ghost className="text-xs" disabled={saving} onClick={reloadLatest}>
                  {t('locations.reloadLatest')}
                </Btn>
              )}
              <Btn density="xs" ghost className="text-xs" onClick={cancelEdit}>
                {t('locations.cancel')}
              </Btn>
              <Btn density="xs" className="text-xs" disabled={saving || !form.name.trim()} onClick={save}>
                {proposeMode
                  ? (saving ? t('proposals.suggest.busy') : t('proposals.suggest.submit'))
                  : saving ? t('locations.saving') : t('locations.save')}
              </Btn>
            </div>
          </div>
        </Card>
      )}
      {confirmingDelete && (
        <ConfirmDialog
          title={t('locations.deleteConfirmTitle', { name: location.name })}
          body={t('locations.deleteConfirmBody')}
          confirmLabel={t('locations.deleteLocation')}
          busy={deleting}
          onConfirm={remove}
          onCancel={() => setConfirmingDelete(false)}
        />
      )}
      {pendingUndo && (
        <UndoSnackbar
          message={t('locations.deleted')}
          onUndo={undoDelete}
          onExpire={() => navigate(`/c/${cid}/locations`)}
        />
      )}
    </div>
  );
}
