/**
 * AI table page fixtures: a campaign whose AI runs the game, in the states a table meets.
 *
 * The AI reads are `page.route` stubs over the real app and the real seeded campaign, as in
 * `ai-tool-confirmations.spec.ts`: a stopped turn or a waiting approval needs a live model to
 * produce for real, and the server suite covers that half.
 */
import { type Page } from '@playwright/test';

export type AiTableState = 'empty' | 'long' | 'paused' | 'stopped' | 'approval' | 'whole-turn' | 'human' | 'takeover' | 'vote'
  /** A turn runs at this moment. */
  | 'turn'
  /** Every change waits for a DM. */
  | 'collaborative';

const AT = '2026-12-20T10:00:00.000Z';

function sessionFor(campaignId: number, states: AiTableState[]) {
  const has = (state: AiTableState) => states.includes(state);
  const base = {
    campaignId,
    // As on the server: `status` says whether a turn runs, `state` whether the AI is held up.
    status: has('turn') ? 'running' : 'idle',
    state: has('collaborative') ? 'collaborative' : 'running',
    phase: 'active',
    collaborative: has('collaborative'),
    scene: 'The drowned chapel, an hour before dawn',
    lastNarration: null,
    lastTurnAt: null,
    turnCount: 12,
    stuck: null as unknown,
    levers: ['nudge', 'flag', 'vote', 'rules_lookup', 'request_takeover', 'pause'],
    actingDm: null as unknown,
    vote: has('vote') ? { kind: 'override', ballots: { '999001': true }, threshold: 2, resolved: false } : null,
    takeoverRequestedBy: has('takeover') ? '999001' : null,
    lastUndoableCommit: null,
  };
  if (has('paused')) return { ...base, status: 'paused', state: 'paused', levers: ['resume', 'request_takeover'] };
  if (has('human')) {
    return {
      ...base,
      status: 'paused',
      state: 'human_control',
      levers: ['handback'],
      actingDm: { memberId: '1', grantedBy: '1', grantedAt: AT, note: null },
    };
  }
  if (has('stopped')) {
    return {
      ...base,
      state: 'awaiting_players',
      stuck: {
        reason: 'provider_error',
        detail: 'The AI service did not answer in time. Nothing was changed. You can try again, or carry on without it.',
        turn: 12,
        since: AT,
      },
      levers: ['retry', 'continue_without_ai', 'nudge', 'flag', 'vote', 'rules_lookup', 'request_takeover', 'pause'],
    };
  }
  return base;
}

const waitingChanges = (changes: { tool: string; args: Record<string, unknown>; names?: Record<string, { name: string }>; summary?: string }[], turnId?: string) => changes.map((c, i) => ({
  ...c,
  id: `c${i + 1}`,
  turnId,
  toolCallId: `call_${i}`,
  profile: 'live',
  policy: 'confirm',
  requestedAt: `2026-12-20T10:00:0${i}.000Z`,
  actor: 'ai-dm-seat:1',
  triggeredBy: 'player-1',
  turnNumber: 12,
}));
const HIT = { tool: 'update_character_hp', args: { characterId: 999_001, hpDelta: -7 }, names: { characterId: { name: 'Birch' } } };
const APPROVALS = waitingChanges([HIT, { tool: 'begin_encounter', args: { encounterId: 42 } }]);
/** All of one AI turn, which a DM answers together. */
const WHOLE_TURN = waitingChanges([
  HIT,
  { tool: 'set_character_conditions', args: { characterId: 999_001, add: ['prone'] }, names: HIT.names },
  { tool: 'apply_action', args: { encounterId: 42, chainId: 'x', actorCombatantId: 999_002, actionName: 'Fire Breath' }, names: { actorCombatantId: { name: 'Alder' } }, summary: 'Alder · Fire Breath — Birch: DEX save 10 (d20 10 +0) vs DC 15 → failure; 14 damage' },
  { tool: 'next_turn', args: { encounterId: 42 } },
], 'turn-12');

