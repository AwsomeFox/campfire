/**
 * Proposals — /c/:campaignId/proposals. Mirrors design/claude-design/Campfire.dc.html
 * "Proposals" (~1127-1153): target + proposer tag, why-text, a field/old->new diff table,
 * Approve/Reject (or a decided-status tag once resolved).
 * DM-only guardrail queue for AI/collab writes: nothing touches canon until approved.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { AI_EXTERNAL_PROVIDER_PRIVACY, type Proposal } from '@campfire/schema';
import { api, API, ApiError, translateApiError } from '../../lib/api';
import { useCampaignAccess } from '../../app/CampaignAccessContext';
import { Card, Chip, Btn, TextInput, EmptyState, Skeleton, ErrorNote } from '../../components/ui';
import { GameIcon } from '../../components/GameIcon';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { useAnnounce } from '../../components/Announcer';
import { TermHelp } from '../../components/TermHelp';
import { ENTITY_ICON, UI_ICON_SIZE } from '../../lib/uiIcons';
import { proposalTargetHref } from '../../lib/entityLinks';
import {
  deriveProposalSelectionScope,
  isAiProposal,
  retainPendingSelection,
  summarizeProposalBatch,
} from './proposalSelection';
import { ProposalPayloadEditor, type ProposalPayloadEditorHandle } from './ProposalPayloadEditor';
import { timeAgo, useTimeTick } from '../../lib/format';
import { setPendingProposalsBadge } from '../../lib/proposalsBadgeBus';
import { PageHeader } from '../../components/PageHeader';
import { ReviewHeader } from '../../app/ReviewHeader';
import { forgetInReview, useKeptInReview } from '../../app/reviewNotes';

type EntityType = Proposal['entityType'];

const entityIcon: Partial<Record<EntityType, string>> = {
  quest: ENTITY_ICON.quest,
  npc: ENTITY_ICON.npc,
  faction: ENTITY_ICON.faction,
  location: ENTITY_ICON.location,
  character: ENTITY_ICON.character,
  session: ENTITY_ICON.session,
  encounter: ENTITY_ICON.encounter,
  campaign: ENTITY_ICON.campaign,
};

/** `entityIcon` slug lookup with a fallback for entity types outside the shared enum
 *  (e.g. a co-DM 'map' draft, #313/#306) — see the `targetHref` comment above. */
function iconFor(entityType: Proposal['entityType']): string {
  if (entityType === 'story_arc') return 'open-book';
  if (entityType === 'story_beat') return 'bookmarklet';
  return entityIcon[entityType] ?? ENTITY_ICON.location;
}

/** Entity glyph + title, shared by the pending/history rows. */
function EntityTitle({ slug, children }: { slug: string; children: ReactNode }) {
  return (
    <>
      <GameIcon slug={slug} size={UI_ICON_SIZE.sm} className="inline align-text-bottom mr-1.5 text-[var(--color-accent)]" /> {children}
    </>
  );
}

