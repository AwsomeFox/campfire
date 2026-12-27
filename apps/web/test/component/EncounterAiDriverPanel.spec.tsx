/**
 * The AI game master's panel on the fight page: what belongs to one player must never reach the
 * next one, and what the DM erased or may no longer read must go. The browser spec
 * `encounter-ai-driver-panel.spec.ts` covers sending, starting, wrapping up and confirmations.
 */
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { Route, Routes } from 'react-router-dom';
import { EncounterWithCombatants, type Role } from '@campfire/schema';
import '../../src/i18n';
import { EncounterAiDriverPanel } from '../../src/features/ai-dm/EncounterAiDriverPanel';
import { AiDmLiveActivityProvider, useAiDmLiveActivityState } from '../../src/features/ai-dm/useAiDmLiveActivity';
import { transcriptStorageKey } from '../../src/features/ai-dm/transcript';
import { setTranscriptRemember } from '../../src/features/ai-dm/transcriptPrivacy';
import EncounterListPage from '../../src/features/encounters/EncounterListPage';
import { AsMember, campaign, installBrowserStubs, refusal, renderInApp, stubServer, type Route as ServerRoute } from './support/fight';
import { liveStream } from './support/liveStream';

vi.mock('../../src/lib/useCampaignEvents', async (original) => ({
  ...(await original<typeof import('../../src/lib/useCampaignEvents')>()),
  useCampaignEvents: (await import('./support/liveStream')).useFakeCampaignEvents,
}));

beforeAll(installBrowserStubs);
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

const AT = '2026-01-01T00:00:00.000Z';
const TRANSCRIPT = 'GET /campaigns/1/ai-dm/transcript';
const MESSAGE = 'POST /campaigns/1/ai-dm/message';
const cache = () => localStorage.getItem(transcriptStorageKey(1, 1, 'activity') ?? '');

function said(seq: number, text: string) {
  return {
    eventId: `e${seq}`,
    seq,
    campaignId: 1,
    kind: 'player.action',
    actorUserId: '2',
    actorName: 'Runa',
    clientRef: null,
    turnId: null,
    payload: { text },
    at: AT,
  };
}

const page = (...items: unknown[]) => ({ items, nextCursor: null, hasMore: false });

const session = {
  campaignId: 1,
  status: 'idle',
  state: 'running',
  phase: 'active',
  scene: null,
  lastNarration: null,
  lastTurnAt: null,
  turnCount: 0,
  stuck: null,
  levers: [],
  actingDm: null,
  vote: null,
  takeoverRequestedBy: null,
};

function server(routes: Record<string, ServerRoute> = {}) {
  return stubServer({
    'GET /campaigns': () => [campaign()],
    'GET /campaigns/1/ai-dm': () => ({ campaignId: 1, mode: 'driver', enabled: true, tokenBudget: 1000 }),
    'GET /campaigns/1/ai-dm/session': () => session,
    'GET /campaigns/1/safety': () => ({ active: false }),
    'GET /campaigns/1/characters': () => [{ id: 7, name: 'Aria' }],
    [TRANSCRIPT]: () => page(said(1, 'We open the gate.')),
    ...routes,
  });
}

const encounter = EncounterWithCombatants.parse({ id: 1, campaignId: 1, name: 'Ambush', combatants: [], createdAt: AT, updatedAt: AT });

interface Viewer {
  role?: Role;
  userId?: number;
  characterId?: number | null;
}

/** The app frame, which follows the session on every page of the campaign; the panel is on one of them. */
function Frame({ role = 'dm', panel = true }: { role?: Role; panel?: boolean }) {
  return (
    <AiDmLiveActivityProvider value={useAiDmLiveActivityState(1)}>
      {panel && (
        <EncounterAiDriverPanel campaignId={1} encounterId={1} encounter={encounter} isDm={role === 'dm'} canCompose={role !== 'viewer'} />
      )}
    </AiDmLiveActivityProvider>
  );
}

function panelFor({ role = 'dm', userId = 1, characterId = null }: Viewer = {}) {
  return (
    <AsMember role={role} userId={userId} characterId={characterId}>
      <Frame role={role} />
    </AsMember>
  );
}

async function openPanel(viewer?: Viewer) {
  const view = renderInApp(panelFor(viewer));
  fireEvent.click(await screen.findByTestId('encounter-ai-driver-toggle'));
  return view;
}

const transcript = () => screen.getByRole('log', { name: 'AI DM transcript' });
const announcements = () => screen.getByRole('log', { name: 'Narration announcements' });
const composer = () => screen.getByRole('textbox', { name: /^Your action/ }) as HTMLTextAreaElement;

