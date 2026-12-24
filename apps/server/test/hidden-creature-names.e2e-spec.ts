import request from 'supertest';
import { eq } from 'drizzle-orm';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { DB, type DrizzleDb } from '../src/db/db.module';
import { encounterEvents } from '../src/db/schema';
import { UNKNOWN_COMBATANT_LABEL } from '../src/modules/encounters/encounters.logic';
import { createTestAppNoDevAuth, closeTestApp, type TestAppContext } from './test-app';

/**
 * A creature linked to a hidden NPC shows as "Unknown combatant" in a non-DM's encounter view
 * (#374). Every other combat reply must show it the same way, over REST and MCP: the action
 * resolver, the combat log, the turn workspace, and the replies to a controlling player.
 */
const SECRET = 'Vexara';
const REAL_NAME = 'Vexara the Betrayer';
const MINION_NAME = 'Shade of Vexara';

type Role = 'dm' | 'player' | 'viewer';
type Reply = { ok: boolean; body: unknown };

// DC 21 against a +0 save always fails, so the outcome never depends on the dice.
const flameAction = {
  name: 'Flame',
  kind: 'spell',
  toHit: '',
  damage: '3 fire',
  notes: '',
  spec: {
    mode: 'save',
    save: { ability: 'DEX', dc: { kind: 'fixed', dc: 21 } },
    targets: { count: 4, allow: 'any' },
    outcomes: { failure: { damage: [{ flat: 3, type: 'fire' }], effects: [{ condition: 'prone' }] } },
  },
};
const swordAction = {
  name: 'Sword',
  kind: 'melee',
  toHit: '+5',
  damage: '1d8 slashing',
  notes: '',
  spec: { mode: 'attack', attack: { bonus: '+5' }, targets: { count: 1, allow: 'any' }, outcomes: { hit: { damage: [{ flat: 1, type: 'slashing' }] } } },
};

