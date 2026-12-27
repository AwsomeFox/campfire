import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
/**
 * Campaign members & roles — /c/:campaignId/members.
 * Mirrors design/claude-design/Campfire.dc.html "Players" (~1508-1559): an invite-link
 * card, live invite links, and a members table (role select + character link + remove).
 *
 * The invite card is backed by the campaign-invites API (issue #7): a DM generates a
 * /join/<code> link at a chosen role (player/viewer — never dm), copies it, and can
 * revoke it any time. Whoever opens the link creates their own account (or joins with
 * an existing one) and lands in this campaign — no server admin involved per player.
 *
 * Audit log kept (existing functionality, not in this design block).
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useAnnounce } from '../../components/Announcer';
import { Link, useNavigate, useParams } from 'react-router-dom';
import type {
  Character,
  CampaignMember,
  CampaignInvite,
  GuestDmGrant,
  GuestDmGrantScope,
  InviteRole,
  Role,
  AuditEntry,
  TrashedEntity,
} from '@campfire/schema';
import { api, API, ApiError, translateApiError } from '../../lib/api';
import { joinPublicBase } from '../../lib/public-base';
import { usePanelData } from '../../lib/usePanelData';
import { hasLentDm, useAuth } from '../../app/auth';
import { useCampaign, useCampaigns } from '../../app/CampaignContext';
import { Card, Btn, TextInput, Skeleton, ErrorNote, EmptyState } from '../../components/ui';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { useDialog } from '../../components/useDialog';
import { CopyControl } from '../../components/CopyControl';
import { formatDateTime } from '../../lib/format';
import { GameIcon } from '../../components/GameIcon';
import { AuditEntryRow } from './campaignAuditDisplay';
import { firstGrapheme } from '../../lib/avatarText';
import { INVITE_ROLES } from './inviteRoleOptions';
import { memberCharacterOptionLabel, memberDisplayName } from './memberControlsA11y';
import { useDisclosure } from '../../components/useDisclosure';
import { InviteQrCard } from './InviteQrCard';
import { SafetyControlsCard } from '../safety/SafetyControlsCard';
import { PageHeader } from '../../components/PageHeader';

const ROLE_CHIP: Record<Role, string> = {
  dm: 'cf-chip-dm',
  player: 'cf-chip-party',
  viewer: 'cf-chip-private',
};

export default function MembersPage() {
  const { t } = useTranslation();
  const { campaignId } = useParams<{ campaignId: string }>();
  const id = Number(campaignId);
  const { roleIn, me } = useAuth();
  const role = roleIn(id);
  const myUserId = me?.user?.id ?? null;
  const lentDm = hasLentDm(me, id);

  // Core content is the member roster — it drives the page. The character list
  // (for linking characters to members) and the audit log are AUXILIARY panels
  // (issue #697): each loads on its own, so a character or audit outage degrades
  // only its own card and never blanks the roster or maps to a page-level error.
  const [members, setMembers] = useState<CampaignMember[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const isDm = role === 'dm';

  // Auxiliary panels load independently with panel-scoped error/retry. A failure
  // here sets only `charactersPanel.error` / `auditPanel.error` — never the
  // page-level `error` above, and never a not-found state.
  const charactersPanel = usePanelData<Character[]>(
    useCallback(() => api.get<Character[]>(`${API}/campaigns/${id}/characters`), [id]),
    isDm,
    t('admin.errors.loadCharacters'),
  );
  const auditPanel = usePanelData<AuditEntry[]>(
    useCallback(() => api.get<AuditEntry[]>(`${API}/campaigns/${id}/audit`), [id]),
    isDm,
    t('admin.errors.loadAuditLog'),
  );
  const [trashedTimelineEventIds, setTrashedTimelineEventIds] = useState<ReadonlySet<number> | null>(null);
  const trashRefreshGeneration = useRef(0);
  const refreshTrashedTimelineEventIds = useCallback(async () => {
    const generation = ++trashRefreshGeneration.current;
    setTrashedTimelineEventIds(null);
    try {
      const items = await api.get<TrashedEntity[]>(`${API}/campaigns/${id}/trash`);
      if (generation === trashRefreshGeneration.current) {
        setTrashedTimelineEventIds(new Set(items.filter((item) => item.type === 'timeline_event').map((item) => item.id)));
      }
    } catch {
      if (generation === trashRefreshGeneration.current) setTrashedTimelineEventIds(null);
    }
  }, [id]);
  useEffect(() => {
    if (!isDm) {
      trashRefreshGeneration.current += 1;
      setTrashedTimelineEventIds(null);
      return;
    }
    void refreshTrashedTimelineEventIds();
    const onFocus = () => void refreshTrashedTimelineEventIds();
    window.addEventListener('focus', onFocus);
    return () => {
      trashRefreshGeneration.current += 1;
      window.removeEventListener('focus', onFocus);
    };
  }, [isDm, refreshTrashedTimelineEventIds]);
  const grantsPanel = usePanelData<GuestDmGrant[]>(
    useCallback(() => api.get<GuestDmGrant[]>(`${API}/campaigns/${id}/members/grants`), [id]),
    isDm,
    t('admin.errors.loadGuestDmGrants'),
  );

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const m = await api.get<CampaignMember[]>(`${API}/campaigns/${id}/members`);
      setMembers(m);
    } catch (err) {
      setError(translateApiError(err, t, { fallbackKey: 'errors.loadFailed' }));
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    if (Number.isFinite(id) && role) void load();
  }, [id, role, load]);

  if (!Number.isFinite(id)) {
    return (
      <div className="max-w-4xl cf-page">
        <ErrorNote message={t('common.noCampaign')} />
      </div>
    );
  }

  if (!role) {
    return (
      <div className="max-w-4xl cf-page">
        <Card className="text-center space-y-1">
          <p className="flex justify-center text-[var(--color-neutral-400)]"><GameIcon slug="padlock" size={28} reserveSpace /></p>
          <p className="text-sm text-slate-300 font-semibold">{t('members.notMember')}</p>
        </Card>
      </div>
    );
  }

  if (loading && !members) {
    return (
      <div className="max-w-4xl cf-page space-y-5">
        <Card>
          <Skeleton lines={4} />
        </Card>
      </div>
    );
  }

  if (error && !members) {
    return (
      <div className="max-w-4xl cf-page">
        <ErrorNote message={error} onRetry={load} />
      </div>
    );
  }

  if (!isDm) {
    return (
      <div className="max-w-4xl cf-page space-y-5 pb-20 md:pb-10">
        <PageHeader title={t('nav.yourData')} />
        {error && <ErrorNote message={error} onRetry={load} />}
        <Card className="space-y-3">
          <h2 className="font-bold text-white text-sm border-b border-slate-700 pb-2">{t('nav.members')}</h2>
          <ReadOnlyMemberTable members={members ?? []} />
        </Card>
        <AiConsentCard campaignId={id} members={members ?? []} myUserId={myUserId} onChange={() => load()} />
        <SafetyControlsCard campaignId={id} members={members ?? []} myUserId={myUserId} />
        <YourMembershipCard campaignId={id} members={members ?? []} myUserId={myUserId} />
      </div>
    );
  }

  return (
    <div className="max-w-4xl cf-page space-y-4 pb-20 md:pb-10" style={{ maxWidth: 760 }}>
      <PageHeader title={t('nav.members')} />
      {error && <ErrorNote message={error} onRetry={load} />}

      <InviteCard campaignId={id} lentDm={lentDm} />

      <MembersCard
        campaignId={id}
        lentDm={lentDm}
        members={members ?? []}
        characters={charactersPanel.data ?? []}
        charactersLoading={charactersPanel.loading}
        charactersError={charactersPanel.error}
        onRetryCharacters={charactersPanel.retry}
        onChange={() => {
          void load();
          charactersPanel.retry();
        }}
      />

      <AiConsentCard campaignId={id} members={members ?? []} myUserId={myUserId} onChange={() => load()} />

      <SafetyControlsCard campaignId={id} members={members ?? []} myUserId={myUserId} />

      <GuestDmGrantsCard
        campaignId={id}
        lentDm={lentDm}
        members={members ?? []}
        grants={grantsPanel.data ?? []}
        loading={grantsPanel.loading}
        error={grantsPanel.error}
        onRetry={grantsPanel.retry}
        onChange={() => {
          grantsPanel.retry();
          void load();
        }}
      />

      <Card className="space-y-3">
        <div className="flex items-center justify-between border-b border-slate-700 pb-2">
          <h2 className="font-bold text-white text-sm m-0">{t('members.auditLog')}</h2>
          <Link to={`/c/${id}/audit`} className="text-[11px] text-secondary hover:text-white">
            {t('members.auditFull')}
          </Link>
        </div>
        {auditPanel.loading && !auditPanel.data && <Skeleton lines={3} />}
        {auditPanel.error && !auditPanel.data ? (
          <ErrorNote message={auditPanel.error} onRetry={auditPanel.retry} />
        ) : (
          <AuditList
            entries={auditPanel.data ?? []}
            members={members ?? []}
            campaignId={id}
            trashedTimelineEventIds={trashedTimelineEventIds}
          />
        )}
      </Card>
    </div>
  );
}

function inviteLinkFor(code: string): string {
  return `${window.location.origin}${joinPublicBase('/join/')}${code}`;
}

/** "expires in 6d" / "expires in 3h" — invites are short-lived, no need for finer grain. */
function expiresIn(iso: string, t: TFunction): string {
  const msLeft = new Date(iso).getTime() - Date.now();
  if (msLeft <= 0) return t('members.invite.expired');
  const hours = Math.ceil(msLeft / 3_600_000);
  if (hours < 24) return t('members.invite.expiresHours', { count: hours });
  return t('members.invite.expiresDays', { count: Math.ceil(hours / 24) });
}

