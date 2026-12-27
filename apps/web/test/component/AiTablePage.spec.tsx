/**
 * The AI table page, mounted against a small stand-in for the server: when the box to write in is
 * open, what the quick requests do, how the page follows the session, and the changes that wait
 * for the DM. The browser specs `ai-tool-confirmations` and `ai-table-readable` cover the layout.
 */
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { Link, Route, Routes } from 'react-router-dom';
import { EncounterWithCombatants, type Role } from '@campfire/schema';
import '../../src/i18n';
import AiTablePage from '../../src/features/ai-dm/AiTablePage';
import { EncounterAiDriverPanel } from '../../src/features/ai-dm/EncounterAiDriverPanel';
import { AiDmLiveActivityProvider, useAiDmLiveActivityState } from '../../src/features/ai-dm/useAiDmLiveActivity';
import { setTranscriptRemember } from '../../src/features/ai-dm/transcriptPrivacy';
import { AT, refuse, renderAs, serve, type Routes as ServerRoutes } from './support/appServer';
import { installBrowserStubs } from './support/browserStubs';

beforeAll(installBrowserStubs);
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

const SESSION = '/campaigns/1/ai-dm/session';
const CONFIRMATIONS = '/campaigns/1/ai-dm/tool-confirmations';
const GO_ON = '/campaigns/1/ai-dm/go-on';
const session = {
  campaignId: 1, status: 'idle', state: 'running', phase: 'active', scene: null, lastNarration: null,
  lastTurnAt: null, turnCount: 0, stuck: null, levers: [], actingDm: null, vote: null, takeoverRequestedBy: null,
};

function server(routes: ServerRoutes = {}) {
  return serve({
    'GET /campaigns/1/ai-dm': () => ({ campaignId: 1, mode: 'driver', enabled: true, tokenBudget: 1000, tokensUsed: 0 }),
    [`GET ${SESSION}`]: () => session,
    'GET /campaigns/1/safety': () => ({ active: false }),
    'GET /campaigns/1/ai-dm/transcript': () => ({ items: [], nextCursor: null, hasMore: false }),
    'GET /campaigns/1/ai-dm/readiness': () => null,
    ...routes,
  });
}

const fight = EncounterWithCombatants.parse({ id: 1, campaignId: 1, name: 'Ambush', combatants: [], createdAt: AT, updatedAt: AT });

/** The same AI, on the fight page: a panel that follows the session through the app frame. */
function FightPanel({ role }: { role: Role }) {
  return (
    <AiDmLiveActivityProvider value={useAiDmLiveActivityState(1)}>
      <EncounterAiDriverPanel campaignId={1} encounterId={1} encounter={fight} isDm={role === 'dm'} canCompose={role !== 'viewer'} />
    </AiDmLiveActivityProvider>
  );
}

function openTable(role: Role) {
  renderAs(role, <Routes><Route path="/c/:campaignId/table" element={<AiTablePage />} /></Routes>, '/c/1/table');
}

async function openFightPanel(role: Role) {
  renderAs(role, <FightPanel role={role} />);
  fireEvent.click(await screen.findByTestId('encounter-ai-driver-toggle'));
}

const SURFACES = [['the AI table', openTable], ['the panel on the fight page', openFightPanel]] as const;

const box = () => screen.findByRole<HTMLTextAreaElement>('textbox', { name: /^Your action/ });
const helpOf = (el: HTMLElement) => (el.getAttribute('aria-describedby') ?? '')
  .split(' ').map((id) => document.getElementById(id)?.textContent ?? '').join(' ');

