/**
 * The real fight page, mounted, against a small stand-in for the server.
 *
 * These tests replaced checks that read RunSessionPage's source text (#2327). They hold the
 * page to what a player or DM sees, and to what it sends, so its code can move between files
 * freely. The stand-in has one fight that is running (10) and one other (11); a test changes
 * `server` and then sends the page the same live frame that the real server would.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import {
  Campaign,
  Character,
  Combatant,
  DiceRoll,
  EncounterWithCombatants,
  Me,
  TurnWorkspace,
  type CampaignEvent,
  type Role,
  type TableAudioLevel,
} from '@campfire/schema';
import '../../src/i18n';
import type { CampaignEventsStatus } from '../../src/lib/useCampaignEvents';
import en from '../../src/i18n/locales/en/encounters.json';
import { deferred, elementBoxes, installBrowserStubs, scrolledIntoView, setReducedMotion } from './support/browserStubs';

type StreamHandlers = {
  onEvent: (event: CampaignEvent) => void;
  onReconnect?: () => void;
  onStreamRecovery?: () => void;
  onStatusChange?: (status: CampaignEventsStatus) => void;
};

const http = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  put: vi.fn(async () => ({})),
  delete: vi.fn(async () => ({})),
}));
const stream = vi.hoisted(() => ({ subscribers: new Set<{ current: unknown }>() }));

vi.mock('../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/api')>()),
  api: http,
}));
vi.mock('../../src/lib/useCampaignEvents', async (importOriginal) => {
  const { useEffect, useRef } = await import('react');
  return {
    ...(await importOriginal<typeof import('../../src/lib/useCampaignEvents')>()),
    useCampaignEvents: (_campaignId: number | undefined, handlers: StreamHandlers) => {
      const latest = useRef(handlers);
      latest.current = handlers;
      useEffect(() => {
        stream.subscribers.add(latest);
        latest.current.onStatusChange?.('connected');
        return () => {
          stream.subscribers.delete(latest);
        };
      }, []);
    },
  };
});

import RunSessionPage from '../../src/features/encounters/RunSessionPage';
import { BattleMap, type BattleMapProps } from '../../src/features/encounters/map/BattleMap';
import { CombatantRow, type CombatantRowProps } from '../../src/features/encounters/combat/CombatantRow';
import { AuthContext, type AuthState } from '../../src/app/auth';
import { CampaignProvider } from '../../src/app/CampaignContext';
import { CampaignAccessProvider } from '../../src/app/CampaignAccessContext';
import { RollResultToastProvider } from '../../src/components/RollResultToastContext';
import { REVEAL_COCKPIT_PANEL_EVENT } from '../../src/features/encounters/vtt/revealCockpitPanel';
import { ApiError } from '../../src/lib/api';
import { tableAudioEngine } from '../../src/lib/tableAudio';

const API = '/api/v1';
const { endDialog } = en.encounters.run;
const FIGHT = 10;
const OTHER_FIGHT = 11;
const OGRE = 101;
const MIRA = 102;
const GOBLIN = 103;
const WRAITH = 104;
const PLAYER = 7;
const DM = 1;

function combatant(id: number, name: string, extra: Record<string, unknown> = {}): Combatant {
  return Combatant.parse({
    id,
    encounterId: FIGHT,
    kind: 'monster',
    name,
    initiative: 200 - id,
    hpCurrent: 20,
    hpMax: 20,
    conditions: [],
    sortOrder: id,
    tokenX: 50,
    tokenY: 50,
    tokenSize: 'medium',
    turnState: { used: {}, movementUsedFt: 0, concentration: null, pendingConcentrationChecks: [], delaying: false, readied: null },
    ...extra,
  });
}

function fight(id: number, combatants: Combatant[], extra: Record<string, unknown> = {}): EncounterWithCombatants {
  return EncounterWithCombatants.parse({
    id,
    campaignId: 1,
    name: `Fight ${id}`,
    status: 'running',
    round: 1,
    turnVersion: 5,
    currentCombatantId: combatants[0]!.id,
    combatants,
    mapAttachmentId: 42,
    gridSize: 5,
    gridScale: 5,
    gridUnit: 'ft',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  });
}

function mira(ownerUserId: string): Character {
  return Character.parse({
    id: 201,
    campaignId: 1,
    name: 'Mira',
    ownerUserId,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
}

const server = { fights: new Map<number, EncounterWithCombatants>(), characters: [] as Character[] };

function change(id: number, patch: Partial<EncounterWithCombatants>): EncounterWithCombatants {
  const next = { ...server.fights.get(id)!, ...patch };
  server.fights.set(id, next);
  return next;
}

function turnOf(id: number, userId: number): TurnWorkspace {
  const current = server.fights.get(id)!;
  const actor = current.combatants.find((c) => c.id === current.currentCombatantId);
  const owner = server.characters.find((c) => c.id === actor?.characterId)?.ownerUserId ?? null;
  return TurnWorkspace.parse({
    encounterId: id,
    status: current.status,
    round: current.round,
    current: actor
      ? { combatantId: actor.id, name: actor.name, kind: actor.kind, characterId: actor.characterId, ownerUserId: owner }
      : null,
    next: null,
    isYourTurn: owner === String(userId),
    canEndTurn: owner === String(userId),
    dmControlsTurns: false,
    requireDmTurnConfirmation: false,
    actionEconomy: [],
    movement: null,
    reactionAvailable: true,
    concentration: null,
    activeEffects: [],
    suggestedActions: [],
    startPrompts: [],
    endPrompts: [],
    spellSlots: null,
    spells: [],
  });
}

/** Requests that a test wants to hold, or answer itself, before the stand-in sees them. */
let intercept: (method: string, path: string, body?: unknown) => Promise<unknown> | undefined = () => undefined;