function transcriptEvents(campaignId: number, count: number) {
  return Array.from({ length: count }, (_, i) => ({
    eventId: `e${i + 1}`,
    seq: i + 1,
    campaignId,
    kind: 'player.action',
    actorUserId: '1',
    actorName: 'Rowan',
    clientRef: null,
    turnId: null,
    payload: { text: `Story line ${i + 1}: water drips from the ruined choir while the party edges toward the altar.` },
    at: AT,
  }));
}

export interface AiTableMock {
  /** What the session read answers from now on; the page reads it again on a `state` event. */
  states: AiTableState[];
  /** Posts the page made, as `path body`, oldest first. */
  posts: { path: string; body: unknown }[];
  /** The AI's claims the server could not verify; read again on a `grounding` event. */
  claims: unknown[];
  /** The whole table is paused: the server then refuses to resume the AI alone. */
  held: boolean;
}

export async function mockAiTable(
  page: Page,
  campaignId: number,
  /** Several are all true at once, as a table can have them. */
  state: AiTableState | AiTableState[],
  opts: { seat?: Record<string, unknown>; held?: boolean; claims?: unknown[]; lines?: number } = {},
): Promise<AiTableMock> {
  const mock: AiTableMock = { posts: [], held: opts.held ?? false, states: [state].flat(), claims: opts.claims ?? [] };
  const seat = {
    campaignId,
    mode: 'driver',
    enabled: true,
    model: 'test',
    instructions: '',
    tokenBudget: 10_000,
    tokensUsed: 2_400,
    turnCount: 12,
    lastTurnAt: null,
    createdAt: AT,
    updatedAt: AT,
    ...opts.seat,
  };
  await page.route(`**/api/v1/campaigns/${campaignId}/**`, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const json = (body: unknown) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });

    if (path.endsWith('/ai-dm/stream') || path.endsWith('/events')) {
      return route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': keepalive\n\n' });
    }
    if (request.method() === 'POST' && path.includes('/ai-dm/')) {
      mock.posts.push({ path: path.slice(path.indexOf('/ai-dm/')), body: request.postDataJSON() });
      if (mock.held && path.endsWith('/ai-dm/resume')) {
        return route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({ statusCode: 409, code: 'TABLE_SAFETY_HOLD', message: 'The table is paused.' }),
        });
      }
      return json({});
    }
    if (path.endsWith('/ai-dm') && request.method() === 'GET') return json(seat);
    if (path.endsWith('/ai-dm/session')) return json(sessionFor(campaignId, mock.states));
    if (path.endsWith('/ai-dm/tool-confirmations')) return json(mock.states.includes('whole-turn') ? WHOLE_TURN : mock.states.includes('approval') ? APPROVALS : []);
    if (path.endsWith('/safety') && request.method() === 'GET') {
      return json({
        campaignId,
        active: mock.held,
        activatedAt: mock.held ? AT : null,
        activatedByName: null,
        anonymous: false,
        activationCount: mock.held ? 1 : 0,
        releasedByName: null,
        releasedAt: null,
        recovery: null,
        facilitatorNote: '',
      });
    }
    if (path.endsWith('/ai-dm/grounding')) return json(mock.claims);
    if (path.endsWith('/ai-dm/transcript')) {
      const items = mock.states.includes('empty') ? [] : transcriptEvents(campaignId, opts.lines ?? 60);
      return json({ items, total: items.length, hasMore: false, nextCursor: null });
    }
    return route.fallback();
  });
  return mock;
}

/** Pretend a phone keyboard covers the bottom `keyboardPx` of the window (0 puts it away). */
export async function raiseKeyboard(page: Page, keyboardPx: number): Promise<void> {
  await page.evaluate((px) => {
    const vv = window.visualViewport!;
    Object.defineProperty(vv, 'height', { configurable: true, get: () => window.innerHeight - px });
    vv.dispatchEvent(new Event('resize'));
  }, keyboardPx);
}