describe.each(SURFACES)('writing to the AI on %s', (_name, open) => {
  test('the box closes for everyone when the session ends, says why, and leaves the way back', async () => {
    const answer = { ...session };
    const api = server({ [`GET ${SESSION}`]: () => answer });
    await open('player');
    await waitFor(async () => expect((await box()).disabled).toBe(false));
    await waitFor(() => expect(api.listening()).toBe(true));

    // Someone else ended it: this page hears of it only through the live event.
    answer.phase = 'ended';
    await api.live({ type: 'phase', phase: 'ended' });
    await waitFor(async () => expect((await box()).disabled).toBe(true));
    expect(helpOf(await box())).toContain('This session has ended. Start a new one to keep playing.');

    fireEvent.click(screen.getByRole('button', { name: 'Start Session' }));
    await waitFor(() => expect(api.to('POST', '/campaigns/1/ai-dm/start-session')).toHaveLength(1));
  });

  test('a DM reads the proposals of the turn on the card for as long as they wait, and a player asks for none (#2484)', async () => {
    let pending: unknown[] = [{
      id: 1, campaignId: 1, entityType: 'quest', entityId: null, action: 'create', payload: { title: 'Free the town' }, snapshot: null,
      status: 'pending', createdAt: AT, updatedAt: AT, aiTurnId: 'turn-a',
    }];
    const api = server({ 'GET /campaigns/1/proposals': () => pending });
    await open('dm');
    await screen.findByText('Create quest "Free the town"');
    expect(screen.getByRole('button', { name: 'Approve' })).toBeTruthy();
    await waitFor(() => expect(api.listening()).toBe(true));
    // Answered on the Proposals page, or by another DM.
    pending = [];
    await api.live({ type: 'state', state: 'awaiting_players' });
    await waitFor(() => expect(screen.queryByText('Create quest "Free the town"')).toBeNull());

    cleanup();
    const before = api.to('GET', '/campaigns/1/proposals').length;
    pending = [{ id: 1 }];
    await open('player');
    await waitFor(async () => expect((await box()).disabled).toBe(false));
    expect(api.to('GET', '/campaigns/1/proposals')).toHaveLength(before);
  });

  test('an AI that got stuck leaves the box open and says how to carry on', async () => {
    server({ [`GET ${SESSION}`]: () => ({ ...session, state: 'awaiting_players', stuck: { reason: 'provider_error' } }) });
    await open('player');
    await waitFor(async () => expect(helpOf(await box())).toContain('Send a message to carry on'));
    expect((await box()).disabled).toBe(false);
  });

  test('a request that is cut off: a message that is in the story leaves the box, any other stays', async () => {
    let cut = () => {};
    const api = server({
      'POST /campaigns/1/ai-dm/message': () => new Promise((resolve) => {
        cut = () => resolve(new Response('<html>', { status: 504, statusText: 'Gateway Timeout' }));
      }),
    });
    await open('player');
    await waitFor(async () => expect((await box()).disabled).toBe(false));
    await waitFor(() => expect(api.listening()).toBe(true));
    const send = async (text: string, nth: number) => {
      fireEvent.change(await box(), { target: { value: text } });
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
      await waitFor(() => expect(api.to('POST', '/campaigns/1/ai-dm/message')).toHaveLength(nth));
      return api.to('POST', '/campaigns/1/ai-dm/message')[nth - 1]!.body as { clientRef: string };
    };

    const { clientRef } = await send('I run away.', 1);
    await api.live({
      type: 'transcript',
      event: {
        campaignId: 1, kind: 'player.action', seq: 1, eventId: 'e1', actorUserId: '2', actorName: 'Runa', clientRef,
        turnId: null, payload: { text: 'I run away.' }, at: AT,
      },
    });
    cut();
    await waitFor(async () => expect((await box()).value).toBe(''));
    expect(screen.queryByText('Gateway Timeout')).toBeNull();

    await send('I hide.', 2);
    cut();
    await screen.findByText('Gateway Timeout');
    expect((await box()).value).toBe('I hide.');
  });
});

test('a viewer of an ended session gets neither a box nor a button to start', async () => {
  server({ [`GET ${SESSION}`]: () => ({ ...session, phase: 'ended' }) });
  openTable('viewer');
  expect((await screen.findByTestId('ai-phase-note')).textContent).toContain('This session has ended.');
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Start Session' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();
});

test.each(SURFACES)('what happens before the live connection stands is not missing on %s', async (_name, open) => {
  const said = (seq: number, text: string) => ({
    campaignId: 1, kind: 'narration', seq, eventId: `e${seq}`, actorUserId: null, actorName: null, clientRef: null, turnId: `t${seq}`, payload: { text }, at: AT,
  });
  const items = [said(1, 'The bell tolls.')];
  let connect = (): void => undefined;
  const connected = new Promise<void>((done) => { connect = done; });
  const api = server({
    'GET /campaigns/1/ai-dm/transcript': () => ({ items: [...items], nextCursor: null, hasMore: false }),
    'GET /campaigns/1/events': () => connected,
  });
  await open('player');
  await screen.findByText('The bell tolls.');
  items.push(said(2, 'It tolls again.'));
  expect(api.listening()).toBe(false);
  connect();
  await screen.findByText('It tolls again.');
});

