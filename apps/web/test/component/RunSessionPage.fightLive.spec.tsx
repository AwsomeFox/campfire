/**
 * The fight screen itself, rendered with a fake server behind `lib/api`.
 *
 * These cases replace tests that read `RunSessionPage.tsx` as text (issue #2327). They look
 * only at what a person at the table sees and at what is sent to the server, so code may move
 * between files without touching them.
 *
 * The fake server: reads answer from `server.*` below, every write stays open until the test
 * answers it (`writes(...)[0].resolve(...)` / `.reject(...)`), and `emit(...)` plays a live event.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import {
  AoeTemplate,
  Campaign,
  Character,
  Combatant,
  Comment,
  EncounterAftermath,
  EncounterWithCombatants,
  TurnWorkspace,
  defaultCombatantStatblock,
  type CampaignEvent,
  type TableSafetyHold,
} from '@campfire/schema';
import i18n from '../../src/i18n';
import { attackSpec, turnWorkspace } from './support/fight';

type Write = {
  method: 'post' | 'patch' | 'delete';
  path: string;
  body: Record<string, unknown>;
  resolve: (value?: unknown) => void;
  reject: (error: unknown) => void;
};
type StreamHandlers = {
  onEvent: (event: CampaignEvent) => void;
  onReconnect?: () => void;
  onStreamRecovery?: () => void;
  onStatusChange?: (status: 'connected' | 'offline') => void;
};

const fake = vi.hoisted(() => ({
  get: null as unknown as (path: string) => Promise<unknown>,
  writes: [] as unknown[],
  streams: new Set<{ current: unknown }>(),
  toast: { beginRollAnimation: vi.fn(), cancelRollAnimation: vi.fn(), showRoll: vi.fn(), setApplyDamageHandler: vi.fn() },
  /** What "Apply" on the dice toast would call. */
  damageRolled: undefined as ((amount: number, label: string, diceTotal?: number) => void) | undefined,
}));

vi.mock('../../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/api')>();
  const write = (method: string) => (path: string, body?: { json?: unknown }) =>
    new Promise((resolve, reject) => {
      fake.writes.push({ method, path, body: method === 'delete' ? body?.json : body, resolve, reject });
    });
  return {
    ...actual,
    getWithHeaders: async (path: string) => ({ data: await fake.get(path), headers: new Headers() }),
    api: { ...actual.api, get: (path: string) => fake.get(path), post: write('post'), patch: write('patch'), delete: write('delete') },
  };
});

vi.mock('../../src/lib/useCampaignEvents', async (importOriginal) => {
  const { useEffect, useRef } = await import('react');
  return {
    ...(await importOriginal<typeof import('../../src/lib/useCampaignEvents')>()),
    useCampaignEvents: (_campaignId: number | undefined, handlers: StreamHandlers) => {
      const latest = useRef(handlers);
      latest.current = handlers;
      useEffect(() => {
        fake.streams.add(latest);
        latest.current.onStatusChange?.('connected');
        return () => {
          fake.streams.delete(latest);
        };
      }, []);
    },
  };
});

vi.mock('../../src/components/RollResultToastContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/components/RollResultToastContext')>()),
  useRollResultToast: () => fake.toast,
  useRollApplyDamageBridge: (handler: typeof fake.damageRolled) => {
    fake.damageRolled = handler;
  },
}));

import { AuthContext, type AuthState } from '../../src/app/auth';
import { CampaignProvider } from '../../src/app/CampaignContext';
import { CampaignAccessProvider } from '../../src/app/CampaignAccessContext';
import { AnnounceProvider } from '../../src/components/Announcer';
import { KeyboardCommandProvider } from '../../src/components/KeyboardCommandProvider';
import { ApiError } from '../../src/lib/api';
import RunSessionPage from '../../src/features/encounters/RunSessionPage';

const CAMPAIGN_ID = 7;
const NOW = '2026-01-01T00:00:00.000Z';
const ARIA = 1;
const GOBLIN = 2;
const WOLF = 3;
const BORIS = 4;
const CORA = 5;

/** A dropped connection: nobody knows whether the server did the write. */
const lostAnswer = () => new TypeError('Failed to fetch');
/** The server answered and said no, so nothing was saved. */
const refused = () => new ApiError(422, 'The server refused this');

const server: {
  encounters: Map<number, EncounterWithCombatants>;
  characters: Character[];
  turn: TurnWorkspace | null;
  reads: string[];
  /** Set to hold back reads of the encounter, as a slow server would. */
  holdEncounterReads: boolean;
  /** By fight, for the "Table" tab. Fights without an entry have none. */
  aftermaths: Map<number, EncounterAftermath>;
  comments: Map<number, Comment>;
} = { encounters: new Map(), characters: [], turn: null, reads: [], holdEncounterReads: false, aftermaths: new Map(), comments: new Map() };

function combatant(id: number, name: string, extra: Partial<Combatant> = {}): Combatant {
  return Combatant.parse({ id, encounterId: 1, kind: 'monster', name, initiative: 20 - id, hpCurrent: 20, hpMax: 20, sortOrder: id, ...extra });
}

function encounter(id: number, combatants: Combatant[]): EncounterWithCombatants {
  return EncounterWithCombatants.parse({
    id,
    campaignId: CAMPAIGN_ID,
    name: `Fight ${id}`,
    status: 'running',
    round: 1,
    turnVersion: 1,
    currentCombatantId: combatants[0]?.id ?? null,
    combatants,
    createdAt: NOW,
    updatedAt: NOW,
  });
}

function aftermath(encounterId: number, extra: Partial<EncounterAftermath> = {}): EncounterAftermath {
  return EncounterAftermath.parse({
    encounterId,
    campaignId: CAMPAIGN_ID,
    outcome: { rounds: 1, dead: [], downed: [], survivors: [] },
    recapDraft: '',
    combatLogHighlights: [],
    xp: { supported: false, suggestedPartyTotal: null, suggestedPerCharacter: null, undistributedXp: null, difficultyLabel: '', warnings: [] },
    xpAwardedAt: null,
    xpAwarded: false,
    milestoneMode: false,
    loot: { items: [], coins: {} },
    difficulty: {
      status: 'unsupported', label: 'None', band: null, thresholds: { easy: 0, medium: 0, hard: 0, deadly: 0 },
      partySize: 0, partyLevels: [], monsterCount: 0, totalMonsterXp: 0, multiplier: 1, adjustedXp: 0, monstersMissingRating: 0, warnings: [], assumptions: [],
    },
    handoffs: { recapPath: '/', awardXpPath: '/', inventoryPath: '/', questPath: null, sessionPath: null, encounterLogPath: '/' },
    questId: null,
    sessionId: null,
    locationId: null,
    dismissedAt: null,
    ...extra,
  });
}

/** Changes what the server will answer from now on for one combatant. */
function serverSaved(combatantId: number, patch: Partial<Combatant>) {
  const current = server.encounters.get(1)!;
  server.encounters.set(1, {
    ...current,
    combatants: current.combatants.map((c) => (c.id === combatantId ? { ...c, ...patch } : c)),
  });
}

fake.get = async (path: string) => {
  server.reads.push(path);
  const encounterRead = /\/encounters\/(\d+)$/.exec(path);
  if (encounterRead) {
    if (server.holdEncounterReads) return new Promise(() => {});
    return structuredClone(server.encounters.get(Number(encounterRead[1])));
  }
  if (path.endsWith('/campaigns')) {
    return [Campaign.parse({ id: CAMPAIGN_ID, name: 'Stormreach', ruleSystem: 'dnd5e', createdAt: NOW, updatedAt: NOW })];
  }
  if (path.endsWith('/characters')) return structuredClone(server.characters);
  if (path.endsWith('/turn') && server.turn) return structuredClone(server.turn);
  if (path.endsWith('/safety')) return { campaignId: CAMPAIGN_ID, active: false } satisfies Partial<TableSafetyHold>;
  if (path.includes('/rolls?')) return [];
  const aftermathRead = server.aftermaths.get(Number(/\/encounters\/(\d+)\/aftermath$/.exec(path)?.[1]));
  if (aftermathRead) return structuredClone(aftermathRead);
  if (path.includes('/comments?')) {
    const comment = server.comments.get(Number(new URLSearchParams(path.split('?')[1]).get('entityId')));
    const items = comment ? [{ root: comment, replies: [], replyCount: 0, replyHasMore: false, replyNextCursor: null }] : [];
    return { items, total: items.length, totalComments: items.length, hasMore: false, nextCursor: null, limit: 20 };
  }
  if (/\/(events|members|packs|check-requests|locations|quests|sessions)$/.test(path)) return [];
  throw new ApiError(404, `not part of this test: ${path}`);
};

function writes(method: Write['method'], path: string): Write[] {
  return (fake.writes as Write[]).filter((w) => w.method === method && w.path.endsWith(path));
}
const hpWrites = () => (fake.writes as Write[]).filter((w) => w.method === 'patch' && /\/combatants\/\d+$/.test(w.path));
const readsOf = (path: string) => server.reads.filter((read) => read.endsWith(path)).length;

