/**
 * Going straight from one entry to another of the same kind, as the browser's list of visited pages
 * does it: what was open for the first one is gone, so that no answer goes to the second one.
 * The pages are mounted with the elements of the app's own routes. (Fights: RunSessionPage.fightLive.)
 */
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { createMemoryRouter, Outlet, RouterProvider, type RouteObject } from 'react-router-dom';
import { Character, Comment, Faction, Location, Npc, Quest, RuleEntry, TimelineEvent } from '@campfire/schema';
import i18n from '../../src/i18n';
import { router as appRouter } from '../../src/app/router';
import { AsMember, campaign, installBrowserStubs, refusal, stubServer, type SentRequest } from './support/fight';

beforeAll(installBrowserStubs);
afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await i18n.changeLanguage('en');
});

const AT = '2026-01-01T00:00:00.000Z';
const saved = { campaignId: 1, createdAt: AT, updatedAt: AT };
/** The words of the first entry are "First", those of the second "Second". */
const kinds = {
  npcs: (id: number, name: string) => Npc.parse({ id, name, ...saved }),
  factions: (id: number, name: string) => ({ ...Faction.parse({ id, name, ...saved }), members: [] }),
  quests: (id: number, title: string) => ({ ...Quest.parse({ id, title, ...saved }), objectives: [] }),
  locations: (id: number, name: string) => Location.parse({ id, name, status: 'explored', ...saved }),
  characters: (id: number, name: string) => Character.parse({ id, name, ...saved }),
};
type Kind = keyof typeof kinds;
const thread = {
  root: Comment.parse({ id: 90, entityType: 'npc', entityId: 5, parentId: null, authorUserId: '1', body: 'Remark on the first', ...saved }),
  replies: [], replyCount: 0, replyNextCursor: null, replyHasMore: false,
};

function elementOf(path: string, routes: RouteObject[] = appRouter.routes): ReactNode {
  for (const route of routes) {
    const found = route.path === path ? route.element : elementOf(path, route.children ?? []);
    if (found) return found;
  }
  return null;
}

async function open(routePath: string, path: string, routes: Parameters<typeof stubServer>[0] = {}) {
  const server = stubServer({
    'GET /campaigns': () => [campaign()],
    'GET /campaigns/1/notes': () => ({ items: [], nextCursor: null }),
    'GET /campaigns/2/notes': () => ({ items: [], nextCursor: null }),
    'GET /campaigns/1/comments': () => ({ items: [], totalComments: 0, hasMore: false, nextCursor: null }),
    ...routes,
  });
  const element = elementOf(routePath);
  expect(element).toBeTruthy();
  const router = createMemoryRouter([{
    element: <AsMember role="dm"><Outlet /></AsMember>,
    children: [{ path: routePath, element }],
  }], { initialEntries: [path] });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { ...server, goTo: (next: string) => act(() => router.navigate(next)) };
}

async function openEntry(kind: Kind, routes: Parameters<typeof stubServer>[0] = {}) {
  const first = kinds[kind](5, 'First');
  const second = kinds[kind](6, 'Second');
  const page = await open(`/c/:campaignId/${kind}/:${kind.slice(0, -1)}Id`, `/c/1/${kind}/5`, {
    [`GET /${kind}/5`]: () => first,
    [`GET /${kind}/6`]: () => second,
    [`PATCH /${kind}/5`]: ({ body }: SentRequest) => ({ ...first, ...(body as object) }),
    [`PATCH /${kind}/6`]: ({ body }: SentRequest) => ({ ...second, ...(body as object) }),
    ...routes,
  });
  await screen.findByRole('heading', { level: 1, name: /First/ }, { timeout: 10_000 });
  return {
    ...page,
    goToSecond: async () => {
      await page.goTo(`/c/1/${kind}/6`);
      await screen.findByRole('heading', { level: 1, name: /Second/ });
    },
  };
}

const remark = async () => (await screen.findByText('Remark on the first')).closest<HTMLElement>('#entity-comment-90')!;
const comment = () => screen.findByPlaceholderText<HTMLTextAreaElement>('Add to the discussion…');