describe('hidden creature names in combat replies (e2e, REST + MCP)', () => {
  let ctx: TestAppContext;
  let baseUrl: string;
  const tokens = {} as Record<Role, string>;
  const clients = {} as Record<Role, Client>;
  let playerUserId: number;
  let campaignId: number;
  let npcId: number;
  let encounterId: number;
  let heroId: number;
  let hiddenId: number;
  let minionId: number;

  async function rest(role: Role, method: 'get' | 'post' | 'patch' | 'delete', path: string, body?: object): Promise<Reply> {
    const agent = request(ctx.app.getHttpServer());
    const res = await agent[method](`/api/v1${path}`)
      .set('Authorization', `Bearer ${tokens[role]}`)
      .send(body);
    return { ok: res.status < 300, body: res.body };
  }

  async function mcp(role: Role, name: string, args: Record<string, unknown>): Promise<Reply> {
    const res = (await clients[role].callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
    return { ok: res.isError !== true, body: JSON.parse(res.content[0].text) };
  }

  async function must<T>(reply: Promise<Reply>): Promise<T> {
    const { ok, body } = await reply;
    if (!ok) throw new Error(`setup call failed: ${JSON.stringify(body)}`);
    return body as T;
  }

  /** Both surfaces must succeed (or fail) as stated and never carry the real name. */
  async function expectMasked(replies: Array<Promise<Reply>>, ok = true): Promise<unknown[]> {
    const settled = await Promise.all(replies);
    for (const reply of settled) {
      expect(JSON.stringify(reply.body)).not.toContain(SECRET);
      expect(reply.ok).toBe(ok);
    }
    return settled.map((r) => r.body);
  }

  const readLog = (role: Role): Array<Promise<Reply>> => [
    rest(role, 'get', `/encounters/${encounterId}/events`),
    mcp(role, 'list_encounter_events', { encounterId }),
  ];

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    await ctx.app.listen(0);
    baseUrl = `http://127.0.0.1:${(ctx.app.getHttpServer().address() as { port: number }).port}`;
    const server = ctx.app.getHttpServer();

    const dmAgent = request.agent(server);
    await dmAgent.post('/api/v1/auth/setup').send({ username: 'names-dm', password: 'names-password-1' });
    campaignId = (await dmAgent.post('/api/v1/campaigns').send({ name: 'Hidden names' })).body.id;
    tokens.dm = (await dmAgent.post('/api/v1/tokens').send({ name: 'dm', scope: 'dm', writeScope: 'direct' })).body.token;
    for (const role of ['player', 'viewer'] as const) {
      const username = `names-${role}`;
      const userId = (await dmAgent.post('/api/v1/users').send({ username, password: 'names-password-1', serverRole: 'user' })).body.id as number;
      if (role === 'player') playerUserId = userId;
      await dmAgent.post(`/api/v1/campaigns/${campaignId}/members`).send({ userId, role });
      const agent = request.agent(server);
      await agent.post('/api/v1/auth/login').send({ username, password: 'names-password-1' });
      tokens[role] = (await agent.post('/api/v1/tokens').send({ name: role, scope: role, writeScope: 'direct', campaignId })).body.token;
    }
    for (const role of ['dm', 'player', 'viewer'] as const) {
      clients[role] = new Client({ name: `names-${role}`, version: '0.0.1' });
      await clients[role].connect(
        new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${tokens[role]}` } } }),
      );
    }

    await must(
      rest('dm', 'post', `/campaigns/${campaignId}/characters`, {
        name: 'Hero',
        ac: 12,
        hpCurrent: 40,
        hpMax: 40,
        ownerUserId: String(playerUserId),
        actions: [flameAction, swordAction],
      }),
    );
    const hiddenNpc = async (name: string): Promise<number> =>
      (await must<{ id: number }>(rest('dm', 'post', `/campaigns/${campaignId}/npcs`, { name, hidden: true }))).id;
    npcId = await hiddenNpc(REAL_NAME);
    const minionNpcId = await hiddenNpc(MINION_NAME);
    const encounter = await must<{ id: number; combatants: Array<{ id: number }> }>(
      rest('dm', 'post', `/campaigns/${campaignId}/encounters`, { name: 'Ambush', hidden: false }),
    );
    encounterId = encounter.id;
    heroId = encounter.combatants[0].id;
    const add = async (body: object): Promise<number> =>
      (await must<{ id: number }>(rest('dm', 'post', `/encounters/${encounterId}/combatants`, { kind: 'npc', hpMax: 90, ...body }))).id;
    hiddenId = await add({ npcId, statblock: { abilityScores: { STR: 12 } } });
    // A second hidden creature, handed to the player to run.
    minionId = await add({ npcId: minionNpcId, controllerUserId: playerUserId });
    for (const [id, initiative] of [[heroId, 20], [hiddenId, 15], [minionId, 10]]) {
      await must(rest('dm', 'patch', `/encounters/${encounterId}/combatants/${id}`, { initiative }));
    }
    await must(rest('dm', 'post', `/encounters/${encounterId}/start`, {}));
  });

  afterAll(async () => {
    for (const client of Object.values(clients)) await client.close().catch(() => undefined);
    await closeTestApp(ctx);
  });

  it('the encounter view itself masks the creature for a player and a viewer', async () => {
    for (const role of ['player', 'viewer'] as const) {
      const views = await expectMasked([rest(role, 'get', `/encounters/${encounterId}`), mcp(role, 'get_encounter', { encounterId })]);
      for (const view of views as Array<{ combatants: Array<{ id: number; name: string }> }>) {
        expect(view.combatants.find((c) => c.id === hiddenId)?.name).toBe(UNKNOWN_COMBATANT_LABEL);
      }
    }
  });

  it('the turn workspace masks the current and next creature', async () => {
    for (const role of ['player', 'viewer'] as const) {
      const turns = await expectMasked([rest(role, 'get', `/encounters/${encounterId}/turn`), mcp(role, 'get_turn', { encounterId })]);
      for (const turn of turns) expect(turn).toMatchObject({ current: { name: 'Hero' }, next: { combatantId: hiddenId, name: UNKNOWN_COMBATANT_LABEL } });
    }
    expect((await rest('dm', 'get', `/encounters/${encounterId}/turn`)).body).toMatchObject({ next: { name: REAL_NAME } });
  });

  it('a player’s preview masks its hidden target, and the DM’s does not', async () => {
    const req = { actorCombatantId: heroId, actionName: 'Flame', targetIds: [hiddenId] };
    const previews = await expectMasked([
      rest('player', 'post', `/encounters/${encounterId}/actions/resolve`, req),
      mcp('player', 'resolve_action', { encounterId, ...req }),
    ]);
    for (const preview of previews) {
      expect(preview).toMatchObject({
        resolution: {
          actorName: 'Hero',
          playerSummary: expect.stringContaining(`${UNKNOWN_COMBATANT_LABEL}: `),
          targets: [{ combatantId: hiddenId, name: UNKNOWN_COMBATANT_LABEL }],
        },
      });
    }
    const forDm = (await rest('dm', 'post', `/encounters/${encounterId}/actions/resolve`, req)).body;
    expect(forDm).toMatchObject({ resolution: { playerSummary: expect.stringContaining(REAL_NAME), targets: [{ name: REAL_NAME }] } });
  });

  it('the refusal for a target with no armor class masks its name', async () => {
    const req = { actorCombatantId: heroId, actionName: 'Sword', targetIds: [minionId] };
    const refusals = await expectMasked(
      [rest('player', 'post', `/encounters/${encounterId}/actions/resolve`, req), mcp('player', 'resolve_action', { encounterId, ...req })],
      false,
    );
    for (const refusal of refusals) expect(JSON.stringify(refusal)).toContain('has no known AC');
  });

  it('a committed action, its undo, and the combat log mask the creature', async () => {
    const req = { actorCombatantId: heroId, actionName: 'Flame', targetIds: [hiddenId], commit: true };
    const [viaRest] = (await expectMasked([rest('player', 'post', `/encounters/${encounterId}/actions/resolve`, req)])) as Array<{ undoToken: object }>;
    for (const role of ['player', 'viewer'] as const) {
      const logs = (await expectMasked(readLog(role))) as Array<Array<{ phase: string | null; metadata: { playerText?: string }; target: string | null }>>;
      for (const log of logs) {
        expect(log.find((e) => e.phase === 'declare')?.metadata.playerText).toContain(`${UNKNOWN_COMBATANT_LABEL}: `);
        expect(log.find((e) => e.phase === 'ruling')?.target).toBe(UNKNOWN_COMBATANT_LABEL);
      }
    }
    await expectMasked([rest('player', 'post', `/encounters/${encounterId}/actions/undo`, viaRest.undoToken)]);
    const [viaMcp] = (await expectMasked([mcp('player', 'resolve_action', { encounterId, ...req })])) as Array<{ undoToken: Record<string, unknown> }>;
    await expectMasked([mcp('player', 'undo_action', viaMcp.undoToken)]);
    for (const role of ['player', 'viewer'] as const) await expectMasked(readLog(role));
    expect(JSON.stringify((await rest('dm', 'get', `/encounters/${encounterId}/events`)).body)).toContain(`${REAL_NAME}: `);
  });

  it('a hidden attacker is masked in the log, including an action named after it', async () => {
    const spec = { ...flameAction.spec, save: { ability: 'DEX', dc: { kind: 'fixed', dc: 21 } } };
    await must(rest('dm', 'post', `/encounters/${encounterId}/actions/resolve`, { actorCombatantId: hiddenId, actionName: `${REAL_NAME}'s curse`, spec, targetIds: [heroId], commit: true }));
    await must(rest('dm', 'patch', `/encounters/${encounterId}/combatants/${heroId}`, { hpDelta: -2, actorId: hiddenId, addConditions: ['stunned'] }));
    await must(rest('dm', 'post', `/encounters/${encounterId}/combatants/${hiddenId}/turn-state`, { concentration: 'Hex' }));
    await must(rest('dm', 'post', `/encounters/${encounterId}/quick-roll`, { combatantId: hiddenId, actionName: `${REAL_NAME}'s bite`, kind: 'to-hit', expr: '+3', mode: 'flat' }));
    for (const role of ['player', 'viewer'] as const) await expectMasked(readLog(role));
  });

  it('log lines written under an earlier name stay masked after the creature is renamed', async () => {
    await must(rest('dm', 'patch', `/encounters/${encounterId}/combatants/${hiddenId}`, { name: 'Cloaked figure' }));
    for (const role of ['player', 'viewer'] as const) await expectMasked(readLog(role));
  });

  it('the controlling player gets the masked creature back from every write', async () => {
    const path = `/encounters/${encounterId}/combatants/${minionId}`;
    const written = await expectMasked([
      rest('player', 'patch', path, { hpDelta: -1 }),
      mcp('player', 'update_combatant', { encounterId, combatantId: minionId, hpDelta: -1 }),
      rest('player', 'post', `${path}/turn-state`, { useSlot: 'reaction' }),
      mcp('player', 'set_turn_state', { encounterId, combatantId: minionId, releaseSlot: 'reaction' }),
    ]);
    for (const combatant of written) expect(combatant).toMatchObject({ id: minionId, name: UNKNOWN_COMBATANT_LABEL, npcId: null });
    // A retry of the same request replays the stored reply.
    const keyed = { hpDelta: -1, idempotencyKey: 'hidden-name-retry-1' };
    await expectMasked([rest('player', 'patch', path, keyed)]);
    await expectMasked([rest('player', 'patch', path, keyed)]);
    await must(rest('dm', 'patch', path, { initiative: null }));
    const rolled = await expectMasked([rest('player', 'post', `${path}/roll-initiative`, { idempotencyKey: 'hidden-name-roll-1' })]);
    expect(rolled[0]).toMatchObject({ combatant: { name: UNKNOWN_COMBATANT_LABEL, npcId: null } });
  });

  it('the turn notification to the controlling player masks the creature', async () => {
    await must(rest('dm', 'patch', `/encounters/${encounterId}/combatants/${minionId}`, { initiative: 10 }));
    const turnNotices = async (): Promise<Array<{ body: string }>> => {
      const { body } = await rest('player', 'get', '/notifications');
      return JSON.parse(JSON.stringify((body as { items?: unknown }).items ?? body)).filter(
        // The player's own hero had a turn too, earlier in the fight.
        (n: { type: string; body: string }) => n.type === 'encounter_turn' && !n.body.includes('Hero'),
      );
    };
    const minionsTurn = async (): Promise<boolean> =>
      ((await rest('dm', 'get', `/encounters/${encounterId}/turn`)).body as { current: { combatantId: number } }).current.combatantId === minionId;
    for (let i = 0; i < 3 && !(await minionsTurn()); i += 1) await must(rest('dm', 'post', `/encounters/${encounterId}/next-turn`, {}));
    expect(await minionsTurn()).toBe(true);
    // Delivery is fire-and-forget after the turn advances.
    let notices = await turnNotices();
    for (let i = 0; i < 50 && notices.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      notices = await turnNotices();
    }
    expect(notices.map((n) => n.body)).toEqual([`It's ${UNKNOWN_COMBATANT_LABEL}'s turn in 'Ambush'.`]);
    const turns = await expectMasked([rest('player', 'get', `/encounters/${encounterId}/turn`), mcp('player', 'get_turn', { encounterId })]);
    for (const turn of turns) expect(turn).toMatchObject({ isYourTurn: true, current: { name: UNKNOWN_COMBATANT_LABEL } });
  });

  it('log lines of a removed hidden creature stay masked', async () => {
    await must(rest('dm', 'delete', `/encounters/${encounterId}/combatants/${minionId}`));
    await must(rest('dm', 'delete', `/encounters/${encounterId}/combatants/${hiddenId}`));
    for (const role of ['player', 'viewer'] as const) await expectMasked(readLog(role));
  });

  it('revealing the NPC shows the name in the same stored lines', async () => {
    await must(rest('dm', 'patch', `/npcs/${npcId}`, { hidden: false }));
    const db = ctx.app.get<DrizzleDb>(DB);
    const stored = await db.select().from(encounterEvents).where(eq(encounterEvents.encounterId, encounterId));
    expect(JSON.stringify(stored)).toContain(REAL_NAME);
    expect(JSON.stringify((await rest('player', 'get', `/encounters/${encounterId}/events`)).body)).toContain(REAL_NAME);
  });
});
