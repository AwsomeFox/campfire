/**
 * Campaign picker — landing page for authenticated users, styled after the
 * design's "Campaign hub" screen (card grid with cover strip + dashed
 * "New campaign" tile). Grid of campaign tiles plus a create-campaign tile
 * that launches the full NewCampaignWizard overlay (details -> rule system
 * -> POST + PATCH ruleSystem). Campaign creation and import are gated by instance governance (issue #851) — policy tier, per-user and server-wide limits, and the organizer request flow. The tiles below reflect the caller's allowance; the server re-enforces it on every write regardless.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useAuth } from '../../app/auth';
import { useCampaigns } from '../../app/CampaignContext';
import { api, ApiError, API } from '../../lib/api';
import { noteUnauthorizedResponse } from '../../lib/sessionExpiry';
import {
  campaignDashboardPath,
  filterChooserCampaigns,
  getLastSafeCampaignRoute,
  listRecentCampaignIds,
  resolveCampaignSwitchTarget,
  switchFromPath,
  type CampaignChooserFilters,
} from '../../lib/campaignSwitcherRoute';
import { confirmDiscardUnsavedWork } from '../../lib/unsavedWork';
import { Btn, Card, Chip, statusVariant, EmptyState, ErrorNote, Skeleton } from '../../components/ui';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { NewCampaignWizard } from './NewCampaignWizard';
import type { Campaign, CampaignAllowance, CampaignAllowanceReason, PermanentDeletionResult, Role } from '@campfire/schema';
import { PageTitle } from '../../components/PageTitle';
import { CampaignCover } from '../../components/CampaignCover';
import { timeAgo, useTimeTick } from '../../lib/format';
import { formatCampaignSessionPosition } from '../../lib/sessionPosition';
import { UIIcon } from '../../components/UIIcon';

/** Issue #851 — plain-language reason a blocked create/import shows. */
const CAMPAIGN_ALLOWANCE_REASON_COPY: Record<CampaignAllowanceReason, string> = {
  ok: '',
  policy_admins_only: 'Only server admins may create or import a campaign on this server.',
  policy_requires_approval: 'Campaign creation is restricted to approved organizers on this server.',
  limit_active_per_user: "You have reached this server's limit on active campaigns per user.",
  limit_total_per_user: "You have reached this server's limit on total campaigns per user.",
  limit_active_server_wide: 'This server has reached its limit on active campaigns.',
  limit_total_server_wide: 'This server has reached its limit on total campaigns.',
};

/** Deterministic cover gradient per campaign, echoing the design's cc.cover swatches. */
function NewCampaignTile({ onClick }: { onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className="flex flex-col items-center justify-center gap-2 text-center"
      style={{
        border: '1px dashed var(--color-neutral-700)',
        borderRadius: 'var(--radius-lg)',
        background: 'transparent',
        color: 'var(--color-neutral-400)',
        minHeight: 220,
        fontSize: 13,
      }}
    >
      <span
        className="grid place-items-center rounded-full"
        style={{ width: 34, height: 34, border: '1px dashed var(--color-neutral-700)' }}
      >
        <UIIcon name="add" size="sm" />
      </span>
      New campaign
    </button>
  );
}

/**
 * POST a Campfire .zip export as multipart to /campaigns/import/archive. The JSON `api`
 * client can't send FormData (see ImageUpload.tsx), so this posts via fetch directly,
 * carrying the same dev-role headers and cookie credentials.
 */
async function importArchive(file: File): Promise<Campaign> {
  const form = new FormData();
  form.append('file', file);

  const headers: Record<string, string> = {};
  const devRole = localStorage.getItem('cf.devRole');
  const devUser = localStorage.getItem('cf.devUser');
  if (devRole) headers['x-dev-role'] = devRole;
  if (devUser) headers['x-dev-user'] = devUser;

  const res = await fetch(`${API}/campaigns/import/archive`, {
    method: 'POST',
    credentials: 'include',
    headers,
    body: form,
  });
  if (!res.ok) {
    noteUnauthorizedResponse(`${API}/campaigns/import/archive`, res.status);
    let message = res.statusText;
    try {
      const body = await res.json();
      message = Array.isArray(body.message) ? body.message.join('; ') : (body.message ?? message);
    } catch {
      /* non-json error body */
    }
    throw new ApiError(res.status, message);
  }
  return (await res.json()) as Campaign;
}