async function emit(play: (handlers: StreamHandlers) => void) {
  await act(async () => {
    for (const stream of [...fake.streams]) play(stream.current as StreamHandlers);
  });
}
const encounterChanged = () =>
  emit((h) => h.onEvent({ type: 'encounter.updated', campaignId: CAMPAIGN_ID, encounterId: 1, at: NOW }));

async function answer(write: Write, how: { ok: unknown } | { error: unknown }) {
  await act(async () => {
    if ('ok' in how) write.resolve(how.ok);
    else write.reject(how.error);
  });
}

let goTo: (path: string) => void = () => {};
function Navigator() {
  goTo = useNavigate();
  return null;
}

async function openFight(role: 'dm' | 'player' = 'dm', ready: () => unknown = () => hpButton(ARIA, -1)) {
  const auth = {
    me: { user: { id: 'me', username: 'me', displayName: 'Me' }, memberships: [] },
    ready: true,
    connectionError: false,
    staleIdentity: false,
    lastSyncedAt: null,
    sessionExpired: false,
    isAdmin: false,
    roleIn: () => role,
    refresh: async () => {},
    logout: async () => {},
  } as unknown as AuthState;
  // `retryDelay: 0` keeps the app's own one retry of a lost answer, without the wait.
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retryDelay: 0 } } });
  render(
    <QueryClientProvider client={client}>
      <AuthContext.Provider value={auth}>
        <MemoryRouter initialEntries={[`/c/${CAMPAIGN_ID}/encounters/1`]}>
          <AnnounceProvider>
            <CampaignProvider>
              <CampaignAccessProvider campaignId={CAMPAIGN_ID}>
                <KeyboardCommandProvider campaignId={CAMPAIGN_ID}>
                  <Navigator />
                  <Routes>
                    <Route path="/c/:campaignId/encounters/:encounterId" element={<RunSessionPage />} />
                    <Route path="*" element={null} />
                  </Routes>
                </KeyboardCommandProvider>
              </CampaignAccessProvider>
            </CampaignProvider>
          </AnnounceProvider>
        </MemoryRouter>
      </AuthContext.Provider>
    </QueryClientProvider>,
  );
  // The right to change anything depends on the campaign list, which arrives on its own.
  await waitFor(() => expect(ready()).toBeTruthy());
}

/** Gives the fight a map with a grid. Call this before `openFight`, and `mapLoaded` after it. */
function withMap(extra: Partial<EncounterWithCombatants> = {}) {
  // jsdom does no layout: give the map and its picture a size.
  for (const side of ['clientWidth', 'clientHeight'] as const) vi.spyOn(HTMLElement.prototype, side, 'get').mockReturnValue(1000);
  for (const side of ['naturalWidth', 'naturalHeight'] as const) vi.spyOn(HTMLImageElement.prototype, side, 'get').mockReturnValue(1000);
  server.encounters.set(1, { ...server.encounters.get(1)!, mapAttachmentId: 42, gridSize: 10, gridScale: 5, gridUnit: 'ft', ...extra });
}
const mapLoaded = () => fireEvent.load(screen.getByAltText('Battle map'));

const row = (id: number) => screen.getByTestId(`combatant-row-${id}`);
/** Buttons in a row are looked up by their name; the panel may be on another tab, hence `hidden`. */
const rowButton = (id: number, name: string | RegExp) => within(row(id)).getByRole('button', { name, hidden: true });
const hpButton = (id: number, step: -5 | -1 | 1 | 5) =>
  rowButton(id, new RegExp(`^${step < 0 ? 'Reduce' : 'Increase'} .* HP by ${Math.abs(step)} `));
