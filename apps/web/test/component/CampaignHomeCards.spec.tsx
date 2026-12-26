/** Cards on the campaign home page: where their links lead, and how they name things. */
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import type { CampaignCatchUp, CampaignSummary, SessionListItem } from '@campfire/schema';
import { Campaign } from '@campfire/schema';
import '../../src/i18n';
import { BookmarksPanel } from '../../src/features/dashboard/BookmarksPanel';
import { CatchUpPanel } from '../../src/features/dashboard/CatchUpPanel';
import { RecentPanel } from '../../src/features/dashboard/RecentPanel';
import { SessionLog } from '../../src/features/dashboard/SessionLog';
import { StatusHeader } from '../../src/features/dashboard/StatusHeader';
import { AT, refuse, renderAs, serve } from './support/appServer';
import { installBrowserStubs } from './support/browserStubs';

beforeAll(installBrowserStubs);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const DAY = 24 * 60 * 60 * 1000;
const hrefOf = (name: RegExp) => screen.getByRole('link', { name }).getAttribute('href');

function news(daysAgo: number) {
  const since = new Date(Date.now() - daysAgo * DAY).toISOString();
  serve({
    'GET /campaigns/1/catch-up': () => ({
      since,
      lastCaughtUpAt: since,
      totalCount: 4,
      truncated: false,
      quests: [{ kind: 'new', quest: { id: 1, title: 'Slay the dragon' } }],
      sessions: [{ kind: 'new', session: { id: 55, number: 3, title: 'The great battle' } }],
      timeline: [{ kind: 'changed', event: { id: 88, title: 'Comet sighted' } }],
      schedules: [{ kind: 'new', schedule: { id: 99, scheduledAt: AT, title: 'Game night' } }],
    } as unknown as CampaignCatchUp),
    'GET /campaigns/1/quests/changes': () => ({ since: null }),
  });
  renderAs('player', <CatchUpPanel campaignId={1} />);
}

test('each piece of news links to the thing itself', async () => {
  news(3);
  await screen.findByRole('region', { name: 'Since you were last here' });
  expect(hrefOf(/Slay the dragon/)).toBe('/c/1/quests/1#entity-quest-1');
  expect(hrefOf(/The great battle/)).toBe('/c/1/sessions?session=55#entity-session-55');
  expect(hrefOf(/Comet sighted/)).toBe('/c/1/timeline?event=88#entity-timeline-88');
  expect(hrefOf(/Game night/)).toBe('/c/1/sessions?tab=schedule&schedule=99#entity-scheduled_session-99');
});

test.each([[3, /campaign since 3d ago\.$/], [400, /campaign since [\d/]+\.$/]])('news of %d days says since when, once', async (days, words) => {
  news(days);
  expect((await screen.findByText(/^4 updates across the campaign/)).textContent).toMatch(words);
});

test.each([
  ['Bookmarks', '/me/bookmarks', BookmarksPanel],
  ['Recently viewed', '/me/recent', RecentPanel],
] as const)('%s takes no room while it is empty, and says when it could not be read', async (title, path, Panel) => {
  const item = { id: 1, entityType: 'quest', entityId: 4, label: 'Find the bell', visitedAt: AT };
  let answer: unknown = { items: [] };
  const server = serve({ [`GET ${path}`]: () => answer });
  const { unmount, container } = renderAs('player', <Panel campaignId={1} />);
  await waitFor(() => expect(server.to('GET', path)).toHaveLength(1));
  expect(container.textContent).toBe('');
  unmount();

  answer = refuse(500, 'The list is broken');
  const broken = renderAs('player', <Panel campaignId={1} />);
  expect(await screen.findByRole('alert')).toBeTruthy();
  broken.unmount();

  answer = { items: [item] };
  renderAs('player', <Panel campaignId={1} />);
  const panel = await screen.findByRole('region', { name: title });
  expect(within(panel).getByRole('link', { name: 'Find the bell' })).toBeTruthy();
});

test('removing the last bookmark takes the panel away', async () => {
  serve({ 'GET /me/bookmarks': () => ({ items: [{ id: 1, entityType: 'quest', entityId: 4, label: 'Find the bell' }] }) });
  renderAs('player', <BookmarksPanel campaignId={1} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Remove bookmark for Find the bell' }));
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Bookmarks' })).toBeNull());
});

test('a past session in the log opens that session', () => {
  serve({});
  const sessions = [{ id: 12, campaignId: 1, number: 1, title: 'Arrival', playedAt: AT, recapExcerpt: '' }] as unknown as SessionListItem[];
  renderAs('player', <SessionLog campaignId={1} sessions={sessions} inProgressSession={null} nextSession={null} scheduleSync="live" role="player" />);
  expect(hrefOf(/Arrival/)).toBe('/c/1/sessions?session=12#entity-session-12');
});

test('the danger level says that it is about the campaign, and explains itself to a player', () => {
  serve({});
  const campaign = Campaign.parse({ id: 1, name: 'Emberfall', dangerLevel: 'high', createdAt: AT, updatedAt: AT });
  const summary = { campaign, currentLocation: null } as unknown as CampaignSummary;
  renderAs('player', <StatusHeader campaignId={1} summary={summary} role="player" onChange={() => {}} />);
  const chip = screen.getByText('Campaign danger · High');
  fireEvent.click(within(chip.parentElement!).getByRole('button'));
  const help = screen.getByTestId('term-help-panel-dangerLevel').textContent;
  expect(help).toContain('Campaign danger level');
  expect(help).toContain('Everyone in the campaign');
});