/**
 * Import-campaign tile (issue #120) — the round-trip companion to export. Reads a
 * Campfire export from the user's disk and recreates the campaign fresh (new ids,
 * references remapped). Accepts BOTH export flavours (issue #236): a `.zip` (mdzip)
 * carries the maps/portraits and goes to /campaigns/import/archive; a `.json` is
 * text-only (no attachments) and goes to /campaigns/import. On success we reuse the
 * same post-create flow (refresh + navigate) as the wizard.
 */
function ImportCampaignTile({
  onImported,
  onError,
}: {
  onImported: (c: Campaign) => void | Promise<void>;
  onError: (message: string) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [importing, setImporting] = useState(false);

  async function onFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    // Reset the input so re-picking the same file fires change again.
    e.target.value = '';
    if (!file) return;
    setImporting(true);
    try {
      const isZip =
        file.name.toLowerCase().endsWith('.zip') ||
        file.type === 'application/zip' ||
        file.type === 'application/x-zip-compressed';
      let created: Campaign;
      if (isZip) {
        // ZIP export: keeps maps & portraits — send the file straight to the archive endpoint.
        created = await importArchive(file);
      } else {
        const text = await file.text();
        let doc: unknown;
        try {
          doc = JSON.parse(text);
        } catch {
          throw new Error('That file is not a Campfire export — pick a .zip (with maps/portraits) or a .json export.');
        }
        created = await api.post<Campaign>(`${API}/campaigns/import`, doc);
      }
      await onImported(created);
    } catch (err) {
      onError(err instanceof ApiError ? err.message : err instanceof Error ? err.message : 'Import failed.');
    } finally {
      setImporting(false);
    }
  }

  return (
    <>
      <input
        ref={inputRef}
        type="file"
        accept="application/zip,application/json,.zip,.json"
        onChange={onFile}
        style={{ display: 'none' }}
      />
      <button
        onClick={() => inputRef.current?.click()}
        disabled={importing}
        className="flex flex-col items-center justify-center gap-2 text-center"
        style={{
          border: '1px dashed var(--color-neutral-700)',
          borderRadius: 'var(--radius-lg)',
          background: 'transparent',
          color: 'var(--color-neutral-400)',
          minHeight: 220,
          fontSize: 13,
        }}
      >
        <span
          className="grid place-items-center rounded-full"
          style={{ width: 34, height: 34, border: '1px dashed var(--color-neutral-700)' }}
        >
          <UIIcon name="upload" size="sm" />
        </span>
        {importing ? 'Importing…' : 'Import from export (.zip / .json)'}
      </button>
    </>
  );
}

/**
 * Issue #851 — the create/import entry points, gated by the caller's effective
 * campaign-creation allowance. Renders the normal tiles (with a small usage line
 * when a limit is configured) when allowed; otherwise a blocked notice, and — only
 * when the block is the policy's approval requirement (not a numeric limit, and not
 * "admins only", neither of which a request can fix) — a Request access button.
 * The server re-enforces all of this regardless; this is a display aid only.
 */