/** The steppers say the number they start from, so their name is the HP a person is shown. */
const shownHp = (id: number) => /currently (-?\d+) of/.exec(hpButton(id, -1).getAttribute('aria-label') ?? '')?.[1];
const badges = (id: number, kind: string) => within(row(id)).queryAllByTestId(`hp-feedback-${kind}`).length;
/** `GatedControl` uses `aria-disabled` where it has a reason to show, plain `disabled` elsewhere. */
const isOff = (el: HTMLElement) => (el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true';

const scrollIntoView = vi.fn();

beforeEach(() => {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Element.prototype.scrollIntoView = scrollIntoView;
  Element.prototype.scrollBy = (() => {}) as typeof Element.prototype.scrollBy;
  Element.prototype.scrollTo = (() => {}) as typeof Element.prototype.scrollTo;
  window.scrollTo = (() => {}) as typeof window.scrollTo;

  fake.writes.length = 0;
  server.reads = [];
  server.holdEncounterReads = false;
  server.turn = null;
  server.aftermaths.clear();
  server.comments.clear();
  server.characters = [
    Character.parse({ id: 11, campaignId: CAMPAIGN_ID, name: 'Aria', ownerUserId: 'me', createdAt: NOW, updatedAt: NOW }),
  ];
  server.encounters = new Map([
    [
      1,
      encounter(1, [
        combatant(ARIA, 'Aria', { kind: 'character', characterId: 11 }),
        combatant(GOBLIN, 'Goblin', { initiativeGroup: 'raiders' }),
        combatant(WOLF, 'Wolf'),
        combatant(BORIS, 'Boris', { kind: 'character', characterId: 12, hpCurrent: 0, deathState: 'dying' }),
        combatant(CORA, 'Cora', { kind: 'character', characterId: 13, hpCurrent: 0, deathState: 'dying', deathSaveFailures: 1 }),
      ]),
    ],
    [2, encounter(2, [combatant(GOBLIN, 'Other goblin', { encounterId: 2 })])],
  ]);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  localStorage.clear();
});

describe('HP buttons while the server has not answered yet', () => {
  test('a refused change takes back its own amount and nothing else', async () => {
    await openFight();
    fireEvent.click(hpButton(GOBLIN, -5));
    fireEvent.click(hpButton(GOBLIN, -1));
    fireEvent.click(hpButton(WOLF, -1));
    await waitFor(() => expect([shownHp(GOBLIN), shownHp(WOLF)]).toEqual(['14', '19']));

    await answer(writes('patch', `/combatants/${GOBLIN}`)[0]!, { error: refused() });
    await waitFor(() => expect([shownHp(GOBLIN), shownHp(WOLF)]).toEqual(['19', '19']));

    // The last open change of this goblin: nothing of its own is left to show.
    await answer(writes('patch', `/combatants/${GOBLIN}`)[1]!, { error: refused() });
    await waitFor(() => expect([shownHp(GOBLIN), shownHp(WOLF)]).toEqual(['20', '19']));
  });

  test('a refused change does not undo what others changed meanwhile', async () => {
    await openFight();
    fireEvent.click(hpButton(GOBLIN, -5));
    fireEvent.click(hpButton(WOLF, -1));
    await waitFor(() => expect([shownHp(GOBLIN), shownHp(WOLF)]).toEqual(['15', '19']));

    serverSaved(CORA, { deathSaveFailures: 2 });
    serverSaved(GOBLIN, { name: 'Goblin boss' });
    await encounterChanged();
    const renamed = () => within(row(GOBLIN)).queryByRole('button', { name: 'Remove Goblin boss', hidden: true });
    await waitFor(() => expect(renamed()).toBeTruthy());

    await answer(writes('patch', `/combatants/${GOBLIN}`)[0]!, { error: refused() });
    await waitFor(() => expect(shownHp(WOLF)).toBe('19'));
    expect(shownHp(GOBLIN)).toBe('20');
    expect(renamed()).toBeTruthy();
    expect(rowButton(CORA, 'Failure 2 of 3 (marked)')).toBeTruthy();
  });

  test('a tap stays on screen when the fight is read again before it is saved', async () => {
    await openFight();
    fireEvent.click(hpButton(GOBLIN, -5));
    await waitFor(() => expect(shownHp(GOBLIN)).toBe('15'));

    // Another DM hits both creatures. The answer to our own tap is still open.
    serverSaved(GOBLIN, { hpCurrent: 17 });
    serverSaved(WOLF, { hpCurrent: 12 });
    await encounterChanged();
    await waitFor(() => expect(shownHp(WOLF)).toBe('12'));
    expect(shownHp(GOBLIN)).toBe('15');
    expect(badges(GOBLIN, 'heal')).toBe(0);
    // A second tap goes on from what is shown.
    fireEvent.click(hpButton(GOBLIN, -1));
    await waitFor(() => expect(shownHp(GOBLIN)).toBe('14'));

    // Both are saved: now the hit of the other DM shows too.
    serverSaved(GOBLIN, { hpCurrent: 11 });
    for (const write of writes('patch', `/combatants/${GOBLIN}`)) await answer(write, { ok: combatant(GOBLIN, 'Goblin', { hpCurrent: 11 }) });
    await waitFor(() => expect(shownHp(GOBLIN)).toBe('11'));
  });

  test('a creature whose tap is saved follows the server again, although a tap on another one is still open', async () => {
    await openFight();
    fireEvent.click(hpButton(GOBLIN, -5));
    fireEvent.click(hpButton(WOLF, -1));
    await waitFor(() => expect([GOBLIN, WOLF].map(shownHp)).toEqual(['15', '19']));

    // The answer alone brings in what another DM did meanwhile.
    serverSaved(GOBLIN, { hpCurrent: 13 });
    await answer(writes('patch', `/combatants/${GOBLIN}`)[0]!, { ok: combatant(GOBLIN, 'Goblin', { hpCurrent: 13 }) });
    await waitFor(() => expect([GOBLIN, WOLF].map(shownHp)).toEqual(['13', '19']));

    serverSaved(GOBLIN, { hpCurrent: 2 });
    serverSaved(ARIA, { hpCurrent: 3 });
    await encounterChanged();
    await waitFor(() => expect([GOBLIN, WOLF, ARIA].map(shownHp)).toEqual(['2', '19', '3']));

    // Later taps start from what is shown, and leave the other creatures alone.
    fireEvent.click(hpButton(WOLF, -1));
    await waitFor(() => expect([GOBLIN, WOLF, ARIA].map(shownHp)).toEqual(['2', '18', '3']));
    fireEvent.click(hpButton(ARIA, -1));
    await waitFor(() => expect([GOBLIN, WOLF, ARIA].map(shownHp)).toEqual(['2', '18', '2']));
    fireEvent.click(hpButton(GOBLIN, -1));
    await waitFor(() => expect([GOBLIN, WOLF, ARIA].map(shownHp)).toEqual(['1', '18', '2']));

    await answer(writes('patch', `/combatants/${GOBLIN}`)[1]!, { error: refused() });
    await waitFor(() => expect([GOBLIN, WOLF, ARIA].map(shownHp)).toEqual(['2', '18', '2']));
  });

  test('a refused tap goes away although the fight was read again meanwhile', async () => {
    await openFight();
    fireEvent.click(hpButton(GOBLIN, -5));
    await waitFor(() => expect(shownHp(GOBLIN)).toBe('15'));
    serverSaved(GOBLIN, { hpCurrent: 17 });
    serverSaved(WOLF, { hpCurrent: 12 });
    await encounterChanged();
    await waitFor(() => expect(shownHp(WOLF)).toBe('12'));
    await answer(writes('patch', `/combatants/${GOBLIN}`)[0]!, { error: refused() });
    await waitFor(() => expect(shownHp(GOBLIN)).toBe('17'));
  });

  test('the turn cannot move on until the HP change is answered', async () => {
    await openFight();
    const nextTurn = screen.getByTestId('encounter-header-next-turn');
    expect(isOff(nextTurn)).toBe(false);

    fireEvent.click(hpButton(GOBLIN, -5));
    fireEvent.click(nextTurn);
    await waitFor(() => expect(isOff(nextTurn)).toBe(true));
    expect(writes('post', '/next-turn')).toHaveLength(0);

    serverSaved(GOBLIN, { hpCurrent: 15 });
    await answer(writes('patch', `/combatants/${GOBLIN}`)[0]!, { ok: combatant(GOBLIN, 'Goblin', { hpCurrent: 15 }) });
    await waitFor(() => expect(isOff(nextTurn)).toBe(false));
  });

  test('your own hit shows one badge, not a second one when the server confirms it', async () => {
    await openFight();
    fireEvent.click(hpButton(GOBLIN, -5));
    await waitFor(() => expect(badges(GOBLIN, 'damage')).toBe(1));

    serverSaved(GOBLIN, { hpCurrent: 15 });
    serverSaved(WOLF, { hpCurrent: 12 });
    await answer(writes('patch', `/combatants/${GOBLIN}`)[0]!, { ok: combatant(GOBLIN, 'Goblin', { hpCurrent: 15 }) });

    // The wolf was hit by somebody else: that one does show, and proves the new state is on screen.
    await waitFor(() => expect(badges(WOLF, 'damage')).toBe(1));
    expect(badges(GOBLIN, 'damage')).toBeLessThan(2);
  });

  test('taking back a refused hit is not shown as healing', async () => {
    await openFight();
    fireEvent.click(hpButton(GOBLIN, -5));
    await waitFor(() => expect(shownHp(GOBLIN)).toBe('15'));
    await answer(writes('patch', `/combatants/${GOBLIN}`)[0]!, { error: refused() });

    await waitFor(() => expect(shownHp(GOBLIN)).toBe('20'));
    expect(badges(GOBLIN, 'heal')).toBe(0);
  });

  test('quick taps add up in whatever order they are answered, and the fight is read once, after the last', async () => {
    await openFight();
    for (const step of [-5, -1, -1] as const) fireEvent.click(hpButton(WOLF, step));
    await waitFor(() => expect(hpWrites().map((w) => w.body.hpDelta)).toEqual([-5, -1, -1]));
    expect(shownHp(WOLF)).toBe('13');

    serverSaved(WOLF, { hpCurrent: 13 });
    const reads = readsOf('/encounters/1');
    for (const nth of [2, 0]) {
      await answer(hpWrites()[nth]!, { ok: combatant(WOLF, 'Wolf', { hpCurrent: 19 }) });
      expect(shownHp(WOLF)).toBe('13');
    }
    expect(readsOf('/encounters/1')).toBe(reads);
    await answer(hpWrites()[1]!, { ok: combatant(WOLF, 'Wolf', { hpCurrent: 13 }) });
    await waitFor(() => expect(readsOf('/encounters/1')).toBe(reads + 1));
    expect(shownHp(WOLF)).toBe('13');
  });

  test('a refusal between two saved changes takes back only itself, and says so', async () => {
    await openFight();
    for (const step of [-5, -5, -1] as const) fireEvent.click(hpButton(WOLF, step));
    await waitFor(() => expect(shownHp(WOLF)).toBe('9'));

    await answer(hpWrites()[0]!, { ok: combatant(WOLF, 'Wolf', { hpCurrent: 15 }) });
    await answer(hpWrites()[1]!, { error: refused() });
    await waitFor(() => expect(shownHp(WOLF)).toBe('14'));
    expect(screen.getByText(/The server refused this/)).toBeTruthy();

    serverSaved(WOLF, { hpCurrent: 14 });
    const reads = readsOf('/encounters/1');
    await answer(hpWrites()[2]!, { ok: combatant(WOLF, 'Wolf', { hpCurrent: 14 }) });
    await waitFor(() => expect(readsOf('/encounters/1')).toBe(reads + 1));
    expect(shownHp(WOLF)).toBe('14');
    // Nothing of the finished taps is left over for the next one.
    fireEvent.click(hpButton(WOLF, -1));
    await waitFor(() => expect(shownHp(WOLF)).toBe('13'));
  });

  test('a lost answer is repeated under the same key; then nobody can tap until the page has looked', async () => {
    await openFight();
    fireEvent.click(hpButton(GOBLIN, -5));
    const sent = () => writes('patch', `/combatants/${GOBLIN}`);
    await waitFor(() => expect(sent()).toHaveLength(1));
    await answer(sent()[0]!, { error: lostAnswer() });
    await waitFor(() => expect(sent()).toHaveLength(2));
    expect(sent()[1]!.body).toEqual(sent()[0]!.body);
    expect(shownHp(GOBLIN)).toBe('15');

    server.holdEncounterReads = true;
    await answer(sent()[1]!, { error: lostAnswer() });
    expect((await screen.findByTestId('mutation-reconcile-banner')).dataset.phase).toBe('checking');
    expect(screen.queryByText('That action failed.')).toBeNull();
    fireEvent.click(hpButton(GOBLIN, -5));
    fireEvent.click(hpButton(WOLF, -5));
    expect(shownHp(WOLF)).toBe('20');
    expect(hpWrites()).toHaveLength(2);

    // The hit had arrived after all: the page shows it, and works again.
    serverSaved(GOBLIN, { hpCurrent: 15 });
    server.holdEncounterReads = false;
    await encounterChanged();
    await waitFor(() => expect(shownHp(GOBLIN)).toBe('15'));
    await waitFor(() => expect(screen.getByTestId('mutation-reconcile-banner').dataset.phase).toBe('reconciled'));
    fireEvent.click(hpButton(GOBLIN, -1));
    await waitFor(() => expect(shownHp(GOBLIN)).toBe('14'));
  });

  test.each([
    ['saved', '12'],
    ['refused', '17'],
  ])('when another DM hits the same enemy meanwhile, the number is right once yours is %s', async (how, hp) => {
    await openFight();
    fireEvent.click(hpButton(GOBLIN, -5));
    await waitFor(() => expect(shownHp(GOBLIN)).toBe('15'));
    // The other DM's three points are saved first and arrive while ours are on the way.
    serverSaved(GOBLIN, { hpCurrent: 17 });
    serverSaved(CORA, { deathSaveFailures: 2 });
    await encounterChanged();
    await waitFor(() => expect(rowButton(CORA, 'Failure 2 of 3 (marked)')).toBeTruthy());

    if (how === 'saved') serverSaved(GOBLIN, { hpCurrent: 12 });
    await answer(hpWrites()[0]!, how === 'saved' ? { ok: combatant(GOBLIN, 'Goblin', { hpCurrent: 12 }) } : { error: refused() });
    await waitFor(() => expect(shownHp(GOBLIN)).toBe(hp));
    fireEvent.click(hpButton(GOBLIN, -1));
    await waitFor(() => expect(shownHp(GOBLIN)).toBe(String(Number(hp) - 1)));
  });

  test('a change that is refused after you went to another fight does not touch the hit points there', async () => {
    await openFight();
    fireEvent.click(hpButton(GOBLIN, -5));
    await waitFor(() => expect(shownHp(GOBLIN)).toBe('15'));
    await act(async () => goTo(`/c/${CAMPAIGN_ID}/encounters/2`));
    await waitFor(() => expect(rowButton(GOBLIN, 'Remove Other goblin')).toBeTruthy());
    fireEvent.click(hpButton(GOBLIN, -1));
    await waitFor(() => expect(hpWrites()).toHaveLength(2));
    expect(hpWrites()[1]!.path).toMatch(/\/encounters\/2\/combatants\/2$/);
    await answer(hpWrites()[0]!, { error: refused() });
    expect(shownHp(GOBLIN)).toBe('19');
  });

  test('an action can be undone while a tap is being saved, but not the turn', async () => {
    server.encounters.set(1, { ...server.encounters.get(1)!, round: 2 });
    server.turn = turnWorkspace({
      canUndoTurn: true,
      current: { combatantId: ARIA, name: 'Aria', kind: 'character', characterId: 11 },
      suggestedActions: [{ actionIndex: 0, name: 'Longsword', source: 'action', resolvable: true, spec: attackSpec() }],
    });
    await openFight();
    const workspace = within(document.getElementById('turn-workspace')!);
    fireEvent.click(await workspace.findByTestId('suggested-action-use'));
    const panel = within(await screen.findByTestId('action-use-panel'));
    fireEvent.click(panel.getByRole('button', { name: /Goblin/ }));
    fireEvent.click(panel.getByTestId('action-use-preview'));
    await waitFor(() => expect(writes('post', '/actions/resolve')).toHaveLength(1));
    await answer(writes('post', '/actions/resolve')[0]!, { ok: {
      resolution: {
        actorCombatantId: ARIA, actorName: 'Aria', actionName: 'Longsword', mode: 'attack',
        playerSummary: 'Aria attacks.', dmSummary: '', targets: [], costSlot: 'action', costCount: 1,
        usesSpent: 0, spellLevelSpent: 0, startsConcentration: false,
      },
      applied: false, canApply: true, policy: 'automatic', undoToken: null, chainId: 'chain-1', systemMathSupported: true, mathProfile: null,
    } });
    fireEvent.click(await panel.findByTestId('action-use-apply'));
    await waitFor(() => expect(writes('post', '/actions/apply')).toHaveLength(1));
    serverSaved(GOBLIN, { hpCurrent: 12 });
    await answer(writes('post', '/actions/apply')[0]!, { ok: { undoToken: { chainId: 'chain-1' } } });
    await waitFor(() => expect(shownHp(GOBLIN)).toBe('12'));
    const undoTurn = () => screen.getByRole('button', { name: '← Undo turn', hidden: true });
    expect(isOff(undoTurn())).toBe(false);

    fireEvent.click(hpButton(GOBLIN, -1));
    fireEvent.click(hpButton(WOLF, -5));
    await waitFor(() => expect([shownHp(GOBLIN), shownHp(WOLF)]).toEqual(['11', '15']));
    expect(isOff(undoTurn())).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(writes('post', '/actions/undo')).toHaveLength(1));
    serverSaved(GOBLIN, { hpCurrent: 20 });
    await answer(writes('post', '/actions/undo')[0]!, { ok: {} });

    serverSaved(GOBLIN, { hpCurrent: 19 });
    await answer(writes('patch', `/combatants/${GOBLIN}`)[0]!, { ok: combatant(GOBLIN, 'Goblin', { hpCurrent: 19 }) });
    await answer(writes('patch', `/combatants/${WOLF}`)[0]!, { error: refused() });
    await waitFor(() => expect([shownHp(GOBLIN), shownHp(WOLF)]).toEqual(['19', '20']));
    expect(isOff(undoTurn())).toBe(false);
  });
});

