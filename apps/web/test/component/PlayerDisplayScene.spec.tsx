/**
 * What the DM sees when a scene did not reach the other screens (issue #2345), and that no
 * display shows a scene the server does not have. Real page; the server is a fake with one scene.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import i18n from '../../src/i18n';
import type { CampaignEventsHandlers } from '../../src/lib/useCampaignEvents';
import { installBrowserStubs } from './support/browserStubs';

type Answer = { resolve: (scene?: string) => void; reject: (error?: Error) => void };

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  handlers: null as unknown,
}));

vi.mock('../../src/lib/api', async (original) => ({
  ...(await original<typeof import('../../src/lib/api')>()),
  api: { get: mocks.get, post: mocks.post },
}));
vi.mock('../../src/app/auth', () => ({ useAuth: () => ({ roleIn: () => 'dm', staleIdentity: false }) }));
vi.mock('../../src/lib/useCampaignEvents', () => ({
  useCampaignEvents: (_id: number, handlers: unknown) => { mocks.handlers = handlers; },
}));
vi.mock('../../src/features/ai-dm/useAiDmLiveActivity', async (original) => ({
  ...(await original<typeof import('../../src/features/ai-dm/useAiDmLiveActivity')>()),
  useAiDmLiveActivityState: () => ({ mode: 'off', lastNarration: null }),
}));
vi.mock('../../src/components/SafetyHoldBar', () => ({
  SafetyHoldDisplayOverlay: () => null,
  SafetyHoldOverlayView: () => null,
}));

import { AnnounceProvider } from '../../src/components/Announcer';
import PlayerDisplayPage from '../../src/features/screen/PlayerDisplayPage';

const STORED = 'cf.screen.scene.7';
/** The scene the server has. */
let serverScene: string | null;
/** Requests to pick a scene that wait for an answer. */
let waiting: Answer[];

const summary = () => ({
  campaign: { id: 7, name: 'Table', sessionCount: 0, latestSessionNumber: 0, ruleSystem: '' },
  currentLocation: null, quests: [], npcs: [], party: [], displayScene: serverScene,
});
const sent = () => mocks.post.mock.calls.map(([, body]) => (body as { scene: string }).scene);
const shown = () => screen.getByTestId('cf-stage').dataset.scene;
const marked = () =>
  screen.getAllByTestId(/^cf-scene-btn-/).filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.textContent);
const press = (scene: string) => fireEvent.click(screen.getByTestId(`cf-scene-btn-${scene}`));
const notice = () => screen.queryByTestId('cf-scene-not-sent');
/** Answers the oldest waiting request. */
const answer = (how: (request: Answer) => void) => act(async () => how(waiting.shift()!));

async function open() {
  const page = render(
    <MemoryRouter initialEntries={['/c/7/screen']}>
      <AnnounceProvider>
        <Routes><Route path="/c/:campaignId/screen" element={<PlayerDisplayPage />} /></Routes>
      </AnnounceProvider>
    </MemoryRouter>,
  );
  await screen.findByTestId('cf-stage');
  return page;
}

beforeEach(() => {
  installBrowserStubs();
  localStorage.clear();
  serverScene = 'map';
  waiting = [];
  mocks.get.mockReset().mockImplementation(async (path: string) => (path.endsWith('/summary') ? summary() : []));
  mocks.post.mockReset().mockImplementation((_path: string, { scene }: { scene: string }) =>
    new Promise<void>((resolve, reject) => {
      waiting.push({
        resolve: () => { serverScene = scene; resolve(); },
        reject: (error = new TypeError('Failed to fetch')) => reject(error),
      });
    }));
});
afterEach(async () => {
  cleanup();
  await i18n.changeLanguage('en');
});

