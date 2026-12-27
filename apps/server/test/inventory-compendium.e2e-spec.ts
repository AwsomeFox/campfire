import request from 'supertest';
import { DB, DB_HOLDER, type DbHolder, type DrizzleDb } from '../src/db/db.module';
import { auditLog, inventoryItems, ruleEntries, rulePacks } from '../src/db/schema';
import { and, eq } from 'drizzle-orm';
import { McpToolsService } from '../src/modules/mcp/mcp-tools';
import { createTestApp, closeTestApp, type TestAppContext } from './test-app';

const dm = { 'x-dev-role': 'dm', 'x-dev-user': 'dm-1' };
const player = { 'x-dev-role': 'player', 'x-dev-user': 'p-1' };
const viewer = { 'x-dev-role': 'viewer', 'x-dev-user': 'v-1' };

describe('compendium inventory (#738 e2e)', () => {
  let ctx: TestAppContext; let campaignId: number; let entryId: number; let ownCharacterId: number; let foreignCharacterId: number;
  beforeAll(async () => {
    ctx = await createTestApp(); const server = ctx.app.getHttpServer();
    campaignId = (await request(server).post('/api/v1/campaigns').set(dm).send({ name: 'Compendium inventory' })).body.id;
    ownCharacterId = (await request(server).post(`/api/v1/campaigns/${campaignId}/characters`).set(player).send({ name: 'Owned' })).body.id;
    foreignCharacterId = (await request(server).post(`/api/v1/campaigns/${campaignId}/characters`).set(dm).send({ name: 'Foreign' })).body.id;
    const db = ctx.app.get<DrizzleDb>(DB); const ts = new Date().toISOString();
    const [pack] = await db.insert(rulePacks).values({ slug: 'test-items', name: 'Test Items', version: '1', installedAt: ts }).returning();
    const [entry] = await db.insert(ruleEntries).values({ packId: pack.id, slug: 'wand', name: 'Test Wand', type: 'item', summary: 'Spark', body: 'A safe snapshot.', source: 'Test SRD', license: 'CC-BY', attribution: 'Test', sourceUrl: 'https://example.test/wand', createdAt: ts, updatedAt: ts }).returning(); entryId = entry.id;
  });
  afterAll(async () => { if (ctx) await closeTestApp(ctx); });
  it('executes acquisition permission, duplicate, idempotency, and link transitions', async () => {
    const server = ctx.app.getHttpServer(); const url = `/api/v1/campaigns/${campaignId}/inventory/from-compendium`;
    expect((await request(server).post(url).set(viewer).send({ ruleEntryId: entryId })).status).toBe(403);
    // Manual inventory DTO is strict: malformed provenance never enters live storage.
    const forged = await request(server).post(`/api/v1/campaigns/${campaignId}/inventory`).set(player).send({ name: 'unsafe', compendiumRef: { packSlug: 'x', packVersion: '', entrySlug: 'x', entryType: 'not-a-type', contentHash: '0'.repeat(64) }, compendiumSnapshot: { slug: 'x', name: 'x', type: 'item', sourceUrl: 'javascript:alert(1)' }, compendiumState: 'bad-state' });
    expect(forged.status).toBe(400);
    const imported = await request(server).post('/api/v1/campaigns/import').set(player).send({
      campaign: { name: 'Unsafe provenance import' },
      inventory: [{
        ownerType: 'party', name: 'Imported unsafe item', qty: 1, notes: '', iconSlug: '',
        compendiumRef: { packSlug: 'x', packVersion: '', entrySlug: 'x', entryType: 'not-a-type', contentHash: '0'.repeat(64) },
        compendiumSnapshot: { slug: 'x', name: 'x', type: 'item', sourceUrl: 'javascript:alert(1)' },
        compendiumState: 'bad-state',
      }],
    });
    expect(imported.status).toBe(201);
    const importedItems = await request(server).get(`/api/v1/campaigns/${imported.body.id}/inventory`).set(player);
    // Invalid ref is dropped; valid snapshot fields are kept with the unsafe URL blanked.
    expect(importedItems.body[0]).toMatchObject({
      compendiumRef: null,
      compendiumState: null,
      compendiumSnapshot: { slug: 'x', name: 'x', type: 'item', sourceUrl: '' },
    });
    expect((await request(server).post(url).set(player).send({ ruleEntryId: entryId, ownerType: 'character', characterId: ownCharacterId })).status).toBe(201);
    expect((await request(server).post(url).set(player).send({ ruleEntryId: entryId, ownerType: 'character', characterId: foreignCharacterId })).status).toBe(403);
    // DM still cannot attach loot to a character that is not in this campaign.
    const otherCampaignId = (await request(server).post('/api/v1/campaigns').set(dm).send({ name: 'Other campaign' })).body.id;
    const otherCharacterId = (await request(server).post(`/api/v1/campaigns/${otherCampaignId}/characters`).set(dm).send({ name: 'Elsewhere' })).body.id;
    expect((await request(server).post(url).set(dm).send({ ruleEntryId: entryId, ownerType: 'character', characterId: otherCharacterId })).status).toBe(400);
    expect((await request(server).post(url).set(dm).send({ ruleEntryId: entryId, ownerType: 'character', characterId: 999999 })).status).toBe(400);
    expect((await request(server).post(`/api/v1/campaigns/${campaignId}/inventory`).set(player).send({ name: 'forged', ruleEntryId: entryId })).status).toBe(400);
    const first = await request(server).post(url).set(player).send({ ruleEntryId: entryId, qty: 2, notes: 'local', idempotencyKey: 'acq-738' });
    expect(first.status).toBe(201); expect(first.body.compendiumSnapshot.license).toBe('CC-BY');
    const replay = await request(server).post(url).set(player).send({ ruleEntryId: entryId, qty: 2, notes: 'local', idempotencyKey: 'acq-738' });
    expect(replay.status).toBe(201); expect(replay.body.id).toBe(first.body.id);
    expect((await request(server).post(url).set(player).send({ ruleEntryId: entryId, qty: 3, idempotencyKey: 'acq-738' })).status).toBe(409);
    expect((await request(server).post(url).set(player).send({ ruleEntryId: entryId })).status).toBe(409);
    const increment = await request(server).post(url).set(player).send({ ruleEntryId: entryId, qty: 1, duplicateMode: 'increment' }); expect(increment.body.qty).toBe(3);
    const separate = await request(server).post(url).set(player).send({ ruleEntryId: entryId, duplicateMode: 'separate' }); expect(separate.status).toBe(201);
    const item = first.body.id;
    const db = ctx.app.get<DrizzleDb>(DB); await db.update(ruleEntries).set({ body: 'Updated source', updatedAt: new Date().toISOString() }).where(eq(ruleEntries.id, entryId));
    const listed = await request(server).get(`/api/v1/campaigns/${campaignId}/inventory`).set(player); expect(listed.body.find((row: any) => row.id === item).compendiumState).toBe('linked_updated');
    const refreshed = await request(server).post(`/api/v1/inventory/${item}/compendium/refresh`).set(player); expect(refreshed.body.qty).toBe(3); expect(refreshed.body.notes).toBe('local'); expect(refreshed.body.compendiumSnapshot.body).toBe('Updated source');
    expect((await request(server).post(`/api/v1/inventory/${item}/compendium/overridden`).set(player)).status).toBe(200);
    const detached = await request(server).post(`/api/v1/inventory/${item}/compendium/detached`).set(player); expect(detached.body.notes).toBe('local'); expect(detached.body.qty).toBe(3); expect(detached.body.compendiumState).toBe('detached');
  });

  /** A campaign of its own with one installed item, so each test below starts from an empty bag. */
  async function newBag(entry: Partial<typeof ruleEntries.$inferInsert> = {}) {
    const server = ctx.app.getHttpServer();
    const id: number = (await request(server).post('/api/v1/campaigns').set(dm).send({ name: 'Bag' })).body.id;
    const db = ctx.app.get<DrizzleDb>(DB);
    const ts = new Date().toISOString();
    const [pack] = await db.insert(rulePacks).values({ slug: `bag-${id}`, name: 'Bag Items', version: '1', installedAt: ts }).returning();
    const [row] = await db
      .insert(ruleEntries)
      .values({ packId: pack.id, slug: 'lamp', name: 'Lamp', type: 'item', body: 'Bright.', license: 'CC-BY', createdAt: ts, updatedAt: ts, ...entry })
      .returning();
    const acquire = (body: Record<string, unknown> = {}) =>
      request(server).post(`/api/v1/campaigns/${id}/inventory/from-compendium`).set(player).send({ ruleEntryId: row.id, ...body });
    const list = async () => (await request(server).get(`/api/v1/campaigns/${id}/inventory`).set(player)).body;
    const changeSource = (body: string) => db.update(ruleEntries).set({ body }).where(eq(ruleEntries.id, row.id)).run();
    return { server, db, id, entryId: row.id, acquire, list, changeSource };
  }

  it('refuses unknown fields, and a source written by hand into an existing item', async () => {
    const { server, acquire, list } = await newBag();
    expect((await acquire({ unexpected: true })).status).toBe(400);
    const item = (await acquire()).body;
    for (const forged of [{ ruleEntryId: 1 }, { compendiumRef: item.compendiumRef }, { compendiumState: 'linked' }]) {
      expect((await request(server).patch(`/api/v1/inventory/${item.id}`).set(player).send(forged)).status).toBe(400);
    }
    expect(await list()).toHaveLength(1);
  });

  it('knows an item it already has after the source text changed, and names the reason for each refusal', async () => {
    const { acquire, list, changeSource } = await newBag();
    const first = await acquire({ qty: 2, idempotencyKey: 'lamp-1' });
    expect(first.status).toBe(201);

    // The same request again answers with the same item and adds nothing.
    expect((await acquire({ qty: 2, idempotencyKey: 'lamp-1' })).body.id).toBe(first.body.id);
    expect(await list()).toEqual([expect.objectContaining({ id: first.body.id, qty: 2 })]);

    const reused = await acquire({ qty: 3, idempotencyKey: 'lamp-1' });
    expect(reused.status).toBe(409);
    expect(reused.body.code).toBe('IDEMPOTENCY_KEY_REUSE');

    changeSource('Even brighter.');
    const again = await acquire();
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ code: 'INVENTORY_COMPENDIUM_DUPLICATE', existing: { id: first.body.id } });
    expect(await list()).toHaveLength(1);
  });

  it('does not store a link that is not a web address', async () => {
    const { server, db, acquire } = await newBag({ sourceUrl: 'javascript:alert(1)' });
    const item = await acquire();
    expect(item.status).toBe(201);
    expect(item.body.compendiumSnapshot).toMatchObject({ name: 'Lamp', sourceUrl: '' });

    // Reading an item cleans the link again, so look at the stored row itself.
    const stored = () => db.select().from(inventoryItems).where(eq(inventoryItems.id, item.body.id)).get()!.compendiumSnapshot;
    expect(JSON.parse(stored()!)).toMatchObject({ name: 'Lamp', sourceUrl: '' });
    expect((await request(server).post(`/api/v1/inventory/${item.body.id}/compendium/refresh`).set(player)).status).toBe(200);
    expect(JSON.parse(stored()!)).toMatchObject({ name: 'Lamp', sourceUrl: '' });
  });

  it('keeps source and license when the campaign moves to another server, without a live link', async () => {
    const { server, id, acquire } = await newBag({ sourceUrl: 'https://example.test/lamp' });
    const original = (await acquire({ notes: 'mine' })).body;

    for (const query of ['', '?profile=handoff']) {
      const exported = await request(server).get(`/api/v1/campaigns/${id}/export${query}`).set(dm);
      expect(exported.status).toBe(200);
      const moved = await request(server).post('/api/v1/campaigns/import').set(dm).send(exported.body);
      expect(moved.status).toBe(201);
      const items = await request(server).get(`/api/v1/campaigns/${moved.body.id}/inventory`).set(dm);
      expect(items.body).toEqual([
        expect.objectContaining({
          name: 'Lamp',
          notes: 'mine',
          ruleEntryId: null,
          compendiumRef: original.compendiumRef,
          compendiumSnapshot: original.compendiumSnapshot,
          compendiumState: 'detached',
        }),
      ]);
    }
  });

  it('refresh stores the newest source, even when it changes while the request runs', async () => {
    const { server, acquire, list, changeSource } = await newBag();
    const item = (await acquire()).body;

    // The source changes after the request was let in and just before it writes.
    const live = ctx.app.get<DbHolder>(DB_HOLDER)['orm'];
    const transaction = live.transaction.bind(live);
    const spy = jest.spyOn(live, 'transaction').mockImplementationOnce((run, config) => {
      changeSource('Changed at the last moment.');
      return transaction(run, config);
    });
    try {
      const refreshed = await request(server).post(`/api/v1/inventory/${item.id}/compendium/refresh`).set(player);
      expect(refreshed.body).toMatchObject({ compendiumState: 'linked', compendiumSnapshot: { body: 'Changed at the last moment.' } });
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    // Still `linked`, not `linked_updated`: what is stored really is the newest text.
    expect(await list()).toEqual([
      expect.objectContaining({ compendiumState: 'linked', compendiumSnapshot: expect.objectContaining({ body: 'Changed at the last moment.' }) }),
    ]);
  });

  it('writes a refresh and a change of the link to the audit log', async () => {
    const { server, db, acquire } = await newBag();
    const item = (await acquire()).body;
    for (const step of ['refresh', 'overridden', 'detached']) {
      expect((await request(server).post(`/api/v1/inventory/${item.id}/compendium/${step}`).set(player)).status).toBe(200);
    }
    const rows = db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.entityType, 'inventory_item'), eq(auditLog.entityId, item.id)))
      .all();
    const steps = rows.filter((row) => row.action.includes('compendium_state') || row.action.includes('refresh'));
    expect(steps.map((row) => [row.action, row.detail, row.actor])).toEqual([
      ['item.refresh_compendium', '', 'dev:p-1'],
      ['item.compendium_state', 'overridden', 'dev:p-1'],
      ['item.compendium_state', 'detached', 'dev:p-1'],
    ]);
  });

  it('the MCP tool adds an item by the same rules as the web', async () => {
    const { id, entryId: lampId, acquire, list } = await newBag();
    const tools = ctx.app
      .get(McpToolsService)
      .buildToolset({ id: 'dev:p-1', name: 'p-1', serverRole: 'user', devRole: 'player' });
    const viaMcp = (args: Record<string, unknown>) =>
      tools.call('acquire_compendium_item', { campaignId: id, ruleEntryId: lampId, ...args });

    const added = await viaMcp({});
    expect(added.isError).toBe(false);
    expect(await list()).toEqual([expect.objectContaining({ name: 'Lamp', compendiumState: 'linked', ruleEntryId: lampId })]);

    const overWeb = await acquire();
    const overMcp = await viaMcp({});
    expect(overWeb.status).toBe(409);
    expect(overMcp.isError).toBe(true);
    expect(JSON.parse(overMcp.text).error.status).toBe(409);
    expect((await viaMcp({ duplicateMode: 'increment' })).isError).toBe(false);
    expect(await list()).toEqual([expect.objectContaining({ qty: 2 })]);
  });
});