/** Expiry preset options for invite creation (#821). */
type ExpiryPreset = 'end-of-today' | '24h' | '7d' | '30d' | 'custom';

/** Max-uses preset options for invite creation (#821). */
type MaxUsesPreset = 'unlimited' | '1' | '5' | '10' | 'custom';

/** Compute expiresInDays from the selected preset or custom date. */
function computeExpiryDays(preset: ExpiryPreset, customDate: string): number {
  switch (preset) {
    case 'end-of-today':
      return 1;
    case '24h':
      return 1;
    case '7d':
      return 7;
    case '30d':
      return 30;
    case 'custom': {
      if (!customDate) return 7;
      const diff = Math.ceil((new Date(customDate).getTime() - Date.now()) / (24 * 60 * 60 * 1000));
      return Math.max(1, Math.min(365, diff));
    }
  }
}

/** Human-readable expiry description for the preview. */
function describeExpiry(preset: ExpiryPreset, customDate: string, t: TFunction): string {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  switch (preset) {
    case 'end-of-today': {
      const eod = new Date();
      eod.setHours(23, 59, 59, 999);
      return `${t('members.invite.endOfToday')} (${formatDateTime(eod)} ${tz})`;
    }
    case '24h': {
      const d = new Date(Date.now() + 24 * 60 * 60 * 1000);
      return `${t('members.invite.hours24')} (${formatDateTime(d)} ${tz})`;
    }
    case '7d': {
      const d = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
      return `${t('members.invite.days7')} (${formatDateTime(d)} ${tz})`;
    }
    case '30d': {
      const d = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
      return `${t('members.invite.days30')} (${formatDateTime(d)} ${tz})`;
    }
    case 'custom': {
      if (!customDate) return t('members.invite.selectDate');
      const d = new Date(customDate);
      return `${formatDateTime(d)} ${tz}`;
    }
  }
}

/** Compute maxUses value for the API from preset/custom input. */
function computeMaxUses(preset: MaxUsesPreset, customValue: string): number | null {
  switch (preset) {
    case 'unlimited':
      return null;
    case '1':
      return 1;
    case '5':
      return 5;
    case '10':
      return 10;
    case 'custom': {
      const n = parseInt(customValue, 10);
      return Number.isFinite(n) && n >= 1 ? Math.min(n, 1000) : null;
    }
  }
}

/** Human-readable max-uses description for the preview. */
function describeMaxUses(preset: MaxUsesPreset, customValue: string, t: TFunction): string {
  switch (preset) {
    case 'unlimited':
      return t('members.invite.unlimited');
    case '1':
    case '5':
    case '10':
      return t('members.invite.uses', { count: Number(preset) });
    case 'custom': {
      const n = parseInt(customValue, 10);
      if (!Number.isFinite(n) || n < 1) return t('members.invite.enterNumber');
      return t('members.invite.uses', { count: Math.min(n, 1000) });
    }
  }
}

/** Whether the current preset combo is recommended for events/conventions. */
function isEventPreset(expiryPreset: ExpiryPreset, maxUsesPreset: MaxUsesPreset): boolean {
  const shortLived = expiryPreset === 'end-of-today' || expiryPreset === '24h';
  const limited = maxUsesPreset !== 'unlimited';
  return shortLived && limited;
}

/**
 * Invite-link generation + live links list, backed by /campaigns/:id/invites.
 * Anyone with a link self-onboards at the chosen role via /join/<code> (see
 * features/auth/JoinPage.tsx) — revoke a link here if it leaks.
 *
 * Issue #821: exposes expiry presets (end-of-today, 24h, 7d, 30d, custom) and
 * max-uses controls (unlimited, 1, 5, 10, custom) with a preview before generation.
 */
const INVITE_ROLE_SELECT_ID = 'invite-join-role';

