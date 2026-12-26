import { expect, test } from '@playwright/test';
import type { TFunction } from 'i18next';
import {
  buildAccountNavItems,
  buildAdminNavGroups,
  buildCampaignNavGroups,
  flattenNavGroups,
  isActiveNavPath,
  navGroupsForMoreSheet,
  navGroupsForPhoneBar,
  navPlaceForPath,
  navPlaceTo,
} from '../../src/app/campaignNav';

const t = ((key: string) => key) as TFunction;

const build = (isDm: boolean, extra: Partial<Parameters<typeof buildCampaignNavGroups>[2]> = {}) =>
  buildCampaignNavGroups(t, 42, {
    isDm, canCast: isDm, inboxCount: 0, pendingProposals: 0, openReports: 0, trashCount: 0, ...extra,
  });
const asTable = (groups: ReturnType<typeof build>) =>
  Object.fromEntries(groups.map((g) => [g.key, g.items.map((i) => i.key)]));

test.describe('campaign menu places (#2300)', () => {
  test('a DM has seven places, a player or viewer the first five', () => {
    const dm = build(true);
    expect(dm.map((g) => g.key)).toEqual(['home', 'play', 'party', 'world', 'journal', 'review', 'settings']);
    expect(asTable(dm)).toEqual({
      home: ['dashboard', 'session-zero'],
      play: ['encounters', 'screen', 'compendium'],
      party: ['party', 'inventory'],
      world: ['quests', 'world', 'npcs', 'factions', 'storylines'],
      journal: ['sessions', 'timeline', 'notes'],
      review: ['proposals', 'inbox', 'moderation'],
      settings: ['settings', 'members', 'audit', 'trash', 'library'],
    });
    expect(buildAccountNavItems(t, 42, { isDm: true })).toEqual([]);

    const member = build(false);
    expect(member.map((g) => g.key)).toEqual(['home', 'play', 'party', 'world', 'journal']);
    expect(asTable(member)).toEqual({
      home: ['dashboard', 'session-zero'],
      play: ['encounters', 'compendium'],
      party: ['party', 'inventory'],
      world: ['quests', 'world', 'npcs', 'factions'],
      journal: ['sessions', 'timeline', 'notes', 'proposals'],
    });
  });

  test('every address the old menu offered is still offered exactly once', () => {
    const everyone = ['', '/party', '/inventory', '/encounters', '/table', '/notes', '/quests', '/session-zero',
      '/compendium', '/locations', '/npcs', '/factions', '/sessions', '/timeline', '/proposals', '/moderation', '/members'];
    const dmOnly = ['/screen?from=/c/42/encounters', '/storylines', '/library', '/settings', '/inbox', '/trash', '/audit'];
    const offered = (isDm: boolean) =>
      [...flattenNavGroups(build(isDm, { aiRunsGame: true })), ...buildAccountNavItems(t, 42, { isDm })]
        .map((i) => i.to).sort();
    const at = (paths: string[]) => paths.map((p) => `/c/42${p}`).sort();
    expect(offered(true)).toEqual(at([...everyone, ...dmOnly]));
    // The Library is the one link a player loses; its address still works.
    expect(offered(false)).toEqual(at(everyone));
  });

  test('links the AI table for every role, and only while the AI runs the game', () => {
    for (const isDm of [true, false]) {
      const play = (aiRunsGame: boolean) => asTable(build(isDm, { aiRunsGame })).play;
      expect(play(true)).toContain('ai-table');
      expect(play(false)).not.toContain('ai-table');
    }
  });

  test('a non-DM finds my proposals in Journal, and my reports and your data with the account', () => {
    const journal = build(false).find((g) => g.key === 'journal');
    expect(journal?.items).toContainEqual(
      { key: 'proposals', label: 'nav.myProposals', to: '/c/42/proposals', termId: 'proposals' },
    );
    expect(buildAccountNavItems(t, 42, { isDm: false })).toEqual([
      // A player reaches the same route as "My reports" (issue #597) — their own
      // block/mute list, not the DM's moderation queue.
      { key: 'moderation', label: 'nav.myReports', to: '/c/42/moderation' },
      { key: 'membership', label: 'nav.yourData', to: '/c/42/members' },
    ]);
  });

  test('Review counts proposals, inbox items and reports; only the Trash link counts trash', () => {
    const groups = build(true, { inboxCount: 2, pendingProposals: 1, openReports: 4, trashCount: 5 });
    expect(groups.filter((g) => g.badge).map((g) => [g.key, g.badge])).toEqual([['review', 7]]);
    expect(flattenNavGroups(groups).filter((i) => i.badge).map((i) => [i.key, i.badge])).toEqual([
      ['proposals', 1], ['inbox', 2], ['moderation', 4], ['trash', 5],
    ]);
  });

  test('a place opens its first page, and Review the first tab where something waits (#2408)', () => {
    const opens = (counts: Parameters<typeof build>[1]) =>
      Object.fromEntries(build(true, counts).map((g) => [g.key, navPlaceTo(g)]));
    expect(opens({ trashCount: 5 })).toMatchObject({
      home: '/c/42', world: '/c/42/quests', review: '/c/42/proposals', settings: '/c/42/settings',
    });
    expect(opens({ inboxCount: 1, openReports: 1 }).review).toBe('/c/42/inbox');
    expect(opens({ openReports: 1 }).review).toBe('/c/42/moderation');
    expect(opens({ openReports: 1, pendingProposals: 1 }).review).toBe('/c/42/proposals');
  });

  test('every place is in the phone bar or in the More sheet, never in both', () => {
    for (const isDm of [true, false]) {
      const groups = build(isDm);
      const bar = navGroupsForPhoneBar(groups);
      const more = navGroupsForMoreSheet(groups, { liveFight: false });
      expect(bar.map((g) => g.key)).toEqual(['home', 'play', 'party', 'world', 'journal']);
      expect(more.map((g) => g.key)).toEqual(isDm ? ['review', 'settings'] : []);
      expect([...bar, ...more]).toEqual(groups);
      // Live takes the slot of Play during a fight.
      expect(navGroupsForMoreSheet(groups, { liveFight: true }).map((g) => g.key))
        .toEqual(isDm ? ['review', 'play', 'settings'] : ['play']);
    }
  });

  test('knows the place of every page', () => {
    const place = (isDm: boolean, path: string) => navPlaceForPath(build(isDm), path, 42)?.key;
    for (const isDm of [true, false]) {
      for (const group of build(isDm)) {
        for (const item of group.items.filter((i) => i.key !== 'screen')) {
          expect(place(isDm, item.to!), item.to).toBe(group.key);
          if (item.key !== 'dashboard') expect(place(isDm, `${item.to}/3`), `${item.to}/3`).toBe(group.key);
        }
      }
      expect(place(isDm, '/c/42/characters/3')).toBe('party');
      // The AI table keeps its place when the AI does not run the game and the menu has no link to it.
      expect(place(isDm, '/c/42/table')).toBe('play');
      expect(place(isDm, '/c/42/search')).toBeUndefined();
      expect(place(isDm, '/c/42/notifications')).toBeUndefined();
    }
    expect(place(false, '/c/42/library')).toBeUndefined();
    expect(place(false, '/c/42/members')).toBeUndefined();
  });

  test('isActiveNavPath marks dashboard exactly and children by prefix', () => {
    expect(isActiveNavPath('/c/5', '/c/5', 5)).toBe(true);
    expect(isActiveNavPath('/c/5/quests', '/c/5', 5)).toBe(false);
    expect(isActiveNavPath('/c/5/quests', '/c/5/quests', 5)).toBe(true);
    expect(isActiveNavPath('/c/5/quests/3', '/c/5/quests', 5)).toBe(true);
  });
});

test.describe('server admin menu places (#2358)', () => {
  const groups = buildAdminNavGroups(t);

  test('four places hold the nine pages, each with the address it had', () => {
    expect(groups.map((g) => [g.key, g.items.map((i) => i.to)])).toEqual([
      ['admin-overview', ['/admin', '/admin/campaigns', '/admin/reports']],
      ['admin-people', ['/admin/users', '/admin/auth']],
      ['admin-rules-ai', ['/admin/rules', '/admin/ai']],
      ['admin-data', ['/admin/storage', '/admin/audit']],
    ]);
  });

  test('knows the place of every page', () => {
    for (const group of groups) {
      for (const item of group.items) {
        expect(navPlaceForPath(groups, item.to!)?.key, item.to).toBe(group.key);
        expect(group.items.filter((i) => isActiveNavPath(item.to!, i.to)), item.to).toEqual([item]);
      }
    }
    expect(navPlaceForPath(groups, '/admin/unknown')).toBeUndefined();
  });
});
