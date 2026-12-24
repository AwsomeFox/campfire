import crypto from 'node:crypto';
import request from 'supertest';
import type { ActionResolveResult, RollResult } from '@campfire/schema';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { DB, type DrizzleDb } from '../src/db/db.module';
import { ruleEntries, rulePacks } from '../src/db/schema';
import { mapCreature } from '../src/modules/rules/open5e-importer';
import { closeTestApp, createTestAppNoDevAuth, type TestAppContext } from './test-app';

/** An Open5e v2 row with an attack that deals 1d3. */
const kobold = mapCreature({
  key: 'test_kobold',
  name: 'Kobold',
  type: { name: 'Humanoid' },
  size: { name: 'Small' },
  armor_class: 12,
  hit_points: 5,
  ability_scores: { strength: 7, dexterity: 15, constitution: 9, intelligence: 8, wisdom: 7, charisma: 8 },
  actions: [
    {
      name: 'Shiv',
      desc: 'Melee Weapon Attack: +4 to hit, reach 5 ft., one target. Hit: 1d3 + 2 piercing damage.',
      action_type: 'ACTION',
      attacks: [{ name: 'Shiv', attack_type: 'WEAPON', to_hit_mod: 4, reach: 5, damage_die_count: 1, damage_die_type: 'D3', damage_bonus: 2, damage_type: { name: 'Piercing' } }],
    },
  ],
});

/** A small creature's weapon deals 1d3. The dice roller refused that die, so the attack failed. */
describe('three-sided die (e2e, REST + MCP)', () => {
  let ctx: TestAppContext;
  let dm: ReturnType<typeof request.agent>;
  let client: Client;
  let campaignId: number;
  let encounterId: number;
  let koboldId: number;
  let targetId: number;

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    await ctx.app.listen(0);
    const baseUrl = `http://127.0.0.1:${(ctx.app.getHttpServer().address() as { port: number }).port}`;
    dm = request.agent(baseUrl);
    await dm.post('/api/v1/auth/setup').send({ username: 'dm-d3', password: 'password123' });
    campaignId = (await dm.post('/api/v1/campaigns').send({ name: 'Small blades' })).body.id;
    await dm.post(`/api/v1/campaigns/${campaignId}/characters`).send({ name: 'Hero', ac: 10, hpCurrent: 40, hpMax: 40 });
    const encounter = (await dm.post(`/api/v1/campaigns/${campaignId}/encounters`).send({ name: 'Ambush' })).body;
    encounterId = encounter.id;
    targetId = encounter.combatants[0].id;

    const db = ctx.app.get<DrizzleDb>(DB);
    const ts = new Date().toISOString();
    const [pack] = await db.insert(rulePacks).values({ slug: 'open5e-srd', name: 'Open5e', installedAt: ts }).returning();
    const [entry] = await db
      .insert(ruleEntries)
      .values({ packId: pack.id, slug: 'kobold', type: 'monster', name: 'Kobold', dataJson: kobold.dataJson, createdAt: ts, updatedAt: ts })
      .returning();
    koboldId = (await dm.post(`/api/v1/encounters/${encounterId}/combatants`).send({ kind: 'monster', name: 'Kobold', ruleEntryId: entry.id })).body.id;

    const token = (await dm.post('/api/v1/tokens').send({ name: 't', scope: 'dm', writeScope: 'direct' })).body.token as string;
    client = new Client({ name: 'campfire-d3', version: '0.0.1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    await client.close();
    await closeTestApp(ctx);
  });

  const viaRest = async (path: string, body: object): Promise<unknown> => {
    const res = await dm.post(`/api/v1${path}`).send(body);
    if (res.status >= 300) throw new Error(JSON.stringify(res.body));
    return res.body;
  };
  const viaMcp = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
    const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
    if (res.isError) throw new Error(res.content[0].text);
    return JSON.parse(res.content[0].text);
  };
  const nextDice = (...faces: number[]): void => {
    const spy = jest.spyOn(crypto, 'randomInt') as unknown as jest.Mock;
    for (const face of faces) spy.mockImplementationOnce(() => face);
  };

  it.each([
    ['REST', () => viaRest(`/campaigns/${campaignId}/roll`, { expr: '2d3+1' })],
    ['MCP', () => viaMcp('roll_dice', { campaignId, expr: '2d3+1' })],
  ])('rolls 2d3+1 over %s', async (_name, roll) => {
    const { rolls, total } = (await roll()) as RollResult;
    expect(rolls).toHaveLength(2);
    for (const face of rolls) expect([1, 2, 3]).toContain(face);
    expect(total).toBe(rolls[0] + rolls[1] + 1);
  });

  it.each([
    ['REST', (body: object) => viaRest(`/encounters/${encounterId}/actions/resolve`, body)],
    ['MCP', (body: object) => viaMcp('resolve_action', { encounterId, ...body })],
  ])('resolves an imported 1d3 attack over %s', async (_name, resolve) => {
    nextDice(15, 3);
    const { resolution } = (await resolve({ actorCombatantId: koboldId, actionName: 'Shiv', targetIds: [targetId] })) as ActionResolveResult;
    expect(resolution.targets[0]).toMatchObject({ outcome: 'hit', totalDamage: 5 });
  });

  it('rolls the damage button on the fight page', async () => {
    const body = (await viaRest(`/encounters/${encounterId}/quick-roll`, { combatantId: koboldId, actionName: 'Shiv', kind: 'damage', expr: '1d3+2' })) as { roll: RollResult };
    expect([3, 4, 5]).toContain(body.roll.total);
  });
});