describe('while the turn is moving on', () => {
  const nextTurn = () => screen.getByTestId('encounter-header-next-turn');

  test('a double press on "Next turn" sends one request', async () => {
    await openFight();
    act(() => {
      nextTurn().click();
      nextTurn().click();
    });
    await waitFor(() => expect(isOff(nextTurn())).toBe(true));
    expect(writes('post', '/next-turn').map((w) => w.body)).toEqual([
      { expectedCurrentCombatantId: ARIA, idempotencyKey: expect.any(String) },
    ]);
  });

  test.each([
    ['has moved on', GOBLIN],
    ['was not allowed to move on', ARIA],
  ] as const)('HP stays as it is; once the turn %s, a hit counts for whoever has the turn then', async (_how, actorId) => {
    await openFight();
    fireEvent.click(nextTurn());
    await waitFor(() => expect(writes('post', '/next-turn')).toHaveLength(1));
    fireEvent.click(hpButton(WOLF, -5));
    // Something else happens and arrives on screen, so a request for the hit would have left by now.
    serverSaved(CORA, { deathSaveFailures: 2 });
    await encounterChanged();
    await waitFor(() => expect(rowButton(CORA, 'Failure 2 of 3 (marked)')).toBeTruthy());
    expect(hpWrites()).toEqual([]);
    expect(shownHp(WOLF)).toBe('20');

    const after = { ...server.encounters.get(1)!, currentCombatantId: actorId };
    if (actorId === GOBLIN) after.turnVersion = 2;
    server.encounters.set(1, after);
    await answer(writes('post', '/next-turn')[0]!, actorId === GOBLIN ? { ok: structuredClone(after) } : { error: refused() });
    await waitFor(() => expect(isOff(nextTurn())).toBe(false));
    fireEvent.click(hpButton(WOLF, -5));
    await waitFor(() => expect(hpWrites()).toHaveLength(1));
    expect(hpWrites()[0]!.path).toMatch(new RegExp(`/combatants/${WOLF}$`));
    expect(hpWrites()[0]!.body).toMatchObject({ hpDelta: -5, actorId });
  });

  test.each([
    ['one target', `apply-damage-target-${WOLF}`],
    ['everybody in an area', 'apply-damage-aoe-fireball'],
  ])('rolled damage for %s is not applied, but still offered afterwards', async (_who, button) => {
    serverSaved(WOLF, { tokenX: 50, tokenY: 50 });
    withMap({ aoe: [AoeTemplate.parse({ id: 'fireball', shape: 'circle', x: 50, y: 50, sizeFt: 20 })] });
    await openFight();
    mapLoaded();
    act(() => fake.damageRolled!(8, 'Fireball'));
    await screen.findByTestId(button);

    fireEvent.click(nextTurn());
    await waitFor(() => expect(writes('post', '/next-turn')).toHaveLength(1));
    fireEvent.click(screen.getByTestId(button));
    await answer(writes('post', '/next-turn')[0]!, { error: refused() });
    await waitFor(() => expect(isOff(nextTurn())).toBe(false));
    expect(hpWrites()).toEqual([]);
    expect(shownHp(WOLF)).toBe('20');

    fireEvent.click(screen.getByTestId(button));
    await waitFor(() => expect(hpWrites()).toHaveLength(1));
    await waitFor(() => expect(shownHp(WOLF)).toBe('12'));
  });
});

/** Damage is rolled for an area with the goblin and the wolf in it. Returns the button that applies it to both. */
async function fireballRolled() {
  serverSaved(GOBLIN, { tokenX: 50, tokenY: 50 });
  serverSaved(WOLF, { tokenX: 55, tokenY: 50 });
  serverSaved(ARIA, { tokenX: 5, tokenY: 5 });
  const fireball = AoeTemplate.parse({ id: 'fireball', shape: 'circle', x: 50, y: 50, sizeFt: 20 });
  withMap({ aoe: [fireball] });
  await openFight();
  mapLoaded();
  act(() => fake.damageRolled!(8, 'Fireball'));
  return screen.findByTestId('apply-damage-aoe-fireball');
}

test('pressing the damage button for an area again before the server has answered sends nothing more', async () => {
  const applyToAll = await fireballRolled();
  act(() => {
    applyToAll.click();
    applyToAll.click();
  });
  for (const id of [GOBLIN, WOLF]) {
    await waitFor(() => expect(writes('patch', `/combatants/${id}`)).not.toHaveLength(0));
    // A press while the server has yet to answer, for all targets or for the last one.
    act(() => applyToAll.click());
    await answer(writes('patch', `/combatants/${id}`)[0]!, { ok: combatant(id, 'Hit', { hpCurrent: 12 }) });
  }
  // The offer goes away once every target is answered, so a second round would have left by now.
  await waitFor(() => expect(screen.queryByTestId('apply-damage-aoe-fireball')).toBeNull());
  expect([GOBLIN, WOLF].map((id) => writes('patch', `/combatants/${id}`).length)).toEqual([1, 1]);
  expect(hpWrites()).toHaveLength(2);
});

