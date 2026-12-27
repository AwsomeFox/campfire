/**
 * How the fight page follows the table: which live event makes it read what again, and whose turn
 * it says it is. The usual notices are in RunSessionPage.liveFight.spec.tsx; here are the rarer
 * ways a turn can reach the page, and what it still knows after a short visit to another fight.
 */
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { focusManager } from '@tanstack/react-query';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Combatant } from '@campfire/schema';
import '../../src/i18n';
import { combatant, installBrowserStubs, turnWorkspace, type Route } from './support/fight';
import { aria, fight, goblin, openFight, orc } from './support/fightPage';
import { liveStream } from './support/liveStream';

vi.mock('../../src/lib/useCampaignEvents', async (original) => ({
  ...(await original<typeof import('../../src/lib/useCampaignEvents')>()),
  useCampaignEvents: (await import('./support/liveStream')).useFakeCampaignEvents,
}));

vi.setConfig({ testTimeout: 20_000 });

type Page = Awaited<ReturnType<typeof openFight>>;

/** What the server says about fight 1 right now. */
let now: ReturnType<typeof fight>;
/** The combatant that the server counts as this player's own on top of Aria. */
let alsoYours: number | undefined;

const turn = () => {
  const actor = now.combatants.find((c) => c.id === now.currentCombatantId);
  return turnWorkspace({
    round: now.round,
    current: actor ? { combatantId: actor.id, name: actor.name, kind: actor.kind, characterId: actor.characterId } : null,
    isYourTurn: actor != null && (actor.id === aria.id || actor.id === alsoYours),
  });
};

/** Opens fight 1 as Aria's player. The page reads only when something tells it to, not by the clock. */
async function openAsAriasPlayer(routes: Record<string, Route> = {}): Promise<Page> {
  const page = await openFight({ role: 'player', routes: { 'GET /encounters/1': () => now, 'GET /encounters/1/turn': turn, ...routes } });
  await quiet(page);
  return page;
}

async function quiet({ view }: Page) {
  focusManager.setFocused(false);
  await waitFor(() => expect(view.client.isFetching()).toBe(0));
  await act(() => new Promise<void>((done) => { setTimeout(done, 0); }));
}

/** The server moves the turn on. Nobody has told the page yet. */
const serverMovesTo = (currentCombatantId: number | null, turnVersion: number, round = now.round) => {
  now = { ...now, currentCombatantId, turnVersion, round };
};
const turnFrame = () =>
  liveStream.send({ type: 'encounter.turn_changed', encounterId: 1, currentCombatantId: now.currentCombatantId, turnVersion: now.turnVersion, round: now.round });
const changedFrame = () => liveStream.send({ type: 'encounter.updated', encounterId: 1 });

const ticker = () => screen.queryByTestId('turn-ticker')?.textContent ?? null;
const takeover = () => screen.queryByTestId('turn-takeover')?.textContent ?? null;
const pulsing = () => document.querySelectorAll('.cf-turn-beat-pulse').length;
const never: Route = () => new Promise(() => {});

