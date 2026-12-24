import request from 'supertest';
import { eq } from 'drizzle-orm';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { closeTestApp, createTestAppNoDevAuth, type TestAppContext } from './test-app';
import open5e from './fixtures/open5e-srd-5.2-creatures.json';
import { DB, type DrizzleDb } from '../src/db/db.module';
import { auditLog, campaignLibraryMonsters, campaigns, ruleEntries, rulePacks } from '../src/db/schema';
import { mapCreature } from '../src/modules/rules/open5e-importer';

/** "Copy into my library" (issue #2229), over REST and MCP, on real imported Open5e data. */
describe('copying a compendium monster into the campaign library (e2e)', () => {
  let ctx: TestAppContext;
  let db: DrizzleDb;
  let client: Client;
  let dm: ReturnType<typeof request.agent>;
  let player: ReturnType<typeof request.agent>;
  let campaignId: number;
  let otherCampaignId: number;
  let packId: number;
  const ids: Record<string, number> = {};
  const ts = new Date().toISOString();

  const addEntry = async (values: Partial<typeof ruleEntries.$inferInsert> & { name: string; type: string }) => {
    const [row] = await db.insert(ruleEntries).values({ packId, slug: values.name.toLowerCase().replace(/\W+/g, '-'), createdAt: ts, updatedAt: ts, ...values }).returning();
    return row.id;
  };
  const copy = (agent: typeof dm, body: object, campaign = campaignId) => agent.post(`/api/v1/campaigns/${campaign}/library/monsters`).send(body);
  const library = async () => (await dm.get(`/api/v1/campaigns/${campaignId}/library/monsters`)).body as Array<{ name: string }>;

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    db = ctx.app.get<DrizzleDb>(DB);
    await ctx.app.listen(0);
    const baseUrl = `http://127.0.0.1:${(ctx.app.getHttpServer().address() as { port: number }).port}`;
    dm = request.agent(baseUrl);
    player = request.agent(baseUrl);
    await dm.post('/api/v1/auth/setup').send({ username: 'dm2229', password: 'password123' });
    campaignId = (await dm.post('/api/v1/campaigns').send({ name: 'Library copy' })).body.id;
    otherCampaignId = (await dm.post('/api/v1/campaigns').send({ name: 'Someone else' })).body.id;
    const user = await dm.post('/api/v1/users').send({ username: 'player2229', password: 'password123', serverRole: 'user' });
    await dm.post(`/api/v1/campaigns/${campaignId}/members`).send({ userId: user.body.id, role: 'player' });
    await player.post('/api/v1/auth/login').send({ username: 'player2229', password: 'password123' });

    const [pack] = await db.insert(rulePacks).values({ slug: 'open5e-srd', name: 'Open5e', license: 'CC-BY-4.0', sourceUrl: 'https://open5e.com', installedAt: ts }).returning();
    packId = pack.id;
    for (const row of open5e.results as Array<Record<string, unknown>>) {
      const entry = mapCreature(row);
      ids[entry.name] = await addEntry({ ...entry, attribution: `${entry.name} credit line` });
    }
    ids.Fireball = await addEntry({ name: 'Fireball', type: 'spell', dataJson: '{"level":3}' });
    ids.Secret = await addEntry({ name: 'Secret Beast', type: 'monster', dataJson: '{}', campaignId: otherCampaignId });

    const token = (await dm.post('/api/v1/tokens').send({ name: 't', scope: 'dm', writeScope: 'direct' })).body.token as string;
    client = new Client({ name: 'campfire-2229', version: '0.0.1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  });

  afterAll(async () => {
    await client?.close().catch(() => undefined);
    if (ctx) await closeTestApp(ctx);
  });

  it('copies by entry id over REST and MCP with the same result, credited and audited', async () => {
    const sourceRuleEntryId = ids['Adult Black Dragon'];
    const rest = await copy(dm, { name: 'Adult Black Dragon', sourceRuleEntryId });
    expect(rest.status).toBe(201);
    expect(rest.body).toMatchObject({
      sourceRuleEntryId,
      statblock: {
        ac: 19,
        hp: 195,
        abilityScores: { STR: 23 },
        provenance: {
          source: 'System Reference Document 5.2',
          license: 'CC-BY-4.0',
          attribution: 'Adult Black Dragon credit line',
          sourceUrl: 'https://open5e.com',
        },
      },
    });
    expect(rest.body.statblock.actions).toHaveLength(9);
    expect(rest.body.notCopied).toContainEqual({ field: 'speed', reason: 'unsupported' });

    const result = (await client.callTool({
      name: 'create_campaign_library_monster',
      arguments: { campaignId, name: 'Adult Black Dragon', sourceRuleEntryId },
    })) as { content: Array<{ text: string }> };
    const mcp = JSON.parse(result.content[0].text);
    expect(mcp.statblock).toEqual(rest.body.statblock);
    expect(mcp.notCopied).toEqual(rest.body.notCopied);

    const audits = await db.select().from(auditLog).where(eq(auditLog.action, 'campaign_library_monster.create'));
    expect(audits.map((a) => a.entityId)).toEqual(expect.arrayContaining([rest.body.id, mcp.id]));

    // The credit survives a clone, and an edit that leaves it out.
    const cloned = await dm.post(`/api/v1/campaigns/${campaignId}/library/monsters/${rest.body.id}/clone?name=Clone`);
    expect(cloned.body.statblock).toEqual(rest.body.statblock);
    const { provenance, ...edited } = rest.body.statblock;
    const patched = await dm.patch(`/api/v1/library/monsters/${rest.body.id}`).send({ statblock: { ...edited, ac: 21 } });
    expect(patched.body.statblock).toMatchObject({ ac: 21, provenance });
  });

  it('gives an encounter the copied hit points', async () => {
    const fly = await copy(dm, { name: 'Giant Fly', sourceRuleEntryId: ids['Giant Fly'] });
    const encounter = await dm.post(`/api/v1/campaigns/${campaignId}/encounters`).send({ name: 'Swamp' });
    const added = await dm.post(`/api/v1/encounters/${encounter.body.id}/combatants`).send({ kind: 'monster', name: 'Giant Fly', libraryMonsterId: fly.body.id });
    expect(added.status).toBe(201);
    expect(added.body).toMatchObject({ hpMax: 19, statblock: { ac: 11, hp: 19 } });
  });

  it('refuses entries that are not monsters, with or without a statblock', async () => {
    const before = await library();
    const bare = await copy(dm, { name: 'Fireball', sourceRuleEntryId: ids.Fireball });
    const withStatblock = await copy(dm, { name: 'Fireball', statblock: { level: 3 }, sourceRuleEntryId: ids.Fireball });
    expect([bare.status, withStatblock.status]).toEqual([400, 400]);
    expect(bare.body.message).toBe('Only monsters can be copied into the campaign library.');
    expect((await copy(dm, { name: 'Nothing' })).status).toBe(400);
    expect(await library()).toEqual(before);
  });

  it("does not reveal another campaign's homebrew", async () => {
    const hidden = await copy(dm, { name: 'X', sourceRuleEntryId: ids.Secret });
    const absent = await copy(dm, { name: 'X', sourceRuleEntryId: 999999 });
    expect([hidden.status, absent.status]).toEqual([400, 400]);
    expect(hidden.body.message.replace(String(ids.Secret), '#')).toBe(absent.body.message.replace('999999', '#'));
  });

  it('is for the DM of a writable campaign only', async () => {
    const body = { name: 'Giant Fly', sourceRuleEntryId: ids['Giant Fly'] };
    expect((await copy(player, body)).status).toBe(403);
    expect((await copy(player, body, otherCampaignId)).status).toBeGreaterThanOrEqual(403);
    await db.update(campaigns).set({ status: 'completed' }).where(eq(campaigns.id, campaignId));
    try {
      expect((await copy(dm, body)).status).toBe(403);
    } finally {
      await db.update(campaigns).set({ status: 'active' }).where(eq(campaigns.id, campaignId));
    }
  });

  it('can still clone a library row whose source is not a monster (made before this fix)', async () => {
    const [row] = await db
      .insert(campaignLibraryMonsters)
      .values({ campaignId, name: 'Fake Fireball', statblockJson: '{"ac":10}', sourceRuleEntryId: ids.Fireball, createdAt: ts, updatedAt: ts })
      .returning();
    expect((await dm.post(`/api/v1/campaigns/${campaignId}/library/monsters/${row.id}/clone?name=Again`)).status).toBe(201);
  });
});