function answer(method: 'get' | 'post' | 'patch', userId: number) {
  return async (url: string, body?: unknown) => {
    const path = url.slice(API.length);
    const held = intercept(method, path, body);
    if (held) return held;
    const own = /^\/encounters\/(\d+)(\/.*)?$/.exec(path);
    const id = Number(own?.[1]);
    const rest = own?.[2] ?? '';
    if (method === 'get') {
      if (own && rest === '') return server.fights.get(id);
      if (own && rest === '/turn') return turnOf(id, userId);
      if (own && rest === '/events') return [];
      if (path === '/campaigns') return [Campaign.parse({
        id: 1,
        name: 'Cinderhaven',
        ruleSystem: 'dnd5e',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      })];
      if (path === '/campaigns/1/characters') return server.characters;
      if (path === '/campaigns/1/members') return [];
      if (path === '/campaigns/1/safety') return { campaignId: 1, active: false, activatedAt: null, activatedByName: null };
      if (path === '/rules/packs') return [];
    }
    if (method === 'patch' && own) {
      if (rest === '') return change(id, body as Partial<EncounterWithCombatants>);
      return server.fights.get(id)!.combatants[0];
    }
    throw new ApiError(404, `no answer for ${method} ${path}`);
  };
}

/** Paths a mock was asked for, without the API prefix. */
const paths = (mock: typeof http.get) => mock.mock.calls.map(([url]) => String(url).slice(API.length));
const bodiesSent = (mock: typeof http.post, path: string) =>
  mock.mock.calls.filter(([url]) => url === `${API}${path}`).map(([, body]) => body as Record<string, unknown>);

let queryClient: QueryClient | undefined;

async function openFight(role: Role, options: { colorVisionAssist?: boolean; tableAudio?: TableAudioLevel; fight?: number } = {}) {
  const userId = role === 'dm' ? DM : PLAYER;
  http.get.mockImplementation(answer('get', userId));
  http.post.mockImplementation(answer('post', userId));
  http.patch.mockImplementation(answer('patch', userId));
  const auth: AuthState = {
    me: Me.parse({
      user: {
        id: userId,
        username: 'tester',
        colorVisionAssist: options.colorVisionAssist ?? false,
        tableAudio: options.tableAudio ?? 'off',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      memberships: [{ campaignId: 1, role, characterId: null }],
      instance: { instanceId: 'test-instance', dataGeneration: 1 },
    }),
    ready: true,
    connectionError: false,
    staleIdentity: false,
    lastSyncedAt: null,
    sessionExpired: false,
    isAdmin: false,
    roleIn: () => role,
    refresh: async () => {},
    logout: async () => {},
  };
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retryDelay: 1 } },
  });
  const router = createMemoryRouter(
    [
      {
        path: '/c/:campaignId/encounters/:encounterId',
        element: (
          <CampaignAccessProvider campaignId={1}>
            <RunSessionPage />
          </CampaignAccessProvider>
        ),
      },
      { path: '*', element: null },
    ],
    { initialEntries: [`/c/1/encounters/${options.fight ?? FIGHT}`] },
  );
  render(
    <QueryClientProvider client={queryClient}>
      <AuthContext.Provider value={auth}>
        <CampaignProvider>
          <RollResultToastProvider>
            <RouterProvider router={router} />
          </RollResultToastProvider>
        </CampaignProvider>
      </AuthContext.Provider>
    </QueryClientProvider>,
  );
  await screen.findByTestId(`combatant-row-${server.fights.get(options.fight ?? FIGHT)!.combatants[0]!.id}`);
  // The page is only settled once it knows the characters and whose turn it is.
  await settled();
  return router;
}