function CampaignCreationEntryPoints({
  allowance,
  onWizardOpen,
  onImported,
  onError,
  onRequestFiled,
}: {
  allowance: CampaignAllowance | null;
  onWizardOpen: () => void;
  onImported: (c: Campaign) => void | Promise<void>;
  onError: (message: string) => void;
  onRequestFiled: () => void;
}) {
  const [requesting, setRequesting] = useState(false);
  const [requestError, setRequestError] = useState<string | null>(null);

  async function requestAccess() {
    setRequesting(true);
    setRequestError(null);
    try {
      await api.post(`${API}/campaigns/creation-requests`, {});
      onRequestFiled();
    } catch (err) {
      setRequestError(err instanceof ApiError ? err.message : 'Could not file the request.');
    } finally {
      setRequesting(false);
    }
  }

  // Allowance not loaded yet (or the fetch failed) — don't block on a display aid;
  // show the tiles as usual and let the server be the real gate.
  if (!allowance || allowance.canCreate) {
    const usageLine =
      allowance && allowance.activePerUser.max != null
        ? `${allowance.activePerUser.used} of ${allowance.activePerUser.max} active campaigns used`
        : null;
    return (
      <>
        <NewCampaignTile onClick={onWizardOpen} />
        <ImportCampaignTile onImported={onImported} onError={onError} />
        {usageLine && (
          <p className="text-muted col-span-full" style={{ fontSize: 11, margin: 0 }}>
            {usageLine}
          </p>
        )}
      </>
    );
  }

  return (
    <div className="col-span-full space-y-2 text-sm text-slate-300" style={{ fontSize: 12.5 }}>
      <p style={{ margin: 0 }}>{CAMPAIGN_ALLOWANCE_REASON_COPY[allowance.reason] || 'Campaign creation is currently restricted on this server.'}</p>
      {allowance.reason === 'policy_requires_approval' && (
        <>
          {allowance.hasPendingRequest ? (
            <p className="text-muted" style={{ margin: 0 }}>
              Your request is pending review by a server admin.
            </p>
          ) : (
            <Btn density="compact" className="text-xs" onClick={() => void requestAccess()} disabled={requesting}>
              {requesting ? 'Requesting…' : 'Request organizer access'}
            </Btn>
          )}
        </>
      )}
      {requestError && <ErrorNote message={requestError} />}
    </div>
  );
}

function CampaignTile({
  campaign,
  role,
  href,
  dashboardHref,
  archived,
  onNavigate,
}: {
  campaign: Campaign;
  role: string | null;
  /** Resume target — equivalent module or last safe route (issue #760). */
  href: string;
  /** Explicit Dashboard affordance; always the campaign root. */
  dashboardHref: string;
  archived?: boolean;
  onNavigate?: (event: { preventDefault(): void }) => void;
}) {
  return (
    <Card
      density="compact"
      elev="sm"
      flush
      className="text-left overflow-hidden flex flex-col gap-0"
      style={archived ? { opacity: 0.72 } : undefined}
    >
      <Link
        to={href}
        onClick={onNavigate}
        className="text-left overflow-hidden flex-1"
        style={{ color: 'inherit', textDecoration: 'none' }}
      >
        <CampaignCover
          campaignId={campaign.id}
          name={campaign.name}
          variant="tile"
          archived={archived}
        />
        <div className="flex flex-col gap-2.5" style={{ padding: '14px 16px 12px' }}>
          <div>
            <div className="card-title" style={{ fontSize: 16 }}>{campaign.name}</div>
            <div className="flex gap-1.5 flex-wrap" style={{ marginTop: 6 }}>
              <Chip variant={statusVariant(campaign.status)}>{campaign.status}</Chip>
              {archived && <Chip variant="private">read-only</Chip>}
              {role && (
                <Chip variant="dm">{role === 'dm' ? 'DM' : role === 'player' ? 'Player' : 'Viewer'}</Chip>
              )}
            </div>
          </div>
          {campaign.description && (
            <p className="text-muted line-clamp-2" style={{ fontSize: 11.5, margin: 0 }}>
              {campaign.description}
            </p>
          )}
          <div className="text-muted" style={{ fontSize: 11.5 }}>
            {formatCampaignSessionPosition(campaign)}
          </div>
        </div>
      </Link>
      <div style={{ padding: '0 12px 12px' }}>
        <Link
          to={dashboardHref}
          onClick={onNavigate}
          className="cf-btn cf-btn-ghost cf-density-compact text-xs inline-flex w-full justify-center no-underline"
        >
          Dashboard
        </Link>
      </div>
    </Card>
  );
}