test('the story says in words when the session changed', async () => {
  const row = (seq: number, payload: object) => ({
    campaignId: 1, kind: 'control', seq, eventId: `e${seq}`, actorUserId: null, actorName: null, clientRef: null, turnId: null, payload, at: AT,
  });
  server({
    'GET /campaigns/1/ai-dm/transcript': () => ({
      items: [
        row(1, { control: 'phase', phase: 'greeting' }),
        row(2, { control: 'phase', phase: 'intermission' }),
        row(3, { control: 'phase_interrupted', interrupted: 'wrap_up', phase: 'active' }),
      ],
      nextCursor: null,
      hasMore: false,
    }),
  });
  openTable('player');
  const story = await screen.findByRole('log', { name: 'Table transcript' });
  await waitFor(() => expect(story.textContent).toContain('The AI is opening the session.'));
  // A phase that only a newer server knows, and one that a restart cut off.
  expect(story.textContent).toContain('The session phase changed.');
  expect(story.textContent).toContain('A restart interrupted the wrap-up phase.');
});

describe('reading the story from the server (#2485)', () => {
  const STORY = (campaignId: number) => `/campaigns/${campaignId}/ai-dm/transcript`;
  const said = (campaignId: number, seq: number, text: string) => ({
    campaignId, kind: 'narration', seq, eventId: `s${campaignId}-${seq}`, actorUserId: null, actorName: null,
    clientRef: null, turnId: `t${seq}`, payload: { text }, at: AT,
  });
  const page = (...items: unknown[]) => ({ items, nextCursor: null, hasMore: false });
  /** Answers when the test says so, in the order it was asked. */
  function held() {
    const waiting: ((answer: unknown) => void)[] = [];
    return {
      route: () => new Promise((resolve) => { waiting.push(resolve); }),
      asked: () => waiting.length,
      answer: (value: unknown) => act(async () => { waiting.shift()!(value); }),
    };
  }
  const story = () => screen.findByRole('log', { name: 'Table transcript' });
  const loading = (log: HTMLElement) => within(log).queryByText('Loading…');
  const quiet = (log: HTMLElement) => within(log).queryByText('The table is quiet');

  test('says that it loads, and calls the table quiet only when the server knows no story', async () => {
    const history = held();
    server({ [`GET ${STORY(1)}`]: history.route });
    openTable('player');
    const log = await story();
    await waitFor(() => expect(history.asked()).toBe(1));
    expect(loading(log)).toBeTruthy();
    expect(quiet(log)).toBeNull();
    await history.answer(page());
    expect(loading(log)).toBeNull();
    expect(quiet(log)).toBeTruthy();
  });

  test('goes on saying that it loads when a new line comes in first', async () => {
    const history = held();
    const api = server({ [`GET ${STORY(1)}`]: history.route });
    openTable('player');
    const log = await story();
    await waitFor(() => expect(history.asked()).toBe(1));
    await waitFor(() => expect(api.listening()).toBe(true));
    await api.live({ type: 'transcript', event: said(1, 2, 'Something stirs.') });
    expect(log.textContent).toMatch(/Loading…[^]*Something stirs\./);
    await history.answer(page(said(1, 1, 'You wake.'), said(1, 2, 'Something stirs.')));
    expect(loading(log)).toBeNull();
    expect(log.textContent).toMatch(/You wake\.[^]*Something stirs\./);
  });

  test('says when it could not be read, and Retry brings the whole story, each part once', async () => {
    const history = held();
    const api = server({
      [`GET ${STORY(1)}`]: history.route,
      [`GET ${SESSION}`]: () => ({ ...session, scene: 'The chapel', lastNarration: 'The bell rings.' }),
    });
    openTable('player');
    const log = await story();
    await waitFor(() => expect(history.asked()).toBe(1));
    await history.answer(refuse(500));
    const note = within(log).getByRole('alert');
    expect(note.textContent).toContain("Couldn't load the story.");
    expect(quiet(log)).toBeNull();
    expect(loading(log)).toBeNull();

    // Play goes on meanwhile, and is not the whole story.
    await waitFor(() => expect(api.listening()).toBe(true));
    await api.live({ type: 'transcript', event: said(1, 3, 'Something stirs.') });
    expect(log.textContent).toContain('Something stirs.');
    expect(within(log).getByRole('alert')).toBe(note);

    fireEvent.click(within(note).getByRole('button', { name: 'Retry' }));
    const again = within(note).getByRole<HTMLButtonElement>('button', { name: 'Retrying…' });
    expect(again.disabled).toBe(true);
    await history.answer(refuse(500));
    fireEvent.click(within(note).getByRole('button', { name: 'Retry' }));
    await history.answer(page(said(1, 1, 'You wake.'), said(1, 2, 'The bell rings.'), said(1, 3, 'Something stirs.')));
    expect(within(log).queryByRole('alert')).toBeNull();
    for (const text of ['You wake.', 'The bell rings.', 'Something stirs.']) {
      expect(log.textContent!.split(text), text).toHaveLength(2);
    }
  });

  test('an answer for the table that was open before does not count for this one', async () => {
    const [one, two] = [held(), held()];
    server({
      [`GET ${STORY(1)}`]: one.route,
      [`GET ${STORY(2)}`]: two.route,
      'GET /campaigns/2/ai-dm': () => ({ campaignId: 2, mode: 'driver', enabled: true, tokenBudget: 1000, tokensUsed: 0 }),
      'GET /campaigns/2/ai-dm/session': () => ({ ...session, campaignId: 2 }),
    });
    renderAs('player', (
      <>
        <Link to="/c/2/table">Other table</Link>
        <Routes><Route path="/c/:campaignId/table" element={<AiTablePage />} /></Routes>
      </>
    ), '/c/1/table');
    await story();
    await waitFor(() => expect(one.asked()).toBe(1));
    fireEvent.click(screen.getByRole('link', { name: 'Other table' }));
    await waitFor(() => expect(two.asked()).toBe(1));
    await one.answer(page(said(1, 1, 'You wake.')));
    const log = await story();
    expect(log.textContent).not.toContain('You wake.');
    expect(loading(log)).toBeTruthy();
    await two.answer(page(said(2, 1, 'The ship sails.')));
    expect(log.textContent).toContain('The ship sails.');
  });
});

