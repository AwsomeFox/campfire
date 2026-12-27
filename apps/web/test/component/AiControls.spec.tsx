/**
 * The controls of the AI that runs the game (#2525): the AI table page and the panel on the fight
 * page offer the same ones, in the same words and order, by the same rules.
 */
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { Route, Routes } from 'react-router-dom';
import { EncounterWithCombatants, type Role } from '@campfire/schema';
import '../../src/i18n';
import AiTablePage from '../../src/features/ai-dm/AiTablePage';
import { EncounterAiDriverPanel } from '../../src/features/ai-dm/EncounterAiDriverPanel';
import { AiDmLiveActivityProvider, useAiDmLiveActivityState } from '../../src/features/ai-dm/useAiDmLiveActivity';
import { AT, refuse, serve, type Routes as ServerRoutes } from './support/appServer';
import { AsMember, campaign, installBrowserStubs, renderInApp } from './support/fight';

beforeAll(installBrowserStubs);
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

const fight = EncounterWithCombatants.parse({ id: 1, campaignId: 1, name: 'Ambush', combatants: [], createdAt: AT, updatedAt: AT });
const base = {
  campaignId: 1, status: 'idle', state: 'running', phase: 'active', scene: 'The chapel', lastNarration: null,
  lastTurnAt: null, turnCount: 0, stuck: null, levers: ['nudge', 'flag', 'vote', 'rules_lookup', 'request_takeover', 'pause'],
  actingDm: null, vote: null, takeoverRequestedBy: null, lastUndoableCommit: null,
};
const commit = { encounterId: 1, actorCombatantId: 11, chainId: 'old', actionName: 'Fireball', committedAt: AT };

/** As the server offers it in each state (`leversFor`). */
const SESSIONS = {
  play: base,
  'every change waits for a DM': { ...base, state: 'collaborative' },
  'a change waits for a DM': { ...base, waitingForDm: true },
  'the AI is paused': { ...base, state: 'paused', levers: ['resume', 'request_takeover'] },
  'the AI stopped': {
    ...base, state: 'awaiting_players', stuck: { reason: 'provider_error', detail: 'No answer.', turn: 2, since: AT },
    levers: ['retry', 'continue_without_ai', 'nudge', 'flag', 'vote', 'rules_lookup', 'request_takeover', 'pause'],
  },
  'a human holds the seat': {
    ...base, state: 'human_control', levers: ['handback'], actingDm: { memberId: '1', grantedBy: '1', grantedAt: AT, note: null },
  },
  'the session opens, with something to undo': { ...base, phase: 'greeting', lastUndoableCommit: commit },
  'the session has ended': { ...base, phase: 'ended' },
  'a seat asked for and a vote': { ...base, takeoverRequestedBy: '2', vote: { kind: 'pause', ballots: {}, threshold: 2, resolved: false } },
} as const;

type Viewer = { role: Role; characterId?: number };
type Place = 'the AI table' | 'the fight page';
const PLACES: Place[] = ['the AI table', 'the fight page'];

function FightPanel({ role }: { role: Role }) {
  return (
    <AiDmLiveActivityProvider value={useAiDmLiveActivityState(1)}>
      <EncounterAiDriverPanel campaignId={1} encounterId={1} encounter={fight} isDm={role === 'dm'} canCompose={role !== 'viewer'} />
    </AiDmLiveActivityProvider>
  );
}

const at = (place: Place, { role, characterId = undefined }: Viewer) => (
  <AsMember role={role} characterId={characterId ?? null}>
    {place === 'the AI table'
      ? <Routes><Route path="/c/:campaignId/table" element={<AiTablePage />} /></Routes>
      : <FightPanel role={role} />}
  </AsMember>
);