export default function ProposalsPage() {
  const { t } = useTranslation();
  useTimeTick();
  const { campaignId } = useParams<{ campaignId: string }>();
  const cid = Number(campaignId);
  const { role, isDm, canDmWrite } = useCampaignAccess();
  const announce = useAnnounce();

  const [pending, setPending] = useState<Proposal[] | null>(null);
  const [history, setHistory] = useState<Proposal[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [expandedId, setExpandedId] = useKeptInReview<number | null>('proposals.open', null);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchConfirmation, setBatchConfirmation] = useState<{
    action: 'approve' | 'reject';
    proposals: Proposal[];
  } | null>(null);
  // "AI drafts" filter (issue #341): narrow the pending queue down to co-DM-drafted
  // proposals so a DM can triage what the AI wrote separately from human/collab edits.
  const [aiOnly, setAiOnly] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    setForbidden(false);
    try {
      const [pendingList, approved, rejected] = await Promise.all([
        api.get<Proposal[]>(`${API}/campaigns/${cid}/proposals?status=pending`),
        api.get<Proposal[]>(`${API}/campaigns/${cid}/proposals?status=approved`),
        api.get<Proposal[]>(`${API}/campaigns/${cid}/proposals?status=rejected`),
      ]);
      setPending(pendingList);
      setPendingProposalsBadge(pendingList.length, cid);
      // A proposal may be resolved by another DM or agent while this page is open.
      // Never retain an invisible, no-longer-pending id after the refresh.
      setSelected((current) => retainPendingSelection(pendingList, current));
      const merged = [...approved, ...rejected].sort(
        (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
      );
      setHistory(merged.slice(0, 10));
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        setForbidden(true);
      } else {
        setError(err instanceof ApiError ? err.message : t('proposals.loadFailed'));
        // An empty list from before says nothing about now.
        setPending((current) => (current?.length ? current : null));
      }
    } finally {
      setLoading(false);
    }
  }, [cid, t]);

  useEffect(() => {
    if (Number.isFinite(cid) && isDm) void load();
  }, [cid, isDm, load]);

  async function resolve(
    proposal: Proposal,
    action: 'approve' | 'reject',
    note: string,
    amendedPayload?: Record<string, unknown>,
  ) {
    try {
      const body: Record<string, unknown> = {};
      if (note) body.note = note;
      // Edit-before-approve: send the DM's amended payload so it's applied instead of
      // the originally proposed one. Only meaningful on approve.
      if (action === 'approve' && amendedPayload) body.payload = amendedPayload;
      // Otherwise approve only the version shown here: the proposer can still revise it.
      else if (action === 'approve') body.expectedUpdatedAt = proposal.updatedAt;
      await api.post(`${API}/proposals/${proposal.id}/${action}`, body);
      setExpandedId(null);
      forgetInReview(`proposal.${proposal.id}`);
      setSelected((cur) => {
        const next = new Set(cur);
        next.delete(proposal.id);
        return next;
      });
      await load();
    } catch (err) {
      await load();
      setError(translateApiError(err, t, { fallbackKey: `proposals.${action}Failed` }));
    }
  }

  async function resolveSelected(action: 'approve' | 'reject', proposals: Proposal[]) {
    // `proposals` is the frozen visible selection shown in the confirmation. Its
    // order and ids are used unchanged for the request.
    const ids = proposals.map((proposal) => proposal.id);
    if (ids.length === 0) return;
    setBatchBusy(true);
    setError(null);
    try {
      const { results } = await api.post<{ results: { id: number; ok: boolean; error?: string }[] }>(
        `${API}/proposals/batch/${action}`,
        action === 'approve'
          ? { ids, expectedUpdatedAt: Object.fromEntries(proposals.map((p) => [p.id, p.updatedAt])) }
          : { ids },
      );
      const succeededIds = new Set(results.filter((result) => result.ok).map((result) => result.id));
      // Treat a missing result as a failure too. The server currently returns one
      // result per id, but preserving an unacknowledged id is the safer fallback.
      const failedIds = ids.filter((id) => !succeededIds.has(id));
      const firstFailure = results.find((result) => !result.ok);
      setSelected(new Set(failedIds));
      await load();
      if (failedIds.length > 0) {
        setError(t(action === 'approve' ? 'proposals.someNotApproved' : 'proposals.someNotRejected', {
          failed: failedIds.length,
          total: ids.length,
          reason: firstFailure?.error ?? t('proposals.unknownError'),
        }));
      }
      setBatchConfirmation(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t(`proposals.${action}SelectedFailed`));
      setBatchConfirmation(null);
    } finally {
      setBatchBusy(false);
    }
  }

  function toggleSelected(id: number) {
    setSelected((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function setAiFilter(nextAiOnly: boolean) {
    const nextScope = deriveProposalSelectionScope(pending ?? [], selected, nextAiOnly);
    setSelected(new Set(nextScope.selectedIds));
    setAiOnly(nextAiOnly);
    if (nextScope.hiddenSelectedIds.length > 0) {
      announce(
        `${t('proposals.filterCleared', { count: nextScope.hiddenSelectedIds.length })} ` +
          t('proposals.filterRemaining', { count: nextScope.selectedCount }),
      );
    }
  }

  if (!Number.isFinite(cid)) {
    return (
      <div className="max-w-3xl cf-page">
        <ErrorNote message={t('common.noCampaign')} />
      </div>
    );
  }

  // Non-DM members get a self-view of the proposals THEY submitted (issue #124):
  // status, the DM's resolution note, and a withdraw action while still pending.
  if (role !== null && !isDm) {
    return <MyProposalsView campaignId={cid} />;
  }

  if (forbidden) {
    return (
      <div className="max-w-3xl cf-page">
        <Card>
          <EmptyState icon="padlock" title={t('proposals.noAccess')} />
        </Card>
      </div>
    );
  }

  const header = (
    <ReviewHeader>
      {t('proposals.intro')}{' '}
      <TermHelp termId="proposals" />
    </ReviewHeader>
  );

  if (loading && pending === null) {
    return (
      <div className="max-w-3xl cf-page space-y-3" style={{ maxWidth: 760 }}>
        {header}
        <Card>
          <Skeleton lines={4} />
        </Card>
      </div>
    );
  }

  const aiPendingCount = (pending ?? []).filter(isAiProposal).length;
  const selectionScope = deriveProposalSelectionScope(pending ?? [], selected, aiOnly);
  const visiblePending = selectionScope.visible;

  return (
    <div className="max-w-3xl cf-page space-y-3 pb-20 md:pb-10" style={{ maxWidth: 760 }}>
      {header}
      <p className="text-muted text-xs m-0">
        {t('proposals.scribeName')} <TermHelp termId="scribe" /> {t('proposals.scribeSetup')}{' '}
        <Link to="/tokens" className="text-purple-400 hover:underline">{t('proposals.apiTokens')}</Link>.
      </p>

      {error && <ErrorNote message={error} onRetry={load} />}

      {pending === null ? null : pending.length === 0 ? (
        <EmptyState icon="crystal-ball" title={t('proposals.emptyTitle')} hint={t('proposals.emptyHint')} />
      ) : (
        <div className="space-y-3">
          {(aiPendingCount > 0 || aiOnly) && (
            <label
              className="inline-flex items-center gap-1.5 text-[11px] px-1 cursor-pointer"
              style={{ color: aiOnly ? 'var(--color-accent-300)' : 'var(--color-neutral-500)' }}
            >
              <input
                type="checkbox"
                checked={aiOnly}
                onChange={(event) => setAiFilter(event.target.checked)}
                disabled={batchBusy}
              />
              <GameIcon slug="robot-golem" size={UI_ICON_SIZE.xs} className="inline align-text-bottom mr-1" /> {t('proposals.aiOnly', { count: aiPendingCount })}
            </label>
          )}
          {canDmWrite && (
          <BatchBar
            total={selectionScope.total}
            selectedCount={selectionScope.selectedCount}
            allSelected={selectionScope.allSelected}
            indeterminate={selectionScope.indeterminate}
            busy={batchBusy}
            onToggleAll={(all) =>
              setSelected(all ? new Set(visiblePending.map((p) => p.id)) : new Set())
            }
            onApprove={() => setBatchConfirmation({ action: 'approve', proposals: selectionScope.selected })}
            onReject={() => setBatchConfirmation({ action: 'reject', proposals: selectionScope.selected })}
          />
          )}
          {visiblePending.length === 0 ? (
            <EmptyState icon="robot-golem" title={t('proposals.emptyAiTitle')} hint={t('proposals.emptyAiHint')} />
          ) : (
            visiblePending.map((p) => (
              <ProposalCard
                key={p.id}
                proposal={p}
                campaignId={cid}
                canResolve={canDmWrite}
                expanded={expandedId === p.id}
                selected={selected.has(p.id)}
                onSelectChange={() => toggleSelected(p.id)}
                onToggle={() => setExpandedId(expandedId === p.id ? null : p.id)}
                onApprove={(note, payload) => resolve(p, 'approve', note, payload)}
                onReject={(note) => resolve(p, 'reject', note)}
              />
            ))
          )}
        </div>
      )}

      {batchConfirmation && (
        <BatchConfirmationDialog
          action={batchConfirmation.action}
          proposals={batchConfirmation.proposals}
          busy={batchBusy}
          onConfirm={() => void resolveSelected(batchConfirmation.action, batchConfirmation.proposals)}
          onCancel={() => setBatchConfirmation(null)}
        />
      )}

      {history.length > 0 && (
        <section className="space-y-2">
          <p className="text-[10px] font-bold text-secondary uppercase tracking-wide">{t('proposals.history')}</p>
          {history.map((p) => (
            <HistoryRow key={p.id} proposal={p} />
          ))}
        </section>
      )}

      <p className="text-[11px] text-secondary">
        {t('proposals.footer')}
      </p>
    </div>
  );
}

function actionLabel(t: TFunction, action: Proposal['action']): string {
  return t(`proposals.action.${action}`);
}

function entityTypeLabel(t: TFunction, entityType: string): string {
  return t(`proposals.type.${entityType}`, { defaultValue: entityType.replaceAll('_', ' ') });
}

function proposalTitle(t: TFunction, p: Proposal): string {
  const words = { action: actionLabel(t, p.action), type: entityTypeLabel(t, p.entityType) };
  const source = p.action === 'delete' ? (p.snapshot ?? {}) : p.payload;
  const name = typeof source.name === 'string' ? source.name : typeof source.title === 'string' ? source.title : null;
  if (name) return t('proposals.titleNamed', { ...words, name });
  return p.entityId ? t('proposals.titleNumbered', { ...words, id: p.entityId }) : t('proposals.titlePlain', words);
}

/** Bulk approve/reject bar for the pending queue (#98) — select many, resolve in one call. */
function BatchBar({
  total,
  selectedCount,
  allSelected,
  indeterminate,
  busy,
  onToggleAll,
  onApprove,
  onReject,
}: {
  total: number;
  selectedCount: number;
  allSelected: boolean;
  indeterminate: boolean;
  busy: boolean;
  onToggleAll: (all: boolean) => void;
  onApprove: () => void;
  onReject: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center gap-2.5 flex-wrap px-1">
      <label className="flex items-center gap-2 text-[12px] text-slate-400 cursor-pointer select-none">
        <input
          type="checkbox"
          checked={allSelected}
          disabled={busy || total === 0}
          ref={(el) => {
            if (el) el.indeterminate = indeterminate;
          }}
          onChange={(e) => onToggleAll(e.target.checked)}
        />
        {selectedCount > 0 ? t('proposals.selectedOf', { selected: selectedCount, total }) : t('proposals.selectAll', { total })}
      </label>
      {selectedCount > 0 && (
        <div className="flex items-center gap-2 ml-auto">
          <Btn density="xs" ghost className="text-xs" onClick={onReject} disabled={busy}>
            {t('proposals.rejectCount', { total: selectedCount })}
          </Btn>
          <Btn density="xs" className="text-xs" onClick={onApprove} disabled={busy}>
            {t('proposals.approveCount', { total: selectedCount })}
          </Btn>
        </div>
      )}
    </div>
  );
}

function BatchConfirmationDialog({
  action,
  proposals,
  busy,
  onConfirm,
  onCancel,
}: {
  action: 'approve' | 'reject';
  proposals: Proposal[];
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const summary = summarizeProposalBatch(proposals);

  return (
    <ConfirmDialog
      title={t(`proposals.batch.${action}Title`, { count: summary.total })}
      confirmLabel={t(`proposals.batch.${action}Confirm`, { count: summary.total })}
      pendingLabel={t('common.saving')}
      danger={action === 'reject' || summary.destructiveCount > 0}
      busy={busy}
      onConfirm={onConfirm}
      onCancel={onCancel}
      body={(
        <div className="space-y-2">
          <p>{t(`proposals.batch.${action}Scope`, { count: summary.total })}</p>
          <ul className="list-disc pl-5 space-y-1" aria-label={t('proposals.batch.types')}>
            {summary.actions.map((item) => (
              <li key={item.action}>
                <strong>{actionLabel(t, item.action)}</strong>: {t('proposals.batch.count', { count: item.count })} (
                {item.entityCounts
                  .map(({ entityType, count }) => t('proposals.batch.typeCount', { count, type: entityTypeLabel(t, entityType) }))
                  .join(t('proposals.batch.typeSeparator'))}
                )
              </li>
            ))}
          </ul>
          {summary.destructiveCount > 0 && (
            <p className="text-rose-400">
              {t(`proposals.batch.${action}Delete`, { count: summary.destructiveCount })}
            </p>
          )}
        </div>
      )}
    />
  );
}

function ProposalCard({
  proposal,
  campaignId,
  canResolve,
  expanded,
  selected,
  onSelectChange,
  onToggle,
  onApprove,
  onReject,
}: {
  proposal: Proposal;
  campaignId: number;
  canResolve: boolean;
  expanded: boolean;
  selected: boolean;
  onSelectChange: () => void;
  onToggle: () => void;
  onApprove: (note: string, payload?: Record<string, unknown>) => void;
  onReject: (note: string) => void;
}) {
  const { t } = useTranslation();
  const [note, setNote] = useKeptInReview(`proposal.${proposal.id}`, '');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const editorRef = useRef<ProposalPayloadEditorHandle | null>(null);
  const href = proposalTargetHref(campaignId, proposal);
  const isDelete = proposal.action === 'delete';
  // Edit-before-approve is meaningful only for create/update (delete carries no payload).
  const canEdit = !isDelete;
  const isAi = isAiProposal(proposal);
  // Encounter/map drafts carry a pinned `seed` (#304/#306) so approving them re-runs the
  // deterministic generator rather than a plain field write — worth flagging (issue #341).
  // 'map' isn't (yet) a member of the shared EntityType enum — see the `targetHref`
  // comment above — hence the string cast rather than a plain literal comparison.
  const isGenerated = proposal.entityType === 'encounter' || (proposal.entityType as string) === 'map';
  const noteId = `proposal-${proposal.id}-note`;
  const noteHelpId = `${noteId}-help`;

  async function act(fn: (note: string, payload?: Record<string, unknown>) => void, withPayload: boolean) {
    let payload: Record<string, unknown> | undefined;
    if (withPayload && editing) {
      // The editor validates against the entity's real Create/Update schema (when known)
      // and, on failure, focuses the first invalid control itself — nothing to do here
      // but bail out, leaving the draft exactly as the DM left it (issue #769).
      const normalized = editorRef.current?.submit();
      if (!normalized) return;
      payload = normalized;
    }
    setBusy(true);
    try {
      fn(note.trim(), payload);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="space-y-2.5">
      <div className="flex items-start gap-2.5">
        <input
          type="checkbox"
          className="mt-1.5"
          checked={selected}
          onChange={onSelectChange}
          aria-label={t('proposals.selectOne', { id: proposal.id })}
        />
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <p className="card-title text-[15px] m-0">
              <EntityTitle slug={iconFor(proposal.entityType)}>{proposalTitle(t, proposal)}</EntityTitle>
            </p>
            {isDelete && <Chip variant="proposal">{t('proposals.deleteChip')}</Chip>}
            {isAi && <Chip variant="ai"><span className="inline-flex items-center gap-1"><GameIcon slug="robot-golem" size={UI_ICON_SIZE.xs} /> {t('proposals.draftedByAi')}</span></Chip>}
            <Chip variant="proposal">{proposal.proposer}</Chip>
          </div>
          <p className="text-muted text-xs m-0 mt-0.5">
            {t('proposals.titlePlain', { action: actionLabel(t, proposal.action), type: entityTypeLabel(t, proposal.entityType) })}
            {href ? (
              <>
                {' '}
                · <Link to={href} className="text-purple-400 hover:underline">{t('proposals.viewTarget')}</Link>
              </>
            ) : null}
            {' '}· {timeAgo(proposal.createdAt)}
          </p>
          {isAi && (
            <p className="text-[11px] m-0 mt-1" style={{ color: 'var(--color-accent-2-300)' }}>
              {t('proposals.reviewClosely')}{' '}
              {isGenerated
                ? t('proposals.approveGenerates')
                : t(proposal.action === 'update' ? 'proposals.approveUpdates' : 'proposals.approveCreates', {
                    type: entityTypeLabel(t, proposal.entityType),
                  })}
            </p>
          )}
          {proposal.generationProvenance && <GenerationProvenanceView proposal={proposal} />}
        </div>
      </div>

      {isDelete ? (
        <DeleteView snapshot={proposal.snapshot} />
      ) : editing ? (
        <ProposalPayloadEditor
          ref={editorRef}
          idPrefix={`proposal-${proposal.id}`}
          entityType={proposal.entityType}
          action={proposal.action === 'create' ? 'create' : 'update'}
          originalPayload={proposal.payload}
        />
      ) : (
        <DiffView payload={proposal.payload} snapshot={proposal.snapshot} />
      )}

      {canResolve && expanded && (
        <div className="space-y-1">
          <label htmlFor={noteId} className="text-[11px] font-semibold text-secondary">
            {t('proposals.noteLabel')}
          </label>
          <TextInput
            id={noteId}
            density="compact"
            className="text-sm"
            aria-describedby={noteHelpId}
            placeholder={t('proposals.notePlaceholder')}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
          <p id={noteHelpId} className="text-[10px] text-secondary m-0">
            {t('proposals.noteHelp')}
          </p>
        </div>
      )}

      <div className="flex items-center gap-2 justify-end flex-wrap">
        {canResolve && (
        <button type="button" className="text-[11px] text-secondary hover:text-white mr-auto" onClick={onToggle}>
          {expanded ? t('proposals.hideNote') : t('proposals.addNote')}
        </button>
        )}
        {canResolve && (
        <>
        {canEdit && (
          <button
            type="button"
            className="text-[11px] text-secondary hover:text-white"
            onClick={() => setEditing((cur) => !cur)}
          >
            {editing ? t('proposals.cancelEdit') : t('proposals.editPayload')}
          </button>
        )}
        <Btn density="xs" ghost className="text-xs" onClick={() => act(onReject, false)} disabled={busy}>
          {t('proposals.reject')}
        </Btn>
        <Btn density="xs" className="text-xs" onClick={() => act(onApprove, true)} disabled={busy}>
          {editing ? t('proposals.approveEdited') : t('proposals.approve')}
        </Btn>
        </>
        )}
      </div>
    </Card>
  );
}

function GenerationProvenanceView({ proposal }: { proposal: Proposal }) {
  const { t } = useTranslation();
  const p = proposal.generationProvenance;
  if (!p) return null;
  const consent = p.consent;
  // The server records the notice in English. Show the reader's language while it still says the same.
  const retention = p.retentionNotice === AI_EXTERNAL_PROVIDER_PRIVACY.retentionNote
    ? t('settings.aiPrivacy.retentionNote')
    : p.retentionNotice;
  return (
    <div className="cf-inset p-2 mt-2 text-[11px] text-secondary space-y-1">
      <p className="m-0 text-slate-200 font-semibold">{t('proposals.provenance.title')}</p>
      <p className="m-0">
        {t('proposals.provenance.provider', { provider: p.providerType ? `${p.provider} (${p.providerType})` : p.provider })}
        {' · '}
        {t('proposals.provenance.model', { model: p.model || t('proposals.provenance.defaultModel') })}
        {' · '}
        {t('proposals.provenance.endpoint', {
          endpoint: p.endpoint.baseUrl ? `${p.endpoint.scope} (${p.endpoint.baseUrl})` : p.endpoint.scope,
        })}
      </p>
      <p className="m-0">
        {t('proposals.provenance.prompt', { version: p.promptVersion, hash: p.promptHash.slice(0, 12) })}
        {' · '}
        {t('proposals.provenance.sourceHash', {
          hash: p.sourceHash ? `${p.sourceHash.slice(0, 12)}…` : t('proposals.provenance.none'),
        })}
      </p>
      {consent && (
        <p className="m-0">
          {t('proposals.provenance.consent', {
            policy: consent.campaignPolicy,
            included: consent.includedInboxCount,
            excluded: consent.excludedInboxByConsent,
          })}
          {consent.excludedInboxPrivate ? ` ${t('proposals.provenance.consentPrivate', { count: consent.excludedInboxPrivate })}` : ''}
        </p>
      )}
      <p className="m-0">{t('proposals.provenance.retention', { notice: retention })}</p>
    </div>
  );
}

/** Delete proposals carry no payload — show the snapshot of what would be removed. */
function DeleteView({ snapshot }: { snapshot: Record<string, unknown> | null }) {
  const { t } = useTranslation();
  if (snapshot === null) {
    return <p className="text-xs text-secondary">{t('proposals.willDeleteEntity')}</p>;
  }
  const entries = Object.entries(snapshot).filter(([, v]) => v !== null && v !== '' && !(Array.isArray(v) && v.length === 0));
  return (
    <div className="border border-[var(--color-divider)] rounded-[var(--radius-md)] overflow-hidden">
      <div className="px-3 py-1.5 text-[11px] text-red-400 border-b border-[var(--color-divider)]">{t('proposals.willDelete')}</div>
      {entries.slice(0, 8).map(([key, value], i) => (
        <div
          key={key}
          className="flex gap-2.5 px-3 py-2 text-[12.5px] items-baseline"
          style={i > 0 ? { borderTop: '1px solid var(--color-divider)' } : undefined}
        >
          <span className="text-muted w-[86px] shrink-0 text-[11px]">{key}</span>
          <span className="line-through text-secondary whitespace-pre-wrap break-all">{formatValue(value)}</span>
        </div>
      ))}
    </div>
  );
}

function DiffView({ payload, snapshot }: { payload: Record<string, unknown>; snapshot: Record<string, unknown> | null }) {
  const { t } = useTranslation();
  const entries = Object.entries(payload);
  if (entries.length === 0) {
    return <p className="text-xs text-secondary">{t('proposals.noFields')}</p>;
  }
  // `snapshot` is the entity's state captured at propose time (update proposals only —
  // null for creates and for proposals recorded before the server grew snapshots), so
  // changed fields render as "field: old -> new" with the old value struck through, as
  // the design depicts. Without a snapshot we fall back to field -> proposed value.
  return (
    <div className="border border-[var(--color-divider)] rounded-[var(--radius-md)] overflow-hidden">
      {entries.map(([key, value], i) => {
        const hasBefore = snapshot !== null && key in snapshot;
        const unchanged = hasBefore && sameValue(snapshot[key], value);
        return (
          <div
            key={key}
            className="flex gap-2.5 px-3 py-2 text-[12.5px] items-baseline"
            style={i > 0 ? { borderTop: '1px solid var(--color-divider)' } : undefined}
          >
            <span className="text-muted w-[86px] shrink-0 text-[11px]">{key}</span>
            {hasBefore && !unchanged && (
              <span className="line-through text-secondary whitespace-pre-wrap break-all shrink-0 max-w-[45%]">
                {formatValue(snapshot[key])}
              </span>
            )}
            <span style={{ color: 'var(--color-accent-300)' }} className="whitespace-pre-wrap break-all">
              {unchanged ? formatValue(value) : `→ ${formatValue(value)}`}
            </span>
            {unchanged && <span className="text-[10px] text-secondary shrink-0">{t('proposals.unchanged')}</span>}
          </div>
        );
      })}
    </div>
  );
}

/** Structural equality for diff purposes — payload/snapshot values are plain JSON. */
function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function formatValue(value: unknown): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

/**
 * Proposer self-view (issue #124) — /c/:id/proposals for a non-DM member. Lists
 * only the proposals THEY submitted (the server scopes it), so a player who
 * suggests a change can see whether it's still pending, was approved/rejected
 * (with the DM's note), or was withdrawn — and can withdraw a still-pending one.
 */
function MyProposalsView({ campaignId }: { campaignId: number }) {
  const { t } = useTranslation();
  const [proposals, setProposals] = useState<Proposal[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const rows = await api.get<Proposal[]>(`${API}/campaigns/${campaignId}/proposals`);
      setProposals(rows);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('proposals.mine.loadFailed'));
    }
  }, [campaignId, t]);

  useEffect(() => {
    if (Number.isFinite(campaignId)) void load();
  }, [campaignId, load]);

  async function withdraw(id: number) {
    setBusyId(id);
    setError(null);
    try {
      await api.post(`${API}/proposals/${id}/withdraw`, {});
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('proposals.mine.withdrawFailed'));
    } finally {
      setBusyId(null);
    }
  }

  const pending = (proposals ?? []).filter((p) => p.status === 'pending');
  const resolved = (proposals ?? []).filter((p) => p.status !== 'pending');

  return (
    <div className="max-w-3xl cf-page space-y-3 pb-20 md:pb-10" style={{ maxWidth: 760 }}>
      <PageHeader
        title={t('proposals.mine.title')}
        subtitle={t('proposals.mine.subtitle')}
      >
        <TermHelp termId="proposals" />
      </PageHeader>

      {error && <ErrorNote message={error} onRetry={load} />}

      {proposals === null ? !error && (
        <Card>
          <Skeleton lines={4} />
        </Card>
      ) : proposals.length === 0 ? (
        <EmptyState
          icon="crystal-ball"
          title={t('proposals.mine.emptyTitle')}
          hint={t('proposals.mine.emptyHint')}
        />
      ) : (
        <>
          {pending.length > 0 && (
            <section className="space-y-3">
              <p className="text-[10px] font-bold text-secondary uppercase tracking-wide">{t('proposals.mine.pending')}</p>
              {pending.map((p) => (
                <MyProposalCard
                  key={p.id}
                  proposal={p}
                  campaignId={campaignId}
                  busy={busyId === p.id}
                  onWithdraw={() => withdraw(p.id)}
                  onRevised={load}
                />
              ))}
            </section>
          )}
          {resolved.length > 0 && (
            <section className="space-y-2">
              <p className="text-[10px] font-bold text-secondary uppercase tracking-wide">{t('proposals.mine.resolved')}</p>
              {resolved.map((p) => (
                <HistoryRow key={p.id} proposal={p} />
              ))}
            </section>
          )}
        </>
      )}
    </div>
  );
}