test('damage for everybody in an area shows at once, one badge each, and a refusal takes it back from all', async () => {
  fireEvent.click(await fireballRolled());
  await waitFor(() => expect([ARIA, GOBLIN, WOLF].map(shownHp)).toEqual(['20', '12', '12']));
  expect([ARIA, GOBLIN, WOLF].map((id) => badges(id, 'damage'))).toEqual([0, 1, 1]);
  expect(isOff(screen.getByTestId('encounter-header-next-turn'))).toBe(true);

  // Hold the next read, so what is on screen is the page's own doing.
  server.holdEncounterReads = true;
  await answer(writes('patch', `/combatants/${WOLF}`)[0]!, { error: refused() });
  await waitFor(() => expect([ARIA, GOBLIN, WOLF].map(shownHp)).toEqual(['20', '20', '20']));
  expect([GOBLIN, WOLF].map((id) => badges(id, 'heal'))).toEqual([0, 0]);
});

test('a refused hit on an area leaves a tap alone that is still being saved', async () => {
  const applyToAll = await fireballRolled();
  fireEvent.click(hpButton(GOBLIN, -1));
  await waitFor(() => expect(shownHp(GOBLIN)).toBe('19'));
  fireEvent.click(applyToAll);
  await waitFor(() => expect([GOBLIN, WOLF].map(shownHp)).toEqual(['11', '12']));

  server.holdEncounterReads = true;
  await answer(writes('patch', `/combatants/${WOLF}`)[0]!, { error: refused() });
  await waitFor(() => expect([GOBLIN, WOLF].map(shownHp)).toEqual(['19', '20']));
});

test('a saved hit on an area shows although a tap is still being saved, and the next tap is held again', async () => {
  const applyToAll = await fireballRolled();
  fireEvent.click(hpButton(GOBLIN, -1));
  await waitFor(() => expect(shownHp(GOBLIN)).toBe('19'));
  fireEvent.click(applyToAll);
  await waitFor(() => expect([GOBLIN, WOLF].map(shownHp)).toEqual(['11', '12']));

  serverSaved(GOBLIN, { hpCurrent: 12 });
  serverSaved(WOLF, { hpCurrent: 12 });
  const [tap, hit] = writes('patch', `/combatants/${GOBLIN}`);
  await answer(hit!, { ok: combatant(GOBLIN, 'Goblin', { hpCurrent: 12 }) });
  await answer(writes('patch', `/combatants/${WOLF}`)[0]!, { ok: combatant(WOLF, 'Wolf', { hpCurrent: 12 }) });
  await waitFor(() => expect(shownHp(GOBLIN)).toBe('12'));

  serverSaved(GOBLIN, { hpCurrent: 11 });
  await answer(tap!, { ok: combatant(GOBLIN, 'Goblin', { hpCurrent: 11 }) });
  await waitFor(() => expect(shownHp(GOBLIN)).toBe('11'));

  // Nothing is open any more, so the next tap stays on screen as usual.
  fireEvent.click(hpButton(GOBLIN, -5));
  await waitFor(() => expect(shownHp(GOBLIN)).toBe('6'));
  serverSaved(WOLF, { hpCurrent: 3 });
  await encounterChanged();
  await waitFor(() => expect(shownHp(WOLF)).toBe('3'));
  expect(shownHp(GOBLIN)).toBe('6');
});

test('a saved critical hit shows although a tap is still being saved', async () => {
  serverSaved(WOLF, { tokenX: 50, tokenY: 50 });
  withMap();
  await openFight();
  mapLoaded();
  act(() => fake.damageRolled!(8, 'Longsword', 6));
  const apply = await screen.findByTestId(`apply-damage-target-${WOLF}`);
  fireEvent.click(hpButton(WOLF, -1));
  await waitFor(() => expect(shownHp(WOLF)).toBe('19'));
  fireEvent.click(screen.getByRole('button', { name: /^Critical/ }));
  fireEvent.click(apply);
  await waitFor(() => expect(hpWrites()).toHaveLength(2));

  serverSaved(WOLF, { hpCurrent: 6 });
  await answer(hpWrites()[1]!, { ok: server.encounters.get(1)!.combatants[2] });
  await encounterChanged();
  await waitFor(() => expect(shownHp(WOLF)).toBe('6'));
});

test.each([
  ['the answer comes first', false],
  ['the live update comes first', true],
])('a critical hit is marked as one, once, when %s', async (_order, liveFirst) => {
  serverSaved(WOLF, { tokenX: 50, tokenY: 50 });
  withMap();
  await openFight();
  mapLoaded();
  act(() => fake.damageRolled!(8, 'Longsword', 6));
  const apply = await screen.findByTestId(`apply-damage-target-${WOLF}`);
  fireEvent.click(screen.getByRole('button', { name: /^Critical/ }));
  fireEvent.click(apply);
  await waitFor(() => expect(hpWrites()).toHaveLength(1));
  expect(hpWrites()[0]!.body).toMatchObject({ hpDelta: -8, isCrit: true, damageDice: 6 });
  // The rules decide how much a critical hit takes, so the page does not guess.
  expect(shownHp(WOLF)).toBe('20');

  serverSaved(WOLF, { hpCurrent: 6 });
  if (liveFirst) {
    await encounterChanged();
    await waitFor(() => expect(badges(WOLF, 'damage')).toBe(1));
  }
  await answer(hpWrites()[0]!, { ok: server.encounters.get(1)!.combatants[2] });
  await waitFor(() => expect(shownHp(WOLF)).toBe('6'));
  const marks = within(row(WOLF)).queryAllByTestId('hp-feedback-damage');
  expect(marks.map((mark) => [mark.textContent, mark.className.includes('--crit')])).toEqual([['-14', true]]);
});

describe('a player moves their own area template', () => {
  const marker = () => screen.getByTestId('map-aoe-mine');
  const field = () => screen.getByLabelText('x%') as HTMLInputElement;
  const moves = () => writes('patch', '/encounters/1/aoe-templates/mine');
  const openOwnTemplate = async () => {
    withMap({ aoe: [AoeTemplate.parse({ id: 'mine', shape: 'circle', x: 25, y: 25, sizeFt: 10, declaredByUserId: 'me' })] });
    await openFight('player');
    mapLoaded();
    expect(marker().style.left).toBe('25%');
  };

  test('it stays where the player put it until the server answers, and goes back if the answer is no', async () => {
    await openOwnTemplate();
    fireEvent.keyDown(marker(), { key: 'ArrowRight' });
    await waitFor(() => expect(moves()).toHaveLength(1));
    const { x } = moves()[0]!.body as { x: number };
    expect(x).toBeGreaterThan(25);
    await waitFor(() => expect(marker().style.left).toBe(`${x}%`));

    await answer(moves()[0]!, { error: refused() });
    await waitFor(() => expect(marker().style.left).toBe('25%'));
    expect(screen.getAllByText('The server refused this').length).toBeGreaterThan(0);
  });

  test('a typed position that is refused does not stay in the field, even if the DM moved the template meanwhile', async () => {
    await openOwnTemplate();
    fireEvent.focus(marker());
    fireEvent.focus(field());
    fireEvent.change(field(), { target: { value: '7' } });
    const current = server.encounters.get(1)!;
    server.encounters.set(1, { ...current, aoe: current.aoe.map((template) => ({ ...template, y: 60 })) });
    await encounterChanged();
    await waitFor(() => expect(marker().style.top).toBe('60%'));
    expect(field().value).toBe('7');

    fireEvent.blur(field());
    await waitFor(() => expect(moves().map((w) => w.body)).toEqual([{ x: 7 }]));

    await answer(moves()[0]!, { error: refused() });
    await waitFor(() => expect(marker().style.left).toBe('25%'));
    await waitFor(() => expect(field().value).toBe('25'));
  });
});

describe('undo after placing all tokens', () => {
  const placeAll = async () => {
    fireEvent.click(screen.getByTestId('map-selection-toggle'));
    fireEvent.click(await screen.findByTestId('map-token-place-all'));
    await waitFor(() => expect(writes('post', '/token-batches/preview')).toHaveLength(1));
    await answer(writes('post', '/token-batches/preview')[0]!, { ok: { previewToken: 'preview' } });
    await waitFor(() => expect(writes('post', '/token-batches/apply')).toHaveLength(1));
  };
  const placed = () => answer(writes('post', '/token-batches/apply')[0]!, { ok: { undoToken: 'undo-tokens' } });
  const remove = async (id: number, name: string) => {
    fireEvent.click(rowButton(id, `Remove ${name}`));
    const dialog = within(await screen.findByRole('dialog', { name: /Remove this combatant/ }));
    fireEvent.click(await dialog.findByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(writes('delete', `/combatants/${id}`)).toHaveLength(1));
    await answer(writes('delete', `/combatants/${id}`)[0]!, { ok: { undoToken: `undo-${name}` } });
  };
  const offers = () => screen.queryAllByTestId('undo-snackbar').map((offer) => offer.querySelector('[aria-hidden]')?.textContent);

  test('only the newest undo is offered, whichever of the two came last', async () => {
    withMap();
    await openFight();
    mapLoaded();
    await remove(GOBLIN, 'Goblin');
    await waitFor(() => expect(offers()).toEqual([expect.stringMatching(/^Goblin removed/)]));

    await placeAll();
    await placed();
    await waitFor(() => expect(offers()).toEqual([expect.not.stringMatching(/removed/)]));

    await remove(WOLF, 'Wolf');
    await waitFor(() => expect(offers()).toEqual([expect.stringMatching(/^Wolf removed/)]));
  });

  test('is not offered for a fight that was deleted meanwhile', async () => {
    // Only a fight that does not run can be deleted.
    withMap({ status: 'preparing' });
    await openFight();
    mapLoaded();
    await placeAll();
    fireEvent.click(screen.getAllByRole('button', { name: 'Cancel', hidden: true }).find((b) => !b.closest('[role="dialog"]'))!);
    const dialog = within(await screen.findByRole('dialog', { name: /Cancel this preparation/ }));
    fireEvent.click(await dialog.findByRole('button', { name: 'Cancel preparation' }));
    await waitFor(() => expect(writes('delete', '/encounters/1')).toHaveLength(1));
    await answer(writes('delete', '/encounters/1')[0]!, { ok: {} });
    await waitFor(() => expect(offers()).toEqual(['Encounter moved to Trash.']));

    await placed();
    // The map is asked to show it only after the fight has been read again.
    await waitFor(() => expect(screen.getAllByText(/tokens placed/).length).toBeGreaterThan(0));
    expect(offers()).toEqual(['Encounter moved to Trash.']);
  });
});

