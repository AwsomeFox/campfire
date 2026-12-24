import request from 'supertest';
import { ConditionInstance, type Combatant } from '@campfire/schema';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { closeTestApp, createTestAppNoDevAuth, type TestAppContext } from './test-app';
import { McpToolsService } from '../src/modules/mcp/mcp-tools';

type Result = { status: number; body: Record<string, unknown> };
type Patch = (id: number, patch: object) => Promise<Result>;

/**
 * Issue #2286 — `updateConditionInstance` changes only the fields that were sent. Every case runs
 * over REST and over MCP, which is also the tool the AI DM uses.
 */
describe('changing part of a condition (issue #2286)', () => {
  let ctx: TestAppContext;
  let dm: ReturnType<typeof request.agent>;
  let player: ReturnType<typeof request.agent>;
  let dmClient: Client;
  let playerClient: Client;
  let encounterId: number;
  let heroId: number;

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    await ctx.app.listen(0);
    const baseUrl = `http://127.0.0.1:${(ctx.app.getHttpServer().address() as { port: number }).port}`;
    const connect = async (agent: ReturnType<typeof request.agent>, scope: string) => {
      const token = (await agent.post('/api/v1/tokens').send({ name: scope, scope, writeScope: 'direct' })).body.token as string;
      const client = new Client({ name: 'campfire-2286', version: '0.0.1' });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
      return client;
    };
    dm = request.agent(baseUrl);
    await dm.post('/api/v1/auth/setup').send({ username: 'dm2286', password: 'password123' });
    const playerId = (await dm.post('/api/v1/users').send({ username: 'player2286', password: 'password123', serverRole: 'user' })).body.id as number;
    player = request.agent(baseUrl);
    await player.post('/api/v1/auth/login').send({ username: 'player2286', password: 'password123' });

    const campaignId = (await dm.post('/api/v1/campaigns').send({ name: 'Conditions' })).body.id as number;
    await dm.post(`/api/v1/campaigns/${campaignId}/members`).send({ userId: playerId, role: 'player' });
    const character = await dm.post(`/api/v1/campaigns/${campaignId}/characters`).send({ name: 'Hero', hpMax: 20, hpCurrent: 20, ownerUserId: String(playerId) });
    encounterId = (await dm.post(`/api/v1/campaigns/${campaignId}/encounters`).send({ name: 'Fight', hidden: false })).body.id as number;
    const combatants = (await dm.get(`/api/v1/encounters/${encounterId}`)).body.combatants as Combatant[];
    heroId =
      combatants.find((c) => c.characterId === character.body.id)?.id ??
      (await dm.post(`/api/v1/encounters/${encounterId}/combatants`).send({ kind: 'character', characterId: character.body.id })).body.id;

    dmClient = await connect(dm, 'dm');
    playerClient = await connect(player, 'player');
  });
  afterAll(async () => {
    await dmClient.close();
    await playerClient.close();
    await closeTestApp(ctx);
  });

  const rest = (agent: () => ReturnType<typeof request.agent>): Patch => async (id, patch) => {
    const res = await agent().patch(`/api/v1/encounters/${encounterId}/combatants/${id}`).send(patch);
    return { status: res.status, body: res.body };
  };
  const mcp = (client: () => Client): Patch => async (id, patch) => {
    const res = await client().callTool({ name: 'update_combatant', arguments: { encounterId, combatantId: id, ...patch } });
    const body = JSON.parse((res.content as Array<{ text: string }>)[0].text);
    return res.isError ? { status: body.error.status, body: body.error } : { status: 200, body };
  };

  const combatant = async (id: number): Promise<Combatant> =>
    ((await dm.get(`/api/v1/encounters/${encounterId}`)).body.combatants as Combatant[]).find((c) => c.id === id)!;
  const condition = async (id: number, conditionId = 'bleeding') =>
    (await combatant(id)).conditionInstances.find((c) => c.id === conditionId);

  const bleeding = ConditionInstance.parse({
    id: 'bleeding',
    name: 'Bleeding',
    source: 'Poisoned dagger',
    durationRounds: 5,
    roundsRemaining: 3,
    timing: 'end-of-turn',
    saveTiming: 'end-of-turn',
    saveDc: 14,
    saveAbility: 'CON',
    isConcentration: true,
    stacks: 2,
    notes: '1d4 a round',
    custom: true,
  });
  /** Put exactly these conditions on a combatant, as the DM. */
  const setConditions = async (id: number, ...conditionInstances: ConditionInstance[]) =>
    expect((await rest(() => dm)(id, { conditionInstances })).status).toBe(200);
  const addBleeding = async (over: Partial<ConditionInstance> = {}): Promise<number> => {
    const res = await dm.post(`/api/v1/encounters/${encounterId}/combatants`).send({ kind: 'monster', name: 'Goblin', hpMax: 20 });
    expect(res.status).toBe(201);
    await setConditions(res.body.id, { ...bleeding, sourceCombatantId: heroId, ...over });
    return res.body.id;
  };

  describe.each([
    ['REST', rest(() => dm), rest(() => player)],
    ['MCP', mcp(() => dmClient), mcp(() => playerClient)],
  ])('over %s', (_name, asDm, asPlayer) => {
    it('keeps the duration, save, note, source and name when only the stacks change', async () => {
      const id = await addBleeding();
      expect((await asDm(id, { updateConditionInstance: { id: 'bleeding', name: 'Bleeding', stacks: 3 } })).status).toBe(200);
      expect(await condition(id)).toEqual({ ...bleeding, sourceCombatantId: heroId, stacks: 3 });
      // The name may be left out as well.
      expect((await asDm(id, { updateConditionInstance: { id: 'bleeding', stacks: 4 } })).status).toBe(200);
      expect(await condition(id)).toEqual({ ...bleeding, sourceCombatantId: heroId, stacks: 4 });
      expect((await combatant(id)).conditions).toEqual(['Bleeding']);
    });

    it('clears what is sent as null, and nothing else', async () => {
      const id = await addBleeding();
      const cleared = { source: null, sourceCombatantId: null, durationRounds: null, roundsRemaining: null, saveDc: null, saveAbility: null };
      expect((await asDm(id, { updateConditionInstance: { id: 'bleeding', ...cleared, notes: null } })).status).toBe(200);
      expect(await condition(id)).toEqual({ ...bleeding, ...cleared, notes: '' });
      // Fields that always have a value refuse null instead of guessing one.
      expect((await asDm(id, { updateConditionInstance: { id: 'bleeding', name: null } })).status).toBe(400);
      expect((await asDm(id, { updateConditionInstance: { id: 'bleeding', stacks: null } })).status).toBe(400);
    });

    it('takes a whole condition as the web editor sends it, with values emptied', async () => {
      const id = await addBleeding();
      const emptied = ConditionInstance.parse({ id: 'bleeding', name: 'Bleeding out', custom: true });
      expect((await asDm(id, { updateConditionInstance: emptied })).status).toBe(200);
      expect(await condition(id)).toEqual(emptied);
      expect((await combatant(id)).conditions).toEqual(['Bleeding out']);
    });

    it('reports an id that is not there, and saves nothing from that request', async () => {
      const id = await addBleeding();
      const stale = await asDm(id, { hpDelta: -4, addConditions: ['Prone'], updateConditionInstance: { id: 'ended', name: 'Ended', stacks: 3 } });
      expect(stale.status).toBe(404);
      expect(stale.body.message).toMatch(/ended not found.*Nothing in this request was saved/);
      expect(await combatant(id)).toMatchObject({ hpCurrent: 20, conditions: ['Bleeding'] });
      // Without the stale part the same request goes through.
      expect((await asDm(id, { hpDelta: -4, updateConditionInstance: { id: 'bleeding', stacks: 3 } })).status).toBe(200);
      expect(await combatant(id)).toMatchObject({ hpCurrent: 16, conditionInstances: [{ stacks: 3, notes: '1d4 a round' }] });
    });

    it('can change a condition added in the same request, and one stored only by name', async () => {
      const id = await addBleeding();
      const burning = { id: 'burning', name: 'Burning', roundsRemaining: 2 };
      expect((await asDm(id, { addConditionInstance: burning, updateConditionInstance: { id: 'burning', stacks: 4 } })).status).toBe(200);
      expect(await condition(id, 'burning')).toMatchObject({ roundsRemaining: 2, stacks: 4 });
      expect((await asDm(id, { addConditions: ['Prone'] })).status).toBe(200);
      const prone = (await combatant(id)).conditionInstances.find((c) => c.name === 'Prone')!;
      expect((await asDm(id, { updateConditionInstance: { id: prone.id, notes: 'Tripped' } })).status).toBe(200);
      expect(await condition(id, prone.id)).toEqual({ ...prone, notes: 'Tripped' });
    });

    it('repeats the first answer when a request is retried after the condition ended', async () => {
      const id = await addBleeding();
      const patch = { hpDelta: -4, updateConditionInstance: { id: 'bleeding', stacks: 3 }, idempotencyKey: `retry-2286-${_name}` };
      expect((await asDm(id, patch)).status).toBe(200);
      await setConditions(id);
      const retry = await asDm(id, patch);
      expect(retry.status).toBe(200);
      expect(retry.body).toMatchObject({ hpCurrent: 16, conditionInstances: [{ id: 'bleeding', stacks: 3 }] });
      expect(await combatant(id)).toMatchObject({ hpCurrent: 16, conditionInstances: [] });
    });

    it('holds a player to the same limits as a whole condition', async () => {
      const exhaustion = ConditionInstance.parse({ id: 'tired', name: 'Exhaustion', stacks: 2 });
      await setConditions(heroId, { ...bleeding, name: 'hexed_by_patron', stacks: 9 }, exhaustion);
      const before = (await combatant(heroId)).conditionInstances;

      // A name outside the vocabulary, a level past the cap, and a rename that would pass the cap.
      const rename = await asPlayer(heroId, { updateConditionInstance: { id: 'bleeding', name: 'god_mode' } });
      expect(rename.status).toBe(400);
      expect(rename.body.message).toMatch(/god_mode/);
      expect((await asPlayer(heroId, { updateConditionInstance: { id: 'tired', stacks: 7 } })).status).toBe(400);
      expect((await asPlayer(heroId, { updateConditionInstance: { id: 'bleeding', name: 'Exhaustion' } })).status).toBe(400);
      expect((await asPlayer(heroId, { updateConditionInstance: { id: 'ended', stacks: 2 } })).status).toBe(404);
      const goblin = await addBleeding();
      expect((await asPlayer(goblin, { updateConditionInstance: { id: 'bleeding', stacks: 1 } })).status).toBe(403);
      expect((await combatant(heroId)).conditionInstances).toEqual(before);

      // Their own combatant: a condition the DM named keeps its name, and stays known as custom.
      expect((await asPlayer(heroId, { updateConditionInstance: { id: 'bleeding', notes: 'Ask the patron' } })).status).toBe(200);
      expect((await asPlayer(heroId, { updateConditionInstance: { id: 'tired', stacks: 3 } })).status).toBe(200);
      expect((await combatant(heroId)).conditionInstances).toEqual([{ ...before[0], notes: 'Ask the patron' }, { ...before[1], stacks: 3 }]);
    });
  });

  it('publishes a condition update in which only the id is required and nothing has a default', async () => {
    type Field = { type: string; nullable?: boolean; description?: string };
    type Schema = { required: string[]; properties: Record<string, Field> };
    const tool = (await dmClient.listTools()).tools.find((t) => t.name === 'update_combatant')!;
    const published = tool.inputSchema.properties!.updateConditionInstance as unknown as Schema;
    const offeredToAiDm = (
      ctx.app
        .get(McpToolsService)
        .buildToolset({ id: 'schema-2286', name: 'Schema', devRole: 'dm', serverRole: 'admin', tokenContext: undefined })
        .get('update_combatant')!.inputSchema.properties as Record<string, Schema>
    ).updateConditionInstance;

    for (const schema of [published, offeredToAiDm]) {
      expect(Object.keys(schema.properties).sort()).toEqual(Object.keys(ConditionInstance.shape).sort());
      expect(schema.required).toEqual(['id']);
      expect(JSON.stringify(schema)).not.toContain('"default"');
    }
    for (const field of ['ruleEntryId', 'source', 'sourceCombatantId', 'durationRounds', 'roundsRemaining', 'saveDc', 'saveAbility', 'notes']) {
      expect(published.properties[field]).toMatchObject({ nullable: true, description: expect.stringMatching(/null clears it; leave it out to keep it/) });
    }
    expect(tool.description).toMatch(/updateConditionInstance changes one condition.*fields left out keep their value/);
  });

  it('a condition whose stacks were raised still ends by itself', async () => {
    const id = await addBleeding({ roundsRemaining: 1 });
    expect((await rest(() => dm)(id, { updateConditionInstance: { id: 'bleeding', name: 'Bleeding', stacks: 3 } })).status).toBe(200);
    // The goblin goes first, so its turn is the first one to end.
    for (const { id: other } of (await dm.get(`/api/v1/encounters/${encounterId}`)).body.combatants as Combatant[]) {
      await rest(() => dm)(other, { initiative: other === id ? 30 : 1 });
    }
    const started = await dm.post(`/api/v1/encounters/${encounterId}/start`).send({});
    expect(started.body).toMatchObject({ status: 'running', currentCombatantId: id });
    expect((await dm.post(`/api/v1/encounters/${encounterId}/next-turn`).send({})).status).toBe(201);
    expect(await condition(id)).toBeUndefined();
  });
});
