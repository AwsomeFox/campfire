/**
 * App router. Feature pages beyond auth/home are owned by other devs and
 * imported lazily so a missing/broken module only breaks its own route
 * (caught by RouteErrorBoundary) rather than the whole app at build time.
 */
import { Fragment, lazy, Suspense, type ReactNode } from 'react';
import { createBrowserRouter, useParams } from 'react-router-dom';
import { Layout } from './Layout';
import { AuthedLayout } from './AuthedLayout';
import { RouteErrorBoundary } from './RouteErrorBoundary';
import { SkeletonRoute } from '../components/ui';
import { SetupPage } from '../features/auth/SetupPage';
import { LoginPage } from '../features/auth/LoginPage';
import { OidcRecoveryPage } from '../features/auth/OidcRecoveryPage';
import { SignupPage } from '../features/auth/SignupPage';
import { ResetPasswordPage } from '../features/auth/ResetPasswordPage';
import { JoinPage } from '../features/auth/JoinPage';
import { HomePage } from '../features/home/HomePage';
import { NotFoundPage } from '../features/home/NotFoundPage';
import { PUBLIC_BASE } from '../lib/public-base';

/**
 * Starts the page afresh when its address names another entry or campaign: a question, an "Undo" bar
 * or a form left open for one of them must not act on the next.
 */
function PerEntry({ children }: { children: ReactNode }) {
  return <Fragment key={Object.values(useParams()).join('/')}>{children}</Fragment>;
}

/** `staysMounted`: the page keeps its live connection for the next fight or campaign, and clears the rest itself. */
function lazyPage(loader: Parameters<typeof lazy>[0], { staysMounted = false } = {}) {
  const LazyComponent = lazy(loader);
  return (
    <RouteErrorBoundary>
      <Suspense
        fallback={<SkeletonRoute lines={5} />}
      >
        {staysMounted ? <LazyComponent /> : <PerEntry><LazyComponent /></PerEntry>}
      </Suspense>
    </RouteErrorBoundary>
  );
}

function page(element: ReactNode) {
  return <RouteErrorBoundary>{element}</RouteErrorBoundary>;
}