test.each([
  ['can be used while the fight runs', 'running', false],
  ['are locked once the fight has ended', 'ended', true],
] as const)('the spell slots of a monster %s', async (_what, status, locked) => {
  serverSaved(GOBLIN, { statblock: { ...defaultCombatantStatblock(), spellSlots: { '1': { max: 2, used: 0 } } } as Combatant['statblock'] });
  server.encounters.set(1, { ...server.encounters.get(1)!, status });
  // The HP buttons are gone after a fight; this link too is only there for a DM who may change things.
  await openFight('dm', () => screen.getByTestId('resource-tracker-party-rest-link'));
  const slots = (await screen.findByText('Level 1')).parentElement!;
  expect(within(slots).getAllByRole('button', { hidden: true }).map(isOff)).toEqual([locked, locked]);
});

describe('duplicating a combatant', () => {
  test('a double click makes one copy, and the server is told what it is a copy of', async () => {
    await openFight();
    act(() => {
      rowButton(GOBLIN, 'Duplicate Goblin').click();
      rowButton(GOBLIN, 'Duplicate Goblin').click();
    });
    await waitFor(() => expect(isOff(rowButton(GOBLIN, 'Duplicate Goblin'))).toBe(true));

    expect(writes('post', '/encounters/1/combatants').map((w) => w.body)).toEqual([
      expect.objectContaining({ kind: 'monster', duplicateOfCombatantId: GOBLIN, initiativeGroup: 'raiders', hpMax: 20 }),
    ]);
  });

  test('a lost answer makes the page look before it lets you try again', async () => {
    await openFight();
    fireEvent.click(rowButton(GOBLIN, 'Duplicate Goblin'));
    await waitFor(() => expect(writes('post', '/encounters/1/combatants')).toHaveLength(1));
    server.holdEncounterReads = true;
    await answer(writes('post', '/encounters/1/combatants')[0]!, { error: lostAnswer() });

    expect((await screen.findByTestId('mutation-reconcile-banner')).dataset.phase).toBe('checking');
    fireEvent.click(rowButton(GOBLIN, 'Duplicate Goblin'));
    expect(writes('post', '/encounters/1/combatants')).toHaveLength(1);
  });
});

describe('death saves', () => {
  const rollButton = (id: number) => rowButton(id, 'Roll a death save');
  const roll = { id: 90, campaignId: CAMPAIGN_ID, expr: '1d20', rolls: [14], total: 14 };

  test('the server rolls, its die is what is shown, and only that character waits', async () => {
    await openFight();
    fireEvent.click(rollButton(BORIS));
    await waitFor(() => expect(isOff(rollButton(BORIS))).toBe(true));
    expect(isOff(rollButton(CORA))).toBe(false);

    const [sent] = writes('post', `/combatants/${BORIS}/death-save`);
    // No number of our own goes along: only the key that makes a repeat harmless.
    expect(sent!.body).toEqual({ idempotencyKey: expect.any(String) });

    serverSaved(BORIS, { deathSaveSuccesses: 1 });
    await answer(sent!, { ok: { combatant: server.encounters.get(1)!.combatants[3], roll } });
    expect(fake.toast.showRoll).toHaveBeenCalledWith(roll);
    await waitFor(() => expect(rowButton(BORIS, 'Success 1 of 3 (marked)')).toBeTruthy());
    expect(isOff(rollButton(BORIS))).toBe(false);
  });

  test('a lost answer is repeated under the same key, then checked, and blocks a second roll', async () => {
    await openFight();
    fireEvent.click(rollButton(BORIS));
    const sent = () => writes('post', `/combatants/${BORIS}/death-save`);
    await waitFor(() => expect(sent()).toHaveLength(1));
    server.holdEncounterReads = true;
    await answer(sent()[0]!, { error: lostAnswer() });
    await waitFor(() => expect(sent()).toHaveLength(2));
    expect(sent()[1]!.body.idempotencyKey).toBe(sent()[0]!.body.idempotencyKey);
    await answer(sent()[1]!, { error: lostAnswer() });

    expect((await screen.findByTestId('mutation-reconcile-banner')).dataset.phase).toBe('checking');
    expect(isOff(rollButton(BORIS))).toBe(true);
    expect(isOff(rollButton(CORA))).toBe(true);
    expect(fake.toast.cancelRollAnimation).toHaveBeenCalled();
    expect(fake.toast.showRoll).not.toHaveBeenCalled();
  });

  test.each(['stable', 'dead'] as const)('a %s character keeps the marks but has nothing left to roll', async (deathState) => {
    serverSaved(BORIS, { deathState, deathSaveFailures: 2 });
    await openFight();
    expect(rowButton(BORIS, 'Failure 2 of 3 (marked)')).toBeTruthy();
    expect(within(row(BORIS)).queryByRole('button', { name: 'Roll a death save', hidden: true })).toBeNull();
  });
});

describe('a concentration check that waits for an answer', () => {
  const check = { id: 'check-1', damage: 22, dc: 11 };

  function concentrating(combatantId: number) {
    const target = server.encounters.get(1)!.combatants.find((c) => c.id === combatantId)!;
    serverSaved(combatantId, { turnState: { ...target.turnState, concentration: 'Bless', pendingConcentrationChecks: [check] } });
  }

  test.each([
    ['Passed', 'pass'],
    ['Failed — end concentration', 'fail'],
  ])('"%s" is sent for that check, once', async (label, outcome) => {
    concentrating(ARIA);
    await openFight('player');
    const prompt = within(await screen.findByTestId('concentration-check-prompt'));
    const buttons = () => prompt.getAllByRole('button', { hidden: true });
    expect(prompt.getByText(/DC 11 \(22 damage\)/)).toBeTruthy();

    fireEvent.click(prompt.getByText(label));
    await waitFor(() => expect(buttons().map(isOff)).toEqual([true, true]));
    expect(writes('post', `/combatants/${ARIA}/turn-state`).map((w) => w.body)).toEqual([
      { resolveConcentrationCheck: { id: 'check-1', outcome } },
    ]);
  });

  test('another player can only wait', async () => {
    concentrating(BORIS);
    await openFight('player');
    const prompt = within(await screen.findByTestId('concentration-check-prompt'));
    expect(prompt.getByText(/Waiting for the DM or this combatant.s owner/)).toBeTruthy();
    expect(prompt.queryAllByRole('button', { hidden: true })).toEqual([]);
  });
});