/**
 * Let the AI tell its story live: a piece of text every `everyMs`, until `stop`.
 *
 * A stubbed route can only answer whole, so the page's own `fetch` of the event stream gets a
 * body that stays open. Call it before the page loads.
 *
 * With `tools`, the turn is the usual one: after a first step of text the AI uses a tool, whose
 * line stands below the bubble that then goes on growing.
 */
export async function liveStory(page: Page, campaignId: number) {
  await page.addInitScript((id) => {
    const realFetch = window.fetch;
    // Several parts of the page listen, each on a stream of its own.
    const feeds = new Set<ReadableStreamDefaultController<Uint8Array>>();
    let timer = 0;
    let seq = 1000;
    const say = (event: Record<string, unknown>) => {
      const frame = `data: ${JSON.stringify({ campaignId: id, at: new Date().toISOString(), ...event })}\n\n`;
      for (const feed of feeds) feed.enqueue(new TextEncoder().encode(frame));
    };
    const record = (kind: string, payload: object) => {
      seq += 1;
      say({
        type: 'transcript',
        event: {
          eventId: `live-${seq}`, seq, campaignId: id, kind, actorUserId: null, actorName: null,
          clientRef: null, turnId: 'turn-live', payload, at: new Date().toISOString(),
        },
      });
    };
    window.fetch = (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.endsWith(`/campaigns/${id}/events`)) return realFetch(input, init);
      let feed: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          feed = controller;
          feeds.add(feed);
          feed.enqueue(new TextEncoder().encode(': connected\n\n'));
        },
        cancel() { feeds.delete(feed); },
      });
      return Promise.resolve(new Response(body, { headers: { 'content-type': 'text/event-stream' } }));
    };
    Object.assign(window, {
      __story: {
        say,
        start: (everyMs: number, tools: boolean) => {
          say({ type: 'turn.start' });
          let n = 0;
          let step = '';
          timer = window.setInterval(() => {
            const text = `The water rises past stone ${n++}. `;
            step += text;
            say({ type: 'narration.delta', text });
            if (!tools || n % 10 !== 0) return;
            record('narration', { text: step });
            step = '';
            record('tool', { name: n % 20 === 0 ? 'add_note' : 'roll_dice', isError: false, proposed: false });
          }, everyMs);
        },
        listeners: () => feeds.size,
        drop: () => {
          window.clearInterval(timer);
          for (const feed of feeds) feed.close();
          feeds.clear();
        },
        stop: () => {
          window.clearInterval(timer);
          say({ type: 'turn.end', stopReason: 'end_turn', steps: 1, tokensUsed: 10, budgetRemaining: 1000 });
          // The server always puts the end on record as well, and that is what closes the reply.
          record('turn.ended', { stopReason: 'end_turn', steps: 1, tokensUsed: 10, budgetRemaining: 1000 });
        },
      },
    });
  }, campaignId);
  type Story = {
    __story: { say(event: Record<string, unknown>): void; start(ms: number, tools: boolean): void; stop(): void; listeners(): number; drop(): void };
  };
  return {
    /** Anything else the server would tell the page. */
    async say(event: Record<string, unknown>) {
      await page.evaluate((e) => (window as unknown as Story).__story.say(e), event);
    },
    async start(everyMs: number, { tools = false } = {}) {
      await page.evaluate(([ms, t]) => (window as unknown as Story).__story.start(ms, t), [everyMs, tools] as const);
      await page.locator('.cf-ai-table__log[aria-busy="true"]').waitFor();
    },
    async stop() {
      await page.evaluate(() => (window as unknown as Story).__story.stop());
    },
    /** The connection breaks, in the middle of a turn too, and the page makes a new one. */
    async reconnect() {
      const before = await page.evaluate(() => {
        const story = (window as unknown as Story).__story;
        const listeners = story.listeners();
        story.drop();
        return listeners;
      });
      await page.waitForFunction((n) => (window as unknown as Story).__story.listeners() >= n, before);
    },
  };
}