beforeAll(installBrowserStubs);
beforeEach(() => {
  localStorage.clear();
  now = fight({ currentCombatantId: goblin.id });
  alsoYours = undefined;
  document.title = 'Ambush';
});
afterEach(() => {
  cleanup();
  focusManager.setFocused(undefined);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('turn notices', () => {
  test('a new round is announced as a round, also when nobody can be named', async () => {
    await openAsAriasPlayer();
    serverMovesTo(null, 6, 3);
    await turnFrame();
    expect(ticker()).toBe('Round 3');
    expect(takeover()).toBeNull();
  });

  test('a new round that starts with your turn says both', async () => {
    await openAsAriasPlayer();
    serverMovesTo(aria.id, 6, 3);
    await turnFrame();
    expect(ticker()).toBe('Round 3');
    expect(takeover()).toContain('Aria');
  });

  test('a creature that you play is your turn too, once the server says so', async () => {
    await openAsAriasPlayer();
    alsoYours = orc.id;
    serverMovesTo(orc.id, 6);
    await turnFrame();
    expect(ticker()).toBe("Orc's turn");
    await changedFrame();
    await waitFor(() => expect(takeover()).toContain('Orc'));
  });

  test('a turn that only a normal read saw is the new starting point', async () => {
    const page = await openAsAriasPlayer();
    serverMovesTo(aria.id, 6);
    await changedFrame();
    await quiet(page);
    expect(ticker()).toBeNull();

    // Compared with the turn before that read, this would be no change.
    serverMovesTo(goblin.id, 7);
    await turnFrame();
    expect(ticker()).toBe("Goblin's turn");
  });

  test('your cards pulse for a moment, and not at all with reduced motion', async () => {
    const page = await openAsAriasPlayer();
    serverMovesTo(aria.id, 6);
    await turnFrame();
    await changedFrame();
    await waitFor(() => expect(pulsing()).toBeGreaterThan(0));
    await waitFor(() => expect(pulsing()).toBe(0));

    serverMovesTo(goblin.id, 7);
    await turnFrame();
    await changedFrame();
    await quiet(page);
    vi.spyOn(window, 'matchMedia').mockImplementation((query) =>
      ({ matches: query.includes('reduced-motion'), media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }) as unknown as MediaQueryList);
    serverMovesTo(aria.id, 8);
    await turnFrame();
    await changedFrame();
    expect(takeover()).toContain('Aria');
    expect(pulsing()).toBe(0);
  });

  test('on a phone, where the page itself scrolls, your turn moves only the panel', async () => {
    const phone = document.head.appendChild(document.createElement('style'));
    phone.textContent = '.cf-vtt { overflow-y: auto; }';
    const scrolled = vi.spyOn(Element.prototype, 'scrollIntoView');
    try {
      await openAsAriasPlayer();
      fireEvent.click(screen.getByTestId('encounter-vtt-tab-party'));
      serverMovesTo(aria.id, 6);
      await turnFrame();
      await act(() => new Promise<void>((done) => { requestAnimationFrame(() => done()); }));
      expect(takeover()).toContain('Aria');
      expect(screen.getByTestId('encounter-vtt-tab-turn').getAttribute('aria-selected')).toBe('true');
      expect(scrolled.mock.contexts.map((el) => (el as HTMLElement).id)).not.toContain('turn-workspace');
    } finally {
      phone.remove();
    }
  });

  test('after a visit to a fight that still loads, the turn on return is quiet and the next one is not', async () => {
    const page = await openAsAriasPlayer({ 'GET /encounters/2': never });
    serverMovesTo(aria.id, 6);
    await turnFrame();
    expect(takeover()).toContain('Aria');
    fireEvent.click(screen.getByText('Go to the other fight'));
    await waitFor(() => expect(screen.queryByTestId('combatant-row-101')).toBeNull());
    expect(takeover()).toBeNull();

    serverMovesTo(orc.id, 7);
    fireEvent.click(screen.getByText('Back to the first fight'));
    await screen.findByTestId('combatant-row-101');
    await waitFor(() => expect(page.view.client.isFetching({ queryKey: ['encounter', 1] })).toBe(0));
    // The page read this turn when it came back, so its event is no news.
    await turnFrame();
    expect(ticker()).toBeNull();
    serverMovesTo(goblin.id, 8);
    await turnFrame();
    expect(ticker()).toBe("Goblin's turn");
  });
});

describe('the title of a tab that is in the background', () => {
  const YOURS = /^● Your turn — /;
  beforeEach(() => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  });

  test('says that it is your turn, until the event that ends it', async () => {
    const page = await openAsAriasPlayer();
    expect(document.title).not.toMatch(YOURS);
    serverMovesTo(aria.id, 6);
    await turnFrame();
    expect(document.title).toMatch(YOURS);
    await changedFrame();
    await quiet(page);
    expect(document.title).toMatch(YOURS);

    // Whose turn it is comes with the event: no need to wait for an answer.
    page.server.routes['GET /encounters/1/turn'] = never;
    serverMovesTo(goblin.id, 7);
    await turnFrame();
    expect(document.title).not.toMatch(YOURS);
  });

  test('follows a turn that came while the connection was down', async () => {
    const page = await openAsAriasPlayer();
    serverMovesTo(aria.id, 6);
    await liveStream.reconnect();
    await waitFor(() => expect(document.title).toMatch(YOURS));

    // Nobody in the list has the turn now. The page hears of it by reading, and does not wait for more.
    page.server.routes['GET /encounters/1/turn'] = never;
    serverMovesTo(null, 7);
    await changedFrame();
    await waitFor(() => expect(document.title).not.toMatch(YOURS));
  });

  test.each<[string, () => Promise<void>, () => void]>([
    ['a read says that nobody has the turn', changedFrame, () => serverMovesTo(null, 7)],
    ['a character may have changed hands', () => liveStream.send({ type: 'character.updated', characterId: 7 }), () => {}],
  ])('does not wait for the answer about the turn when %s', async (_when, happens, before) => {
    const page = await openAsAriasPlayer();
    serverMovesTo(aria.id, 6);
    await turnFrame();
    await changedFrame();
    await quiet(page);
    expect(document.title).toMatch(YOURS);
    page.server.routes['GET /encounters/1/turn'] = never;
    page.server.routes['GET /campaigns/1/characters'] = never;
    before();
    await happens();
    await waitFor(() => expect(document.title).not.toMatch(YOURS));
  });

  test('ends with the fight', async () => {
    await openAsAriasPlayer();
    serverMovesTo(aria.id, 6);
    await turnFrame();
    expect(document.title).toMatch(YOURS);
    now = { ...now, status: 'ended', currentCombatantId: null };
    await changedFrame();
    await waitFor(() => expect(document.title).not.toMatch(YOURS));
  });
});

describe('live events', () => {
  const FIGHT = ['/encounters/1', '/encounters/1/difficulty', '/encounters/1/events', '/encounters/1/turn'];
  const ACTIONS = [11, 101, 102].map((id) => `/encounters/1/combatants/${id}/actions`);
  const SHEETS = '/campaigns/1/characters';
  const CHECKS = ['/campaigns/1/check-requests', '/campaigns/1/rolls'];
  const SAFETY = '/campaigns/1/safety';
  const CAMPAIGNS = '/campaigns';
  const EVERYTHING = [...FIGHT, ...ACTIONS, SHEETS, ...CHECKS, SAFETY, CAMPAIGNS];

  const event = (type: string, more: Record<string, unknown> = {}) => () => liveStream.send({ type, ...more });
  test.each<[string, () => Promise<void>, string[]]>([
    ['a change of this fight', event('encounter.updated', { encounterId: 1 }), [...FIGHT, ...ACTIONS]],
    ['a change of this fight and of a sheet', event('encounter.updated', { encounterId: 1, sheetMirrored: true }), [...FIGHT, ...ACTIONS, SHEETS]],
    ['a turn', event('encounter.turn_changed', { encounterId: 1, currentCombatantId: 102, turnVersion: 6, round: 2 }), ['/encounters/1/turn']],
    ['a changed sheet', event('character.updated', { characterId: 7 }), ['/encounters/1/turn', ...ACTIONS, SHEETS]],
    ['a rest of the party', event('party.rest.updated', { batchId: 1, characterIds: [7] }), [SHEETS]],
    ['a check that is asked for', event('check.requested', { requestId: 1, characterId: 7, userId: '2' }), CHECKS],
    ['a check that is answered', event('check.resolved', { requestId: 1, characterId: 7, userId: '2' }), CHECKS],
    ['a safety pause', event('safety.hold', { active: true }), [SAFETY]],
    ['a changed campaign', event('campaign.updated'), [CAMPAIGNS]],
    ['a ping', event('encounter.ping', { encounterId: 1, ping: { x: 1, y: 2 } }), []],
    ['another DM who looks in', event('encounter.presence', { encounterId: 1, members: [] }), []],
    ['a change of another fight', event('encounter.updated', { encounterId: 2, sheetMirrored: true }), []],
    ['a turn in another fight', event('encounter.turn_changed', { encounterId: 2, currentCombatantId: 5, turnVersion: 9, round: 1 }), []],
    ['a deleted other fight', event('encounter.deleted', { encounterId: 2 }), []],
    ['a restored connection', () => liveStream.reconnect(), EVERYTHING],
    ['a recovered stream', () => liveStream.recover(), EVERYTHING],
  ])('after %s, exactly what it may have changed is read again', async (_name, happen, paths) => {
    const page = await openFight();
    await waitFor(() => { for (const path of ACTIONS) expect(page.server.to('GET', path)).not.toHaveLength(0); });
    await quiet(page);
    const before = page.server.sent.length;
    await happen();
    await quiet(page);
    const read = page.server.sent.slice(before).filter((request) => request.method === 'GET').map((request) => request.path);
    expect([...new Set(read)].sort()).toEqual([...paths].sort());
    expect(screen.getByTestId('combatant-row-101')).toBeTruthy();
  });

  test('when this fight is deleted, the page goes to the list', async () => {
    await openFight();
    await liveStream.send({ type: 'encounter.deleted', encounterId: 1 });
    expect(screen.queryByTestId('combatant-row-101')).toBeNull();
  });

  test('shows which other DMs are here, and says again that you are when the connection is back', async () => {
    const page = await openFight();
    await quiet(page);
    const others = () => screen.queryAllByTestId(/^encounter-presence-chip-/).map((chip) => chip.dataset.testid);
    const members = (userId: string) => [{ userId, activity: 'viewing', since: '2026-01-01T00:00:00.000Z', lastSeenAt: '2026-01-01T00:00:00.000Z' }];
    await liveStream.send({ type: 'encounter.presence', encounterId: 1, members: members('8') });
    expect(others()).toEqual(['encounter-presence-chip-8']);
    await liveStream.send({ type: 'encounter.presence', encounterId: 2, members: members('9') });
    expect(others()).toEqual(['encounter-presence-chip-8']);

    for (const back of [liveStream.reconnect, liveStream.recover]) {
      const declared = page.server.to('POST', '/encounters/1/presence').length;
      await back();
      await waitFor(() => expect(page.server.to('POST', '/encounters/1/presence')).toHaveLength(declared + 1));
    }
  });

  test.each([
    ['a restored connection', liveStream.reconnect],
    ['a recovered stream', liveStream.recover],
  ])('after %s, the page is not called live until the fight is read again', async (_name, back) => {
    const page = await openFight();
    await quiet(page);
    const state = () => screen.getByTestId('encounter-sync-chip').textContent;
    expect(state()).toBe('Live');
    let answer = () => {};
    page.server.routes['GET /encounters/1'] = () => new Promise((done) => { answer = () => done(fight()); });
    await back();
    expect(state()).toBe('Stale');
    await waitFor(() => expect(page.server.to('GET', '/encounters/1').length).toBeGreaterThan(1));
    await act(async () => answer());
    await waitFor(() => expect(state()).toBe('Live'));
  });
});

/** Someone who joins the fight. */
const wolf: Combatant = combatant({ id: 103, name: 'Wolf', initiative: 20 });
test('while the fight is read again, a turn is named from what the page already knows', async () => {
  const page = await openAsAriasPlayer();
  now = { ...now, combatants: [wolf, ...now.combatants] };
  await changedFrame();
  await quiet(page);
  page.server.routes['GET /encounters/1'] = never;
  serverMovesTo(wolf.id, 6);
  await changedFrame();
  await turnFrame();
  expect(ticker()).toBe("Wolf's turn");
});
