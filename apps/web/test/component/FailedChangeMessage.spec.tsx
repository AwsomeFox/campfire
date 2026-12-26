/** Why a change failed stays on the page through a reload, until the person closes it or tries again. */
import type { ReactElement } from 'react';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { Route, Routes } from 'react-router-dom';
import { Character, Comment, Note, PartyCharacter, Quest, TimelineCalendar, TimelineEvent } from '@campfire/schema';
import '../../src/i18n';
import { AnnounceProvider } from '../../src/components/Announcer';
import PartyPage from '../../src/features/characters/PartyPage';
import { CommentsThread } from '../../src/features/comments/CommentsThread';
import MyNotesPage from '../../src/features/notes/MyNotesPage';
import QuestPage from '../../src/features/quests/QuestPage';
import TimelinePage from '../../src/features/timeline/TimelinePage';
import { AsMember, campaign, installBrowserStubs, refusal, renderInApp, stubServer, type Route as ServerRoute } from './support/fight';

beforeAll(() => {
  installBrowserStubs();
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const saved = { campaignId: 1, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));

/** Opens a page of campaign 1; `list` is the request that a reload of that page sends. */
async function open(page: ReactElement, list: string, routes: Record<string, ServerRoute>) {
  const server = stubServer({ 'GET /campaigns': () => [campaign()], ...routes });
  renderInApp(
    <AnnounceProvider><AsMember role="dm"><Routes><Route path="/c/:campaignId/:questId" element={page} /></Routes></AsMember></AnnounceProvider>,
    '/c/1/5',
  );
  const reads = () => server.to('GET', list).length;
  return {
    ...server,
    reads,
    /** What the page does by itself: every few seconds, or when the person comes back to it. */
    reload: async () => {
      const before = reads();
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
      await waitFor(() => expect(reads()).toBeGreaterThan(before));
      await act(async () => {});
    },
  };
}

const note = Note.parse({ id: 5, authorUserId: '1', visibility: 'private', body: 'The mill is empty', ...saved });
const noteList = { items: [note], total: 1, hasMore: false, nextCursor: null };

async function shareWithDm() {
  press(/^Note visibility: Private/);
  fireEvent.click(await screen.findByRole('option', { name: /^DM/ }));
}

test('a note that somebody else changed: the reason stays when the notes are read again', async () => {
  const conflict = 'Visibility changed elsewhere — reloaded the latest note.';
  const page = await open(<MyNotesPage />, '/campaigns/1/notes', {
    'GET /campaigns/1/notes': () => noteList,
    'PATCH /notes/5': () => refusal(409),
  });
  await screen.findByText('The mill is empty');
  await shareWithDm();
  await waitFor(() => expect(page.reads()).toBe(2));
  await act(async () => {});
  expect(screen.getByText(conflict)).toBeTruthy();
  await page.reload();
  expect(screen.getByText(conflict)).toBeTruthy();

  press('Dismiss');
  expect(screen.queryByText(conflict)).toBeNull();
});

test('a new try takes the old reason away', async () => {
  const page = await open(<MyNotesPage />, '/campaigns/1/notes', {
    'GET /campaigns/1/notes': () => noteList,
    'PATCH /notes/5': () => refusal(500),
  });
  await screen.findByText('The mill is empty');
  await shareWithDm();
  const banner = () => screen.queryAllByTestId('error-note').map((n) => n.firstChild?.textContent);
  await waitFor(() => expect(banner()).toEqual(["Couldn't update visibility."]));
  await page.reload();
  expect(banner()).toEqual(["Couldn't update visibility."]);

  page.routes['PATCH /notes/5'] = () => note;
  await shareWithDm();
  await waitFor(() => expect(banner()).toEqual([]));
});

test('objectives that could not be put in another order: the reason stays when the quest is read again', async () => {
  const objective = (id: number, text: string) => ({ id, questId: 5, text, done: false, sortOrder: id, ...saved });
  const quest = { ...Quest.parse({ id: 5, title: 'Ring', ...saved }), objectives: [objective(1, 'Find it'), objective(2, 'Hide it')] };
  const page = await open(<QuestPage />, '/quests/5', {
    'GET /quests/5': () => quest,
    'GET /campaigns/1/comments': () => ({ items: [], totalComments: 0, hasMore: false, nextCursor: null }),
    'GET /campaigns/1/notes': () => ({ ...noteList, items: [] }),
    'POST /quests/5/objectives/reorder': () => refusal(500),
  });
  await screen.findByRole('heading', { name: 'Ring', level: 1 });
  press(/^Move .*Find it.* down/);
  await waitFor(() => expect(page.reads()).toBe(2));
  expect(await screen.findByText("Couldn't reorder objectives.")).toBeTruthy();
  press('Dismiss');
  expect(screen.queryByText("Couldn't reorder objectives.")).toBeNull();
});

test('a character that could not be moved to the Trash: the reason stays when the party is read again', async () => {
  const character = { id: 5, name: 'Aria', ...saved };
  const page = await open(<PartyPage />, '/campaigns/1/characters/roster', {
    'GET /campaigns/1/characters': () => [Character.parse(character)],
    'GET /campaigns/1/characters/roster': () => [PartyCharacter.parse({ hpCurrent: 5, hpMax: 5, ...character })],
    'DELETE /characters/5': () => refusal(500, { message: 'The disk is full' }),
  });
  await screen.findByText('Aria');
  press(/^Actions for Aria/);
  fireEvent.click(await screen.findByRole('menuitem', { name: /Trash/ }));
  press(/^Move to Trash/);
  await screen.findByText('The disk is full');
  await page.reload();
  expect(screen.getByText('The disk is full')).toBeTruthy();
});

test('a comment that could not be deleted: the reason stays when the discussion is read again', async () => {
  const comment = Comment.parse({ id: 9, entityType: 'quest', entityId: 5, authorUserId: '1', body: 'I was there', ...saved });
  const page = await open(<CommentsThread campaignId={1} entityType="quest" entityId={5} />, '/campaigns/1/comments', {
    'GET /campaigns/1/comments': () => ({
      items: [{ root: comment, replies: [], replyCount: 0, replyHasMore: false, replyNextCursor: null }],
      totalComments: 1, hasMore: false, nextCursor: null,
    }),
    'DELETE /comments/9': () => refusal(500),
  });
  await screen.findByText('I was there');
  press('Delete');
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));
  await screen.findByText("Couldn't delete the comment.");
  await page.reload();
  expect(screen.getByText("Couldn't delete the comment.")).toBeTruthy();
});

test('more events that could not be loaded: the reason stays when the timeline is read again', async () => {
  const first = { items: [TimelineEvent.parse({ id: 9, title: 'The flood', ...saved })], total: 2, hasMore: true, nextCursor: 'next' };
  let answer: () => unknown = () => first;
  const page = await open(<TimelinePage />, '/campaigns/1/timeline', {
    'GET /campaigns/1/timeline/calendar': () => TimelineCalendar.parse(saved),
    'GET /campaigns/1/timeline': () => answer(),
  });
  await screen.findByText('The flood');
  answer = () => refusal(500);
  press('Load more');
  await screen.findByText("Couldn't load more events.");
  answer = () => first;
  await page.reload();
  expect(screen.getByText("Couldn't load more events.")).toBeTruthy();
  press('Dismiss');
  expect(screen.queryByText("Couldn't load more events.")).toBeNull();
});