describe('removing a combatant', () => {
  const removal = `/encounters/1/combatants/${GOBLIN}`;
  const confirm = async (title: RegExp, label: string) => {
    const dialog = within(await screen.findByRole('dialog', { name: title }));
    fireEvent.click(await dialog.findByRole('button', { name: label }));
  };
  const confirmRemoval = () => confirm(/Remove this combatant/, 'Remove');
  const askAndConfirm = async () => {
    fireEvent.click(rowButton(GOBLIN, 'Remove Goblin'));
    await confirmRemoval();
    await waitFor(() => expect(writes('delete', removal)).toHaveLength(1));
  };

  test('a repeat after a lost answer uses the same key; after a clear no it is a new request', async () => {
    await openFight();
    await askAndConfirm();
    const key = (n: number) => writes('delete', removal)[n]!.body.idempotencyKey;
    expect(key(0)).toEqual(expect.any(String));

    await answer(writes('delete', removal)[0]!, { error: lostAnswer() });
    await confirmRemoval();
    expect(key(1)).toBe(key(0));

    await answer(writes('delete', removal)[1]!, { error: refused() });
    await confirmRemoval();
    expect(key(2)).not.toBe(key(0));
  });

  test('undo names who left and puts them back with the token of that removal', async () => {
    await openFight();
    await askAndConfirm();
    await answer(writes('delete', removal)[0]!, { ok: { undoToken: 'undo-goblin' } });

    const snackbar = within(await screen.findByTestId('undo-snackbar'));
    expect(snackbar.getAllByText(/^Goblin removed/).length).toBeGreaterThan(0);
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(snackbar.getByRole('button', { name: 'Undo' }));
    await waitFor(() =>
      expect(writes('post', '/encounters/1/combatants/undo-remove').map((w) => w.body)).toEqual([{ undoToken: 'undo-goblin' }]),
    );
  });

  test('the question and the undo speak the language of the reader', async () => {
    await openFight();
    fireEvent.click(rowButton(GOBLIN, 'Remove Goblin'));
    const english = await screen.findByRole('dialog', { name: 'Remove this combatant from the encounter?' });
    expect(english.textContent).toContain('HP, conditions, initiative, and turn state');
    expect(english.textContent).toContain('undo it immediately');
    try {
      await act(async () => { await i18n.changeLanguage('ar'); });
      await confirm(/هل تريد إزالة هذا المقاتل/, 'إزالة');
      await waitFor(() => expect(writes('delete', removal)).toHaveLength(1));
      expect(screen.getByRole('dialog').textContent).toContain('جارٍ الإزالة…');
      await answer(writes('delete', removal)[0]!, { ok: { undoToken: 'undo-goblin' } });
      const bar = within(await screen.findByTestId('undo-snackbar'));
      expect(bar.getAllByText('تمت إزالة \u2068Goblin\u2069 من المواجهة.').length).toBeGreaterThan(0);
      expect(bar.getByRole('button', { name: 'إغلاق' })).toBeTruthy();
      const press = async (name: string, how: Parameters<typeof answer>[1]) => {
        const sent = writes('post', '/undo-remove').length;
        fireEvent.click(bar.getByRole('button', { name }));
        await waitFor(() => expect(writes('post', '/undo-remove')).toHaveLength(sent + 1));
        await answer(writes('post', '/undo-remove')[sent]!, how);
      };
      await press('تراجع', { error: refused() });
      expect((await bar.findAllByText(/تعذّر التراجع/)).length).toBeGreaterThan(0);
      await press('إعادة المحاولة', { ok: {} });
      expect(await screen.findByText('تمت إعادة \u2068Goblin\u2069 إلى المواجهة.')).toBeTruthy();
    } finally {
      await act(async () => { await i18n.changeLanguage('en'); });
    }
  });

  test('a late answer offers no undo in the fight you have moved on to', async () => {
    await openFight();
    await askAndConfirm();
    act(() => goTo(`/c/${CAMPAIGN_ID}/encounters/2`));
    await screen.findByRole('button', { name: 'Remove Other goblin', hidden: true });

    await answer(writes('delete', removal)[0]!, { ok: { undoToken: 'undo-goblin' } });
    expect(screen.queryByTestId('undo-snackbar')).toBeNull();
    // The goblin with the same id in this fight is not stuck behind the other fight's request.
    expect(isOff(rowButton(GOBLIN, 'Remove Other goblin'))).toBe(false);
  });

  test.each(['before', 'after'] as const)('there is one undo, of the whole fight, when it is deleted and the removal is answered %s that', async (when) => {
    // Only a fight that does not run can be deleted.
    server.encounters.set(1, { ...server.encounters.get(1)!, status: 'preparing' });
    await openFight();
    await askAndConfirm();
    const removed = () => answer(writes('delete', removal)[0]!, { ok: { undoToken: 'undo-goblin' } });
    if (when === 'before') {
      await removed();
      await screen.findByTestId('undo-snackbar');
    }
    const cancelFight = screen.getAllByRole('button', { name: 'Cancel', hidden: true }).find((b) => !b.closest('[role="dialog"]'))!;
    fireEvent.click(cancelFight);
    await confirm(/Cancel this preparation/, 'Cancel preparation');
    await waitFor(() => expect(writes('delete', '/encounters/1')).toHaveLength(1));
    await answer(writes('delete', '/encounters/1')[0]!, { ok: {} });
    if (when === 'after') await removed();

    const offers = await screen.findAllByTestId('undo-snackbar');
    expect(offers.map((offer) => offer.querySelector('[aria-hidden]')?.textContent)).toEqual(['Encounter moved to Trash.']);
  });
});

/** The page stays while the DM goes from one fight to another, so whatever was open for the first one has to go. */
describe('going to another fight', () => {
  /** Some are drawn inside a tab of the panel that is not in front here, hence `hidden`. */
  const dialogs = () => screen.queryAllByRole('dialog', { hidden: true }).length;
  const undoBars = () => screen.queryAllByTestId('undo-snackbar').length;
  const outsideDialogs = (name: string) =>
    screen.getAllByRole('button', { name, hidden: true }).find((button) => !button.closest('[role="dialog"]'))!;
  const inFight = async (id: number, goblin: string) => {
    await act(async () => goTo(`/c/${CAMPAIGN_ID}/encounters/${id}`));
    await waitFor(() => expect(screen.getByRole('button', { name: `Remove ${goblin}`, hidden: true })).toBeTruthy());
  };
  /** Both fights have been looked at before, as with the browser's Back button: nothing is taken down in between. */
  const openBoth = async (change: Partial<EncounterWithCombatants> = {}, ready?: () => unknown) => {
    for (const [id, fight] of server.encounters) server.encounters.set(id, { ...fight, ...change });
    await openFight('dm', ready);
    await inFight(2, 'Other goblin');
    await inFight(1, 'Goblin');
  };
  const leave = () => inFight(2, 'Other goblin');

  test.each([
    ['removing a combatant', 'running', 'Remove Goblin'],
    ['ending the fight', 'running', 'End'],
    ['reopening the fight', 'ended', 'Reopen'],
    ['deleting the fight', 'ended', 'Delete'],
  ] as const)('closes the question about %s', async (_what, status, button) => {
    await openBoth({ status }, () => screen.queryByRole('button', { name: status === 'ended' ? 'Reopen' : 'End', hidden: true }));
    fireEvent.click(outsideDialogs(button));
    await waitFor(() => expect(dialogs()).toBe(1));
    await leave();
    expect(dialogs()).toBe(0);
    // Nor does it wait for the DM in the first fight.
    await inFight(1, 'Goblin');
    expect(dialogs()).toBe(0);
  });

  test('closes the question about removing a combatant when the other fight still has to load', async () => {
    await openFight();
    fireEvent.click(rowButton(GOBLIN, 'Remove Goblin'));
    await waitFor(() => expect(dialogs()).toBe(1));
    await leave();
    expect(dialogs()).toBe(0);
  });

  test('closes the question about taking the map away', async () => {
    withMap();
    await openBoth({ mapAttachmentId: 42 });
    fireEvent.click(await screen.findByTestId('map-setup-toggle'));
    fireEvent.click(await screen.findByRole('button', { name: 'Remove map' }));
    await waitFor(() => expect(dialogs()).toBe(1));
    await leave();
    expect(dialogs()).toBe(0);
  });

  test('closes the choice of an icon, and forgets the set piece that waits for a press on the map', async () => {
    await openBoth();
    const pieces = () => within(screen.getByTestId('map-objects-panel'));
    const chooseIcon = () => fireEvent.click(pieces().getByRole('button', { name: 'Choose icon', hidden: true }));
    chooseIcon();
    await waitFor(() => expect(dialogs()).toBe(1));
    await leave();
    expect(dialogs()).toBe(0);

    chooseIcon();
    await waitFor(() => expect(dialogs()).toBe(1));
    fireEvent.click(document.querySelector('[data-icon-picker-tile][data-icon-slug]:not([data-icon-slug=""])')!);
    fireEvent.click(pieces().getByRole('button', { name: 'Place on map', hidden: true }));
    expect(screen.getByTestId('map-objects-armed-hint')).toBeTruthy();
    await inFight(1, 'Goblin');
    expect(screen.queryByTestId('map-objects-armed-hint')).toBeNull();
  });

  test('closes the question about giving up concentration', async () => {
    server.turn = turnWorkspace({
      concentration: 'Haste',
      spellSlots: { '1': { max: 2, used: 0 } },
      spells: [{ name: 'Bless', level: 1, concentration: true, castingSlot: 'action', resolvable: false, spec: null, actionIndex: 0 }],
    });
    await openBoth();
    fireEvent.click(await screen.findByTestId('toggle-spellbook-btn'));
    fireEvent.click(await screen.findByTestId(/^cast-spell-/));
    await waitFor(() => expect(dialogs()).toBe(1));
    await leave();
    expect(dialogs()).toBe(0);
  });

  test('takes away the offer to put a removed combatant back', async () => {
    await openBoth();
    fireEvent.click(rowButton(GOBLIN, 'Remove Goblin'));
    fireEvent.click(await within(await screen.findByRole('dialog')).findByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(writes('delete', `/combatants/${GOBLIN}`)).toHaveLength(1));
    await answer(writes('delete', `/combatants/${GOBLIN}`)[0]!, { ok: { undoToken: 'undo-goblin' } });
    await waitFor(() => expect(undoBars()).toBe(1));
    await leave();
    expect(undoBars()).toBe(0);
  });

  test('takes away the bar of a deleted fight, which would lead back to the list', async () => {
    await openBoth({ status: 'ended' }, () => screen.queryByRole('button', { name: 'Reopen', hidden: true }));
    fireEvent.click(outsideDialogs('Delete'));
    fireEvent.click(await within(await screen.findByRole('dialog')).findByRole('button', { name: 'Delete encounter' }));
    await waitFor(() => expect(writes('delete', '/encounters/1')).toHaveLength(1));
    await answer(writes('delete', '/encounters/1')[0]!, { ok: {} });
    await waitFor(() => expect(undoBars()).toBe(1));
    await leave();
    expect(undoBars()).toBe(0);
  });

  test('takes away rolled damage that waits for a target', async () => {
    await openBoth();
    act(() => fake.damageRolled!(8, 'Fireball'));
    await screen.findByTestId(`apply-damage-target-${GOBLIN}`);
    await leave();
    expect(screen.queryByTestId(`apply-damage-target-${GOBLIN}`)).toBeNull();
  });

  test('takes away an action that waits for its targets', async () => {
    server.turn = turnWorkspace({
      current: { combatantId: ARIA, name: 'Aria', kind: 'character', characterId: 11 },
      suggestedActions: [{ actionIndex: 0, name: 'Longsword', source: 'action', resolvable: true, spec: attackSpec() }],
    });
    await openBoth();
    fireEvent.click(await within(document.getElementById('turn-workspace')!).findByTestId('suggested-action-use'));
    await screen.findByTestId('action-use-panel');
    await leave();
    expect(screen.queryByTestId('action-use-panel')).toBeNull();
  });

  // "Undo" there would change the other fight.
  test.each(['before', 'after'] as const)('takes away the offer to show a hidden fight again (left %s the server answered)', async (left) => {
    await openBoth();
    fireEvent.click(within(screen.getByTestId('visible-to-players-bar')).getByRole('button', { name: 'Hide', hidden: true }));
    const hide = () => writes('patch', '/encounters/1').find((write) => write.body.hidden === true);
    await waitFor(() => expect(hide()).toBeTruthy());
    const hidden = { ...server.encounters.get(1)!, hidden: true, updatedAt: '2026-01-01T00:00:01.000Z' };
    server.encounters.set(1, hidden);
    if (left === 'before') await leave();
    await answer(hide()!, { ok: hidden });
    if (left === 'after') {
      await waitFor(() => expect(undoBars()).toBe(1));
      await leave();
    }
    expect(undoBars()).toBe(0);
    expect(screen.getByTestId('visible-to-players-bar')).toBeTruthy();
  });

  test('closes the question about deleting a comment, and empties the box for a new one', async () => {
    server.comments.set(1, Comment.parse({
      id: 70, campaignId: CAMPAIGN_ID, entityType: 'encounter', entityId: 1, authorUserId: 'me', body: 'About the first fight', createdAt: NOW, updatedAt: NOW,
    }));
    await openBoth();
    await screen.findByText('About the first fight');
    const box = () => screen.getByPlaceholderText<HTMLTextAreaElement>('Add to the discussion…');
    fireEvent.change(box(), { target: { value: 'Only for the first fight' } });
    fireEvent.click(within(document.getElementById('discussion-encounter-1')!).getByRole('button', { name: 'Delete', hidden: true }));
    await waitFor(() => expect(dialogs()).toBe(1));
    await leave();
    expect(dialogs()).toBe(0);
    expect(box().value).toBe('');
  });

  test.each(['before', 'after'] as const)('keeps the XP of an ended fight out of the next one (left %s the server answered)', async (left) => {
    server.aftermaths.set(1, aftermath(1));
    server.aftermaths.set(2, aftermath(2, { outcome: { rounds: 2, dead: [], downed: [], survivors: [] } }));
    await openBoth({ status: 'ended' }, () => screen.queryByRole('button', { name: 'Reopen', hidden: true }));
    const award = () => screen.findByRole('button', { name: 'Award XP to Party', hidden: true });
    const amount = () => screen.getByPlaceholderText<HTMLInputElement>('Custom XP');
    const outcome = () => document.getElementById('encounter-aftermath-outcome-heading')!.parentElement!.textContent;
    await award();
    await waitFor(() => expect(outcome()).toContain('Rounds: 1'));
    fireEvent.change(amount(), { target: { value: '500' } });
    fireEvent.click(await award());
    const sent = writes('post', '/encounters/1/aftermath/apply-xp')[0]!;
    if (left === 'before') await leave();
    await answer(sent, { ok: aftermath(1, { xpAwarded: true }) });
    if (left === 'after') {
      await screen.findByText(/XP awarded to party!/);
      await leave();
    }
    await award();
    expect(outcome()).toContain('Rounds: 2');
    expect(amount().value).toBe('');
    expect(screen.queryByText(/XP awarded to party!/)).toBeNull();
  });
});