/** A single pending proposal in the proposer's self-view, with a withdraw action (#124). */
function MyProposalCard({
  proposal,
  campaignId,
  busy,
  onWithdraw,
  onRevised,
}: {
  proposal: Proposal;
  campaignId: number;
  busy: boolean;
  onWithdraw: () => void;
  onRevised: () => void;
}) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const editorRef = useRef<ProposalPayloadEditorHandle | null>(null);
  const href = proposalTargetHref(campaignId, proposal);
  const isDelete = proposal.action === 'delete';

  async function saveRevision() {
    // Same schema-validated, focus-on-error path as the DM's edit-before-approve
    // (issue #769) — bail out silently on a failed local validation; the editor has
    // already focused the offending control.
    //
    // Clear the network error BEFORE that bail-out (review). It used to be cleared only
    // after validation passed, so a message from an earlier failed PATCH stayed on screen
    // when the next attempt was stopped locally — the proposer read a stale server reason
    // beside the real field error, with no way to tell which applied. Cancelling the edit
    // already clears it for the same reason.
    setEditError(null);
    const payload = editorRef.current?.submit();
    if (!payload) return;
    setSaving(true);
    try {
      await api.patch(`${API}/proposals/${proposal.id}`, { payload });
      setEditing(false);
      onRevised();
    } catch (err) {
      setEditError(err instanceof ApiError ? err.message : t('proposals.mine.reviseFailed'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card className="space-y-2.5">
      <div className="flex items-center gap-2 flex-wrap">
        <p className="card-title text-[15px] m-0">
          <EntityTitle slug={iconFor(proposal.entityType)}>{proposalTitle(t, proposal)}</EntityTitle>
        </p>
        <Chip variant="proposal">{t('proposals.status.pending')}</Chip>
      </div>
      <p className="text-muted text-xs m-0">
        {t('proposals.titlePlain', { action: actionLabel(t, proposal.action), type: entityTypeLabel(t, proposal.entityType) })}
        {href ? (
          <>
            {' '}
            · <Link to={href} className="text-purple-400 hover:underline">{t('proposals.viewTarget')}</Link>
          </>
        ) : null}
        {' '}· {timeAgo(proposal.createdAt)}
      </p>
      {isDelete ? (
        <DeleteView snapshot={proposal.snapshot} />
      ) : editing ? (
        <ProposalPayloadEditor
          ref={editorRef}
          idPrefix={`my-proposal-${proposal.id}`}
          entityType={proposal.entityType}
          action={proposal.action === 'create' ? 'create' : 'update'}
          originalPayload={proposal.payload}
        />
      ) : (
        <DiffView payload={proposal.payload} snapshot={proposal.snapshot} />
      )}
      {editing && editError && <p role="alert" className="text-[11px] text-rose-400 m-0">{editError}</p>}
      <div className="flex items-center gap-2 justify-end">
        {!isDelete && (
          <button
            type="button"
            className="text-[11px] text-secondary hover:text-white"
            onClick={() => {
              setEditing((cur) => !cur);
              setEditError(null);
            }}
          >
            {editing ? t('proposals.cancelEdit') : t('proposals.editPayload')}
          </button>
        )}
        {editing ? (
          <Btn density="xs" className="text-xs" onClick={saveRevision} disabled={busy || saving}>
            {saving ? t('common.saving') : t('common.save')}
          </Btn>
        ) : (
          <Btn density="xs" ghost className="text-xs" onClick={onWithdraw} disabled={busy || saving}>
            {t('proposals.mine.withdraw')}
          </Btn>
        )}
      </div>
    </Card>
  );
}

function HistoryRow({ proposal }: { proposal: Proposal }) {
  const { t } = useTranslation();
  const approved = proposal.status === 'approved';
  // Rejected (a DM decision, carries a note) and withdrawn (the proposer pulled it)
  // are both neutral outcomes; only an approval is accented.
  const label =
    proposal.status === 'rejected'
      ? proposal.note
        ? t('proposals.status.rejectedNote', { note: proposal.note })
        : t('proposals.status.rejected')
      : proposal.status === 'withdrawn'
        ? t('proposals.status.withdrawn')
        : t('proposals.status.approved');
  return (
    <Card density="compact" className="flex items-center justify-between gap-2 opacity-70">
      <p className="text-sm text-slate-400 m-0">
        <EntityTitle slug={iconFor(proposal.entityType)}>{proposalTitle(t, proposal)}</EntityTitle>{' '}
        {isAiProposal(proposal) && <Chip variant="ai" className="mx-1"><span className="inline-flex items-center gap-1"><GameIcon slug="robot-golem" size={UI_ICON_SIZE.xs} /> {t('proposals.ai')}</span></Chip>}
        <span className="text-secondary">· {proposal.proposer}</span>
      </p>
      <span className={`tag ${approved ? 'tag-accent' : 'tag-neutral'}`}>{label}</span>
    </Card>
  );
}