async function open(place: Place, viewer: Viewer, session: object, routes: ServerRoutes = {}, folded = false) {
  const api = serve({
    'GET /campaigns': () => [campaign()],
    'GET /campaigns/1/ai-dm': () => ({ campaignId: 1, mode: 'driver', enabled: true, tokenBudget: 1000, tokensUsed: 0 }),
    'GET /campaigns/1/ai-dm/session': () => session,
    'GET /campaigns/1/safety': () => ({ active: false }),
    'GET /campaigns/1/ai-dm/transcript': () => ({ items: [], nextCursor: null, hasMore: false }),
    'GET /campaigns/1/ai-dm/readiness': () => null,
    ...routes,
  });
  const view = renderInApp(at(place, viewer), '/c/1/table');
  if (place === 'the fight page' && !folded) fireEvent.click(await screen.findByTestId('encounter-ai-driver-toggle'));
  await screen.findByText('The chapel');
  await waitFor(() => expect(view.client.isFetching()).toBe(0));
  return { api, become: (next: Viewer) => view.rerenderInApp(at(place, next)) };
}

const bar = () => screen.getByRole('group', { name: 'Table controls' });
const box = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: /^Your action/ });
const namesIn = (el: Element) => within(el as HTMLElement).queryAllByRole('button').map((b) => b.getAttribute('aria-label') ?? b.textContent);
/** The AI table's own: the fight page has no room for them. */
const QUICK = ['Simplify', 'Recap', 'Repeat turn cue', 'Explain', 'Quick requests'];

/** Every control on the page, by where it stands. */
function controls() {
  const waiting = [...document.querySelectorAll('[data-waiting]')].map((item) => [item.getAttribute('data-waiting'), ...namesIn(item)]);
  const text = screen.queryByRole<HTMLTextAreaElement>('textbox', { name: /^Your action/ });
  const shown = {
    state: bar().firstElementChild!.textContent,
    bar: namesIn(bar()),
    waiting,
    start: screen.queryAllByRole('button', { name: 'Start Session' }).length,
    box: text && {
      open: !text.disabled,
      says: text.placeholder,
      help: document.getElementById(text.getAttribute('aria-describedby')!.split(' ')[0]!)?.textContent,
      buttons: namesIn(text.form!).filter((name) => !QUICK.includes(name!)),
    },
  };
  fireEvent.click(screen.getByTestId('ai-table-more'));
  const more = screen.getByTestId('ai-table-tools');
  // The switch for approving every change, and asking players for a check, stand on the AI table only.
  const own = [...more.querySelectorAll('[data-testid="ai-approval-switch"], [data-testid="request-check-panel"]')].flatMap(namesIn);
  return { ...shown, more: namesIn(more).filter((name) => !own.includes(name)), scene: within(more).queryAllByRole('textbox', { name: /^Scene/ }).length };
}

describe.each(Object.entries(SESSIONS))('while: %s', (state, session) => {
  test.each<Role>(['dm', 'player', 'viewer'])('a %s has the same controls on both pages', async (role) => {
    await open('the AI table', { role }, session);
    const table = controls();
    cleanup();
    await open('the fight page', { role }, session);
    const panel = controls();
    expect(panel).toEqual(table);

    const [dm, acts] = [role === 'dm', role !== 'viewer'];
    const human = state === 'a human holds the seat';
    expect(table.bar).toEqual([
      ...(dm ? [state === 'the AI is paused' ? 'Resume AI' : 'Pause AI'] : []),
      ...(acts && !human ? ['Ask to take over'] : []),
      'More table controls',
    ]);
    if (!acts) expect(table.more).toEqual(['Close']);
    expect(table.more.includes("Undo the AI's last action")).toBe(dm && session.lastUndoableCommit !== null);
    // Not where the server refuses them.
    const runs = !human && !['the AI is paused', 'a change waits for a DM'].includes(state);
    expect(table.more.includes('Start Session')).toBe(acts && runs && session.phase !== 'greeting');
    expect(table.more.includes('Wrap Up')).toBe(dm && runs && session.phase === 'active');
    expect(table.more.includes('Nudge')).toBe(acts && state === 'the AI stopped');
    if (state === 'every change waits for a DM') expect(table.state).toBe('DM approves');
    if (state === 'the AI stopped' && acts) expect(table.waiting).toEqual([['stopped', 'Retry', 'Continue without AI']]);
    if (human) expect(table.waiting).toEqual([['stopped', ...(acts ? ['Hand back to the AI'] : [])]]);
    if (state === 'a seat asked for and a vote') {
      expect(table.waiting.map(([key]) => key)).toEqual(dm ? ['takeover', 'vote'] : ['vote']);
    }
  });
});

