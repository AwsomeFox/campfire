import type { TFunction } from 'i18next';
import type { GlossaryTermId } from '../features/glossary/glossaryTerms';

export type NavItem = {
  key: string;
  label: string;
  to?: string;
  soon?: boolean;
  badge?: number;
  termId?: GlossaryTermId;
};

/** The places of a campaign. Review and Settings exist for the DM only. */
export type NavGroupKey = 'home' | 'play' | 'party' | 'world' | 'journal' | 'review' | 'settings';

/** One place: choosing it opens its first page. */
export type NavGroup = {
  key: NavGroupKey;
  label: string;
  items: NavItem[];
  /** What waits for the DM in this place. */
  badge?: number;
};

/** Places with their own button in the phone's bottom bar. The More sheet holds the others. */
const PHONE_BAR_PLACES: ReadonlySet<NavGroupKey> = new Set(['home', 'play', 'party', 'world', 'journal']);

export function buildCampaignNavGroups(
  t: TFunction,
  campaignId: number,
  opts: {
    isDm: boolean;
    canCast: boolean;
    /** The campaign's AI runs the game (see `aiRunsGame`), so its table gets a link. */
    aiRunsGame?: boolean;
    inboxCount: number;
    pendingProposals: number;
    trashCount: number;
  },
): NavGroup[] {
  const base = `/c/${campaignId}`;
  const { isDm, canCast, aiRunsGame = false, inboxCount, pendingProposals, trashCount } = opts;

  const groups: NavGroup[] = [
    {
      key: 'home',
      label: t('nav.placeHome'),
      items: [
        { key: 'dashboard', label: t('nav.overview'), to: base },
        { key: 'session-zero', label: t('nav.sessionZero'), to: `${base}/session-zero`, termId: 'sessionZero' },
      ],
    },
    {
      key: 'play',
      label: t('nav.placePlay'),
      items: [
        { key: 'encounters', label: t('nav.encounters'), to: `${base}/encounters` },
        ...(aiRunsGame ? [{ key: 'ai-table', label: t('nav.aiTable'), to: `${base}/table` }] : []),
        ...(canCast ? [{ key: 'screen', label: t('nav.playerDisplay'), to: `${base}/screen?from=${base}/encounters` }] : []),
        { key: 'compendium', label: t('nav.compendium'), to: `${base}/compendium`, termId: 'compendium' },
      ],
    },
    {
      key: 'party',
      label: t('nav.placeParty'),
      items: [
        { key: 'party', label: t('nav.characters'), to: `${base}/party` },
        { key: 'inventory', label: t('nav.inventory'), to: `${base}/inventory` },
      ],
    },
    {
      key: 'world',
      label: t('nav.placeWorld'),
      items: [
        { key: 'quests', label: t('nav.quests'), to: `${base}/quests` },
        { key: 'world', label: t('nav.locations'), to: `${base}/locations` },
        { key: 'npcs', label: t('nav.npcs'), to: `${base}/npcs` },
        { key: 'factions', label: t('nav.factions'), to: `${base}/factions` },
        ...(isDm ? [{ key: 'storylines', label: t('nav.storylines'), to: `${base}/storylines`, termId: 'storylines' as const }] : []),
      ],
    },
    {
      key: 'journal',
      label: t('nav.placeJournal'),
      items: [
        { key: 'sessions', label: t('nav.sessions'), to: `${base}/sessions` },
        { key: 'timeline', label: t('nav.timeline'), to: `${base}/timeline` },
        { key: 'notes', label: t('nav.myNotes'), to: `${base}/notes` },
        ...(isDm ? [] : [{ key: 'proposals', label: t('nav.myProposals'), to: `${base}/proposals`, termId: 'proposals' as const }]),
      ],
    },
  ];
  if (!isDm) return groups;

  return [
    ...groups,
    {
      key: 'review',
      label: t('nav.placeReview'),
      badge: pendingProposals + inboxCount,
      items: [
        { key: 'proposals', label: t('nav.proposals'), to: `${base}/proposals`, badge: pendingProposals, termId: 'proposals' },
        { key: 'inbox', label: t('nav.scribeInbox'), to: `${base}/inbox`, badge: inboxCount, termId: 'scribe' },
        // Issue #601 — the DM's abuse-report queue.
        { key: 'moderation', label: t('nav.moderation'), to: `${base}/moderation` },
      ],
    },
    {
      key: 'settings',
      label: t('nav.placeSettings'),
      items: [
        { key: 'settings', label: t('nav.campaignSettings'), to: `${base}/settings` },
        { key: 'members', label: t('nav.members'), to: `${base}/members` },
        { key: 'audit', label: t('nav.auditLog'), to: `${base}/audit` },
        { key: 'trash', label: t('nav.trash'), to: `${base}/trash`, badge: trashCount },
        { key: 'library', label: t('nav.library'), to: `${base}/library` },
      ],
    },
  ];
}

/** Campaign pages about the person rather than the campaign, listed with their account. */
export function buildAccountNavItems(t: TFunction, campaignId: number, opts: { isDm: boolean }): NavItem[] {
  if (opts.isDm) return [];
  const base = `/c/${campaignId}`;
  return [
    // The DM's moderation route, which shows a non-DM only the reports they filed —
    // someone who reported abuse must be able to check whether anything happened.
    { key: 'moderation', label: t('nav.myReports'), to: `${base}/moderation` },
    // Issue #479 — player data rights: export and leave live on MembersPage.
    { key: 'membership', label: t('nav.yourData'), to: `${base}/members` },
  ];
}

/** Flat list of every campaign nav item (sidebar + tests). */
export function flattenNavGroups(groups: NavGroup[]): NavItem[] {
  return groups.flatMap((g) => g.items);
}

/** The places in the phone's bottom bar, in order. */
export function navGroupsForPhoneBar(groups: NavGroup[]): NavGroup[] {
  return groups.filter((group) => PHONE_BAR_PLACES.has(group.key));
}

/**
 * The places in the phone's More sheet: those without a button in the bottom bar. While a fight
 * runs, its Live button takes Play's slot, so the sheet lists Play's pages too.
 */
export function navGroupsForMoreSheet(groups: NavGroup[], opts: { liveFight: boolean }): NavGroup[] {
  return groups.filter((group) => !PHONE_BAR_PLACES.has(group.key) || (opts.liveFight && group.key === 'play'));
}

export function isActiveNavPath(pathname: string, to: string | undefined, campaignId?: number): boolean {
  if (!to) return false;
  const path = to.split('#')[0];
  if (path === `/c/${campaignId}` || path === '/admin') {
    return pathname === path;
  }
  return pathname.startsWith(path);
}

/** The place a page belongs to. Search, notifications and account pages belong to none. */
export function navPlaceForPath(groups: NavGroup[], pathname: string, campaignId: number): NavGroup | undefined {
  // Pages that are not under the address of a menu entry of their own (the AI table has one
  // only while the AI runs the game).
  const key: NavGroupKey | undefined = pathname.startsWith(`/c/${campaignId}/characters/`)
    ? 'party'
    : pathname === `/c/${campaignId}/table`
      ? 'play'
      : undefined;
  return groups.find((group) =>
    group.key === key || group.items.some((item) => isActiveNavPath(pathname, item.to, campaignId)));
}