describe('a scene the DM picks', () => {
  test('that does not reach the server is not shown or marked, and one press tries again', async () => {
    await open();
    expect(shown()).toBe('map');
    press('blackout');
    expect(marked()).toEqual(['Map']);

    await answer((request) => request.reject());
    expect(notice()!.getAttribute('role')).toBe('alert');
    expect(notice()!.textContent).toContain('Blackout did not reach the other screens.');
    expect([shown(), marked(), localStorage.getItem(STORED)]).toEqual(['map', ['Map'], null]);

    screen.getByRole('button', { name: 'Retry' }).focus();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    // The Retry button is gone, so the keyboard goes on from the button of the scene.
    expect(document.activeElement).toBe(screen.getByTestId('cf-scene-btn-blackout'));
    await answer((request) => request.resolve());
    expect(sent()).toEqual(['blackout', 'blackout']);
    expect(notice()).toBeNull();
    expect([shown(), marked(), localStorage.getItem(STORED)]).toEqual(['blackout', ['Blackout'], 'blackout']);
  });

  test('says so in Arabic', async () => {
    await i18n.changeLanguage('ar');
    await open();
    press('blackout');
    await answer((request) => request.reject());
    expect(notice()!.textContent).toContain('لم يصل المشهد «Blackout» إلى الشاشات الأخرى');
  });

  test('last wins after quick presses, whatever happened to the ones before', async () => {
    await open();
    press('party');
    press('quests');
    press('blackout');
    // One at a time, so that the server cannot get them in another order.
    expect(sent()).toEqual(['party']);
    await answer((request) => request.reject());
    expect(notice()).toBeNull();
    expect(sent()).toEqual(['party', 'blackout']);
    await answer((request) => request.resolve());
    expect([shown(), notice()]).toEqual(['blackout', null]);
    expect(waiting).toEqual([]);
  });

  test('that is pressed again and again while the server is silent is still reported after the first wait', async () => {
    await open();
    press('blackout');
    press('blackout');
    await answer((request) => request.reject());
    expect(notice()).not.toBeNull();
    expect(sent()).toEqual(['blackout']);

    // Going back to the scene that is on its way also drops the one picked in between.
    press('party');
    press('quests');
    press('party');
    await answer((request) => request.resolve());
    expect(sent()).toEqual(['blackout', 'party']);
    expect(shown()).toBe('party');
  });

  test('is shown when it reached the server and only the answer was lost', async () => {
    await open();
    press('blackout');
    serverScene = 'blackout';
    await answer((request) => request.reject());
    await waitFor(() => expect(shown()).toBe('blackout'));
    expect(notice()).toBeNull();
  });

  test('is not marked after a restart of the server, which then has no scene', async () => {
    serverScene = null;
    localStorage.setItem(STORED, 'map');
    await open();
    expect([shown(), marked()]).toEqual(['map', []]);

    // Pressing it gives it to the server and the other displays again.
    press('map');
    await answer((request) => request.resolve());
    expect([sent(), shown(), marked()]).toEqual([['map'], 'map', ['Map']]);
  });

  test('is the turn order for the server and every new display before the first one', async () => {
    serverScene = null;
    await open();
    expect([shown(), marked()]).toEqual(['initiative', ['Initiative']]);
  });

  test('is still sent when the DM leaves the page at once', async () => {
    const page = await open();
    press('party');
    press('blackout');
    page.unmount();
    const loads = mocks.get.mock.calls.length;
    await answer((request) => request.resolve());
    await answer((request) => request.reject());
    expect(sent()).toEqual(['party', 'blackout']);
    expect(mocks.get.mock.calls.length).toBe(loads);
  });

  test('by another DM is not undone by an older summary, and leaves an open notice alone', async () => {
    await open();
    press('blackout');
    await answer((request) => request.reject());

    // A summary that was read before the other DM picked, and is still on its way.
    let late: (value: unknown) => void = () => {};
    mocks.get.mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }));
    const before = { ...summary(), displayScene: 'party' };
    const handlers = mocks.handlers as CampaignEventsHandlers;
    act(() => handlers.onReconnect!());
    serverScene = 'quests';
    await act(async () => handlers.onEvent!({ type: 'player-display-scene', campaignId: 7, scene: 'quests' } as never));
    await act(async () => late(before));
    expect([shown(), marked()]).toEqual(['quests', ['Quests']]);
    expect(notice()).not.toBeNull();

    // The scene of the notice did arrive after all: the notice must not contradict the mark.
    mocks.get.mockImplementation(() => new Promise(() => {}));
    await act(async () => handlers.onEvent!({ type: 'player-display-scene', campaignId: 7, scene: 'blackout' } as never));
    expect([marked(), notice()]).toEqual([['Blackout'], null]);
  });
});