describe('what a screen reader reads out of the story', () => {
  const STORY = 'GET /campaigns/1/ai-dm/transcript';
  const row = (seq: number, kind: string, payload: object, more: object = {}) => ({
    campaignId: 1, kind, seq, eventId: `e${seq}`, actorUserId: null, actorName: null, clientRef: null, turnId: null, payload, at: AT, ...more,
  });
  const said = (seq: number, text: string, more?: object) => row(seq, 'player.action', { text }, { actorName: 'Runa', ...more });
  /** One reply of the AI, which is read out when it is whole. */
  const reply = (seq: number, text: string) => [
    row(seq, 'narration', { text }, { turnId: `t${seq}` }),
    row(seq + 1, 'turn.ended', { stopReason: 'end_turn' }, { turnId: `t${seq}` }),
  ];
  const tool = (seq: number, name: string, more: object = {}) => row(seq, 'tool', { name, isError: false, proposed: false, ...more });
  const page = (...items: unknown[]) => ({ items, nextCursor: null, hasMore: false });
  const readOut = async () => {
    const log = await screen.findByRole('log', { name: 'Narration announcements' });
    return [...log.children].map((line) => line.textContent);
  };
  const story = () => screen.getByRole('log', { name: 'Table transcript' });
  /** The story is asked for, and is answered when the test says so. */
  async function openWaiting(routes: ServerRoutes = {}, open: (role: Role) => unknown = openTable) {
    const waiting: ((answer: unknown) => void)[] = [];
    const api = server({ [STORY]: () => new Promise((resolve) => { waiting.push(resolve); }), ...routes });
    await open('player');
    await waitFor(() => expect(waiting).toHaveLength(1));
    await waitFor(() => expect(api.listening()).toBe(true));
    return {
      answer: (value: unknown) => act(async () => { waiting.shift()!(value); }),
      answerNewest: (value: unknown) => act(async () => { waiting.pop()!(value); }),
      live: async (...events: unknown[]) => { for (const event of events) await api.live({ type: 'transcript', event }); },
      /** An older line, sent again a minute later because something about it changed. */
      sentAgain: (event: unknown) => api.live({ type: 'transcript', event, at: '2026-01-01T00:01:00.000Z' }),
      /** The connection breaks and comes back, and the page asks for what it missed. */
      reconnect: async () => {
        const asked = waiting.length;
        await api.drop();
        await waitFor(() => expect(waiting).toHaveLength(asked + 1), { timeout: 5000 });
      },
    };
  }

  test('not what was said before the page opened, and once each what comes later', async () => {
    const table = await openWaiting();
    await table.answer(page(
      said(1, 'We open the gate.'),
      ...reply(2, 'It creaks.'),
      tool(4, 'roll_dice'),
      tool(5, 'end_encounter', { pendingConfirmation: true, outcome: 'waiting' }),
    ));
    expect(story().textContent).toContain('It creaks.');
    expect(await readOut()).toEqual([]);

    await table.live(said(6, 'I look.'), ...reply(7, 'A hall.'), tool(9, 'roll_dice'));
    // The DM answers a change that was in the old story.
    await table.live(tool(5, 'end_encounter', { pendingConfirmation: true, outcome: 'applied' }));
    await table.live(said(6, 'I look.'));
    expect(await readOut()).toEqual(['Runa: I look.', 'DM: A hall.', 'Roll dice', 'End encounter · approved and made']);
  });

  test('a line that comes in while the story loads, but not the story', async () => {
    const table = await openWaiting();
    await table.live(...reply(3, 'Something stirs.'));
    await table.answer(page(said(1, 'We open the gate.'), said(2, 'I wait.'), ...reply(3, 'Something stirs.')));
    expect(story().textContent).toContain('We open the gate.');
    expect(await readOut()).toEqual(['DM: Something stirs.']);
  });

  test('not the story that Retry brings, nor again a line that came in meanwhile', async () => {
    const table = await openWaiting();
    await table.answer(refuse(500));
    await table.live(said(3, 'Something stirs.'));
    expect(await readOut()).toEqual(['Runa: Something stirs.']);
    fireEvent.click(within(story()).getByRole('button', { name: 'Retry' }));
    await table.answer(page(said(1, 'We open the gate.'), said(2, 'I wait.'), said(3, 'Something stirs.')));
    expect(story().textContent).toContain('We open the gate.');
    expect(await readOut()).toEqual(['Runa: Something stirs.']);
    await table.live(said(4, 'I run.'));
    expect(await readOut()).toEqual(['Runa: Something stirs.', 'Runa: I run.']);
  });

  test.each(SURFACES)('%s: what was missed after a live line, also when the story could not be read', async (_name, open) => {
    const table = await openWaiting({}, open);
    await table.answer(refuse(500));
    await table.live(said(12, 'I look.'));
    await table.reconnect();
    await table.answer(page(said(13, 'I listen.'), ...reply(14, 'A bell.')));
    expect(await readOut()).toEqual(['Runa: I look.', 'Runa: I listen.', 'DM: A bell.']);
  });

  test.each(SURFACES)('%s: what was missed while the story is still loading', async (_name, open) => {
    const table = await openWaiting({}, open);
    await table.live(said(12, 'I look.'));
    await table.reconnect();
    // The catch-up answers before the story does.
    await table.answerNewest(page(said(13, 'I listen.')));
    await table.answer(page(said(5, 'We open the gate.'), said(12, 'I look.')));
    expect(await readOut()).toEqual(['Runa: I look.', 'Runa: I listen.']);
  });

  test.each(SURFACES)('%s: not an old message that the AI takes up while the story loads', async (_name, open) => {
    const table = await openWaiting({}, open);
    await table.sentAgain(said(5, 'We open the gate.'));
    await table.sentAgain(said(6, 'I wait.', { payload: { text: 'I wait.', unread: 'dropped' } }));
    const dispute = row(7, 'control', { control: 'dispute', objection: 'The gate was shut.' });
    await table.sentAgain(dispute);
    await table.answer(page(said(4, 'We arrive.'), said(5, 'We open the gate.'), dispute));
    expect(await readOut()).toEqual(['Runa: I wait. · The AI did not read this message. Send it again to get an answer.']);
  });

  test.each(SURFACES)('%s: not an old message that the AI takes up when the story could not be read, nor what is missed after it', async (_name, open) => {
    const table = await openWaiting({}, open);
    await table.answer(refuse(500));
    await table.sentAgain(said(5, 'We open the gate.'));
    expect(await readOut()).toEqual([]);
    await table.reconnect();
    await table.answer(page(said(6, 'It creaks.')));
    expect(await readOut()).toEqual([]);
  });

  test.each(SURFACES)('%s: a message missed on a page with the whole story, also when the AI has taken it up since', async (_name, open) => {
    const table = await openWaiting({}, open);
    await table.answer(page(said(1, 'We open the gate.')));
    await table.reconnect();
    await table.sentAgain(said(2, 'I wait.'));
    await table.answer(page(said(2, 'I wait.')));
    expect(await readOut()).toEqual(['Runa: I wait.']);
  });

  test('a rules answer, and my own message, that came before the story', async () => {
    const table = await openWaiting({
      [`GET ${SESSION}`]: () => ({ ...session, levers: ['rules_lookup'] }),
      'POST /campaigns/1/ai-dm/rules-lookup': () => ({ query: 'cover', result: 'Half cover gives +2.' }),
    });
    fireEvent.change(await box(), { target: { value: 'I hide.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(story().textContent).toContain('I hide.'));
    fireEvent.click(screen.getByTestId('ai-table-more'));
    fireEvent.click(await screen.findByRole('button', { name: 'Rules lookup' }));
    fireEvent.change(screen.getByPlaceholderText('Ask a rules question…'), { target: { value: 'cover' } });
    fireEvent.click(screen.getByRole('button', { name: 'Look it up' }));
    await waitFor(() => expect(story().textContent).toContain('Half cover gives +2.'));
    await table.answer(page(said(1, 'We open the gate.')));
    expect(story().textContent).toContain('We open the gate.');
    const heard = await readOut();
    expect(heard).toHaveLength(2);
    expect(heard[0]).toBe('robin: I hide.');
    expect(heard[1]).toContain('Half cover gives +2.');
  });

  test('not the scene that stands in for a story the server does not have', async () => {
    const table = await openWaiting({ [`GET ${SESSION}`]: () => ({ ...session, scene: 'The chapel', lastNarration: 'The bell rings.' }) });
    await table.answer(page());
    await waitFor(() => expect(story().textContent).toContain('The bell rings.'));
    await table.live(said(1, 'I listen.'));
    expect(await readOut()).toEqual(['Runa: I listen.']);
  });

  test('not the copy kept on this device', async () => {
    setTranscriptRemember(1, true);
    const first = await openWaiting();
    await first.answer(page(said(1, 'We open the gate.')));
    cleanup();
    const again = await openWaiting();
    await waitFor(() => expect(story().textContent).toContain('We open the gate.'));
    expect(await readOut()).toEqual([]);
    await again.answer(page(said(1, 'We open the gate.'), said(2, 'I wait.')));
    expect(await readOut()).toEqual([]);
  });

  test('my own message once, also when the live line comes after the answer', async () => {
    const api = server();
    openTable('player');
    await waitFor(async () => expect((await box()).disabled).toBe(false));
    await waitFor(() => expect(api.listening()).toBe(true));
    fireEvent.change(await box(), { target: { value: 'I hide.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(async () => expect(await readOut()).toEqual(['robin: I hide.']));
    const { clientRef } = api.to('POST', '/campaigns/1/ai-dm/message')[0]!.body as { clientRef: string };
    await api.live({ type: 'transcript', event: said(1, 'I hide.', { actorName: 'robin', clientRef }) });
    expect(await readOut()).toEqual(['robin: I hide.']);
  });

  test('nothing of the table that was open before', async () => {
    const api = server({
      [STORY]: () => page(said(1, 'We open the gate.')),
      'GET /campaigns/2/ai-dm': () => ({ campaignId: 2, mode: 'driver', enabled: true, tokenBudget: 1000, tokensUsed: 0 }),
      'GET /campaigns/2/ai-dm/session': () => ({ ...session, campaignId: 2 }),
      'GET /campaigns/2/ai-dm/transcript': () => page({ ...said(1, 'The ship sails.'), campaignId: 2, eventId: 'other' }),
    });
    renderAs('player', (
      <>
        <Link to="/c/2/table">Other table</Link>
        <Routes><Route path="/c/:campaignId/table" element={<AiTablePage />} /></Routes>
      </>
    ), '/c/1/table');
    await waitFor(() => expect(api.listening()).toBe(true));
    await waitFor(() => expect(story().textContent).toContain('We open the gate.'));
    await api.live({ type: 'transcript', event: said(2, 'I wait.') });
    expect(await readOut()).toEqual(['Runa: I wait.']);
    fireEvent.click(screen.getByRole('link', { name: 'Other table' }));
    await waitFor(() => expect(story().textContent).toContain('The ship sails.'));
    expect(await readOut()).toEqual([]);
  });
});

describe('quick requests', () => {
  const quick = (name: string) => within(screen.getByRole('group', { name: 'Quick requests' })).getByRole('button', { name });

  test('add their words to what is typed, and only Send sends', async () => {
    const api = server();
    openTable('player');
    const text = await box();
    await waitFor(() => expect(text.disabled).toBe(false));
    const send = screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);

    fireEvent.change(text, { target: { value: 'I creep along the wall' } });
    for (const name of ['Simplify', 'Recap', 'Repeat turn cue', 'Explain']) fireEvent.click(quick(name));
    expect(text.value).toMatch(/^I creep along the wall\s+Simplify that[^]*Recap what's happened[^]*Remind me whose turn[^]*\S+$/);
    expect(api.to('POST', '/campaigns/1/ai-dm/message')).toHaveLength(0);

    // What they wrote can still be changed.
    fireEvent.change(text, { target: { value: 'I wait.' } });
    fireEvent.click(send);
    await waitFor(() => expect(api.to('POST', '/campaigns/1/ai-dm/message')).toHaveLength(1));
    expect(api.to('POST', '/campaigns/1/ai-dm/message')[0]!.body).toMatchObject({ displayText: 'I wait.' });
  });

  test('are gone while the box is closed', async () => {
    server({ [`GET ${SESSION}`]: () => ({ ...session, state: 'paused' }) });
    openTable('player');
    await waitFor(async () => expect((await box()).disabled).toBe(true));
    expect(screen.queryByRole('group', { name: 'Quick requests' })).toBeNull();
  });
});

describe('changes that wait for the DM', () => {
  const change = (id: string, tool: string, requestedAt: string) => ({
    id, tool, args: { encounterId: 3 }, toolCallId: id, profile: 'live', policy: 'confirm', requestedAt,
    actor: 'ai-dm-seat:7', triggeredBy: 'u1', turnNumber: 2,
  });

  test('appear at once, oldest first, and each button says what it is for', async () => {
    let waiting: unknown[] = [];
    const api = server({ [`GET ${CONFIRMATIONS}`]: () => waiting });
    openTable('dm');
    await waitFor(() => expect(api.to('GET', CONFIRMATIONS)).toHaveLength(1));
    await waitFor(() => expect(api.listening()).toBe(true));
    expect(screen.queryByTestId('ai-tool-confirmations')).toBeNull();

    waiting = [
      change('later', 'end_encounter', '2026-01-01T00:00:05.000Z'),
      change('first', 'begin_encounter', '2026-01-01T00:00:00.000Z'),
    ];
    await api.live({ type: 'tool-confirmation', action: 'requested' });
    const rows = await screen.findAllByTestId('ai-tool-confirmation-row');
    expect(rows.map((row) => row.dataset.tool)).toEqual(['begin_encounter', 'end_encounter']);

    const panel = screen.getByTestId('ai-tool-confirmations');
    const heading = document.getElementById(panel.getAttribute('aria-labelledby')!)!;
    expect(heading.textContent).toBeTruthy();
    // Someone who reads elsewhere on the page is told, with how many wait.
    expect(heading.closest('[role="status"]')?.textContent).toContain('2');
    for (const row of rows) {
      const what = row.querySelector('p')!.textContent!;
      for (const button of within(row).getAllByRole('button')) expect(helpOf(button)).toBe(what);
    }

    waiting = waiting.slice(0, 1);
    // They have only just come, so the buttons are off for a moment.
    await waitFor(() => expect(within(rows[0]!).getByTestId('ai-tool-confirmation-approve').getAttribute('aria-disabled')).toBeNull(), { timeout: 3000 });
    fireEvent.click(within(rows[0]!).getByTestId('ai-tool-confirmation-approve'));
    // Told in the app's own place for news, and the list is read again.
    const told = await screen.findByText("Action approved.");
    expect(told.getAttribute('aria-live')).toBe('polite');
    await waitFor(() => expect(screen.getAllByTestId('ai-tool-confirmation-row')).toHaveLength(1));
  });

  test('a player does not even ask for them', async () => {
    const api = server();
    openTable('player');
    await waitFor(async () => expect((await box()).disabled).toBe(false));
    expect(api.to('GET', CONFIRMATIONS)).toHaveLength(0);
  });
});

describe.each(SURFACES)('letting the AI go on after the answers, on %s (#2381)', (_name, open) => {
  const change = {
    id: 'c1', tool: 'begin_encounter', args: { encounterId: 3 }, toolCallId: 'c1', profile: 'live', policy: 'confirm', requestedAt: AT,
    actor: 'ai-dm-seat:7', triggeredBy: 'u1', turnNumber: 2,
  };
  const goOn = () => screen.findByRole('button', { name: 'Let the AI go on' });
  const ready = async () => {
    const button = await goOn();
    await waitFor(() => expect(button.getAttribute('aria-disabled')).toBeNull(), { timeout: 3000 });
    return button;
  };

  test('is offered once the last change is answered, not under a finger that still taps, and starts one turn', async () => {
    let waiting = [change];
    let offered = false;
    let finish = () => {};
    const api = server({
      [`GET ${CONFIRMATIONS}`]: () => waiting,
      [`GET ${GO_ON}`]: () => ({ offered }),
      'POST /campaigns/1/ai-dm/tool-confirmation': () => {
        waiting = [];
        offered = true;
        return { confirmation: null };
      },
      [`POST ${GO_ON}`]: () => new Promise((resolve) => { finish = () => resolve({}); }),
    });
    await open('dm');
    const approve = await screen.findByTestId('ai-tool-confirmation-approve');
    await waitFor(() => expect(api.listening()).toBe(true));
    expect(screen.queryByTestId('ai-go-on')).toBeNull();
    fireEvent.click(approve);

    const button = await goOn();
    expect(screen.queryByTestId('ai-tool-confirmation-row')).toBeNull();
    expect(helpOf(button)).toBe('What the AI asked for is answered. It goes on when you let it, or with the next message.');
    expect(button.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(button);
    expect(api.to('POST', GO_ON)).toHaveLength(0);

    await ready();
    fireEvent.click(button);
    fireEvent.click(button);
    offered = false;
    await api.live({ type: 'turn.start' });
    await waitFor(() => expect(screen.queryByTestId('ai-go-on')).toBeNull());
    finish();
    await waitFor(() => expect(api.to('GET', GO_ON).length).toBeGreaterThan(3));
    expect(api.to('POST', GO_ON)).toHaveLength(1);
    expect(screen.queryByTestId('ai-go-on')).toBeNull();
  });

  test('goes away when a turn begins, and says when it did not work', async () => {
    let offered = true;
    const api = server({
      [`GET ${GO_ON}`]: () => ({ offered }),
      [`POST ${GO_ON}`]: () => refuse(503, 'The AI is paused.'),
    });
    await open('dm');
    fireEvent.click(await ready());
    expect((await screen.findByText('The AI is paused.')).getAttribute('role')).toBe('alert');
    await waitFor(() => expect(api.listening()).toBe(true));
    offered = false;
    await api.live({ type: 'turn.start' }); // somebody wrote a message
    await waitFor(() => expect(screen.queryByTestId('ai-go-on')).toBeNull());
  });

  test('a player does not even ask whether it can', async () => {
    const api = server({ [`GET ${GO_ON}`]: () => ({ offered: true }) });
    await open('player');
    await waitFor(async () => expect((await box()).disabled).toBe(false));
    expect(api.to('GET', GO_ON)).toHaveLength(0);
    expect(screen.queryByTestId('ai-go-on')).toBeNull();
  });
});