describe.each(PLACES)('on %s', (place) => {
  const post = (path: string) => `POST /campaigns/1/ai-dm/${path}`;
  const write = (text: string) => {
    fireEvent.change(box(), { target: { value: text } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  };

  test('a player can ask to take over while the AI is paused, and reads why it was refused', async () => {
    const { api } = await open(place, { role: 'player' }, SESSIONS['the AI is paused'], {
      [post('request-takeover')]: () => refuse(409, 'Somebody asked already.'),
    });
    fireEvent.click(screen.getByRole('button', { name: 'Ask to take over' }));
    expect((await screen.findByText('Somebody asked already.')).getAttribute('role')).toBe('alert');
    expect(api.to('POST', '/campaigns/1/ai-dm/request-takeover')).toHaveLength(1);
  });

  test('while the whole table is paused the AI cannot be resumed, and the button says why', async () => {
    await open(place, { role: 'dm' }, SESSIONS['the AI is paused'], { 'GET /campaigns/1/safety': () => ({ active: true }) });
    const resume = screen.getByRole<HTMLButtonElement>('button', { name: 'Resume AI' });
    expect(resume.disabled).toBe(true);
    expect(document.getElementById(resume.getAttribute('aria-describedby')!)!.textContent).toContain('The whole table is paused.');
  });

  test('a hint and a dispute go to the AI from More, which then closes', async () => {
    const { api } = await open(place, { role: 'player' }, SESSIONS['the AI stopped']);
    for (const [lever, words, confirm, path, body] of [
      ['Nudge', /^Optional hint/, 'Nudge the DM', 'nudge', { hint: 'The door is open.' }],
      ['Flag a ruling', /^Why was that ruling/, 'Dispute the ruling', 'flag', { objection: 'The door is open.' }],
    ] as const) {
      fireEvent.click(screen.getByTestId('ai-table-more'));
      fireEvent.click(screen.getByRole('button', { name: lever }));
      fireEvent.change(screen.getByPlaceholderText(words), { target: { value: 'The door is open.' } });
      fireEvent.click(screen.getByRole('button', { name: confirm }));
      await waitFor(() => expect(screen.queryByTestId('ai-table-tools')).toBeNull());
      expect(api.to('POST', `/campaigns/1/ai-dm/${path}`)[0]!.body).toEqual(body);
    }
  });

  test('a dispute that is refused after More was closed is said, and its text is still there', async () => {
    let answer = (_answer: unknown) => {};
    await open(place, { role: 'player' }, base, { [post('flag')]: () => new Promise((resolve) => { answer = resolve; }) });
    const words = () => screen.getByPlaceholderText<HTMLTextAreaElement>(/^Why was that ruling/);
    fireEvent.click(screen.getByTestId('ai-table-more'));
    fireEvent.click(screen.getByRole('button', { name: 'Flag a ruling' }));
    fireEvent.change(words(), { target: { value: 'The door was open.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Dispute the ruling' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await act(async () => answer(refuse(409, 'Not now.')));
    expect((await screen.findByText('Not now.')).getAttribute('role')).toBe('alert');

    fireEvent.click(screen.getByTestId('ai-table-more'));
    expect(words().value).toBe('The door was open.');
    expect(screen.getAllByText('Not now.')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByText('Not now.')).toBeNull();
  });

  test('a Retry that is refused is read out', async () => {
    await open(place, { role: 'player' }, SESSIONS['the AI stopped'], { [post('nudge')]: () => refuse(409, 'Not now.') });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect((await screen.findByText('Not now.')).getAttribute('role')).toBe('alert');
  });

  test('Start Session that is refused while a change waits does not speak of typed words', async () => {
    const code = { message: 'Waiting for the DM.', code: 'AI_DM_WAITING_FOR_DM' };
    await open(place, { role: 'player' }, base, { [post('start-session')]: () => new Response(JSON.stringify(code), { status: 409 }) });
    fireEvent.click(screen.getByTestId('ai-table-more'));
    fireEvent.click(screen.getByRole('button', { name: 'Start Session' }));
    expect((await screen.findByText(/^Waiting for the DM\./)).textContent).not.toContain('typed');
  });

  test('the scene of a DM goes with the next message, and the box says so', async () => {
    const { api } = await open(place, { role: 'dm' }, base);
    fireEvent.click(screen.getByTestId('ai-table-more'));
    fireEvent.change(screen.getByRole('textbox', { name: /^Scene/ }), { target: { value: 'The crypt' } });
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.getByTestId('ai-table-scene-queued').textContent).toContain('The crypt');
    write('We go down.');
    await waitFor(() => expect(box().value).toBe(''));
    expect(api.to('POST', '/campaigns/1/ai-dm/message')[0]!.body).toMatchObject({ displayText: 'We go down.', scene: 'The crypt' });
    expect(screen.queryByTestId('ai-table-scene-queued')).toBeNull();
  });

  test('a player whose character cannot be read does not speak under another name, and reads why', async () => {
    await open(place, { role: 'player', characterId: 7 }, base, { 'GET /campaigns/1/characters': () => refuse(500) });
    await waitFor(() => expect(box().placeholder).toBe('Reload the page to get your character.'));
    expect(box().disabled).toBe(true);
  });

  test('a player whose character is no longer there can still write', async () => {
    await open(place, { role: 'player', characterId: 7 }, base, { 'GET /campaigns/1/characters': () => [] });
    expect(box().disabled).toBe(false);
  });

  test('a message on its way does not come back into a story that the DM erased meanwhile', async () => {
    let arrive = (_answer: unknown) => {};
    const { api } = await open(place, { role: 'player' }, base, {
      [post('message')]: () => new Promise((resolve) => { arrive = resolve; }),
    });
    await waitFor(() => expect(api.listening()).toBe(true));
    write('Too late.');
    await waitFor(() => expect(api.to('POST', '/campaigns/1/ai-dm/message')).toHaveLength(1));
    await api.live({ type: 'transcript.reset' });
    await act(async () => arrive({}));
    await waitFor(() => expect(box().value).toBe(''));
    expect(screen.getByRole('log', { name: / transcript$/ }).textContent).not.toContain('Too late.');
  });

  test('what was typed goes when the role changes', async () => {
    const { become } = await open(place, { role: 'dm' }, base);
    fireEvent.change(box(), { target: { value: 'The baron is the thief.' } });
    become({ role: 'player' });
    await waitFor(() => expect(box().value).toBe(''));
  });
});

describe('the folded panel on the fight page opens when what was asked for is there', () => {
  const toggle = () => screen.getByTestId('encounter-ai-driver-toggle');

  test('a DM who asks to take over sees where to grant it', async () => {
    let session: object = base;
    await open('the fight page', { role: 'dm' }, base, {
      'GET /campaigns/1/ai-dm/session': () => session,
      'POST /campaigns/1/ai-dm/request-takeover': () => { session = { ...base, takeoverRequestedBy: '1' }; return {}; },
    }, true);
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: 'Ask to take over' }));
    expect(await screen.findByRole('button', { name: 'Grant human takeover' })).toBeTruthy();
  });

  test('a player reads the answer about the rules, and keeps the focus where it was', async () => {
    let answer = (_answer: unknown) => {};
    await open('the fight page', { role: 'player' }, base, {
      'POST /campaigns/1/ai-dm/rules-lookup': () => new Promise((resolve) => { answer = resolve; }),
    }, true);
    fireEvent.click(screen.getByTestId('ai-table-more'));
    fireEvent.click(screen.getByRole('button', { name: 'Rules lookup' }));
    fireEvent.change(screen.getByPlaceholderText(/./), { target: { value: 'prone' } });
    fireEvent.click(screen.getByRole('button', { name: 'Look it up' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    // Back in the fight meanwhile.
    toggle().focus();
    await act(async () => answer({ query: 'prone', result: 'You can only crawl.' }));
    expect((await screen.findByRole('log', { name: 'AI DM transcript' })).textContent).toContain('You can only crawl.');
    await new Promise((resolve) => { requestAnimationFrame(resolve); });
    expect(document.activeElement).toBe(toggle());
  });

  test('a refusal is said beside the buttons, and the panel stays folded', async () => {
    await open('the fight page', { role: 'player' }, base, { 'POST /campaigns/1/ai-dm/request-takeover': () => refuse(409, 'Not now.') }, true);
    fireEvent.click(screen.getByRole('button', { name: 'Ask to take over' }));
    await screen.findByText('Not now.');
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
  });
});