function toEveryStream(send: (handlers: StreamHandlers) => void) {
  act(() => {
    for (const subscriber of [...stream.subscribers]) send(subscriber.current as StreamHandlers);
  });
}

const frame = (event: Record<string, unknown>) =>
  toEveryStream((handlers) =>
    handlers.onEvent({ campaignId: 1, encounterId: FIGHT, at: '2026-01-01T00:00:01.000Z', ...event } as unknown as CampaignEvent));

/** The live frame for a turn that the server has already moved on to. */
const turnFrame = (currentCombatantId: number | null, turnVersion: number, round = 1) =>
  frame({ type: 'encounter.turn_changed', currentCombatantId, turnVersion, round });

/** The turn moves on: the server changes, then says so. */
function turnMovesTo(currentCombatantId: number | null, turnVersion: number, round = 1) {
  change(FIGHT, { currentCombatantId, turnVersion, round });
  frame({ type: 'encounter.updated' });
  turnFrame(currentCombatantId, turnVersion, round);
}

/** Every read is back, and the page has drawn what it said. */
async function settled() {
  await waitFor(() => expect(queryClient!.isFetching()).toBe(0));
  await drawn();
}

/** What the page already holds is on screen: the query client tells it one timer later. */
const drawn = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

const currentRow = () => document.querySelector('[data-current-turn="true"]')?.getAttribute('data-testid');

const miraRow = () => combatant(MIRA, 'Mira', { kind: 'character', characterId: 201 });

beforeAll(() => {
  installBrowserStubs();
  // The AI table's own stream uses fetch directly. It never answers here.
  vi.stubGlobal('fetch', () => new Promise(() => {}));
});

beforeEach(() => {
  setReducedMotion(false);
  server.fights = new Map([
    [FIGHT, fight(FIGHT, [combatant(OGRE, 'Ogre'), miraRow(), combatant(GOBLIN, 'Goblin')])],
    [OTHER_FIGHT, fight(OTHER_FIGHT, [combatant(111, 'Bandit', { encounterId: OTHER_FIGHT })])],
  ]);
  server.characters = [mira(String(PLAYER))];
  intercept = () => undefined;
  elementBoxes.clear();
  scrolledIntoView.length = 0;
});

afterEach(() => {
  cleanup();
  queryClient?.clear();
  vi.clearAllMocks();
});