describe.each(Object.keys(kinds) as Kind[])('%s', (kind) => {
  test('a half-written comment is not carried to the next one', async () => {
    const { goToSecond } = await openEntry(kind);
    fireEvent.change(await comment(), { target: { value: 'About the first' } });
    await goToSecond();
    expect((await comment()).value).toBe('');
  });

  test('the question about deleting a comment closes', async () => {
    const { goToSecond } = await openEntry(kind, {
      'GET /campaigns/1/comments': () => ({ items: [thread], totalComments: 1, hasMore: false, nextCursor: null }),
    });
    fireEvent.click(within(await remark()).getByRole('button', { name: 'Delete' }));
    expect(screen.getByRole('dialog', { name: 'Delete comment?' })).toBeTruthy();
    await goToSecond();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

test.each<Kind>(['npcs', 'factions'])('%s: the "Undo" bar after hiding one is gone on the next', async (kind) => {
  const { goToSecond } = await openEntry(kind);
  fireEvent.click(await screen.findByRole('button', { name: 'Hide' }));
  await screen.findByRole('button', { name: 'Undo' });
  await goToSecond();
  expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
});

test.each<Kind>(['npcs', 'factions'])('%s: an open edit form does not go on to the next', async (kind) => {
  const { goToSecond } = await openEntry(kind);
  fireEvent.click(screen.getByRole('button', { name: '✎ Edit' }));
  expect(await screen.findByDisplayValue('First')).toBeTruthy();
  await goToSecond();
  expect(screen.queryByDisplayValue('First')).toBeNull();
});

describe.each<[Kind, string[], string]>([
  ['npcs', ['✎ Edit', 'Delete NPC'], 'Delete NPC'],
  ['factions', ['✎ Edit', 'Delete faction'], 'Delete faction'],
  ['quests', ['Delete'], 'Delete quest'],
  ['characters', ['Actions for First'], 'Move to Trash'],
])('%s: deleting', (kind, steps, confirm) => {
  const ask = async () => {
    const page = await openEntry(kind);
    for (const name of steps) fireEvent.click(await screen.findByRole('button', { name }));
    if (kind === 'characters') fireEvent.click(screen.getByRole('menuitem'));
    return { ...page, dialog: within(await screen.findByRole('dialog')) };
  };

  test('the question closes', async () => {
    const { goToSecond } = await ask();
    await goToSecond();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  test('the "Undo" bar is gone on the next', async () => {
    const { dialog, goToSecond } = await ask();
    fireEvent.click(dialog.getByRole('button', { name: confirm }));
    await screen.findByRole('button', { name: 'Undo' });
    await goToSecond();
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  });
});

test('a compendium entry: the question where to put it closes', async () => {
  const entry = (id: number, name: string) => RuleEntry.parse({ id, packId: 1, type: 'item', slug: name, name, body: name, ...saved });
  const { goTo } = await open('/c/:campaignId/compendium/:entryId', '/c/1/compendium/5', {
    'GET /campaigns/1/homebrew/5': () => entry(5, 'First'),
    'GET /campaigns/1/homebrew/6': () => entry(6, 'Second'),
  });
  await screen.findByRole('heading', { level: 1, name: /First/ }, { timeout: 10_000 });
  fireEvent.click(screen.getByRole('button', { name: 'Add to inventory' }));
  expect(screen.getByRole('dialog')).toBeTruthy();
  await goTo('/c/1/compendium/6');
  await screen.findByRole('heading', { level: 1, name: /Second/ });
  expect(screen.queryByRole('dialog')).toBeNull();
});

describe('the timeline', () => {
  const event = (id: number, title: string) => TimelineEvent.parse({ id, title, ...saved });
  const calendar = () => ({ campaignId: 1, currentDate: '', note: '', updatedAt: AT });
  const openTimeline = () => open('/c/:campaignId/timeline', '/c/1/timeline', {
    'GET /campaigns/1/calendar': calendar,
    'GET /campaigns/2/calendar': calendar,
    'GET /campaigns/1/timeline': () => ({ items: [event(5, 'First'), event(6, 'Second')], total: 2, hasMore: false, nextCursor: null }),
    'GET /campaigns/2/timeline': () => ({ items: [event(7, 'Elsewhere')], total: 1, hasMore: false, nextCursor: null }),
  });

  test('the "Undo" bar of one event is gone when the DM opens another one', async () => {
    await openTimeline();
    const edit = async (title: string) => {
      const row = (await screen.findByRole('heading', { name: title }, { timeout: 10_000 })).closest('li')!;
      fireEvent.click(within(row).getByRole('button', { name: 'Edit' }));
    };
    await edit('First');
    fireEvent.click(await screen.findByRole('button', { name: 'Hide' }));
    await screen.findByRole('button', { name: 'Undo' });
    await edit('Second');
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  });

  test('an event half written for one campaign does not go on to the next campaign', async () => {
    const { goTo } = await openTimeline();
    await screen.findByRole('heading', { name: 'First' }, { timeout: 10_000 });
    fireEvent.click(screen.getByRole('button', { name: /New event/ }));
    fireEvent.change(await screen.findByLabelText(/Title/), { target: { value: 'Only for the first campaign' } });
    await goTo('/c/2/timeline');
    await screen.findByRole('heading', { name: 'Elsewhere' });
    expect(screen.queryByDisplayValue('Only for the first campaign')).toBeNull();
  });
});

describe('the AI table of one campaign and of the next', () => {
  const table = (id: number) => ({
    [`GET /campaigns/${id}/ai-dm`]: () => ({ campaignId: id, mode: 'driver', enabled: true, tokenBudget: 1000, tokensUsed: 0 }),
    [`GET /campaigns/${id}/ai-dm/session`]: () => ({
      campaignId: id, status: 'idle', state: 'running', phase: 'active', scene: null, lastNarration: null, lastTurnAt: null,
      turnCount: 0, stuck: null, levers: [], actingDm: null, vote: null, takeoverRequestedBy: null,
    }),
    [`GET /campaigns/${id}/safety`]: () => ({ active: false }),
    [`GET /campaigns/${id}/ai-dm/transcript`]: () => ({ items: [], nextCursor: null, hasMore: false }),
    [`GET /campaigns/${id}/ai-dm/readiness`]: () => refusal(404),
  });
  const box = () => screen.findByRole<HTMLTextAreaElement>('textbox', { name: /^Your action/ }, { timeout: 10_000 });
  /** The message is written at the first table; the server answers it when the test says so. */
  async function writeAtTheFirst() {
    let answer!: (value: unknown) => void;
    const answered = new Promise((resolve) => { answer = resolve; });
    const page = await open('/c/:campaignId/table', '/c/1/table', {
      ...table(1), ...table(2), 'POST /campaigns/1/ai-dm/message': () => answered,
    });
    fireEvent.change(await box(), { target: { value: 'I open the first door' } });
    return {
      send: async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Send' }));
        await waitFor(() => expect(page.to('POST', '/campaigns/1/ai-dm/message')).toHaveLength(1));
      },
      answer: (value: unknown) => act(async () => { answer(value); await new Promise((done) => { setTimeout(done, 20); }); }),
      goToSecond: async () => {
        await page.goTo('/c/2/table');
        await waitFor(() => expect(page.to('GET', '/campaigns/2/ai-dm/session')).not.toHaveLength(0));
      },
    };
  }

  test('a message half written stays behind', async () => {
    const { goToSecond } = await writeAtTheFirst();
    await goToSecond();
    expect((await box()).value).toBe('');
  });

  test.each<[string, unknown]>([
    ['taken', {}],
    ['refused', refusal(403, { code: 'forbidden', message: 'Turn cap of the first campaign' })],
  ])('a message still on its way neither locks the next table nor shows there when it is %s', async (_outcome, value) => {
    const { send, answer, goToSecond } = await writeAtTheFirst();
    await send();
    await goToSecond();
    expect((await box()).disabled).toBe(false);
    expect(screen.getByRole('button', { name: 'Send' })).toBeTruthy();
    await answer(value);
    expect(screen.queryByText(/I open the first door|Turn cap of the first campaign/)).toBeNull();
  });

  test('a refusal stays behind', async () => {
    const { send, answer, goToSecond } = await writeAtTheFirst();
    await send();
    await answer(refusal(403, { code: 'forbidden', message: 'Turn cap of the first campaign' }));
    expect(screen.getByText(/Turn cap of the first campaign/)).toBeTruthy();
    await goToSecond();
    await box();
    expect(screen.queryByText(/Turn cap of the first campaign/)).toBeNull();
  });
});

test('the question about deleting a comment is in the language of the reader', async () => {
  await i18n.changeLanguage('ar');
  await openEntry('npcs', {
    'GET /campaigns/1/comments': () => ({ items: [thread], totalComments: 1, hasMore: false, nextCursor: null }),
  });
  fireEvent.click(within(await remark()).getByRole('button', { name: 'Delete' }));
  const dialog = screen.getByRole('dialog');
  // "[deleted]" is what the server really puts in the place of the text.
  expect(dialog.textContent?.replace('[deleted]', '')).not.toMatch(/[a-z]/i);
});