/**
 * Campaign Trash (issue #116) — the recoverable other half of the now-soft DELETE.
 * Lists the caller's trashed campaigns with Restore (un-delete) and the deliberate
 * Delete permanently (purge: hard-cascade + on-disk wipe, gated behind a confirm).
 * Fetches its own list lazily; on restore it calls the parent `onChanged` so the main
 * hub grid picks the campaign back up.
 */
function TrashSection({ onChanged }: { onChanged: () => void | Promise<void> }) {
  const [trashed, setTrashed] = useState<Campaign[]>([]);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [purgeTarget, setPurgeTarget] = useState<Campaign | null>(null);
  const [filesPendingNotice, setFilesPendingNotice] = useState<string | null>(null);

  async function load() {
    try {
      setTrashed(await api.get<Campaign[]>(`${API}/campaigns/trash`));
    } catch {
      /* trash is a soft feature — a fetch hiccup just hides the section */
    }
  }
  useEffect(() => {
    void load();
  }, []);

  async function restore(c: Campaign) {
    setBusyId(c.id);
    setError(null);
    try {
      await api.post(`${API}/campaigns/${c.id}/restore`);
      setTrashed((prev) => prev.filter((x) => x.id !== c.id));
      await onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't restore campaign.");
    } finally {
      setBusyId(null);
    }
  }

  async function purge(c: Campaign) {
    setBusyId(c.id);
    setError(null);
    setFilesPendingNotice(null);
    try {
      const outcome = await api.delete<PermanentDeletionResult>(`${API}/campaigns/${c.id}/purge`, {
        json: { confirm: 'PURGE' },
      });
      setTrashed((prev) => prev.filter((x) => x.id !== c.id));
      if (outcome.filesPending) {
        setFilesPendingNotice(
          `“${c.name}” is gone from the database, but some uploaded files could not be erased from disk yet. A server admin can finish cleanup under Storage.`,
        );
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't permanently delete campaign.");
    } finally {
      setBusyId(null);
      setPurgeTarget(null);
    }
  }

  if (trashed.length === 0) return null;

  return (
    <>
      <div style={{ marginTop: 10 }}>
        <h4 style={{ margin: 0, color: 'var(--color-neutral-300)' }}>Trash</h4>
        <p className="text-muted" style={{ margin: '4px 0 0', fontSize: 12.5 }}>
          Deleted campaigns are kept here — every note, session and uploaded file is intact.
          Restore one, or delete it permanently to reclaim its space.
        </p>
      </div>
      <div className="flex flex-col gap-2">
        {trashed.map((c) => (
          <Card key={c.id} density="compact" elev="sm" className="flex items-center gap-3" style={{ opacity: 0.85 }}>
            <div className="flex-1 min-w-0">
              <div className="card-title" style={{ fontSize: 14 }}>{c.name}</div>
              <div className="text-muted" style={{ fontSize: 11.5 }}>
                Deleted {timeAgo(c.deletedAt)}
              </div>
            </div>
            <button
              className="btn btn-secondary"
              style={{ fontSize: 12.5 }}
              disabled={busyId === c.id}
              onClick={() => void restore(c)}
            >
              {busyId === c.id ? 'Working…' : 'Restore'}
            </button>
            <button
              className="btn btn-ghost btn-danger"
              style={{ fontSize: 12.5 }}
              disabled={busyId === c.id}
              onClick={() => setPurgeTarget(c)}
            >
              Delete permanently
            </button>
          </Card>
        ))}
      </div>
      {error && <ErrorNote message={error} />}
      {filesPendingNotice && (
        <p className="text-muted" style={{ margin: '8px 0 0', fontSize: 12.5 }}>
          {filesPendingNotice}{' '}
          <Link to="/admin/storage#fs-cleanup" style={{ color: 'var(--color-accent-400)' }}>
            Open Storage
          </Link>
        </p>
      )}
      {purgeTarget && (
        <ConfirmDialog
          title={`Permanently delete "${purgeTarget.name}"?`}
          body={
            <p style={{ margin: 0 }}>
              This permanently removes every database row for this campaign. Uploaded files are erased from
              disk as part of the same operation when the filesystem allows; if cleanup fails, the server
              keeps retrying and Storage shows what is still pending.
            </p>
          }
          confirmLabel="Delete permanently"
          busy={busyId === purgeTarget.id}
          onConfirm={() => void purge(purgeTarget)}
          onCancel={() => setPurgeTarget(null)}
        />
      )}
    </>
  );
}

export function HomePage() {
  useTimeTick();
  const { t } = useTranslation();
  const { me, roleIn, refresh: refreshAuth } = useAuth();
  const { campaigns, loading, error, refresh } = useCampaigns();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const [justCreated, setJustCreated] = useState<Campaign[]>([]);
  const [wizardOpen, setWizardOpen] = useState(() => searchParams.get('newCampaign') === '1');
  const [importError, setImportError] = useState<string | null>(null);
  const [filters, setFilters] = useState<CampaignChooserFilters>({
    query: '',
    role: 'all',
    status: 'all',
  });

  // Issue #851 — the caller's effective campaign-creation allowance, fetched once
  // (and refreshed after a create/import/request) so the wizard/import entry
  // points can show real numbers or a blocked notice before the caller commits to
  // the flow. Display aid only — the server re-enforces this regardless.
  const [allowance, setAllowance] = useState<CampaignAllowance | null>(null);
  const refreshAllowance = useCallback(() => {
    void api
      .get<CampaignAllowance>(`${API}/campaigns/allowance`)
      .then(setAllowance)
      .catch(() => setAllowance(null));
  }, []);
  useEffect(() => {
    refreshAllowance();
  }, [refreshAllowance]);

  const sourcePath = switchFromPath(location.state);

  function closeWizard() {
    setWizardOpen(false);
    if (searchParams.get('newCampaign') === '1') {
      const next = new URLSearchParams(searchParams);
      next.delete('newCampaign');
      setSearchParams(next, { replace: true });
    }
  }

  const allCampaigns = useMemo(
    () => [...campaigns, ...justCreated.filter((c) => !campaigns.some((x) => x.id === c.id))],
    [campaigns, justCreated],
  );
  const chooserItems = useMemo(
    () =>
      allCampaigns
        .filter((c) => !c.deletedAt)
        .map((campaign) => ({ campaign, role: roleIn(campaign.id) }))
        // Expired / removed memberships: roleIn is null — hide from the chooser.
        .filter((item) => item.role != null),
    [allCampaigns, roleIn],
  );

  const accessibleIds = useMemo(() => new Set(chooserItems.map((item) => item.campaign.id)), [chooserItems]);

  const recentIds = me ? listRecentCampaignIds(me.user.id, accessibleIds) : [];

  const filtered = useMemo(
    () => filterChooserCampaigns(chooserItems, filters),
    [chooserItems, filters],
  );

  const recentItems = recentIds
    .map((id) => chooserItems.find((item) => item.campaign.id === id))
    .filter((item): item is NonNullable<typeof item> => item != null)
    .filter((item) => filterChooserCampaigns([item], filters).length > 0)
    .slice(0, 6);
  const recentIdSet = new Set(recentItems.map((item) => item.campaign.id));

  // When status filter is "all", keep the active/archive split. A specific
  // status filter collapses into one list so paused/completed stay findable.
  // Recent tiles are omitted from the main grids to avoid duplicate cards.
  const showArchiveSplit = filters.status === 'all';
  const activeCampaigns = (showArchiveSplit
    ? filtered.filter((item) => item.campaign.status === 'active')
    : filtered
  ).filter((item) => !recentIdSet.has(item.campaign.id));
  const archivedCampaigns = (showArchiveSplit
    ? filtered.filter((item) => item.campaign.status !== 'active')
    : []
  ).filter((item) => !recentIdSet.has(item.campaign.id));

  function hrefFor(campaign: Campaign, role: Role | null, preferDashboard = false): string {
    if (!me || role == null) return campaignDashboardPath(campaign.id);
    return resolveCampaignSwitchTarget({
      targetCampaignId: campaign.id,
      role,
      campaignAccessible: !campaign.deletedAt,
      sourcePath,
      lastSafeRoute: getLastSafeCampaignRoute(me.user.id, campaign.id, role),
      preferDashboard,
    });
  }

  function onChooseCampaign(event: { preventDefault(): void }): void {
    if (!confirmDiscardUnsavedWork(t('common.leaveUnsaved.campaign'))) event.preventDefault();
  }

  async function onCampaignCreated(c: Campaign) {
    setJustCreated((prev) => [...prev, c]);
    // Refresh the campaign list (drives Layout's access gate) AND auth
    // memberships (drives roleIn / DM nav) BEFORE navigating. Navigating first
    // raced the refetch: Layout's stale-access check ran against the old list,
    // failed to find the just-created campaign, and latched the "You no longer
    // have access to this campaign" lock screen for that id until a hard
    // refresh (issue #103). allSettled so an API hiccup on one refresh still
    // lets us proceed rather than trapping the user on the wizard.
    await Promise.allSettled([refresh(), refreshAuth()]);
    refreshAllowance();
    closeWizard();
    navigate(`/c/${c.id}`);
  }

  if (wizardOpen) {
    return <NewCampaignWizard onClose={closeWizard} onCreated={onCampaignCreated} />;
  }

  const filtersActive = filters.query.trim() !== '' || filters.role !== 'all' || filters.status !== 'all';

  return (
    <div className="w-full max-w-[960px] mx-auto px-5 pt-7 pb-12 flex flex-col gap-4.5 cf-authed-shell">
      <div>
        <PageTitle style={{ margin: 0 }}>{t('home.title')}</PageTitle>
        <p className="text-muted" style={{ margin: '4px 0 0', fontSize: 13 }}>
          Everything on this server, one sign-in. Roles are per campaign. Opening a
          campaign resumes the matching module or your last place there.
        </p>
      </div>

      {loading ? (
        <Card>
          <Skeleton lines={4} />
        </Card>
      ) : error ? (
        <ErrorNote message="Couldn't reach the server to load your campaigns." onRetry={() => void refresh()} />
      ) : allCampaigns.length === 0 ? (
        <div className="max-w-md space-y-4">
          <EmptyState icon="candle-flame" title="No campaigns yet — light the first fire." />
          <p className="text-muted" style={{ fontSize: 12.5, margin: 0 }}>
            New here as a player? Follow a campaign invite, or ask a DM or server admin to add your account — no
            need to create a campaign.
          </p>
          <CampaignCreationEntryPoints
            allowance={allowance}
            onWizardOpen={() => setWizardOpen(true)}
            onImported={onCampaignCreated}
            onError={(m) => setImportError(m)}
            onRequestFiled={refreshAllowance}
          />
          {importError && <ErrorNote message={importError} />}
        </div>
      ) : (
        <>
          <div
            className="flex flex-col gap-2.5 sm:flex-row sm:flex-wrap sm:items-end"
            role="search"
            aria-label="Filter campaigns"
          >
            <label className="flex flex-col gap-1 flex-1 min-w-[180px]" style={{ fontSize: 12.5 }}>
              <span className="text-muted">Search</span>
              <input
                type="search"
                value={filters.query}
                onChange={(e) => setFilters((prev) => ({ ...prev, query: e.target.value }))}
                placeholder="Name or description"
                className="input"
                style={{ minHeight: 40 }}
              />
            </label>
            <label className="flex flex-col gap-1" style={{ fontSize: 12.5, minWidth: 140 }}>
              <span className="text-muted">Role</span>
              <select
                value={filters.role}
                onChange={(e) =>
                  setFilters((prev) => ({
                    ...prev,
                    role: e.target.value as CampaignChooserFilters['role'],
                  }))
                }
                className="input"
                style={{ minHeight: 40 }}
              >
                <option value="all">All roles</option>
                <option value="dm">DM</option>
                <option value="player">Player</option>
                <option value="viewer">Viewer</option>
              </select>
            </label>
            <label className="flex flex-col gap-1" style={{ fontSize: 12.5, minWidth: 140 }}>
              <span className="text-muted">Status</span>
              <select
                value={filters.status}
                onChange={(e) =>
                  setFilters((prev) => ({
                    ...prev,
                    status: e.target.value as CampaignChooserFilters['status'],
                  }))
                }
                className="input"
                style={{ minHeight: 40 }}
              >
                <option value="all">All statuses</option>
                <option value="active">Active</option>
                <option value="paused">Paused</option>
                <option value="completed">Completed</option>
              </select>
            </label>
          </div>

          {recentItems.length > 0 && (
            <section aria-labelledby="recent-campaigns-heading">
              <h4 id="recent-campaigns-heading" style={{ margin: '0 0 8px', color: 'var(--color-neutral-300)' }}>
                Recent
              </h4>
              <div
                className="grid gap-3.5"
                style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(270px, 1fr))' }}
              >
                {recentItems.map(({ campaign, role }) => (
                  <CampaignTile
                    key={`recent-${campaign.id}`}
                    campaign={campaign}
                    role={role}
                    href={hrefFor(campaign, role)}
                    dashboardHref={campaignDashboardPath(campaign.id)}
                    archived={campaign.status !== 'active'}
                    onNavigate={onChooseCampaign}
                  />
                ))}
              </div>
            </section>
          )}

          <div
            className="grid gap-3.5"
            style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(270px, 1fr))' }}
            data-testid="home-campaign-grid"
          >
            {activeCampaigns.map(({ campaign, role }) => (
              <CampaignTile
                key={campaign.id}
                campaign={campaign}
                role={role}
                href={hrefFor(campaign, role)}
                dashboardHref={campaignDashboardPath(campaign.id)}
                archived={campaign.status !== 'active'}
                onNavigate={onChooseCampaign}
              />
            ))}
            {!filtersActive && (
              <CampaignCreationEntryPoints
                allowance={allowance}
                onWizardOpen={() => setWizardOpen(true)}
                onImported={onCampaignCreated}
                onError={(m) => setImportError(m)}
                onRequestFiled={refreshAllowance}
              />
            )}
          </div>
          {filtersActive && filtered.length === 0 && (
            <p className="text-muted" style={{ fontSize: 13, margin: 0 }}>
              No campaigns match these filters.
            </p>
          )}
          {importError && <ErrorNote message={importError} />}

          {archivedCampaigns.length > 0 && (
            <>
              <div style={{ marginTop: 10 }}>
                <h4 style={{ margin: 0, color: 'var(--color-neutral-300)' }}>Archive</h4>
                <p className="text-muted" style={{ margin: '4px 0 0', fontSize: 12.5 }}>
                  Paused and completed campaigns are read-only until a DM sets them back to active.
                </p>
              </div>
              <div
                className="grid gap-3.5"
                style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(270px, 1fr))' }}
              >
                {archivedCampaigns.map(({ campaign, role }) => (
                  <CampaignTile
                    key={campaign.id}
                    campaign={campaign}
                    role={role}
                    href={hrefFor(campaign, role)}
                    dashboardHref={campaignDashboardPath(campaign.id)}
                    archived
                    onNavigate={onChooseCampaign}
                  />
                ))}
              </div>
            </>
          )}

          <TrashSection onChanged={async () => { await Promise.allSettled([refresh(), refreshAuth()]); }} />
        </>
      )}
    </div>
  );
}