describe('turn notices', () => {
  test('opening a fight on your own turn is quiet; the next turn is announced', async () => {
    change(FIGHT, { currentCombatantId: MIRA });
    await openFight('player');
    expect(screen.queryByTestId('turn-takeover')).toBeNull();
    expect(screen.queryByTestId('turn-ticker')).toBeNull();

    turnMovesTo(GOBLIN, 6);
    expect(screen.getByTestId('turn-ticker').textContent).toBe("Goblin's turn");
    expect(screen.queryByTestId('turn-takeover')).toBeNull();
  });

  test('your own turn takes over the screen and brings up the Turn tab', async () => {
    await openFight('player');
    fireEvent.click(screen.getByTestId('encounter-vtt-tab-party'));
    expect(screen.getByTestId('encounter-vtt-tab-turn').getAttribute('aria-selected')).toBe('false');

    turnMovesTo(MIRA, 6);
    expect(screen.getByTestId('turn-takeover').textContent).toContain('Mira');
    expect(screen.getByTestId('encounter-vtt-tab-turn').getAttribute('aria-selected')).toBe('true');
    await waitFor(() => expect(scrolledIntoView).toContain('turn-workspace'));
    // Once the page has read the fight again, only Mira's own cards pulse.
    await waitFor(() => {
      const pulsing = [...document.querySelectorAll('.cf-turn-beat-pulse')].map((card) => card.textContent);
      expect(pulsing.some((text) => text!.includes('Mira'))).toBe(true);
      expect(pulsing.filter((text) => !/^MI|Mira/.test(text!))).toEqual([]);
    });
  });

  test('your own turn chimes once, however often the page reads it, and again next round', async () => {
    const chime = vi.spyOn(tableAudioEngine, 'playTurnChime').mockImplementation(() => {});
    try {
      await openFight('player', { tableAudio: 'high' });
      turnMovesTo(MIRA, 6);
      await settled();
      expect(chime.mock.calls).toEqual([['high']]);
      frame({ type: 'encounter.updated' });
      await settled();
      expect(chime).toHaveBeenCalledTimes(1);
      turnMovesTo(OGRE, 7, 2);
      await settled();
      turnMovesTo(MIRA, 8, 2);
      await settled();
      expect(chime).toHaveBeenCalledTimes(2);
    } finally {
      chime.mockRestore();
    }
  });

  test('your own turn leaves the panel alone while you are writing in a field', async () => {
    await openFight('player');
    fireEvent.click(screen.getByTestId('encounter-vtt-tab-party'));
    const field = document.body.appendChild(document.createElement('input'));
    field.focus();
    const revealed = vi.fn();
    window.addEventListener(REVEAL_COCKPIT_PANEL_EVENT, revealed);
    try {
      turnMovesTo(MIRA, 6);
      expect(screen.getByTestId('turn-takeover')).toBeTruthy();
      expect(revealed).not.toHaveBeenCalled();
      expect(screen.getByTestId('encounter-vtt-tab-turn').getAttribute('aria-selected')).toBe('false');
    } finally {
      window.removeEventListener(REVEAL_COCKPIT_PANEL_EVENT, revealed);
      field.remove();
    }
  });

  test('a turn frame reads whose turn it is again, and not the whole fight', async () => {
    await openFight('player');
    http.get.mockClear();
    turnFrame(GOBLIN, 6);
    await waitFor(() => expect(paths(http.get)).toContain(`/encounters/${FIGHT}/turn`));
    expect(paths(http.get)).not.toContain(`/encounters/${FIGHT}`);
  });

  test('a turn with nobody to name ends the notice of the turn before', async () => {
    await openFight('player');
    turnMovesTo(MIRA, 6);
    expect(screen.getByTestId('turn-takeover')).toBeTruthy();
    turnMovesTo(null, 7);
    expect(screen.queryByTestId('turn-takeover')).toBeNull();
    expect(screen.queryByTestId('turn-ticker')).toBeNull();
  });

  test('a late frame from an earlier turn changes nothing', async () => {
    await openFight('player');
    turnMovesTo(MIRA, 7);
    turnFrame(GOBLIN, 6);
    expect(screen.getByTestId('turn-takeover').textContent).toContain('Mira');
    expect(screen.getByTestId('turn-ticker').textContent).toBe("Mira's turn");
  });

  test('a turn that a normal refresh saw first is still announced by its frame, once', async () => {
    await openFight('player');
    change(FIGHT, { currentCombatantId: GOBLIN, turnVersion: 6 });
    frame({ type: 'encounter.updated' });
    await waitFor(() => expect(currentRow()).toBe(`combatant-row-${GOBLIN}`));
    expect(screen.queryByTestId('turn-ticker')).toBeNull();

    turnFrame(GOBLIN, 6);
    expect(screen.getByTestId('turn-ticker').textContent).toBe("Goblin's turn");
  });

  test('a turn missed while the connection was down becomes the starting point, quietly', async () => {
    await openFight('player');
    change(FIGHT, { currentCombatantId: GOBLIN, turnVersion: 6 });
    toEveryStream((handlers) => handlers.onReconnect?.());
    await settled();
    expect(currentRow()).toBe(`combatant-row-${GOBLIN}`);
    // The catch-up read already told this page about the turn, so its frame is no news.
    turnFrame(GOBLIN, 6);
    expect(screen.queryByTestId('turn-ticker')).toBeNull();
  });

  test.each(['onReconnect', 'onStreamRecovery'] as const)(
    'a slow catch-up read after %s cannot undo a turn that arrived meanwhile',
    async (recovery) => {
      await openFight('player');
      const before = server.fights.get(FIGHT)!;
      const catchUp = deferred<EncounterWithCombatants>();
      intercept = (method, path) => (method === 'get' && path === `/encounters/${FIGHT}` ? catchUp.promise : undefined);
      toEveryStream((handlers) => handlers[recovery]?.());
      turnFrame(GOBLIN, 6);
      expect(screen.getByTestId('turn-ticker').textContent).toBe("Goblin's turn");

      catchUp.resolve(before);
      await settled();
      // Back to the Ogre. Compared with the old read this would look like no change at all.
      turnFrame(OGRE, 7);
      expect(screen.getByTestId('turn-ticker').textContent).toBe("Ogre's turn");
    },
  );

  test('someone who just joined is announced once their name is known', async () => {
    await openFight('player');
    turnFrame(WRAITH, 6);
    expect(screen.queryByTestId('turn-ticker')).toBeNull();

    const now = server.fights.get(FIGHT)!;
    change(FIGHT, { currentCombatantId: WRAITH, turnVersion: 6, combatants: [...now.combatants, combatant(WRAITH, 'Wraith')] });
    frame({ type: 'encounter.updated' });
    await waitFor(() => expect(screen.getByTestId('turn-ticker').textContent).toBe("Wraith's turn"));
  });

  test('while ownership of a character is being read again, nobody is told it is their turn', async () => {
    server.characters = [mira('99')];
    await openFight('player');

    const owners = deferred<Character[]>();
    intercept = (method, path) => (method === 'get' && path === '/campaigns/1/characters' ? owners.promise : undefined);
    server.characters = [mira(String(PLAYER))];
    frame({ type: 'character.updated', encounterId: undefined, characterId: 201 });
    turnMovesTo(MIRA, 6);
    await waitFor(() => expect(paths(http.get).filter((path) => path.endsWith('/turn')).length).toBeGreaterThan(1));
    await act(async () => {});
    expect(screen.queryByTestId('turn-takeover')).toBeNull();

    await act(async () => owners.resolve(server.characters));
    await screen.findByTestId('turn-takeover');

    // Dismissed is dismissed: another sheet change does not bring the same turn back.
    fireEvent.pointerDown(window);
    expect(screen.queryByTestId('turn-takeover')).toBeNull();
    intercept = () => undefined;
    frame({ type: 'character.updated', encounterId: undefined, characterId: 201 });
    await settled();
    expect(screen.queryByTestId('turn-takeover')).toBeNull();
  });

  test('a character that changes hands takes the notice away at once', async () => {
    await openFight('player');
    turnMovesTo(MIRA, 6);
    expect(screen.getByTestId('turn-takeover')).toBeTruthy();
    server.characters = [mira('99')];
    frame({ type: 'character.updated', encounterId: undefined, characterId: 201 });
    expect(screen.queryByTestId('turn-takeover')).toBeNull();
    await settled();
    expect(screen.queryByTestId('turn-takeover')).toBeNull();
  });

  test.each([
    ['the fight ends', async () => {
      change(FIGHT, { status: 'ended', currentCombatantId: null });
      frame({ type: 'encounter.updated' });
    }],
    ['another fight is opened', async (router: Awaited<ReturnType<typeof openFight>>) => {
      await act(() => router.navigate(`/c/1/encounters/${OTHER_FIGHT}`));
    }],
  ])('the notice goes away when %s', async (_when, happens) => {
    const router = await openFight('player');
    turnMovesTo(MIRA, 6);
    expect(screen.getByTestId('turn-takeover')).toBeTruthy();
    await happens(router);
    await waitFor(() => expect(screen.queryByTestId('turn-takeover')).toBeNull());
    expect(screen.queryByTestId('turn-ticker')).toBeNull();
  });
});