function InviteCard({ campaignId, lentDm }: { campaignId: number; lentDm: boolean }) {
  const { t } = useTranslation();
  const campaign = useCampaign(campaignId);
  const { refresh: refreshCampaigns } = useCampaigns();
  const [invites, setInvites] = useState<CampaignInvite[]>([]);
  const [role, setRole] = useState<InviteRole>('player');
  const [expiryPreset, setExpiryPreset] = useState<ExpiryPreset>('7d');
  const [customDate, setCustomDate] = useState('');
  const [maxUsesPreset, setMaxUsesPreset] = useState<MaxUsesPreset>('unlimited');
  const [customMaxUses, setCustomMaxUses] = useState('');
  const [creating, setCreating] = useState(false);
  const [reactivating, setReactivating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const announce = useAnnounce();
  const invitesEnabled = campaign?.publicInvitesEnabled !== false;
  const canCreate = invitesEnabled && campaign?.status === 'active';

  const load = useCallback(async () => {
    try {
      setInvites(await api.get<CampaignInvite[]>(`${API}/campaigns/${campaignId}/invites`));
    } catch (err) {
      setError(translateApiError(err, t, { fallbackKey: 'errors.loadFailed' }));
    }
  }, [campaignId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function create() {
    setCreating(true);
    setError(null);
    try {
      const expiresInDays = computeExpiryDays(expiryPreset, customDate);
      const maxUses = computeMaxUses(maxUsesPreset, customMaxUses);
      await api.post<CampaignInvite>(`${API}/campaigns/${campaignId}/invites`, {
        role,
        expiresInDays,
        ...(maxUses != null ? { maxUses } : {}),
      });
      await load();
    } catch (err) {
      setError(translateApiError(err, t, { fallbackKey: 'errors.loadFailed' }));
    } finally {
      setCreating(false);
    }
  }

  async function reactivate() {
    setReactivating(true);
    setError(null);
    try {
      await api.put(`${API}/campaigns/${campaignId}/invites/policy`, { enabled: true });
      await refreshCampaigns();
      announce(t('members.invite.resumed'));
    } catch (err) {
      setError(translateApiError(err, t, { fallbackKey: 'errors.loadFailed' }));
    } finally {
      setReactivating(false);
    }
  }

  async function revoke(inviteId: number) {
    setError(null);
    try {
      await api.delete(`${API}/campaigns/${campaignId}/invites/${inviteId}`);
      await load();
    } catch (err) {
      setError(translateApiError(err, t, { fallbackKey: 'errors.loadFailed' }));
    }
  }

  // Minimum date for custom picker: tomorrow
  const minDate = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().split('T')[0];
  // Maximum date: 365 days from now
  const maxDate = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];

  return (
    <Card id="invite" className="space-y-2.5" data-testid="invite-card">
      <p className="card-kicker mb-0">{t('members.invite.title')}</p>

      {lentDm && <p className="text-muted text-[12px] m-0">{t('admin.temporaryDm.invites')}</p>}

      {!lentDm && (<>
      {!invitesEnabled && (
        <div
          data-testid="invites-suspended-banner"
          className="cf-inset border-amber-600/40 rounded px-3 py-2.5 space-y-1.5"
        >
          <p className="text-[12px] text-amber-200 m-0">
            {t('members.invite.suspended')}
          </p>
          <button
            className="btn btn-primary"
            style={{ minHeight: 32, fontSize: 12.5 }}
            disabled={reactivating || campaign?.status !== 'active'}
            aria-busy={reactivating || undefined}
            onClick={() => void reactivate()}
          >
            {reactivating ? t('members.invite.resuming') : t('members.invite.resume')}
          </button>
          {campaign?.status !== 'active' && (
            <p className="text-muted text-[11px] m-0">{t('members.invite.unarchiveFirst')}</p>
          )}
        </div>
      )}

      {/* Role */}
      <div className="flex gap-2 flex-wrap items-end">
        <div className="field" style={{ minWidth: 110 }}>
          <label htmlFor={INVITE_ROLE_SELECT_ID}>{t('members.invite.joinsAs')}</label>
          <select
            id={INVITE_ROLE_SELECT_ID}
            className="input"
            value={role}
            onChange={(e) => setRole(e.target.value as InviteRole)}
            disabled={!canCreate}
          >
            {INVITE_ROLES.map((option) => (
              <option key={option} value={option}>
                {t(`members.invite.${option}`)}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Expiry */}
      <div className="field">
        <label htmlFor="invite-expiry">{t('members.invite.linkExpires')}</label>
        <select
          id="invite-expiry"
          className="input"
          style={{ maxWidth: 220 }}
          value={expiryPreset}
          onChange={(e) => setExpiryPreset(e.target.value as ExpiryPreset)}
          disabled={!canCreate}
        >
          <option value="end-of-today">{t('members.invite.endOfToday')}</option>
          <option value="24h">{t('members.invite.hours24')}</option>
          <option value="7d">{t('members.invite.days7')}</option>
          <option value="30d">{t('members.invite.days30')}</option>
          <option value="custom">{t('members.invite.custom')}</option>
        </select>
        {expiryPreset === 'custom' && (
          <input
            type="date"
            className="input mt-1.5"
            style={{ maxWidth: 200 }}
            aria-label={t('members.invite.customDate')}
            min={minDate}
            max={maxDate}
            value={customDate}
            onChange={(e) => setCustomDate(e.target.value)}
            disabled={!canCreate}
          />
        )}
      </div>

      {/* Max uses */}
      <div className="field">
        <label htmlFor="invite-max-uses">{t('members.invite.maxUses')}</label>
        <select
          id="invite-max-uses"
          className="input"
          style={{ maxWidth: 220 }}
          value={maxUsesPreset}
          onChange={(e) => setMaxUsesPreset(e.target.value as MaxUsesPreset)}
          disabled={!canCreate}
        >
          <option value="unlimited">{t('members.invite.unlimited')}</option>
          <option value="1">{t('members.invite.uses', { count: 1 })}</option>
          <option value="5">{t('members.invite.uses', { count: 5 })}</option>
          <option value="10">{t('members.invite.uses', { count: 10 })}</option>
          <option value="custom">{t('members.invite.custom')}</option>
        </select>
        {maxUsesPreset === 'custom' && (
          <input
            type="number"
            className="input mt-1.5"
            style={{ maxWidth: 120 }}
            aria-label={t('members.invite.customUses')}
            min={1}
            max={1000}
            value={customMaxUses}
            onChange={(e) => setCustomMaxUses(e.target.value)}
            disabled={!canCreate}
          />
        )}
      </div>

      {/* Event recommendation badge */}
      {isEventPreset(expiryPreset, maxUsesPreset) && (
        <p className="text-[11px] text-emerald-400 m-0" data-testid="event-recommendation">
          {t('members.invite.forEvents')}
        </p>
      )}

      {/* Preview section */}
      <div
        className="cf-inset border-slate-600/40 rounded px-3 py-2.5 space-y-1"
        aria-label={t('members.invite.previewLabel')}
        data-testid="invite-preview"
      >
        <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest m-0">{t('members.invite.preview')}</p>
        <p className="text-[12px] text-slate-300 m-0">
          <span className="text-secondary">{t('members.invite.role')}</span>{' '}
          <span className={`cf-chip ${ROLE_CHIP[role]}`}>{t(`admin.actorRole.${role}`)}</span>
        </p>
        <p className="text-[12px] text-slate-300 m-0">
          <span className="text-secondary">{t('members.invite.expires')}</span> {describeExpiry(expiryPreset, customDate, t)}
        </p>
        <p className="text-[12px] text-slate-300 m-0">
          <span className="text-secondary">{t('members.invite.admissions')}</span> {describeMaxUses(maxUsesPreset, customMaxUses, t)}
        </p>
        <p className="text-[11px] text-amber-400/80 m-0 mt-1.5">
          {t('members.invite.warning')}
        </p>
      </div>

      <button className="btn btn-primary" style={{ minHeight: 36 }} onClick={create} disabled={creating || !canCreate}>
        {creating ? t('members.invite.creating') : t('members.invite.create')}
      </button>
      </>)}

      {/* Copy failures are already announced via the polite live region
          (CopyControl → useAnnounce); giving this paragraph role="alert" too
          would announce the same message a second time, assertively.
          Create/revoke failures have no other announcement path, so they keep
          role="alert" here. */}
      {error && (
        <p
          className="text-xs text-rose-400 m-0"
          role={error === t('members.invite.copyFailed') ? undefined : 'alert'}
        >
          {error}
        </p>
      )}

      {/* Live invite links */}
      {invites.map((invite) => {
        const linkFieldId = `invite-link-${invite.id}`;
        return (
        <div key={invite.id} className="space-y-2" data-testid="invite-row">
          <div className="flex gap-2 flex-wrap items-center">
            <div className="field !mb-0" style={{ flex: 1, minWidth: 190 }}>
              <label className="sr-only" htmlFor={linkFieldId}>
                {t('members.invite.linkName', { role: t(`admin.actorRole.${invite.role}`), id: invite.id })}
              </label>
              <input
                id={linkFieldId}
                className="input"
                style={{ width: '100%' }}
                readOnly
                aria-readonly="true"
                value={inviteLinkFor(invite.code)}
                onFocus={(e) => e.currentTarget.select()}
              />
            </div>
            <span className={`cf-chip ${ROLE_CHIP[invite.role]}`}>{t(`admin.actorRole.${invite.role}`)}</span>
            <span className="text-muted text-[11px] whitespace-nowrap" data-testid="invite-status">
              {expiresIn(invite.expiresAt, t)}{' · '}
              {invite.maxUses != null
                ? t('members.invite.remaining', { left: invite.maxUses - invite.useCount, max: invite.maxUses })
                : t('members.invite.used', { count: invite.useCount })}
            </span>
            <CopyControl
              text={inviteLinkFor(invite.code)}
              selectTargetId={linkFieldId}
              label={t('members.invite.copyLink')}
              aria-label={t('members.invite.copyName', { role: t(`admin.actorRole.${invite.role}`), id: invite.id })}
              successAnnouncement={t('members.invite.copied')}
              failureAnnouncement={t('members.invite.copyFailed')}
              // Card-level error paragraph owns the visible failure copy (and the
              // #516 e2e assertion); skip the control's inline failure line.
              showFailureMessage={false}
              unstyled
              className="btn btn-primary"
              style={{ minHeight: 36 }}
              onResult={(outcome) => {
                // `error` is shared across create/revoke/copy for this card, so
                // only clear it on success if it's the copy-failure message —
                // otherwise a successful copy could silently dismiss an unrelated
                // create/revoke failure that's still unresolved.
                if (outcome.ok) {
                  setError((current) => (current === t('members.invite.copyFailed') ? null : current));
                } else {
                  setError(t('members.invite.copyFailed'));
                }
              }}
            />
            <button className="btn btn-ghost" style={{ minHeight: 36, fontSize: 12.5 }} onClick={() => revoke(invite.id)}>
              {t('members.invite.revoke')}
            </button>
          </div>
          <InviteQrCard invite={invite} scannable={invitesEnabled} />
        </div>
        );
      })}

      <p className="text-muted text-[11.5px] m-0">
        {t('members.invite.help')}
      </p>
    </Card>
  );
}

type GrantDurationPreset = '2h' | '24h' | '7d';

function grantExpiryForPreset(preset: GrantDurationPreset): string {
  const ms =
    preset === '2h'
      ? 2 * 60 * 60 * 1000
      : preset === '24h'
        ? 24 * 60 * 60 * 1000
        : 7 * 24 * 60 * 60 * 1000;
  return new Date(Date.now() + ms).toISOString();
}

function grantStatus(grant: GuestDmGrant): 'active' | 'upcoming' | 'expired' | 'revoked' | 'handedBack' {
  if (grant.revokedAt) return 'revoked';
  if (grant.handedBackAt) return 'handedBack';
  const now = Date.now();
  if (new Date(grant.startsAt).getTime() > now) return 'upcoming';
  if (new Date(grant.expiresAt).getTime() <= now) return 'expired';
  return 'active';
}

function GuestDmGrantsCard({
  campaignId,
  lentDm,
  members,
  grants,
  loading,
  error,
  onRetry,
  onChange,
}: {
  campaignId: number;
  lentDm: boolean;
  members: CampaignMember[];
  grants: GuestDmGrant[];
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  onChange: () => void;
}) {
  const { t } = useTranslation();
  const announce = useAnnounce();
  const eligibleMembers = members.filter((member) => !member.disabled);
  const [selectedUserId, setSelectedUserId] = useState<number | ''>('');
  const [duration, setDuration] = useState<GrantDurationPreset>('2h');
  const [scopes, setScopes] = useState<GuestDmGrantScope[]>(['dm']);
  const [creating, setCreating] = useState(false);
  const [mutatingGrantId, setMutatingGrantId] = useState<number | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);

  const selectedMember = selectedUserId === '' ? null : members.find((member) => member.userId === selectedUserId) ?? null;
  const previewExpiry = grantExpiryForPreset(duration);
  const safeDefault = scopes.includes('dm') && !scopes.includes('membership_admin') && !scopes.includes('destructive');

  function toggleScope(scope: GuestDmGrantScope, checked: boolean) {
    setScopes((current) => {
      const next = checked ? [...new Set([...current, scope])] : current.filter((s) => s !== scope);
      return next.length > 0 ? next : ['dm'];
    });
  }

  async function createGrant() {
    if (selectedUserId === '') return;
    setCreating(true);
    setLocalError(null);
    try {
      await api.post<GuestDmGrant>(`${API}/campaigns/${campaignId}/members/grants`, {
        granteeUserId: selectedUserId,
        scopes,
        expiresAt: grantExpiryForPreset(duration),
      });
      announce(t('members.grant.created', { name: selectedMember ? memberDisplayName(selectedMember) : t('members.grant.someone') }));
      setSelectedUserId('');
      setScopes(['dm']);
      setDuration('2h');
      onChange();
    } catch (err) {
      const msg = translateApiError(err, t, { fallbackKey: 'errors.loadFailed' });
      setLocalError(msg);
      announce(msg, { assertive: true });
    } finally {
      setCreating(false);
    }
  }

  async function revokeGrant(grantId: number) {
    setMutatingGrantId(grantId);
    setLocalError(null);
    try {
      await api.post<GuestDmGrant>(`${API}/campaigns/${campaignId}/members/grants/${grantId}/revoke`, {});
      announce(t('members.grant.revoked'));
      onChange();
    } catch (err) {
      const msg = translateApiError(err, t, { fallbackKey: 'errors.loadFailed' });
      setLocalError(msg);
      announce(msg, { assertive: true });
    } finally {
      setMutatingGrantId(null);
    }
  }

  return (
    <Card className="space-y-2.5" data-testid="guest-dm-grants-card">
      <div className="flex items-center gap-2">
        <p className="card-kicker mb-0">{t('members.grant.title')}</p>
        {loading && !error && <span className="text-[11px] text-secondary">{t('members.grant.loading')}</span>}
      </div>
      {lentDm && <p className="text-muted text-[11.5px] m-0">{t('admin.temporaryDm.lend')}</p>}
      {!lentDm && <p className="text-muted text-[11.5px] m-0">
        {t('members.grant.intro')}
        {' '}{t('admin.temporaryDm.never')}
      </p>}
      {(error || localError) && <ErrorNote message={error ?? localError ?? ''} onRetry={error ? onRetry : undefined} />}

      {!lentDm && <div className="cf-inset border-slate-600/40 rounded px-3 py-2.5 space-y-2">
        <div className="grid sm:grid-cols-2 gap-2">
          <div className="field">
            <label htmlFor="guest-dm-member">{t('members.grant.member')}</label>
            <select
              id="guest-dm-member"
              className="input"
              value={selectedUserId}
              onChange={(event) => setSelectedUserId(event.target.value ? Number(event.target.value) : '')}
            >
              <option value="">{t('members.grant.choose')}</option>
              {eligibleMembers.map((member) => (
                <option key={member.id} value={member.userId}>
                  {member.primaryOwner ? t('members.grant.owner', { name: memberDisplayName(member) }) : memberDisplayName(member)}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="guest-dm-duration">{t('members.grant.expires')}</label>
            <select
              id="guest-dm-duration"
              className="input"
              value={duration}
              onChange={(event) => setDuration(event.target.value as GrantDurationPreset)}
            >
              <option value="2h">{t('members.grant.in2h')}</option>
              <option value="24h">{t('members.grant.in24h')}</option>
              <option value="7d">{t('members.grant.in7d')}</option>
            </select>
          </div>
        </div>

        <fieldset className="space-y-1">
          <legend className="text-[10px] font-bold uppercase tracking-wide text-secondary">{t('members.grant.scopes')}</legend>
          {(['dm', 'membership_admin', 'destructive'] as GuestDmGrantScope[]).map((scope) => (
            <label key={scope} className="flex items-center gap-2 text-[12px] text-slate-300">
              <input
                type="checkbox"
                checked={scopes.includes(scope)}
                onChange={(event) => toggleScope(scope, event.target.checked)}
              />
              <span>{t(`members.grant.${scope}`)}</span>
            </label>
          ))}
        </fieldset>

        <div className="cf-inset border-amber-500/25 rounded px-3 py-2 space-y-1" aria-label={t('members.grant.previewLabel')}>
          <p className="text-[10px] font-bold text-amber-500 uppercase tracking-widest m-0">{t('members.invite.preview')}</p>
          <p className="text-[12px] text-slate-300 m-0">
            {t('members.grant.preview', {
              name: selectedMember ? memberDisplayName(selectedMember) : t('members.grant.selected'),
              scopes: scopes.map((scope) => t(`members.grant.${scope}`)).join(', '),
              when: formatDateTime(previewExpiry),
            })}
          </p>
          <p className={`text-[11px] m-0 ${safeDefault ? 'text-emerald-400' : 'text-amber-300'}`}>
            {safeDefault
              ? t('members.grant.safe')
              : t('members.grant.elevated')}
          </p>
        </div>

        <Btn density="xs" className="text-xs" onClick={createGrant} disabled={creating || selectedUserId === ''}>
          {creating ? t('members.grant.creating') : t('members.grant.create')}
        </Btn>
      </div>}

      <div className="space-y-1.5">
        {grants.length === 0 ? (
          <p className="text-muted text-[11px] m-0">{t('members.grant.empty')}</p>
        ) : (
          grants.map((grant) => {
            const status = grantStatus(grant);
            const activeOrUpcoming = status === 'active' || status === 'upcoming';
            return (
              <div key={grant.id} className="flex items-center gap-2 flex-wrap text-[12px] border-t border-slate-800 pt-2">
                <span className="font-semibold text-white">{grant.displayName || grant.username || t('members.grant.unknownUser', { id: grant.granteeUserId })}</span>
                <span className="text-secondary">{t(`members.grant.status.${status}`)}</span>
                <span className="text-muted">{t('members.grant.until', { when: formatDateTime(grant.expiresAt) })}</span>
                <span className="text-muted">{grant.scopes.map((scope) => t(`members.grant.${scope}`)).join(', ')}</span>
                {activeOrUpcoming && (
                  <button
                    type="button"
                    className="text-[12px] text-secondary hover:text-rose-400 ml-auto"
                    disabled={mutatingGrantId === grant.id}
                    onClick={() => void revokeGrant(grant.id)}
                  >
                    {mutatingGrantId === grant.id ? t('members.grant.revoking') : t('members.invite.revoke')}
                  </button>
                )}
              </div>
            );
          })
        )}
      </div>
    </Card>
  );
}

function ReadOnlyMemberTable({ members }: { members: CampaignMember[] }) {
  const { t } = useTranslation();
  if (members.length === 0) return <EmptyState icon="shield" title={t('admin.empty.noMembers')} />;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-[10px] uppercase text-secondary">
            <th className="py-2 pr-4 font-bold text-start">{t('members.user')}</th>
            <th className="pr-4 font-bold text-start">{t('members.role')}</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-800">
          {members.map((m) => (
            <tr key={m.id}>
              <td className="py-2.5 pr-4">
                <span className="font-semibold text-white">{m.displayName || m.username}</span>
                {m.disabled && <span className="ml-2 text-[10px] text-rose-400">{t('members.disabled')}</span>}
              </td>
              <td className="pr-4">
                <span className={`cf-chip ${ROLE_CHIP[m.role]}`}>{t(`admin.actorRole.${m.role}`)}</span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Player data rights (issue #128): a member's own controls on the campaign they
 * can see but not administer — export THEIR OWN data (characters/notes/proposals),
 * and leave the campaign themselves. Distinct from the DM's campaign-wide export
 * (settings page, dm-only) and the DM's remove-member control above.
 */
/**
 * Issue #501: a member's OWN consent for external AI use of the source notes they wrote.
 *
 * Rendered for every member, DM included — a DM authors inbox notes too, and consent is
 * a member-level decision, not a role privilege. Nobody can widen anyone else's consent;
 * this is the only writer, and it PATCHes `members/me/ai-consent`.
 */
function AiConsentCard({
  campaignId,
  members,
  myUserId,
  onChange,
}: {
  campaignId: number;
  members: CampaignMember[];
  myUserId: number | null;
  /**
   * Refetch the shared member list. MUST be awaitable: the optimistic `pending` value is
   * held until the refreshed `members` prop has actually arrived, otherwise the checkbox
   * flickers next → old → next (see `save`).
   */
  onChange: () => void | Promise<void>;
}) {
  const { t } = useTranslation();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const myMember = myUserId != null ? members.find((m) => m.userId === myUserId) : undefined;
  // Server value is the single source of truth while idle; during an in-flight save the
  // pending value wins so a concurrent list refresh cannot flicker the checkbox back.
  const [pending, setPending] = useState<boolean | null>(null);
  const checked = pending ?? myMember?.aiExternalUseConsent ?? false;

  if (!myMember) return null;

  async function save(next: boolean) {
    setSaving(true);
    setError(null);
    setPending(next);
    try {
      await api.patch<CampaignMember>(`${API}/campaigns/${campaignId}/members/me/ai-consent`, {
        aiExternalUseConsent: next,
      });
    } catch (err) {
      setError(translateApiError(err, t, { fallbackKey: 'errors.loadFailed' }));
      // The write failed, so the server value is still authoritative — drop the optimistic
      // value immediately and let the checkbox snap back to what is actually stored.
      setPending(null);
      setSaving(false);
      return;
    }

    // Saved. Refetch the shared list so the DM-facing consent chip is not stale, and AWAIT
    // it: clearing `pending` before the refreshed `members` prop arrives would let `checked`
    // fall back to the stale prop for a frame — the exact next → old → next flicker the
    // pending value exists to prevent.
    try {
      await onChange();
    } catch {
      // The refresh is best-effort; the consent write itself already succeeded, so this
      // must not revert the checkbox or surface as a save error.
    }
    setPending(null);
    setSaving(false);
  }

  return (
    <Card className="space-y-2.5" data-testid="ai-consent-card">
      <p className="card-kicker mb-0">{t('members.ai.title')}</p>
      <label className="flex items-start gap-2 cursor-pointer cf-inset p-3">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={checked}
          disabled={saving}
          onChange={(event) => void save(event.target.checked)}
        />
        <span>
          <span className="block text-[12.5px] font-semibold text-white">
            {t('members.ai.allow')}
          </span>
          <span className="block text-[11px] text-secondary">
            {t('members.ai.help')}
          </span>
        </span>
      </label>
      {error && <p className="text-xs text-rose-400 m-0">{error}</p>}
    </Card>
  );
}

function YourMembershipCard({
  campaignId,
  members,
  myUserId,
}: {
  campaignId: number;
  members: CampaignMember[];
  myUserId: number | null;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { refresh: refreshCampaigns } = useCampaigns();
  const [confirming, setConfirming] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [previewManifest, setPreviewManifest] = useState<any>(null);

  useEffect(() => {
    let active = true;
    api.get(`${API}/campaigns/${campaignId}/export/me/preview`)
      .then((res: any) => {
        if (active) setPreviewManifest(res.manifest);
      })
      .catch((err) => {
        console.error('Failed to load export preview:', err);
      });
    return () => { active = false; };
  }, [campaignId]);

  const myMember = myUserId != null ? members.find((m) => m.userId === myUserId) : undefined;
  if (!myMember) return null;

  async function leave() {
    if (!myMember) return;
    setLeaving(true);
    setError(null);
    try {
      await api.delete(`${API}/campaigns/${campaignId}/members/${myMember.id}`);
      await refreshCampaigns();
      navigate('/');
    } catch (err) {
      setError(translateApiError(err, t, { fallbackKey: 'errors.loadFailed' }));
      setLeaving(false);
      setConfirming(false);
    }
  }

  return (
    <Card className="space-y-2.5" data-testid="your-membership-card">
      <p className="card-kicker mb-0">{t('nav.yourData')}</p>
      <p className="text-muted text-[11.5px] m-0">
        {t('members.own.intro')}
      </p>
      {error && <p className="text-xs text-rose-400 m-0">{error}</p>}
      
      {previewManifest && (
        <div className="bg-gray-800/50 p-2 rounded text-[11px] text-muted space-y-1">
          <p className="m-0 font-medium text-gray-300">{t('members.own.included')}</p>
          <ul className="m-0 pl-4 list-disc">
            <li>{t('members.own.characters', { count: previewManifest.counts.characters })}</li>
            <li>{t('members.own.notes', { count: previewManifest.counts.notes })}</li>
            <li>{t('members.own.comments', { count: previewManifest.counts.comments })}</li>
            <li>{t('members.own.proposals', { count: previewManifest.counts.proposals })}</li>
            <li>{t('members.own.rsvps', { count: previewManifest.counts.rsvps })}</li>
            <li>{t('members.own.diceRolls', { count: previewManifest.counts.diceRolls })}</li>
            <li>{t('members.own.revisions', { count: previewManifest.counts.revisions })}</li>
            <li>{t('members.own.auditActions', { count: previewManifest.counts.auditActions })}</li>
          </ul>
          <p className="m-0 mt-1 italic">{previewManifest.excludedReason}</p>
        </div>
      )}

      <div className="flex gap-2 flex-wrap items-center">
        <a
          className="btn btn-secondary"
          style={{ fontSize: 12.5 }}
          href={`${API}/campaigns/${campaignId}/export/me`}
        >
          {t('members.own.export')}
        </a>
        <button
          type="button"
          className="btn btn-ghost btn-danger"
          style={{ fontSize: 12.5 }}
          onClick={() => setConfirming(true)}
        >
          {t('members.own.leave')}
        </button>
      </div>
      <p className="text-muted text-[11px] m-0">
        {t('members.own.leaveHelp')}
      </p>
      {confirming && (
        <ConfirmDialog
          title={t('members.own.leaveTitle')}
          body={t('members.own.leaveBody')}
          confirmLabel={t('members.own.leaveConfirm')}
          busy={leaving}
          onConfirm={leave}
          onCancel={() => setConfirming(false)}
        />
      )}
    </Card>
  );
}

function MembersCard({
  campaignId,
  lentDm,
  members,
  characters,
  charactersLoading,
  charactersError,
  onRetryCharacters,
  onChange,
}: {
  campaignId: number;
  lentDm: boolean;
  members: CampaignMember[];
  characters: Character[];
  charactersLoading: boolean;
  charactersError: string | null;
  onRetryCharacters: () => void;
  onChange: () => void;
}) {
  const { t } = useTranslation();
  // A failed character roster reads as an empty list. Without this flag the
  // per-member character select would still render (with only "— unlinked —"),
  // and a DM could silently unlink a member from its character by saving the
  // "empty" selection. We block the select entirely while the roster is
  // unavailable so a failed load can never clear an assignment (#697 review).
  const charactersUnavailable = !!charactersError;
  const { open: showAdd, setOpen: setShowAdd, buttonProps: addMemberButtonProps } = useDisclosure({
    id: 'add-member-dialog',
    regionLabel: t('members.add.region'),
  });
  const [error, setError] = useState<string | null>(null);
  const linkHelpId = useId();

  return (
    <Card className="space-y-2.5" data-testid="members-card">
      <div className="flex items-center gap-2">
        <p className="card-kicker mb-0">{t('nav.members')}</p>
        <Btn density="xs" className="text-xs ml-auto" {...addMemberButtonProps}>
          {t('members.add.open')}
        </Btn>
      </div>

      {error && (
        <p className="text-xs text-rose-400" role="alert">
          {error}
        </p>
      )}

      {showAdd && (
        <AddMemberForm
          campaignId={campaignId}
          lentDm={lentDm}
          existingUserIds={members.map((m) => m.userId)}
          onCancel={() => setShowAdd(false)}
          onAdded={() => {
            setShowAdd(false);
            onChange();
          }}
          onError={setError}
        />
      )}

      {/* Character roster is auxiliary (#697): if it fails to load, the roster still
          renders; linking is just unavailable until retry succeeds. */}
      {charactersError && (
        <ErrorNote message={charactersError} onRetry={onRetryCharacters} />
      )}

      {members.length === 0 ? (
        <EmptyState icon="shield" title={t('admin.empty.noMembers')} hint={t('admin.empty.noMembersHint')} />
      ) : (
        <div className="flex flex-col" data-testid="members-rows">
          {members.map((m) => (
            <MemberRow
              key={m.id}
              campaignId={campaignId}
              lentDm={lentDm}
              member={m}
              members={members}
              characters={characters}
              charactersLoading={charactersLoading}
              charactersUnavailable={charactersUnavailable}
              characterLinkHelpId={linkHelpId}
              onChange={onChange}
              onError={setError}
            />
          ))}
        </div>
      )}
      <p id={linkHelpId} className="text-[11px] text-secondary">
        {t('members.seat.linkHelp')}
      </p>
    </Card>
  );
}

function MemberRow({
  campaignId,
  lentDm,
  member,
  members,
  characters,
  charactersLoading,
  charactersUnavailable,
  characterLinkHelpId,
  onChange,
  onError,
}: {
  campaignId: number;
  lentDm: boolean;
  member: CampaignMember;
  members: CampaignMember[];
  characters: Character[];
  charactersLoading: boolean;
  charactersUnavailable: boolean;
  characterLinkHelpId: string;
  onChange: () => void;
  onError: (msg: string | null) => void;
}) {
  const { t } = useTranslation();
  const announce = useAnnounce();
  const [savingRole, setSavingRole] = useState(false);
  const [savingGuest, setSavingGuest] = useState(false);
  const [savingChar, setSavingChar] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const [pendingTransfer, setPendingTransfer] = useState<{
    characterId: number;
    characterName: string;
    fromName: string;
  } | null>(null);
  const name = memberDisplayName(member);

  async function changeRole(role: Role) {
    setSavingRole(true);
    onError(null);
    try {
      await api.patch(`${API}/campaigns/${campaignId}/members/${member.id}`, { role });
      announce(t('members.seat.roleSaved', { name, role: t(`admin.actorRole.${role}`) }));
      onChange();
    } catch (err) {
      const msg = translateApiError(err, t, { fallbackKey: 'errors.loadFailed' });
      onError(msg);
      announce(msg, { assertive: true });
    } finally {
      setSavingRole(false);
    }
  }

  /**
   * Issue #597: grant / revoke the interactive-guest capability on a viewer seat.
   * Only rendered for a viewer, because it is only CONSULTED for a viewer — a player
   * or DM is interactive by role, and showing a dead toggle beside them would imply
   * the flag means something there.
   */
  async function changeInteractiveGuest(next: boolean) {
    setSavingGuest(true);
    onError(null);
    try {
      await api.patch(`${API}/campaigns/${campaignId}/members/${member.id}`, { interactiveGuest: next });
      announce(
        next
          ? t('members.seat.guestOn', { name })
          : t('members.seat.guestOff', { name }),
      );
      onChange();
    } catch (err) {
      const msg = translateApiError(err, t, { fallbackKey: 'errors.loadFailed' });
      onError(msg);
      announce(msg, { assertive: true });
    } finally {
      setSavingGuest(false);
    }
  }

  async function changeCharacter(characterId: number | null, confirmTransfer = false) {
    setSavingChar(true);
    onError(null);
    try {
      await api.patch(`${API}/campaigns/${campaignId}/members/${member.id}`, {
        characterId,
        ...(confirmTransfer ? { confirmTransfer: true } : {}),
      });
      const linkedName = characterId != null ? characters.find((c) => c.id === characterId)?.name ?? null : null;
      announce(linkedName ? t('members.seat.characterSaved', { name, character: linkedName }) : t('members.seat.characterCleared', { name }));
      setPendingTransfer(null);
      onChange();
    } catch (err) {
      // Server-enforced exclusive seat (issue #819): open the transfer confirm when
      // the DM skipped the local check (stale roster) or raced another assignment.
      if (
        err instanceof ApiError &&
        err.status === 409 &&
        err.code === 'CHARACTER_SEAT_TAKEN' &&
        characterId != null &&
        !confirmTransfer
      ) {
        const char = characters.find((c) => c.id === characterId);
        const holder = members.find((m) => m.id !== member.id && m.characterId === characterId);
        setPendingTransfer({
          characterId,
          characterName: char?.name ?? t('members.seat.unknownCharacter', { id: characterId }),
          fromName: holder ? memberDisplayName(holder) : t('members.seat.anotherMember'),
        });
        return;
      }
      const msg = translateApiError(err, t, { fallbackKey: 'errors.loadFailed' });
      onError(msg);
      announce(msg, { assertive: true });
      setPendingTransfer(null);
    } finally {
      setSavingChar(false);
    }
  }

  function requestCharacterChange(nextCharacterId: number | null) {
    if (nextCharacterId == null) {
      void changeCharacter(null);
      return;
    }
    const seatHolder = members.find((m) => m.id !== member.id && m.characterId === nextCharacterId);
    const char = characters.find((c) => c.id === nextCharacterId);
    const ownerHolder =
      !seatHolder && char?.ownerUserId != null && char.ownerUserId !== String(member.userId)
        ? members.find((m) => String(m.userId) === char.ownerUserId) ?? null
        : null;
    const from = seatHolder ?? ownerHolder;
    if (from || (char?.ownerUserId != null && char.ownerUserId !== String(member.userId) && !seatHolder)) {
      setPendingTransfer({
        characterId: nextCharacterId,
        characterName: char?.name ?? t('members.seat.unknownCharacter', { id: nextCharacterId }),
        fromName: from ? memberDisplayName(from) : t('members.seat.anotherMember'),
      });
      return;
    }
    void changeCharacter(nextCharacterId);
  }

  async function remove() {
    setRemoving(true);
    onError(null);
    try {
      await api.delete(`${API}/campaigns/${campaignId}/members/${member.id}`);
      setConfirmingRemove(false);
      onChange();
    } catch (err) {
      const msg = translateApiError(err, t, { fallbackKey: 'errors.loadFailed' });
      onError(msg);
      announce(msg, { assertive: true });
    } finally {
      setRemoving(false);
    }
  }

  // Two fields can describe "who plays this character": the membership pointer
  // (campaignMembers.characterId) and character ownership (characters.ownerUserId).
  // Ownership is authoritative app-wide — it drives edit rights, inventory and
  // encounters, and it's what the character sheet's "played by …" shows. The
  // membership pointer is normally kept in sync, but a direct DM ownerUserId change
  // (PATCH /characters/:id) leaves it stale, which read as a contradiction (issue
  // #274): sheet says "played by Pete" while Members said "— unlinked —". Fall back
  // to the owned character so both surfaces agree. Exclusive-seat assignment (#819)
  // prevents two membership rows from claiming the same characterId.
  const linkedCharacter = characters.find((c) => c.id === member.characterId);
  const ownedCharacter = characters.find(
    (c) => c.ownerUserId != null && c.ownerUserId === String(member.userId),
  );
  const character = linkedCharacter ?? ownedCharacter;

  return (
    <div
      className="flex items-center gap-2.5 py-2.5 flex-wrap"
      style={{ borderTop: '1px solid var(--color-divider)' }}
      data-testid={`member-row-${member.id}`}
    >
      <span className="h-8 w-8 shrink-0 rounded-full bg-[var(--color-neutral-900)] border border-[var(--color-divider)] flex items-center justify-center text-[12px] text-[var(--color-neutral-300)]">
        {firstGrapheme(member.displayName || member.username || '?')}
      </span>
      <div className="min-w-0">
        <p className="text-[13.5px] m-0 flex flex-wrap items-center gap-x-1.5">
          <span className="min-w-0">{member.displayName || member.username}</span>
          {member.primaryOwner && <span className="text-[10px] text-amber-300">{t('members.protectedOwner')}</span>}
          {member.disabled && <span className="text-[10px] text-rose-400">{t('members.disabled')}</span>}
          <span
            className={`text-[10px] ${member.aiExternalUseConsent ? 'text-emerald-300' : 'text-secondary'}`}
            title={t('members.ai.memberChoice')}
          >
            {t(member.aiExternalUseConsent ? 'members.ai.allowed' : 'members.ai.optedOut')}
          </span>
        </p>
        <p className="text-muted text-[11px] m-0">{character?.name || t('members.seat.noCharacter')}</p>
      </div>
      <div className="flex-1" />
      <select
        className="cf-select text-xs cf-density-xs"
        style={{ width: 96 }}
        value={member.role}
        disabled={savingRole || member.primaryOwner}
        aria-label={t('members.seat.roleFor', { name })}
        title={member.primaryOwner ? t('members.seat.ownerRole') : undefined}
        onChange={(e) => changeRole(e.target.value as Role)}
      >
        {(!lentDm || member.role === 'dm') && <option value="dm" disabled={member.disabled}>{t('admin.actorRole.dm')}</option>}
        <option value="player">{t('admin.actorRole.player')}</option>
        <option value="viewer">{t('admin.actorRole.viewer')}</option>
      </select>
      {member.role === 'viewer' && (
        <label
          className="flex items-center gap-1.5 text-[11px] text-secondary"
          title={t('members.seat.guestHelp')}
        >
          <input
            type="checkbox"
            checked={member.interactiveGuest}
            disabled={savingGuest}
            aria-label={t('members.seat.guestFor', { name })}
            onChange={(e) => void changeInteractiveGuest(e.target.checked)}
          />
          {t('members.seat.guest')}
        </label>
      )}
      <select
        className="cf-select text-xs cf-density-xs"
        style={{ width: 130 }}
        value={character?.id ?? ''}
        disabled={savingChar || charactersLoading || charactersUnavailable || !!pendingTransfer}
        aria-label={t('members.seat.characterFor', { name })}
        aria-describedby={characterLinkHelpId}
        title={
          charactersUnavailable
            ? t('members.seat.rosterMissing')
            : t('members.seat.linkHelp')
        }
        onChange={(e) => requestCharacterChange(e.target.value ? Number(e.target.value) : null)}
      >
        <option value="">{t('members.seat.unlinked')}</option>
        {characters.map((c) => {
          const holder = members.find((m) => m.id !== member.id && m.characterId === c.id);
          return (
            <option key={c.id} value={c.id}>
              {memberCharacterOptionLabel(c.name, holder ? memberDisplayName(holder) : null)}
            </option>
          );
        })}
      </select>
      <button
        type="button"
        className="text-[12px] text-secondary hover:text-rose-400"
        aria-label={t('members.seat.removeFor', { name })}
        disabled={member.primaryOwner}
        title={member.primaryOwner ? t('members.seat.ownerRemove') : undefined}
        onClick={() => setConfirmingRemove(true)}
      >
        {t('members.seat.remove')}
      </button>
      {confirmingRemove && (
        <ConfirmDialog
          title={t('members.seat.removeTitle', { name: member.displayName || member.username })}
          confirmLabel={t('members.seat.remove')}
          busy={removing}
          onConfirm={remove}
          onCancel={() => setConfirmingRemove(false)}
        />
      )}
      {pendingTransfer && (
        <ConfirmDialog
          title={t('members.seat.transferTitle', { character: pendingTransfer.characterName, from: pendingTransfer.fromName, to: name })}
          body={t('members.seat.transferBody')}
          confirmLabel={t('members.seat.transferConfirm')}
          busy={savingChar}
          onConfirm={() => void changeCharacter(pendingTransfer.characterId, true)}
          onCancel={() => setPendingTransfer(null)}
        />
      )}
    </div>
  );
}

interface LookupUser {
  id: number;
  username: string;
  displayName: string;
}

function AddMemberForm({
  campaignId,
  lentDm,
  existingUserIds,
  onCancel,
  onAdded,
  onError,
}: {
  campaignId: number;
  lentDm: boolean;
  existingUserIds: number[];
  onCancel: () => void;
  onAdded: () => void;
  onError: (msg: string | null) => void;
}) {
  const { t } = useTranslation();
  const announce = useAnnounce();
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<LookupUser[]>([]);
  const [searching, setSearching] = useState(false);
  const [selected, setSelected] = useState<LookupUser | null>(null);
  const [role, setRole] = useState<Role>('player');
  const [saving, setSaving] = useState(false);
  const idPrefix = useId();
  const titleId = `${idPrefix}-title`;
  const descriptionId = `${idPrefix}-description`;
  const searchId = `${idPrefix}-search`;
  const roleId = `${idPrefix}-role`;
  const roleHelpId = `${idPrefix}-role-help`;
  // Safe default: initial focus on Cancel (issue #451 — ambiguous Cancel focus).
  const cancelRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useDialog<HTMLDivElement>({
    onClose: onCancel,
    disabled: saving,
    initialFocusRef: cancelRef,
  });

  useEffect(() => {
    if (selected) return; // don't re-search after picking
    const q = query.trim();
    if (q.length < 2) {
      setResults([]);
      return;
    }
    setSearching(true);
    const handle = setTimeout(async () => {
      try {
        const found = await api.get<LookupUser[]>(`${API}/users/lookup?query=${encodeURIComponent(q)}`);
        setResults(found.filter((u) => !existingUserIds.includes(u.id)));
      } catch {
        setResults([]);
      } finally {
        setSearching(false);
      }
    }, 300);
    return () => clearTimeout(handle);
  }, [query, selected, existingUserIds]);

  async function add() {
    if (!selected) return;
    setSaving(true);
    onError(null);
    try {
      await api.post(`${API}/campaigns/${campaignId}/members`, { userId: selected.id, role });
      announce(t('members.add.added', { name: memberDisplayName(selected), role: t(`admin.actorRole.${role}`) }));
      onAdded();
    } catch (err) {
      const msg = translateApiError(err, t, { fallbackKey: 'errors.loadFailed' });
      onError(msg);
      announce(msg, { assertive: true });
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      ref={dialogRef}
      id="add-member-dialog"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      data-testid="add-member-dialog"
      className="cf-inset border-amber-500/30 p-3.5 space-y-2"
    >
      <p id={titleId} className="text-[10px] font-bold text-amber-500 uppercase tracking-widest">
        {t('members.add.title')}
      </p>
      <p id={descriptionId} className="text-[12px] text-amber-200/90 cf-inset !border-amber-500/20 px-2.5 py-2">
        {t('members.add.help')}
      </p>
      {selected ? (
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <p className="text-sm text-white">
            {selected.displayName || selected.username} <span className="text-secondary">{selected.username}</span>
          </p>
          <button
            type="button"
            className="text-[11px] text-secondary hover:text-white"
            onClick={() => {
              setSelected(null);
              setQuery('');
            }}
          >
            {t('members.add.change')}
          </button>
        </div>
      ) : (
        <div className="space-y-1">
          <label htmlFor={searchId} className="block text-[10px] font-bold uppercase tracking-wide text-secondary">
            {t('members.add.search')}
          </label>
          <TextInput density="xs"
            id={searchId}
            className="text-sm"
            placeholder={t('members.add.searchPlaceholder')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {searching && <p className="text-[11px] text-secondary">{t('members.add.searching')}</p>}
          {!searching && query.trim().length >= 2 && results.length === 0 && (
            <p className="text-[11px] text-secondary">{t('members.add.noMatch')}</p>
          )}
          {results.length > 0 && (
            <ul className="cf-inset divide-y divide-slate-800" role="listbox" aria-label={t('members.add.results')}>
              {results.map((u) => (
                <li key={u.id} role="option">
                  <button
                    type="button"
                    className="w-full text-start px-3 py-2 text-sm text-slate-200 hover:bg-slate-800/60"
                    onClick={() => setSelected(u)}
                  >
                    {u.displayName || u.username} <span className="text-secondary">{u.username}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <div className="grid sm:grid-cols-3 gap-2">
        <div className="space-y-1">
          <label htmlFor={roleId} className="block text-[10px] font-bold uppercase tracking-wide text-secondary">
            {t('members.add.role')}
          </label>
          <select
            id={roleId}
            className="cf-select text-sm cf-density-compact"
            value={role}
            aria-describedby={roleHelpId}
            onChange={(e) => setRole(e.target.value as Role)}
          >
            {!lentDm && <option value="dm">{t('admin.actorRole.dm')}</option>}
            <option value="player">{t('admin.actorRole.player')}</option>
            <option value="viewer">{t('admin.actorRole.viewer')}</option>
          </select>
          <p id={roleHelpId} className="text-[11px] text-secondary m-0">
            {t('members.add.roleHelp')}
          </p>
        </div>
      </div>
      <div className="flex gap-2 justify-end">
        <Btn density="xs"
          ref={cancelRef}
          ghost
          className="text-xs"
          onClick={onCancel}
          disabled={saving}
          aria-label={t('members.add.cancel')}
        >
          {t('common.cancel')}
        </Btn>
        <Btn density="xs" className="text-xs" onClick={add} disabled={saving || !selected}>
          {t('members.add.add')}
        </Btn>
      </div>
    </div>
  );
}

function AuditList({
  entries,
  members,
  campaignId,
  trashedTimelineEventIds,
}: {
  entries: AuditEntry[];
  members: CampaignMember[];
  campaignId: number;
  trashedTimelineEventIds: ReadonlySet<number> | null;
}) {
  const { t } = useTranslation();
  const preview = entries.slice(0, 10);
  if (entries.length === 0) return <EmptyState icon="scroll-unfurled" title={t('admin.empty.noActivity')} />;
  return (
    <div className="text-xs space-y-2 text-slate-400" role="list">
      {preview.map((e) => (
        <AuditEntryRow key={e.id} entry={e} members={members} trashedTimelineEventIds={trashedTimelineEventIds} />
      ))}
      {entries.length > preview.length && (
        <div className="text-[11px] text-secondary pt-1">
          <Link to={`/c/${campaignId}/audit`} className="hover:text-white">
            {t('members.auditMore', { count: entries.length - preview.length })}
          </Link>
        </div>
      )}
    </div>
  );
}