async function send(text: string) {
  await waitFor(() => expect(composer().disabled).toBe(false));
  fireEvent.change(composer(), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
}

/** A route that answers when the test says so. */
function held() {
  let answer: (value: unknown) => void = () => {};
  const route: ServerRoute = () => new Promise((resolve) => { answer = resolve; });
  return { route, answer: (value: unknown = {}) => act(async () => answer(value)) };
}

describe('what is said at the table', () => {
  test('history is shown but not read out; what comes later is read out', async () => {
    server();
    await openPanel();
    await waitFor(() => expect(transcript().textContent).toContain('We open the gate.'));
    expect(announcements().textContent).toBe('');

    await liveStream.send({ type: 'transcript', event: said(2, 'I draw my sword.') });
    expect(transcript().textContent).toContain('I draw my sword.');
    await waitFor(() => expect(announcements().textContent).toContain('I draw my sword.'));
    expect(announcements().textContent).not.toContain('We open the gate.');
  });

  test('what is missed while the connection is down is loaded from the last known line', async () => {
    const api = server();
    await openPanel();
    await waitFor(() => expect(transcript().textContent).toContain('We open the gate.'));
    api.routes[TRANSCRIPT] = () => page(said(2, 'A wolf howls.'));
    await liveStream.reconnect();
    await waitFor(() => expect(transcript().textContent).toContain('A wolf howls.'));
    expect(transcript().textContent).toContain('We open the gate.');
  });

  test('a story that could be read only later is not read out; what comes after it is', async () => {
    const history = held();
    const api = server({ [TRANSCRIPT]: history.route });
    await openPanel();
    await waitFor(() => expect(api.to('GET', '/campaigns/1/ai-dm/transcript')).toHaveLength(1));
    await history.answer(refusal(500));
    api.routes[TRANSCRIPT] = () => page(said(1, 'We open the gate.'));
    await liveStream.reconnect();
    await waitFor(() => expect(transcript().textContent).toContain('We open the gate.'));
    expect(announcements().textContent).toBe('');
    await liveStream.send({ type: 'transcript', event: said(2, 'I draw my sword.') });
    expect(announcements().textContent).toBe('Runa: I draw my sword.');
  });

  test('the scene that stands in for a missing story is not read out', async () => {
    const history = held();
    const api = server({
      [TRANSCRIPT]: history.route,
      'GET /campaigns/1/ai-dm/session': () => ({ ...session, scene: 'The chapel', lastNarration: 'The bell rings.' }),
    });
    await openPanel();
    await waitFor(() => expect(api.to('GET', '/campaigns/1/ai-dm/transcript')).toHaveLength(1));
    await history.answer(page());
    await waitFor(() => expect(transcript().textContent).toContain('The bell rings.'));
    expect(announcements().textContent).toBe('');
  });

  test('a line that came in before the panel was there is old when it opens', async () => {
    const history = held();
    const api = server({ [TRANSCRIPT]: history.route });
    const inFrame = (panel: boolean) => <AsMember role="dm"><Frame panel={panel} /></AsMember>;
    const view = renderInApp(inFrame(false));
    await waitFor(() => expect(api.to('GET', '/campaigns/1/ai-dm/transcript')).toHaveLength(1));
    await liveStream.send({ type: 'transcript', event: said(2, 'I draw my sword.') });
    await history.answer(page(said(1, 'We open the gate.')));
    view.rerenderInApp(inFrame(true));
    fireEvent.click(await screen.findByTestId('encounter-ai-driver-toggle'));
    await waitFor(() => expect(transcript().textContent).toContain('I draw my sword.'));
    expect(announcements().textContent).toBe('');
  });

  test('a player speaks as their own character', async () => {
    const api = server();
    await openPanel({ role: 'player', characterId: 7 });
    await send('I hide.');
    await waitFor(() => expect(api.to('POST', '/campaigns/1/ai-dm/message')).toHaveLength(1));
    expect(api.to('POST', '/campaigns/1/ai-dm/message')[0]?.body).toMatchObject({
      input: '[Aria, played by user-1] I hide.',
      displayText: 'I hide.',
      characterId: 7,
      characterName: 'Aria',
    });
  });

  test('a player whose character cannot be loaded cannot speak under another name', async () => {
    const api = server({ 'GET /campaigns/1/characters': () => refusal(500) });
    const { client } = await openPanel({ role: 'player', characterId: 7 });
    await waitFor(() => expect(api.to('GET', '/campaigns/1/characters')).not.toHaveLength(0));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(composer().disabled).toBe(true);
  });
});

describe('when the viewer or their role changes', () => {
  test.each<[string, Viewer]>([
    ['another user signs in', { role: 'dm', userId: 2 }],
    ['the DM becomes a player', { role: 'player', userId: 1 }],
  ])('%s: the draft, the old lines and a late answer are dropped', async (_name, next) => {
    const message = held();
    const api = server({ [MESSAGE]: message.route });
    const view = await openPanel();
    await waitFor(() => expect(transcript().textContent).toContain('We open the gate.'));
    await send('My secret plan.');

    api.routes[TRANSCRIPT] = () => page(said(5, 'Only this is yours.'));
    view.rerenderInApp(panelFor(next));
    expect(transcript().textContent).not.toContain('We open the gate.');
    expect(composer().value).toBe('');
    await waitFor(() => expect(transcript().textContent).toContain('Only this is yours.'));

    await message.answer();
    expect(transcript().textContent).not.toContain('My secret plan.');
    expect(announcements().textContent).toBe('');
    expect(composer().disabled).toBe(false);
  });

  test('a history answer for the old role is ignored', async () => {
    const old = held();
    const api = server({ [TRANSCRIPT]: old.route });
    const view = await openPanel();
    await waitFor(() => expect(api.to('GET', '/campaigns/1/ai-dm/transcript')).toHaveLength(1));
    api.routes[TRANSCRIPT] = () => page(said(1, 'For players.'));
    view.rerenderInApp(panelFor({ role: 'player' }));
    await waitFor(() => expect(transcript().textContent).toContain('For players.'));

    await old.answer(page(said(1, 'For the DM only.')));
    expect(transcript().textContent).not.toContain('For the DM only.');
  });
});

describe('the copy on this device', () => {
  test('is kept only after the viewer asks for it, and is erased when they stop', async () => {
    server();
    await openPanel();
    await waitFor(() => expect(transcript().textContent).toContain('We open the gate.'));
    expect(cache()).toBeNull();
    const remember = screen.getByRole('checkbox', { name: /Remember this transcript/ });
    fireEvent.click(remember);
    expect(cache()).toContain('We open the gate.');
    fireEvent.click(remember);
    expect(cache()).toBeNull();
  });

  test('is shown again only for the role it was made in', async () => {
    setTranscriptRemember(1, true);
    const api = server();
    await openPanel();
    await waitFor(() => expect(cache()).toContain('We open the gate.'));
    cleanup();

    const history = held();
    api.routes[TRANSCRIPT] = history.route;
    const view = await openPanel();
    await waitFor(() => expect(transcript().textContent).toContain('We open the gate.'));

    const reads = () => api.to('GET', '/campaigns/1/ai-dm/transcript').length;
    const before = reads();
    view.rerenderInApp(panelFor({ role: 'player' }));
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    expect(transcript().textContent).not.toContain('We open the gate.');
    // Not even when the server cannot answer.
    await history.answer(refusal(500));
    expect(transcript().textContent).not.toContain('We open the gate.');
    expect(cache()).toBeNull();
  });

  test('goes, with the lines on screen, when the DM erases the transcript', async () => {
    setTranscriptRemember(1, true);
    const message = held();
    const api = server({ [MESSAGE]: message.route });
    await openPanel();
    await waitFor(() => expect(cache()).toContain('We open the gate.'));
    await send('Too late.');

    api.routes[TRANSCRIPT] = () => page();
    await liveStream.send({ type: 'transcript.reset' });
    expect(transcript().textContent).not.toContain('We open the gate.');
    expect(cache()).toBeNull();
    await message.answer();
    expect(transcript().textContent).not.toContain('Too late.');
  });

  test.each([403, 404])('goes, with the lines on screen, when the server answers %d', async (status) => {
    setTranscriptRemember(1, true);
    const api = server();
    await openPanel();
    await waitFor(() => expect(cache()).toContain('We open the gate.'));
    api.routes[TRANSCRIPT] = () => refusal(status);
    await liveStream.reconnect();
    await waitFor(() => expect(transcript().textContent).not.toContain('We open the gate.'));
    expect(cache()).toBeNull();

    // Back at the table, the story is shown again, and is as old as before.
    api.routes[TRANSCRIPT] = () => page(said(1, 'We open the gate.'));
    await liveStream.reconnect();
    await waitFor(() => expect(transcript().textContent).toContain('We open the gate.'));
    expect(announcements().textContent).toBe('');
  });

  test('stays when the server only has a passing fault', async () => {
    const api = server();
    await openPanel();
    await waitFor(() => expect(transcript().textContent).toContain('We open the gate.'));
    api.routes[TRANSCRIPT] = () => refusal(500);
    await liveStream.reconnect();
    expect(transcript().textContent).toContain('We open the gate.');
  });
});

describe('controls of the DM', () => {
  test('the DM can pause the AI, and reads when that fails', async () => {
    const answers = [refusal(500), {}];
    const api = server({ 'POST /campaigns/1/ai-dm/pause': () => answers.shift() });
    await openPanel();
    const pause = screen.getByRole('button', { name: 'Pause AI' });
    fireEvent.click(pause);
    expect(await screen.findByText("Couldn't change the AI DM's pause state.")).toBeTruthy();
    await waitFor(() => expect(pause.hasAttribute('disabled')).toBe(false));
    fireEvent.click(pause);
    await waitFor(() => expect(screen.queryByText("Couldn't change the AI DM's pause state.")).toBeNull());
    expect(api.to('POST', '/campaigns/1/ai-dm/pause')).toHaveLength(2);
  });

  const commit = (chainId: string, actionName: string) => ({ encounterId: 1, actorCombatantId: 11, chainId, actionName, committedAt: AT });

  /** Opens the panel with one old AI action, then lets the AI do a new one. */
  async function aiActs(role: Role, undo: ServerRoute = () => ({})) {
    let lastUndoableCommit = commit('old', 'Fireball');
    const api = server({
      'GET /campaigns/1/ai-dm/session': () => ({ ...session, lastUndoableCommit }),
      'POST /campaigns/1/ai-dm/undo': undo,
    });
    await openPanel({ role });
    await waitFor(() => expect(transcript().textContent).toContain('We open the gate.'));
    expect(screen.queryByTestId('undo-snackbar')).toBeNull();
    lastUndoableCommit = commit('new', 'Lightning');
    await liveStream.send({ type: 'state' });
    await waitFor(() => expect(api.to('GET', '/campaigns/1/ai-dm/session').length).toBeGreaterThan(1));
    await act(async () => {});
    return api;
  }

  const lastingButton = () => screen.queryByRole('button', { name: "Undo the AI's last action" });

  test.each<[string, ServerRoute]>([
    ['is undone with one press', () => ({})],
    ['that is already undone needs no more', () => refusal(404)],
  ])('a new action of the AI %s', async (_name, undo) => {
    const api = await aiActs('dm', undo);
    const offer = await screen.findByTestId('undo-snackbar');
    expect(offer.textContent).toContain('The AI applied Lightning.');
    expect(lastingButton()).not.toBeNull();
    // From now on the server has nothing left to undo.
    api.routes['GET /campaigns/1/ai-dm/session'] = () => session;
    fireEvent.click(within(offer).getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(screen.queryByTestId('undo-snackbar')).toBeNull());
    await waitFor(() => expect(lastingButton()).toBeNull());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(api.to('POST', '/campaigns/1/ai-dm/undo')).toHaveLength(1);

    // The old message is really gone: the next action of the AI is offered again.
    api.routes['GET /campaigns/1/ai-dm/session'] = () => ({ ...session, lastUndoableCommit: commit('next', 'Shield') });
    await liveStream.send({ type: 'state' });
    expect((await screen.findByTestId('undo-snackbar')).textContent).toContain('The AI applied Shield.');
  });

  test('a failed undo is reported and can be tried again', async () => {
    const api = await aiActs('dm', () => refusal(500, { message: 'no' }));
    const offer = await screen.findByTestId('undo-snackbar');
    fireEvent.click(within(offer).getByRole('button', { name: 'Undo' }));
    expect((await screen.findByRole('alert')).textContent).not.toBe('');
    const again = lastingButton()!;
    await waitFor(() => expect(again.hasAttribute('disabled')).toBe(false));
    fireEvent.click(again);
    await waitFor(() => expect(api.to('POST', '/campaigns/1/ai-dm/undo')).toHaveLength(2));
  });

  test('a player is not offered to undo what the AI did', async () => {
    await aiActs('player');
    expect(screen.queryByTestId('undo-snackbar')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Undo/ })).toBeNull();
  });
});

test('an empty encounter list leads to the live AI session', async () => {
  server();
  function List() {
    return (
      <AiDmLiveActivityProvider value={useAiDmLiveActivityState(1)}>
        <EncounterListPage />
      </AiDmLiveActivityProvider>
    );
  }
  renderInApp(
    <AsMember role="player">
      <Routes>
        <Route path="/c/:campaignId/encounters" element={<List />} />
        <Route path="/c/:campaignId/table" element={<p>The table</p>} />
      </Routes>
    </AsMember>,
    '/c/1/encounters',
  );
  fireEvent.click(await screen.findByTestId('encounter-list-live-session'));
  expect(await screen.findByText('The table')).toBeTruthy();
});