describe('what the page sends', () => {
  const nextTurn = () => screen.getByTestId<HTMLButtonElement>('encounter-header-next-turn');

  test('a second Next turn names the turn the first one led to, with a key of its own', async () => {
    await openFight('dm');
    // The first answer is all the page has to go on: the refresh after it never lands.
    intercept = (method, path) => {
      if (path === `/encounters/${FIGHT}/next-turn`) {
        return Promise.resolve(change(FIGHT, { currentCombatantId: MIRA, turnVersion: 6, updatedAt: '2026-01-01T00:00:02.000Z' }));
      }
      return method === 'get' && path === `/encounters/${FIGHT}` ? new Promise(() => {}) : undefined;
    };
    fireEvent.click(nextTurn());
    await waitFor(() => expect(currentRow()).toBe(`combatant-row-${MIRA}`));
    await waitFor(() => expect(nextTurn().disabled).toBe(false));
    fireEvent.click(nextTurn());

    await waitFor(() => expect(bodiesSent(http.post, `/encounters/${FIGHT}/next-turn`)).toHaveLength(2));
    const [first, second] = bodiesSent(http.post, `/encounters/${FIGHT}/next-turn`);
    expect(first!.expectedCurrentCombatantId).toBe(OGRE);
    expect(second!.expectedCurrentCombatantId).toBe(MIRA);
    expect(first!.idempotencyKey).toEqual(expect.any(String));
    expect(second!.idempotencyKey).not.toBe(first!.idempotencyKey);
  });

  test('a lost answer is tried again with the same key, then holds the controls instead of showing an error', async () => {
    await openFight('dm');
    const committed = deferred<EncounterWithCombatants>();
    intercept = (method, path) => {
      if (path === `/encounters/${FIGHT}/next-turn`) return Promise.reject(new ApiError(503, 'gateway gave up'));
      return method === 'get' && path === `/encounters/${FIGHT}` ? committed.promise : undefined;
    };
    fireEvent.click(nextTurn());

    const banner = await screen.findByTestId('mutation-reconcile-banner');
    expect(banner.dataset.phase).toBe('checking');
    expect(nextTurn().disabled).toBe(true);
    expect(screen.queryByText('gateway gave up')).toBeNull();
    const sent = bodiesSent(http.post, `/encounters/${FIGHT}/next-turn`);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.idempotencyKey).toBe(sent[0]!.idempotencyKey);

    await act(async () => committed.resolve(server.fights.get(FIGHT)!));
    await waitFor(() => expect(nextTurn().disabled).toBe(false));
  });

  test('a player ends their own turn with a key and the turn they mean', async () => {
    change(FIGHT, { currentCombatantId: MIRA });
    await openFight('player');
    intercept = (_method, path) => (path === `/encounters/${FIGHT}/end-turn` ? Promise.resolve({}) : undefined);
    fireEvent.click(within(screen.getByTestId('turn-workspace')).getByRole('button', { name: /end (my )?turn/i }));
    await waitFor(() => expect(bodiesSent(http.post, `/encounters/${FIGHT}/end-turn`)).toHaveLength(1));
    expect(bodiesSent(http.post, `/encounters/${FIGHT}/end-turn`)[0]).toEqual({
      expectedCurrentCombatantId: MIRA,
      idempotencyKey: expect.any(String),
    });
  });

  test('two hits on the same enemy are two changes, each with its own key', async () => {
    await openFight('dm');
    const row = screen.getByTestId(`combatant-row-${GOBLIN}`);
    const minusOne = () => within(row).getByRole('button', { name: /^Reduce Goblin's HP by 1 /, hidden: true });
    fireEvent.click(minusOne());
    fireEvent.click(minusOne());
    await waitFor(() => expect(bodiesSent(http.patch, `/encounters/${FIGHT}/combatants/${GOBLIN}`)).toHaveLength(2));
    const [first, second] = bodiesSent(http.patch, `/encounters/${FIGHT}/combatants/${GOBLIN}`);
    expect(first).toMatchObject({ hpDelta: -1, idempotencyKey: expect.any(String) });
    expect(second!.idempotencyKey).not.toBe(first!.idempotencyKey);
  });

  test('a slow answer to a map change does not take the turn back', async () => {
    const map = watchRenders<BattleMapProps>(BattleMap);
    try {
      await openFight('dm');
      const old = server.fights.get(FIGHT)!;
      const saved = deferred<EncounterWithCombatants>();
      intercept = (method, path) => {
        if (method === 'patch' && path === `/encounters/${FIGHT}`) return saved.promise;
        if (path === `/encounters/${FIGHT}/next-turn`) {
          return Promise.resolve(change(FIGHT, { currentCombatantId: MIRA, turnVersion: 6, updatedAt: '2026-01-01T00:00:02.000Z' }));
        }
        return method === 'get' && path === `/encounters/${FIGHT}` ? new Promise(() => {}) : undefined;
      };
      // The page answers with the promise of the save. act() must not get it: it would wait for
      // an answer that this test holds back, and React would draw nothing more.
      let saving: unknown;
      act(() => {
        saving = map.lastProps().onSetGrid({ gridSnap: true });
      });
      await waitFor(() => expect(bodiesSent(http.patch, `/encounters/${FIGHT}`)).toHaveLength(1));
      fireEvent.click(nextTurn());
      await waitFor(() => expect(currentRow()).toBe(`combatant-row-${MIRA}`));

      await act(async () => {
        saved.resolve({ ...old, gridSnap: true, updatedAt: '2026-01-01T00:00:01.000Z' });
        await saving;
      });
      await drawn();
      expect(currentRow()).toBe(`combatant-row-${MIRA}`);
    } finally {
      map.stop();
    }
  });

  test('a queued fog change goes to the fight it was made in, also after moving to another', async () => {
    const map = watchRenders<BattleMapProps>(BattleMap);
    try {
      const router = await openFight('dm');
      const first = deferred<EncounterWithCombatants>();
      const sent: string[] = [];
      intercept = (method, path) => {
        if (method !== 'patch') return undefined;
        sent.push(path);
        return sent.length === 1 ? first.promise : undefined;
      };
      const fog = (x: number) => ({ enabled: true, revealed: [{ id: 'room', x, y: 10, w: 20, h: 20 }] });
      act(() => map.lastProps().onSetFog(fog(10)));
      act(() => map.lastProps().onSetFog(fog(30)));
      await waitFor(() => expect(sent).toHaveLength(1));
      await act(() => router.navigate(`/c/1/encounters/${OTHER_FIGHT}`));
      await screen.findByTestId('combatant-row-111');
      // The change belongs to the other fight, so this one's map must not show it.
      expect(map.lastProps().encounter.id).toBe(OTHER_FIGHT);
      expect(map.lastProps().pendingFog).toBeUndefined();

      // The second one waited for the first, which failed. It is still sent, and still there.
      await act(async () => first.reject(new ApiError(500, 'could not save')));
      await waitFor(() => expect(sent).toHaveLength(2));
      expect(sent).toEqual([`/encounters/${FIGHT}`, `/encounters/${FIGHT}`]);
    } finally {
      map.stop();
    }
  });

  test('an edit that a row sends as you leave goes to the fight that the row was in', async () => {
    const rows = watchRenders<CombatantRowProps>(CombatantRow);
    try {
      const router = await openFight('dm');
      const leaving = rows.lastProps((props) => props.combatant.id === OGRE);
      await act(() => router.navigate(`/c/1/encounters/${OTHER_FIGHT}`));
      await screen.findByTestId('combatant-row-111');
      await act(async () => {
        await leaving.onPatchCombatant!({ statblockRevealed: true }, leaving.encounterId);
      });
      expect(paths(http.patch)).toEqual([`/encounters/${FIGHT}/combatants/${OGRE}`]);
    } finally {
      rows.stop();
    }
  });
});

describe('what the page reads again', () => {
  const characterReads = () => paths(http.get).filter((path) => path === '/campaigns/1/characters').length;

  test('a sheet change reads the characters again; an ordinary fight change does not', async () => {
    await openFight('player');
    http.get.mockClear();
    frame({ type: 'encounter.updated' });
    await waitFor(() => expect(paths(http.get)).toContain(`/encounters/${FIGHT}`));
    await settled();
    expect(characterReads()).toBe(0);

    frame({ type: 'encounter.updated', sheetMirrored: true });
    await waitFor(() => expect(characterReads()).toBe(1));
    await settled();
    frame({ type: 'character.updated', encounterId: undefined, characterId: 201 });
    await waitFor(() => expect(characterReads()).toBe(2));
  });

  test('a restored connection reads the fight, the characters and the turn again', async () => {
    await openFight('player');
    toEveryStream((handlers) => handlers.onStatusChange?.('reconnecting'));
    expect(screen.getByTestId('inline-character-sheets-status').textContent).toMatch(/out of date/i);
    toEveryStream((handlers) => handlers.onStatusChange?.('connected'));
    http.get.mockClear();
    toEveryStream((handlers) => handlers.onReconnect?.());
    await waitFor(() => expect(paths(http.get)).toEqual(expect.arrayContaining([
      `/encounters/${FIGHT}`,
      `/encounters/${FIGHT}/turn`,
      '/campaigns/1/characters',
    ])));
  });
});

describe('what the page shows', () => {
  test('the roster follows the turn when the acting row is out of sight, but not on opening', async () => {
    elementBoxes.set(`combatant-row-${OGRE}`, { top: 2000, height: 60 });
    elementBoxes.set(`combatant-row-${GOBLIN}`, { top: 2100, height: 60 });
    await openFight('dm');
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(scrolledIntoView).not.toContain(`combatant-row-${OGRE}`);

    turnMovesTo(GOBLIN, 6);
    await waitFor(() => expect(scrolledIntoView).toContain(`combatant-row-${GOBLIN}`));

    // Mira's row is already on screen, so the list stays where it is.
    turnMovesTo(MIRA, 7);
    await waitFor(() => expect(currentRow()).toBe(`combatant-row-${MIRA}`));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(scrolledIntoView).not.toContain(`combatant-row-${MIRA}`);
  });

  test.each([true, false])('colour-vision assist %s decides on shapes and turn marks, in the strip, the list and the map', async (assist) => {
    await openFight('dm', { colorVisionAssist: assist });
    const marks = [
      ...screen.queryAllByTestId('strip-token-identity-shape'),
      ...screen.queryAllByTestId('strip-token-turn-chevron'),
      ...screen.queryAllByTestId(`map-token-identity-shape-${OGRE}`),
      ...screen.queryAllByTestId(`map-token-turn-chevron-${OGRE}`),
      ...screen.queryAllByTestId(`combatant-row-turn-chevron-${OGRE}`),
    ];
    // Three tiles in the strip, and one of each of the other four.
    expect(marks).toHaveLength(assist ? 7 : 0);
  });

  test('every remove button in the list says what it removes', async () => {
    const grappled = combatant(OGRE, 'Ogre', { conditions: ['Grappled'], conditionInstances: [{ id: 'c1', name: 'Grappled' }] });
    change(FIGHT, { combatants: [grappled, combatant(GOBLIN, 'Goblin', { conditions: ['Prone'] })] });
    await openFight('dm');
    const named = (name: string) => screen.getAllByRole('button', { name, hidden: true });
    for (const name of ['Remove Ogre', 'Remove Goblin', 'Remove Grappled', 'Remove Prone']) expect(named(name)).toHaveLength(1);
  });

  test('asking to end the fight explains what that does', async () => {
    await openFight('dm');
    fireEvent.click(screen.getByRole('button', { name: 'End' }));
    expect(screen.getByRole('dialog').textContent).toContain(endDialog.body);
  });

  test('drawing the page again for something else hands the map the same props, except seven actions', async () => {
    // These seven are new functions every time, so the map is still drawn again. That is a fault
    // in the page. Nothing may join them; when it is repaired, the list can go.
    const newEveryTime = [
      'onMoveFt', 'onMoveToken', 'onPing', 'onPlaceMapObject', 'onSetTokenSize', 'onUnplaceToken', 'onUpdateMapObject',
    ];
    const map = watchRenders<BattleMapProps>(BattleMap);
    try {
      await openFight('dm');
      intercept = (method) => (method === 'patch' ? new Promise(() => {}) : undefined);
      act(() => {
        void map.lastProps().onSetFog({ enabled: true, revealed: [] });
      });
      await settled();
      const before = map.lastProps();
      expect(before.pendingFog).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: 'End' }));
      expect(screen.getByRole('dialog')).toBeTruthy();
      const after = map.lastProps();
      const changed = (Object.keys(after) as (keyof BattleMapProps)[]).filter((name) => after[name] !== before[name]);
      expect(changed.filter((name) => !newEveryTime.includes(name))).toEqual([]);
    } finally {
      map.stop();
    }
  });

  test('initiative that a player rolls shows its result, with nothing to apply', { timeout: 20_000 }, async () => {
    const unrolled = combatant(MIRA, 'Mira', { kind: 'character', characterId: 201, initiative: null });
    change(FIGHT, { combatants: [combatant(OGRE, 'Ogre'), unrolled] });
    setReducedMotion(true);
    await openFight('player');
    // A d6, as some rule systems roll it: this reads like damage, and the fight is running, so
    // only the page can say that it is not.
    const roll = DiceRoll.parse({
      id: 900,
      campaignId: 1,
      rollerUserId: String(PLAYER),
      rollerName: 'tester',
      expr: '1d6+2',
      rolls: [4],
      total: 6,
      label: 'Mira · Initiative',
      createdAt: '2026-01-01T00:00:01.000Z',
    });
    intercept = (_method, path) =>
      path === `/encounters/${FIGHT}/combatants/${MIRA}/roll-initiative`
        ? Promise.resolve({ combatant: { ...unrolled, initiative: 6 }, roll })
        : undefined;
    fireEvent.click(screen.getByTestId(`roll-initiative-${MIRA}`));

    const toast = await screen.findByTestId('roll-result-toast', undefined, { timeout: 5_000 });
    expect(toast.textContent).toContain('Mira · Initiative');
    expect(toast.textContent).toContain('1d6+2');
    expect(within(toast).queryByTestId('roll-result-apply')).toBeNull();
  });

  test('the DM of a hidden fight types initiative in, and has no button to roll it for one creature', async () => {
    change(FIGHT, { hidden: true, combatants: [combatant(OGRE, 'Ogre'), combatant(GOBLIN, 'Goblin', { initiative: null })] });
    await openFight('dm');
    expect(screen.queryByTestId(`roll-initiative-${GOBLIN}`)).toBeNull();
    const field = screen.getByLabelText('Initiative for Goblin');
    fireEvent.change(field, { target: { value: '15' } });
    fireEvent.blur(field);
    await waitFor(() => expect(bodiesSent(http.patch, `/encounters/${FIGHT}/combatants/${GOBLIN}`)).toHaveLength(1));
    expect(bodiesSent(http.patch, `/encounters/${FIGHT}/combatants/${GOBLIN}`)[0]).toMatchObject({ initiative: 15 });
  });
});

/** Keeps the props of each real render of a memo component. */
function watchRenders<P>(component: unknown) {
  const memo = component as { type: (props: P, ...rest: unknown[]) => unknown };
  const original = memo.type;
  const seen: P[] = [];
  memo.type = (props, ...rest) => {
    seen.push(props);
    return original(props, ...rest);
  };
  return {
    lastProps: (matching: (props: P) => boolean = () => true) => seen.filter(matching).at(-1)!,
    stop: () => {
      memo.type = original;
    },
  };
}
