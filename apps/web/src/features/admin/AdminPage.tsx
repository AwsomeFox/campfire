import { useTranslation } from 'react-i18next';
/**
 * Server admin overview — /admin (no campaignId; server-wide).
 *
 * Split per issue #350: this page used to stack all eleven admin cards into
 * one long scroll. It's now just the overview (metrics, a storage summary, the
 * 10 most recent audit entries, and quick links) — the full cards live on
 * their owning /admin/* sub-page:
 *   /admin/users   — UsersCard, ResetRequestsCard, SettingsCard
 *   /admin/campaigns — AdminCatalogPage (issue #587): the metadata catalog and bulk
 *                    lifecycle controls, spanning campaigns the operator is not a
 *                    member of. Its own page rather than a card here because it is
 *                    server-paged and needs the width.
 *   /admin/rules   — RulePacksCard
 *   /admin/ai      — AiConsoleCard
 *   /admin/auth    — OidcCard, TokensCard
 *   /admin/storage — StorageCard, BackupCard
 *   /admin/reports — reports a campaign's own DMs can't handle
 *   /admin/audit   — AuditLogCard (full log)
 * See router.tsx for the route registrations and `buildAdminNavGroups` for the four
 * places (issue #2358) that the menu and the links on this page share.
 */
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type { AuditEntry, StorageStats } from '@campfire/schema';
import { api, API, translateApiError } from '../../lib/api';
import { formatNumber, formatDateTime } from '../../lib/format';
import { Card, Skeleton, ErrorNote } from '../../components/ui';
import { MetricsCard } from './MetricsCard';
import { RequireServerAdmin } from './RequireServerAdmin';
import { GameIcon } from '../../components/GameIcon';
import { ActorRoleBadge } from './ActorRoleBadge';
import { UI_ICON_SIZE } from '../../lib/uiIcons';
import { PageHeader } from '../../components/PageHeader';
import { buildAdminNavGroups } from '../../app/campaignNav';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`;
}

/** Icon and hint for each page the overview links to; names and grouping come from the menu. */
const PAGE_HINTS: Record<string, { icon: string; hintKey: string }> = {
  'admin-campaigns': { icon: 'scroll-quill', hintKey: 'admin.overview.campaignsHint' },
  'admin-reports': { icon: 'scales', hintKey: 'admin.overview.reportsHint' },
  'admin-users': { icon: 'person', hintKey: 'admin.overview.usersHint' },
  'admin-auth': { icon: 'padlock', hintKey: 'admin.overview.authHint' },
  'admin-rules': { icon: 'spell-book', hintKey: 'admin.overview.rulesHint' },
  'admin-ai': { icon: 'robot-golem', hintKey: 'admin.overview.aiHint' },
  'admin-storage': { icon: 'database', hintKey: 'admin.overview.storageHint' },
  'admin-audit': { icon: 'scroll-unfurled', hintKey: 'admin.overview.auditHint' },
};

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="cf-inset p-2.5">
      <p className="text-[10px] uppercase tracking-widest text-secondary">{label}</p>
      <p className="text-sm font-bold text-white truncate" title={value}>
        {value}
      </p>
    </div>
  );
}

function StorageSummaryCard() {
  const { t } = useTranslation();
  const [stats, setStats] = useState<StorageStats | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setStats(await api.get<StorageStats>(`${API}/admin/storage`));
    } catch (err) {
      setError(translateApiError(err, t, { fallbackKey: 'errors.loadFailed' }));
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <Card className="space-y-3">
      <div className="flex items-center justify-between border-b border-slate-700 pb-2">
        <h2 className="font-bold text-white text-sm">Storage</h2>
        <Link to="/admin/storage" className="text-[11px] text-secondary hover:text-white">
          manage →
        </Link>
      </div>
      {error && <ErrorNote message={error} onRetry={load} />}
      {!stats ? (
        <Skeleton lines={2} />
      ) : (
        <div className="grid grid-cols-[repeat(auto-fit,minmax(7rem,1fr))] gap-2">
          <Stat label="On disk" value={formatBytes(stats.diskBytes)} />
          <Stat label="Attachments" value={formatNumber(stats.fileCount)} />
          <Stat label="Campaigns tracked" value={formatNumber(stats.campaigns.length)} />
        </div>
      )}
    </Card>
  );
}

function RecentAuditCard() {
  const { t } = useTranslation();
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const all = await api.get<AuditEntry[]>(`${API}/admin/audit`);
      setEntries(all.slice(0, 10));
    } catch (err) {
      setError(translateApiError(err, t, { fallbackKey: 'errors.loadFailed' }));
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <Card className="space-y-3">
      <div className="flex items-center justify-between border-b border-slate-700 pb-2">
        <h2 className="font-bold text-white text-sm">Recent admin activity</h2>
        <Link to="/admin/audit" className="text-[11px] text-secondary hover:text-white">
          full log →
        </Link>
      </div>
      {error && <p className="text-xs text-rose-400">{error}</p>}
      {!entries ? (
        <Skeleton lines={3} />
      ) : entries.length === 0 ? (
        <p className="text-xs text-secondary">No server-wide admin actions logged yet.</p>
      ) : (
        <ul className="divide-y divide-slate-800">
          {entries.map((e) => (
            <li key={e.id} className="py-1.5 flex items-center justify-between gap-3 text-xs">
              <span className="text-slate-300 truncate flex items-center gap-1.5">
                <code className="text-[11px] text-amber-400">{e.action}</code>
                <span className="text-secondary"> · {e.actor}</span>
                {/* #526: badge the actor's role so a privileged server-admin action
                    stands out from a campaign-DM's in the overview feed. */}
                <ActorRoleBadge role={e.actorRole} />
              </span>
              <span className="text-secondary whitespace-nowrap">{formatDateTime(e.createdAt)}</span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function QuickLinksCard() {
  const { t } = useTranslation();
  return (
    <Card className="space-y-4">
      <h2 className="font-bold text-white text-sm border-b border-slate-700 pb-2">{t('admin.overview.pagesHeading')}</h2>
      {buildAdminNavGroups(t).map((place) => (
        <section key={place.key} className="space-y-2" aria-labelledby={`${place.key}-pages`}>
          <p id={`${place.key}-pages`} className="text-[10px] font-bold text-secondary uppercase tracking-widest">{place.label}</p>
          <div className="grid sm:grid-cols-2 gap-2">
            {place.items.filter((item) => item.to !== '/admin').map((item) => (
              <Link key={item.key} to={item.to!} className="cf-inset cf-card-hover p-3 flex items-start gap-2.5">
                <span className="leading-none text-[var(--color-accent)]"><GameIcon slug={PAGE_HINTS[item.key].icon} size={UI_ICON_SIZE.md} /></span>
                <span>
                  <span className="block text-sm font-semibold text-white">{item.label}</span>
                  <span className="block text-[11px] text-secondary">{t(PAGE_HINTS[item.key].hintKey)}</span>
                </span>
              </Link>
            ))}
          </div>
        </section>
      ))}
    </Card>
  );
}

function AdminOverview() {
  const { t } = useTranslation();
  return (
    <div className="max-w-4xl cf-page space-y-5 pb-20 md:pb-10">
      <PageHeader title={t('nav.serverAdmin')} />
      <MetricsCard />
      <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
        <StorageSummaryCard />
        <RecentAuditCard />
      </div>
      <QuickLinksCard />
    </div>
  );
}

export default function AdminPage() {
  useTranslation();
  return (
    <RequireServerAdmin>
      <AdminOverview />
    </RequireServerAdmin>
  );
}