describe('live events', () => {
  test.each([
    ['a safety hold', (h: StreamHandlers) => h.onEvent({ type: 'safety.hold', campaignId: CAMPAIGN_ID, active: true, at: NOW })],
    ['a reconnect', (h: StreamHandlers) => h.onReconnect?.()],
    ['lost parts of the stream', (h: StreamHandlers) => h.onStreamRecovery?.()],
  ])('%s makes the page ask again whether play is paused', async (_name, play) => {
    await openFight();
    await waitFor(() => expect(readsOf('/safety')).toBeGreaterThan(0));
    const before = readsOf('/safety');
    await emit(play);
    await waitFor(() => expect(readsOf('/safety')).toBeGreaterThan(before));
  });

  test('a changed character sheet refreshes the turn and the sheets, not the whole fight', async () => {
    await openFight();
    const paths = ['/encounters/1', '/encounters/1/events', '/encounters/1/difficulty', '/encounters/1/turn', '/characters'];
    await waitFor(() => expect(paths.map(readsOf)).not.toContain(0));
    const before = paths.map(readsOf);
    await emit((h) =>
      h.onEvent({ type: 'character.updated', campaignId: CAMPAIGN_ID, characterId: 11, userId: 'other', at: NOW }),
    );
    await waitFor(() => expect(readsOf('/encounters/1/turn')).toBeGreaterThan(before[3]!));
    await waitFor(() => expect(readsOf('/characters')).toBeGreaterThan(before[4]!));
    expect(paths.slice(0, 3).map(readsOf)).toEqual(before.slice(0, 3));
  });
});

test('somebody else\'s roll is fetched although the dice tray is closed', async () => {
  await openFight();
  expect(screen.getByTestId('encounter-vtt-dice-tray').hidden).toBe(true);
  const rollReads = () => server.reads.filter((path) => path.includes('/rolls?')).length;
  await waitFor(() => expect(rollReads()).toBeGreaterThan(0));
  const before = rollReads();
  await emit((h) => h.onEvent({ type: 'dice.rolled', campaignId: CAMPAIGN_ID, rollId: 90, userId: 'other', at: NOW } as CampaignEvent));
  await waitFor(() => expect(rollReads()).toBeGreaterThan(before));
});

describe('when live updates are down (issue #1914)', () => {
  const goOffline = () => emit((h) => h.onStatusChange?.('offline'));

  test('a player can choose to carry on with their own character, and only until updates are back', async () => {
    await openFight('player');
    expect(isOff(hpButton(ARIA, -1))).toBe(false);
    await goOffline();
    await waitFor(() => expect(isOff(hpButton(ARIA, -1))).toBe(true));

    fireEvent.click(screen.getByTestId('encounter-sync-own-override-confirm'));
    await waitFor(() => expect(isOff(hpButton(ARIA, -1))).toBe(false));
    expect(screen.queryByTestId('encounter-sync-override-prompt')).toBeNull();
    expect(screen.queryByTestId('encounter-sync-own-override-prompt')).toBeNull();

    await emit((h) => h.onStatusChange?.('connected'));
    await emit((h) => h.onReconnect?.());
    await waitFor(() => expect(screen.queryByTestId('encounter-sync-override-active')).toBeNull());
    await goOffline();
    await waitFor(() => expect(isOff(hpButton(ARIA, -1))).toBe(true));
  });

  test('the DM is asked about the whole fight, not about one character', async () => {
    await openFight();
    await goOffline();
    await screen.findByTestId('encounter-sync-override-prompt');
    expect(screen.queryByTestId('encounter-sync-own-override-prompt')).toBeNull();
  });
});

describe('the initiative strip', () => {
  test('scrolls to the combatant whose turn starts, and stays put for anything else', async () => {
    await openFight();
    const stripScrolls = () =>
      scrollIntoView.mock.contexts.filter((el) => (el as HTMLElement).dataset.testid?.startsWith('initiative-strip-tile-'))
        .map((el) => (el as HTMLElement).dataset.testid);
    await waitFor(() => expect(stripScrolls()).toEqual([`initiative-strip-tile-${ARIA}`]));

    serverSaved(GOBLIN, { hpCurrent: 3 });
    await encounterChanged();
    await waitFor(() => expect(shownHp(GOBLIN)).toBe('3'));
    expect(stripScrolls()).toHaveLength(1);

    const current = server.encounters.get(1)!;
    server.encounters.set(1, { ...current, currentCombatantId: WOLF, turnVersion: 2 });
    await encounterChanged();
    await waitFor(() => expect(stripScrolls()).toEqual([`initiative-strip-tile-${ARIA}`, `initiative-strip-tile-${WOLF}`]));
    expect(scrollIntoView).toHaveBeenCalledWith(expect.objectContaining({ block: 'nearest', inline: 'center' }));
  });
});