export const router = createBrowserRouter(
  [
  {
    path: '/setup',
    element: page(<SetupPage />),
  },
  {
    path: '/login',
    element: page(<LoginPage />),
  },
  {
    path: '/login/sso-error',
    element: page(<OidcRecoveryPage />),
  },
  {
    path: '/signup',
    element: page(<SignupPage />),
  },
  {
    path: '/reset-password',
    element: page(<ResetPasswordPage />),
  },
  {
    // Invite landing page — public on purpose: the invited person has no account yet.
    path: '/join/:code',
    element: page(<JoinPage />),
  },
  {
    // Public read-only recap share link — no auth, outside AuthedLayout on purpose.
    path: '/share/:token',
    element: lazyPage(() => import('../features/sessions/SharedRecapPage')),
  },
  {
    // Public read-only Player Display cast link. The URL carries an expiring cast
    // capability; the page fetches only server-redacted cast endpoints.
    path: '/cast/:campaignId/:token',
    element: lazyPage(() => import('../features/screen/PlayerDisplayPage')),
  },
  {
    element: <AuthedLayout />,
    children: [
      {
        // Cast-to-TV player display (issue #60). Authed (members only) but mounted
        // OUTSIDE the app chrome so it fills the screen with no sidebar/tabbar.
        // The page renders only player-safe, secret-free data (see playerSafe.ts).
        path: '/c/:campaignId/screen',
        element: lazyPage(() => import('../features/screen/PlayerDisplayPage')),
      },
      {
        element: <Layout />,
        children: [
          { path: '/', element: page(<HomePage />) },
          {
            path: '/c/:campaignId',
            element: lazyPage(() => import('../features/dashboard/DashboardPage')),
          },
          {
            path: '/c/:campaignId/quests',
            element: lazyPage(() => import('../features/quests/QuestListPage')),
          },
          {
            path: '/c/:campaignId/quests/:questId',
            element: lazyPage(() => import('../features/quests/QuestPage')),
          },
          {
            path: '/c/:campaignId/storylines',
            element: lazyPage(() => import('../features/storylines/StorylinesPage')),
          },
          {
            path: '/c/:campaignId/npcs',
            element: lazyPage(() => import('../features/npcs/NpcListPage')),
          },
          {
            path: '/c/:campaignId/npcs/:npcId',
            element: lazyPage(() => import('../features/npcs/NpcPage')),
          },
          {
            path: '/c/:campaignId/factions',
            element: lazyPage(() => import('../features/factions/FactionListPage')),
          },
          {
            path: '/c/:campaignId/factions/:factionId',
            element: lazyPage(() => import('../features/factions/FactionPage')),
          },
          {
            path: '/c/:campaignId/locations',
            element: lazyPage(() => import('../features/locations/LocationListPage')),
          },
          {
            path: '/c/:campaignId/locations/:locationId',
            element: lazyPage(() => import('../features/locations/LocationPage')),
          },
          {
            path: '/c/:campaignId/party',
            element: lazyPage(() => import('../features/characters/PartyPage')),
          },
          {
            path: '/c/:campaignId/characters/:characterId',
            element: lazyPage(() => import('../features/characters/CharacterPage')),
          },
          {
            path: '/c/:campaignId/inventory',
            element: lazyPage(() => import('../features/inventory/InventoryPage')),
          },
          {
            path: '/c/:campaignId/sessions',
            element: lazyPage(() => import('../features/sessions/SessionsPage')),
          },
          {
            path: '/c/:campaignId/timeline',
            element: lazyPage(() => import('../features/timeline/TimelinePage')),
          },
          {
            path: '/c/:campaignId/session-zero',
            element: lazyPage(() => import('../features/session-zero/SessionZeroPage')),
          },
          {
            path: '/c/:campaignId/encounters',
            element: lazyPage(() => import('../features/encounters/EncounterListPage')),
          },
          {
            path: '/c/:campaignId/encounters/:encounterId',
            element: lazyPage(() => import('../features/encounters/RunSessionPage'), { staysMounted: true }),
          },
          {
            // Player-facing AI-DM Table (issue #339) — the shared transcript + composer
            // where a Driver-mode session with the AI DM is actually played.
            path: '/c/:campaignId/table',
            element: lazyPage(() => import('../features/ai-dm/AiTablePage'), { staysMounted: true }),
          },
          {
            path: '/c/:campaignId/search',
            element: lazyPage(() => import('../features/search/SearchPage')),
          },
          {
            path: '/c/:campaignId/notes',
            element: lazyPage(() => import('../features/notes/MyNotesPage')),
          },
          {
            path: '/c/:campaignId/inbox',
            element: lazyPage(() => import('../features/notes/InboxPage')),
          },
          {
            path: '/c/:campaignId/members',
            element: lazyPage(() => import('../features/admin/MembersPage')),
          },
          {
            path: '/c/:campaignId/audit',
            element: lazyPage(() => import('../features/admin/CampaignAuditPage')),
          },
          {
            path: '/c/:campaignId/proposals',
            element: lazyPage(() => import('../features/proposals/ProposalsPage')),
          },
          {
            // Moderation queue (issue #601). Reachable by any member: a DM sees the
            // campaign queue, anyone else sees only the reports they filed. The split
            // is decided server-side, so there is nothing role-specific to gate here.
            path: '/c/:campaignId/moderation',
            element: lazyPage(() => import('../features/moderation/ModerationQueuePage')),
          },
          {
            path: '/c/:campaignId/compendium',
            element: lazyPage(() => import('../features/compendium/CompendiumPage')),
          },
          {
            path: '/c/:campaignId/compendium/:entryId',
            element: lazyPage(() => import('../features/compendium/ReaderPage')),
          },
          {
            path: '/c/:campaignId/library',
            element: lazyPage(() => import('../features/library/CampaignLibraryPage')),
          },
          {
            path: '/c/:campaignId/settings',
            element: lazyPage(() => import('../features/settings/CampaignSettingsPage')),
          },
          {
            // Per-campaign Trash (issue #269) — soft-deleted entities, restorable.
            path: '/c/:campaignId/trash',
            element: lazyPage(() => import('../features/trash/TrashPage')),
          },
          {
            path: '/admin',
            element: lazyPage(() => import('../features/admin/AdminPage')),
          },
          {
            // Server-admin campaign catalog (issue #587). Spans every campaign on the
            // server, including ones the operator is not a member of — metadata only,
            // and server-paged, unlike the member-scoped tile grid on HomePage.
            path: '/admin/campaigns',
            element: lazyPage(() => import('../features/admin/AdminCatalogPage')),
          },
          {
            // /admin/* sub-pages (issue #350) — each re-parents a slice of the
            // cards that used to all stack on the single /admin overview page.
            path: '/admin/users',
            element: lazyPage(() => import('../features/admin/AdminUsersPage')),
          },
          {
            path: '/admin/rules',
            element: lazyPage(() => import('../features/admin/AdminRulesPage')),
          },
          {
            path: '/admin/ai',
            element: lazyPage(() => import('../features/admin/AdminAiPage')),
          },
          {
            path: '/admin/auth',
            element: lazyPage(() => import('../features/admin/AdminAuthPage')),
          },
          {
            path: '/admin/storage',
            element: lazyPage(() => import('../features/admin/AdminStoragePage')),
          },
          {
            path: '/admin/reports',
            element: lazyPage(() => import('../features/admin/AdminReportsPage')),
          },
          {
            path: '/admin/audit',
            element: lazyPage(() => import('../features/admin/AdminAuditPage')),
          },
          {
            path: '/tokens',
            element: lazyPage(() => import('../features/admin/TokensPage')),
          },
          {
            path: '/notifications',
            element: lazyPage(() => import('../features/notifications/NotificationsPage')),
          },
          {
            path: '/c/:campaignId/notifications',
            element: lazyPage(() => import('../features/notifications/NotificationsPage')),
          },
          {
            path: '/preferences',
            element: lazyPage(() => import('../features/preferences/PreferencesPage')),
          },
          {
            path: '/glossary',
            element: lazyPage(() => import('../features/glossary/GlossaryPage')),
          },
          {
            // Open-content attributions (issue #302) — game-icons.net CC-BY credits.
            path: '/credits',
            element: lazyPage(() => import('../features/credits/CreditsPage')),
          },
          {
            path: '*',
            element: page(<NotFoundPage />),
          },
        ],
      },
    ],
  },
],
  // Reverse-proxy subpath support (issue #798): the router treats the configured
  // PUBLIC_BASE as its basename so deep links/refreshes/`<Link to>`s all resolve
  // under e.g. /campfire/... The proxy strips the prefix before forwarding, so
  // the server is never aware of it. PUBLIC_BASE defaults to '/' (no basename),
  // preserving the pre-#798 root deployment.
  { basename: PUBLIC_BASE === '/' ? undefined : PUBLIC_BASE },
);
