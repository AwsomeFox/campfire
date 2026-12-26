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
const PASSWORD = 'names-password-1';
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

// What the player runs with the second creature.
const minionStatblock = {
  abilityScores: { STR: 12 },
  resources: { charges: { max: 9, used: 0, name: 'Charges' } },
  spellSlots: { 1: { max: 9, used: 0 } },
  actions: [{ ...flameAction, name: 'Claw' }],
};

describe('hidden creature names in combat replies (e2e, REST + MCP)', () => {
  let ctx: TestAppContext;
  let baseUrl: string;
  const tokens = {} as Record<Role, string>;
  const clients = {} as Record<Role, Client>;
  let playerUserId: number;
  let coDmId: number;
  /** A co-DM's token capped to what a player may see, as for an AI app. */
  let coDmPlayerToken: string;
  let campaignId: number;
  let npcId: number;
  let minionNpcId: number;
  let encounterId: number;
  let heroId: number;
  let hiddenId: number;
  let minionId: number;
  let secondEncounterId: number;
  let coDmCreatureId: number;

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

  /** Both surfaces must succeed (or fail) as stated and never say who the creature is. */
  async function expectMasked(replies: Array<Promise<Reply>>, ok = true): Promise<unknown[]> {
    const settled = await Promise.all(replies);
    for (const reply of settled) {
      const text = JSON.stringify(reply.body);
      expect(text).not.toContain(SECRET);
      expect(text).not.toMatch(new RegExp(`"npcId":(${npcId}|${minionNpcId})\\b`));
      expect(text).not.toMatch(/"npcDispositionSnapshot":"/);
      if (reply.ok !== ok) throw new Error(`expected ok=${ok}, got: ${text}`);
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
    await dmAgent.post('/api/v1/auth/setup').send({ username: 'names-dm', password: PASSWORD });
    campaignId = (await dmAgent.post('/api/v1/campaigns').send({ name: 'Hidden names' })).body.id;
    tokens.dm = (await dmAgent.post('/api/v1/tokens').send({ name: 'dm', scope: 'dm', writeScope: 'direct' })).body.token;
    const join = async (username: string, role: Role, scope: Role): Promise<{ userId: number; token: string }> => {
      const userId = (await dmAgent.post('/api/v1/users').send({ username, password: PASSWORD, serverRole: 'user' })).body.id as number;
      await dmAgent.post(`/api/v1/campaigns/${campaignId}/members`).send({ userId, role });
      const agent = request.agent(server);
      await agent.post('/api/v1/auth/login').send({ username, password: PASSWORD });
      return { userId, token: (await agent.post('/api/v1/tokens').send({ name: scope, scope, writeScope: 'direct', campaignId })).body.token };
    };
    ({ userId: playerUserId, token: tokens.player } = await join('names-player', 'player', 'player'));
    ({ token: tokens.viewer } = await join('names-viewer', 'viewer', 'viewer'));
    ({ userId: coDmId, token: coDmPlayerToken } = await join('names-codm', 'dm', 'player'));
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
    minionNpcId = await hiddenNpc(MINION_NAME);
    const encounter = await must<{ id: number; combatants: Array<{ id: number }> }>(
      rest('dm', 'post', `/campaigns/${campaignId}/encounters`, { name: 'Ambush', hidden: false }),
    );
    encounterId = encounter.id;
    heroId = encounter.combatants[0].id;
    const add = async (body: object): Promise<number> =>
      (await must<{ id: number }>(rest('dm', 'post', `/encounters/${encounterId}/combatants`, { kind: 'npc', hpMax: 90, ...body }))).id;
    hiddenId = await add({ npcId, statblock: { abilityScores: { STR: 12 } } });
    // A second hidden creature, handed to the player to run.
    minionId = await add({ npcId: minionNpcId, controllerUserId: playerUserId, statblock: minionStatblock });
    await must(rest('dm', 'patch', `/encounters/${encounterId}/combatants/${minionId}`, { statblockRevealed: true }));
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
    await must(rest('dm', 'patch', `/encounters/${encounterId}/combatants/${hiddenId}`, { hpDelta: -1 }));
    for (const role of ['player', 'viewer'] as const) await expectMasked(readLog(role));
  });

  // Sent again after the creature is gone, when only the stored reply is left to answer from.
  const keyedResourceWrites = (): Array<Promise<Reply>> => [
    rest('player', 'post', `/encounters/${encounterId}/combatants/${minionId}/resources`, { key: 'charges', idempotencyKey: 'hidden-name-resource-1' }),
    mcp('player', 'adjust_combatant_resource', { encounterId, combatantId: minionId, spellLevel: 1, idempotencyKey: 'hidden-name-resource-2' }),
  ];

  it('the controlling player gets the masked creature back from every write', async () => {
    const path = `/encounters/${encounterId}/combatants/${minionId}`;
    const ids = { encounterId, combatantId: minionId };
    const written = await expectMasked([
      rest('player', 'patch', path, { hpDelta: -1 }),
      mcp('player', 'update_combatant', { ...ids, hpDelta: -1 }),
      rest('player', 'patch', path, {}),
      rest('player', 'post', `${path}/turn-state`, { useSlot: 'reaction' }),
      mcp('player', 'set_turn_state', { ...ids, releaseSlot: 'reaction' }),
      rest('player', 'post', `${path}/resources`, { key: 'charges' }),
      mcp('player', 'adjust_combatant_resource', { ...ids, spellLevel: 1 }),
      ...keyedResourceWrites(),
    ]);
    const keyed = { hpDelta: -1, idempotencyKey: 'hidden-name-update-1' };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      written.push(...(await expectMasked([rest('player', 'patch', path, keyed), ...keyedResourceWrites()])));
    }
    for (const combatant of written) expect(combatant).toMatchObject({ id: minionId, name: UNKNOWN_COMBATANT_LABEL, npcId: null });
    // Refused for a creature, and the refusal must not name it either.
    await expectMasked(
      [
        rest('player', 'post', `${path}/death-save`, { idempotencyKey: 'hidden-name-death-1' }),
        mcp('player', 'roll_death_save', { ...ids, idempotencyKey: 'hidden-name-death-2' }),
        rest('player', 'post', `/encounters/${encounterId}/quick-roll`, { combatantId: minionId, actionName: 'Claw', kind: 'to-hit', expr: '+3', mode: 'flat' }),
        rest('player', 'post', `/encounters/${encounterId}/end-turn`, { expectedCurrentCombatantId: minionId }),
      ],
      false,
    );
  });

  it('the controlling player’s initiative roll is masked the first time and on a retry', async () => {
    const path = `/encounters/${encounterId}/combatants/${minionId}`;
    const rolls = [
      () => rest('player', 'post', `${path}/roll-initiative`, { idempotencyKey: 'hidden-name-roll-1' }),
      () => mcp('player', 'roll_combatant_initiative', { encounterId, combatantId: minionId, idempotencyKey: 'hidden-name-roll-2' }),
    ];
    for (const send of rolls) {
      await must(rest('dm', 'patch', path, { initiative: null }));
      const [first] = (await expectMasked([send()])) as Array<{ combatant: object; roll: object }>;
      expect(first).toMatchObject({ combatant: { name: UNKNOWN_COMBATANT_LABEL, npcId: null }, roll: { label: UNKNOWN_COMBATANT_LABEL } });
      expect(first.roll).not.toHaveProperty('npcId');
      expect(first.roll).not.toHaveProperty('combatantId');
      const [retry] = (await expectMasked([send()])) as Array<{ roll: object }>;
      expect(retry.roll).toEqual(first.roll);
    }
    // The DM still gets the link.
    await must(rest('dm', 'patch', path, { initiative: null }));
    const forDm = await must(rest('dm', 'post', `${path}/roll-initiative`, { idempotencyKey: 'hidden-name-roll-3' }));
    expect(forDm).toMatchObject({ combatant: { name: MINION_NAME, npcId: minionNpcId }, roll: { npcId: minionNpcId } });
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

  it('the controlling player’s own action and end of turn mask the creature', async () => {
    const base = `/encounters/${encounterId}`;
    await expectMasked([
      rest('player', 'get', `${base}/combatants/${minionId}/actions`),
      mcp('player', 'list_usable_actions', { encounterId, combatantId: minionId }),
    ]);
    const req = { actorCombatantId: minionId, actionName: 'Claw', targetIds: [heroId] };
    const [viaRest, viaMcp] = (await expectMasked([
      rest('player', 'post', `${base}/actions/resolve`, req),
      mcp('player', 'resolve_action', { encounterId, ...req }),
    ])) as Array<{ chainId: string }>;
    for (const preview of [viaRest, viaMcp]) expect(preview).toMatchObject({ resolution: { actorName: UNKNOWN_COMBATANT_LABEL } });
    const [applied] = (await expectMasked([rest('player', 'post', `${base}/actions/apply`, { chainId: viaRest.chainId })])) as Array<{ undoToken: object }>;
    await expectMasked([rest('player', 'post', `${base}/actions/undo`, applied.undoToken)]);
    // Both looks were at one roll, which is used now, so the other surface asks again.
    expect(viaMcp.chainId).toBe(viaRest.chainId);
    const [next] = (await expectMasked([mcp('player', 'resolve_action', { encounterId, ...req })])) as Array<{ chainId: string }>;
    const [again] = (await expectMasked([mcp('player', 'apply_action', { encounterId, chainId: next.chainId })])) as Array<{ undoToken: Record<string, unknown> }>;
    await expectMasked([mcp('player', 'undo_action', again.undoToken)]);
    const end = { expectedCurrentCombatantId: minionId, idempotencyKey: 'hidden-name-end-1' };
    await expectMasked([rest('player', 'post', `${base}/end-turn`, end)]);
    await expectMasked([rest('player', 'post', `${base}/end-turn`, end)]);
    await expectMasked([mcp('player', 'end_turn', { encounterId })]);
    await expectMasked(readLog('player'));
  });

  it('log lines of a removed hidden creature stay masked', async () => {
    await must(rest('dm', 'delete', `/encounters/${encounterId}/combatants/${minionId}`));
    await must(rest('dm', 'delete', `/encounters/${encounterId}/combatants/${hiddenId}`));
    for (const role of ['player', 'viewer'] as const) await expectMasked(readLog(role));
    await expectMasked(keyedResourceWrites());
  });

  it('reading the log from any cursor masks exactly what the full log masks', async () => {
    const [full] = (await expectMasked(readLog('player').slice(0, 1))) as Array<Array<{ id: number }>>;
    // The removed creature's later lines name it only as "Cloaked figure".
    expect(JSON.stringify(full)).not.toContain('Cloaked figure');
    for (const { id } of full) {
      const tail = await rest('player', 'get', `/encounters/${encounterId}/events?afterId=${id}`);
      expect(tail.body).toEqual(full.filter((e) => e.id > id));
    }
  });

  it('no turn notification names a hidden creature, not even one to a DM', async () => {
    await must(rest('dm', 'post', `/encounters/${encounterId}/end`, {}));
    const { id } = await must<{ id: number }>(rest('dm', 'post', `/campaigns/${campaignId}/encounters`, { name: 'Second', hidden: false }));
    secondEncounterId = id;
    const add = async (initiative: number, body: object): Promise<number> => {
      const c = await must<{ id: number }>(rest('dm', 'post', `/encounters/${id}/combatants`, { kind: 'npc', hpMax: 9, ...body }));
      await must(rest('dm', 'patch', `/encounters/${id}/combatants/${c.id}`, { initiative }));
      return c.id;
    };
    await add(40, { npcId: minionNpcId, controllerUserId: playerUserId });
    coDmCreatureId = await add(30, { npcId, controllerUserId: coDmId });
    const { combatants } = await must<{ combatants: Array<{ id: number; kind: string }> }>(rest('dm', 'get', `/encounters/${id}`));
    for (const c of combatants.filter((x) => x.kind === 'character')) await must(rest('dm', 'patch', `/encounters/${id}/combatants/${c.id}`, { initiative: 1 }));
    await must(rest('dm', 'post', `/encounters/${id}/start`, {}));
    await must(rest('dm', 'post', `/encounters/${id}/next-turn`, {}));

    for (const token of [tokens.player, coDmPlayerToken]) {
      let bodies: string[] = [];
      for (let i = 0; i < 50 && bodies.length === 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        const { body } = await request(ctx.app.getHttpServer()).get('/api/v1/notifications').set('Authorization', `Bearer ${token}`);
        const items = (body.items ?? body) as Array<{ type: string; body: string }>;
        bodies = items.filter((n) => n.type === 'encounter_turn' && n.body.includes("'Second'")).map((n) => n.body);
      }
      expect(bodies).toEqual([`It's ${UNKNOWN_COMBATANT_LABEL}'s turn in 'Second'.`]);
    }
  });

  it('revealing the NPC shows the name in the same stored lines', async () => {
    await must(rest('dm', 'patch', `/npcs/${npcId}`, { hidden: false }));
    const db = ctx.app.get<DrizzleDb>(DB);
    const stored = await db.select().from(encounterEvents).where(eq(encounterEvents.encounterId, encounterId));
    expect(JSON.stringify(stored)).toContain(REAL_NAME);
    expect(JSON.stringify((await rest('player', 'get', `/encounters/${encounterId}/events`)).body)).toContain(REAL_NAME);
  });

  it('a stored reply from while the NPC was revealed is masked once the DM hides it again', async () => {
    const path = `/encounters/${secondEncounterId}/combatants/${coDmCreatureId}`;
    await must(rest('dm', 'patch', path, { controllerUserId: playerUserId }));
    const end = { expectedCurrentCombatantId: coDmCreatureId, idempotencyKey: 'hidden-name-end-2' };
    const endTurn = (): Array<Promise<Reply>> => [
      rest('player', 'post', `/encounters/${secondEncounterId}/end-turn`, end),
      mcp('player', 'end_turn', { encounterId: secondEncounterId, ...end }),
    ];
    expect(JSON.stringify(await must(endTurn()[0]))).toContain(REAL_NAME);
    await must(rest('dm', 'patch', path, { initiative: null }));
    const roll = (): Promise<Reply> => rest('player', 'post', `${path}/roll-initiative`, { idempotencyKey: 'hidden-name-roll-4' });
    expect(await must(roll())).toMatchObject({ combatant: { name: REAL_NAME, npcId } });
    await must(rest('dm', 'patch', `/npcs/${npcId}`, { hidden: true }));
    await expectMasked([roll(), ...endTurn()]);
    await must(rest('dm', 'delete', path));
    await expectMasked([roll()]);
  });

  it('the recap draft after the fight masks the creature, because players read the recap', async () => {
    await must(rest('dm', 'post', `/encounters/${secondEncounterId}/end`, {}));
    // The first fight kept only log lines about its hidden creatures; the second still has one.
    for (const id of [encounterId, secondEncounterId]) {
      const replies = [rest('dm', 'get', `/encounters/${id}/aftermath`), mcp('dm', 'get_encounter_aftermath', { encounterId: id })];
      for (const reply of replies) {
        const aftermath = await must<{ recapDraft: string; combatLogHighlights: string[]; outcome: object }>(reply);
        expect(aftermath.recapDraft).toContain(UNKNOWN_COMBATANT_LABEL);
        expect(JSON.stringify([aftermath.recapDraft, aftermath.combatLogHighlights])).not.toContain(SECRET);
        // The DM's own outcome list still says who it was.
        if (id === secondEncounterId) expect(JSON.stringify(aftermath.outcome)).toContain(MINION_NAME);
      }
    }
  });
});
