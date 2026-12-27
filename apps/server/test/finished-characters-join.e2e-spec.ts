import request from 'supertest';
import { and, desc, eq } from 'drizzle-orm';
import type { Character } from '@campfire/schema';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { closeTestApp, createTestAppNoDevAuth, type TestAppContext } from './test-app';
import { DB, type DrizzleDb } from '../src/db/db.module';
import { auditLog, campaigns, combatants, ruleEntries, rulePacks } from '../src/db/schema';

type Agent = ReturnType<typeof request.agent>;
type Send = (id: number | undefined, fields: object) => Promise<Character>;

const stats = { STR: 16, DEX: 14, CON: 14, INT: 10, WIS: 12, CHA: 8 };
const essentials = { className: 'Fighter', stats, ac: 16, hpMax: 12 };

/** Issue #2323 — a draft with everything a fight needs becomes active, over REST and over MCP. */
describe('finished characters join fights (issue #2323)', () => {
  let ctx: TestAppContext;
  let dm: Agent;
  let player: Agent;
  let playerId: number;
  let playerClient: Client;
  let campaignId: number;

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    await ctx.app.listen(0);
    const baseUrl = `http://127.0.0.1:${(ctx.app.getHttpServer().address() as { port: number }).port}`;
    dm = request.agent(baseUrl);
    await dm.post('/api/v1/auth/setup').send({ username: 'dm2323', password: 'password123' });
    playerId = (await dm.post('/api/v1/users').send({ username: 'player2323', password: 'password123', serverRole: 'user' })).body.id;
    player = request.agent(baseUrl);
    await player.post('/api/v1/auth/login').send({ username: 'player2323', password: 'password123' });
    campaignId = (await dm.post('/api/v1/campaigns').send({ name: 'Drafts' })).body.id;
    await dm.post(`/api/v1/campaigns/${campaignId}/members`).send({ userId: playerId, role: 'player' });
    const token = (await player.post('/api/v1/tokens').send({ name: 'ai', scope: 'player', writeScope: 'direct' })).body.token as string;
    playerClient = new Client({ name: 'campfire-2323', version: '0.0.1' });
    await playerClient.connect(
      new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }),
    );
  });
  afterAll(async () => {
    await playerClient.close();
    await closeTestApp(ctx);
  });

  const rest: Send = async (id, fields) => {
    const res = id
      ? await player.patch(`/api/v1/characters/${id}`).send(fields)
      : await player.post(`/api/v1/campaigns/${campaignId}/characters`).send(fields);
    expect([200, 201]).toContain(res.status);
    return res.body;
  };
  const mcp: Send = async (id, fields) => {
    const res = await playerClient.callTool({ name: 'upsert_character', arguments: { campaignId, ...(id ? { characterId: id } : {}), ...fields } });
    expect(res.isError).toBeFalsy();
    return JSON.parse((res.content as Array<{ text: string }>)[0].text);
  };
  const lastAudit = (characterId: number) =>
    ctx.app
      .get<DrizzleDb>(DB)
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.entityType, 'character'), eq(auditLog.entityId, characterId)))
      .orderBy(desc(auditLog.id))
      .get()!;

  describe.each([
    ['REST', rest, () => String(playerId)],
    ['MCP', mcp, () => 'token:ai'],
  ])('over %s', (_name, send, actor) => {
    it('makes a draft active with the write that fills in the last missing part', async () => {
      const { id, status } = await send(undefined, { name: 'Aria' });
      expect(status).toBe('draft');
      const { hpMax, ...rest } = essentials;
      expect(await send(id, rest)).toMatchObject({ status: 'draft' });
      expect(lastAudit(id).detail).not.toContain('now active');
      // It starts at full hit points, not at the blank sheet's 0.
      expect(await send(id, { hpMax })).toMatchObject({ status: 'active', hpMax: 12, hpCurrent: 12 });
      expect(lastAudit(id)).toMatchObject({ actor: actor(), action: 'character.update', detail: 'draft finished, now active' });

      const fight = await dm.post(`/api/v1/campaigns/${campaignId}/encounters`).send({ name: 'Fight' });
      expect(fight.body.combatants.map((c: { characterId: number }) => c.characterId)).toContain(id);
    });

    it('keeps a character someone set to draft, even when the sheet is emptied and filled again', async () => {
      const { id } = await send(undefined, { name: 'Bryn' });
      expect(await send(id, essentials)).toMatchObject({ status: 'active' });
      expect(await send(id, { status: 'draft' })).toMatchObject({ status: 'draft' });
      expect(await send(id, { background: 'Sailor' })).toMatchObject({ status: 'draft' });
      expect(await send(id, { ac: null })).toMatchObject({ status: 'draft' });
      expect(await send(id, { ac: 16 })).toMatchObject({ status: 'draft' });
      expect(await send(id, { status: 'active' })).toMatchObject({ status: 'active' });
    });

    it('starts a draft at full when nobody set its current hit points, and keeps a number someone set', async () => {
      const { hpMax, ...rest } = essentials;
      const { id } = await send(undefined, { name: 'Finn', status: 'draft', hpMax });
      expect(await send(id, { hpMax: hpMax + 2 })).toMatchObject({ status: 'draft', hpCurrent: 14, hpMax: 14 });
      expect(await send(id, rest)).toMatchObject({ status: 'active', hpCurrent: 14, hpMax: 14 });

      const hurt = await send(undefined, { name: 'Gwen', status: 'draft', hpMax, hpCurrent: 5 });
      expect(await send(hurt.id, { ...rest, hpMax: hpMax + 2 })).toMatchObject({ status: 'active', hpCurrent: 5, hpMax: 14 });
      const down = await send(undefined, { name: 'Hale', status: 'draft', hpMax });
      await send(down.id, { hpCurrent: 0 });
      expect(await send(down.id, rest)).toMatchObject({ status: 'active', hpCurrent: 0 });
    });

    it('leaves a full draft alone when it is edited', async () => {
      const { id, status } = await send(undefined, { name: 'Cato', status: 'draft', ...essentials });
      expect(status).toBe('draft');
      expect(await send(id, { background: 'Sage' })).toMatchObject({ status: 'draft' });
    });
  });

  it('counts a level-up that sets the missing hit points', async () => {
    const { hpMax, ...rest } = essentials;
    const { id } = await mcp(undefined, { name: 'Dara' });
    await mcp(id, rest);
    const res = await player.post(`/api/v1/characters/${id}/level-up`).send({ hpMax });
    expect(res.body).toMatchObject({ status: 'active', hpCurrent: 12 });
    expect(JSON.parse(lastAudit(id).detail)).toMatchObject({ status: 'active' });
  });

  it('takes the initiative modifier from the finished sheet until initiative is rolled', async () => {
    const newDraft = async (name: string) => (await rest(undefined, { name })).id;
    const [open, typed, rolled] = [await newDraft('Ida'), await newDraft('Jon'), await newDraft('Kai')];
    const { id: fightId } = (await dm.post(`/api/v1/campaigns/${campaignId}/encounters`).send({ name: 'Fight' })).body;
    const add = async (characterId: number) =>
      (await dm.post(`/api/v1/encounters/${fightId}/combatants`).send({ kind: 'character', characterId })).body.id as number;
    const patch = (id: number, fields: object) => dm.patch(`/api/v1/encounters/${fightId}/combatants/${id}`).send(fields).expect(200);
    await add(open);
    await patch(await add(typed), { initMod: 5 });
    await patch(await add(rolled), { initiative: 11 });

    for (const id of [open, typed, rolled]) await rest(id, essentials);
    const { combatants } = (await dm.get(`/api/v1/encounters/${fightId}`)).body;
    const initMod = (characterId: number) => combatants.find((c: { characterId: number }) => c.characterId === characterId).initMod;
    expect([open, typed, rolled].map(initMod)).toEqual([2, 5, 0]);
  });

  // Before issue #2538 a fight stored the initiative of a Pathfinder 2e character as if Perception were trained.
  it.each(['pf2e', 'sf2e'])('%s: a fight prepared before the update still takes the initiative from the sheet', async (ruleSystem) => {
    const campaign = (await dm.post('/api/v1/campaigns').send({ name: 'Upgrade' })).body.id;
    const db = ctx.app.get<DrizzleDb>(DB);
    db.update(campaigns).set({ ruleSystem }).where(eq(campaigns.id, campaign)).run();
    // Level 5 and WIS +1: +8 trained, +10 expert.
    const sheet = { ...essentials, level: 5, skills: { Perception: 'expertise' } };
    const [old, typed] = await Promise.all(['Ida', 'Jon'].map(async (name) =>
      (await dm.post(`/api/v1/campaigns/${campaign}/characters`).send({ name, ...sheet })).body.id as number));
    const fight = (await dm.post(`/api/v1/campaigns/${campaign}/encounters`).send({ name: 'Fight' })).body;
    const row = (characterId: number) => fight.combatants.find((c: { characterId: number }) => c.characterId === characterId);
    expect(row(old).initMod).toBe(10);
    const before = JSON.stringify({ die: 20, roll: null, modifier: 8, total: null, terms: [{ label: 'initiative', value: 8 }], formula: 'd20 initiative +8' });
    db.update(combatants).set({ initMod: 8, initiativeBreakdown: before }).where(eq(combatants.id, row(old).id)).run();
    // The DM typed the same number into a fight of today.
    await dm.patch(`/api/v1/encounters/${fight.id}/combatants/${row(typed).id}`).send({ initMod: 8 }).expect(200);

    for (const id of [old, typed]) await dm.patch(`/api/v1/characters/${id}`).send({ level: 9, skills: { Perception: 'master' } }).expect(200);
    const after = (await dm.get(`/api/v1/encounters/${fight.id}`)).body.combatants as Array<{ characterId: number; initMod: number }>;
    expect([old, typed].map((id) => after.find((c) => c.characterId === id)!.initMod)).toEqual([16, 8]);
  });

  it('lets the DM add a draft without hit points to a fight', async () => {
    const { id } = await rest(undefined, { name: 'Eda' });
    const fight = await dm.post(`/api/v1/campaigns/${campaignId}/encounters`).send({ name: 'Fight' });
    const added = await dm.post(`/api/v1/encounters/${fight.body.id}/combatants`).send({ kind: 'character', characterId: id });
    expect(added.status).toBe(201);
    expect(added.body).toMatchObject({ name: 'Eda', characterId: id });
    expect((await dm.get(`/api/v1/characters/${id}`)).body.status).toBe('draft');
  });

  it('starfinder-1e: a draft needs both armor classes, not only the KAC that the form fills in', async () => {
    const campaign = (await dm.post('/api/v1/campaigns').send({ name: 'Drift' })).body.id;
    await ctx.app.get<DrizzleDb>(DB).update(campaigns).set({ ruleSystem: 'starfinder-1e' }).where(eq(campaigns.id, campaign));
    const { id } = (await dm.post(`/api/v1/campaigns/${campaign}/characters`).send({ name: 'Kei' })).body;
    const save = async (fields: object) => (await dm.patch(`/api/v1/characters/${id}`).send(fields)).body;
    expect(await save({ ...essentials, eac: null, kac: 16 })).toMatchObject({ status: 'draft', eac: null, kac: 16 });
    expect(await save({ eac: 14 })).toMatchObject({ status: 'active', eac: 14, kac: 16 });
  });

  it.each(['open5e-srd', 'pf2e', 'starfinder-1e'])('%s: damage or healing does not kill a character without hit points', async (ruleSystem) => {
    const campaign = (await dm.post('/api/v1/campaigns').send({ name: 'Blank' })).body.id;
    await ctx.app.get<DrizzleDb>(DB).update(campaigns).set({ ruleSystem }).where(eq(campaigns.id, campaign));
    const character = (await dm.post(`/api/v1/campaigns/${campaign}/characters`).send({ name: 'Eda' })).body.id;
    const fight = (await dm.post(`/api/v1/campaigns/${campaign}/encounters`).send({ name: 'Fight' })).body.id;
    const combatant = (await dm.post(`/api/v1/encounters/${fight}/combatants`).send({ kind: 'character', characterId: character })).body;
    expect(combatant).toMatchObject({ hpCurrent: 0, hpMax: 0 });
    await dm.patch(`/api/v1/encounters/${fight}/combatants/${combatant.id}`).send({ initiative: 10 });
    expect((await dm.post(`/api/v1/encounters/${fight}/start`)).status).toBeLessThan(300);
    for (const hpDelta of [-5, 5, -1]) {
      const changed = await dm.patch(`/api/v1/encounters/${fight}/combatants/${combatant.id}`).send({ hpDelta });
      expect(changed.status).toBe(200);
      expect(changed.body).toMatchObject({ hpCurrent: 0, deathState: 'none', deathSaveFailures: 0 });
    }
    expect((await dm.post(`/api/v1/encounters/${fight}/end`).send({})).status).toBeLessThan(300);
    expect((await dm.get(`/api/v1/characters/${character}`)).body).toMatchObject({ status: 'draft', deathState: 'none' });
  });

  it.each(['open5e-srd', 'pf2e', 'starfinder-1e'])('%s: a character without hit points is at full once they are filled in during a fight', async (ruleSystem) => {
    const campaign = (await dm.post('/api/v1/campaigns').send({ name: 'Blank' })).body.id;
    await ctx.app.get<DrizzleDb>(DB).update(campaigns).set({ ruleSystem }).where(eq(campaigns.id, campaign));
    const character = (await dm.post(`/api/v1/campaigns/${campaign}/characters`).send({ name: 'Eda' })).body.id;
    const fight = (await dm.post(`/api/v1/campaigns/${campaign}/encounters`).send({ name: 'Fight' })).body.id;
    const combatant = (await dm.post(`/api/v1/encounters/${fight}/combatants`).send({ kind: 'character', characterId: character })).body.id;
    const change = async (fields: object) => (await dm.patch(`/api/v1/encounters/${fight}/combatants/${combatant}`).send(fields)).body;
    expect(await change({ hpMax: 20 })).toMatchObject({ hpCurrent: 20, hpMax: 20, deathState: 'none' });
    expect((await dm.get(`/api/v1/characters/${character}`)).body.deathState).toBe('none');
    // Changing a maximum that was there still leaves the current hit points alone.
    await change({ hpDelta: -5 });
    expect(await change({ hpMax: 30 })).toMatchObject({ hpCurrent: 15, hpMax: 30 });
  });

  it.each(['open5e-srd', 'pf2e', 'starfinder-1e', 'starforged'])('%s: a creature without hit points is not defeated (issue #2472)', async (ruleSystem) => {
    const campaign = (await dm.post('/api/v1/campaigns').send({ name: 'Unknown' })).body.id;
    await ctx.app.get<DrizzleDb>(DB).update(campaigns).set({ ruleSystem }).where(eq(campaigns.id, campaign));
    await dm.post(`/api/v1/campaigns/${campaign}/members`).send({ userId: playerId, role: 'player' });
    const fight = (await dm.post(`/api/v1/campaigns/${campaign}/encounters`).send({ name: 'Fight', hidden: false })).body.id;
    const add = async (body: object) => (await dm.post(`/api/v1/encounters/${fight}/combatants`).send(body)).body.id as number;
    const change = async (id: number, fields: object) => (await dm.patch(`/api/v1/encounters/${fight}/combatants/${id}`).send(fields)).body;
    const guard = await add({ kind: 'npc', name: 'Guard' });
    const wolf = await add({ kind: 'monster', name: 'Wolf', hpMax: 5 });
    expect(await change(guard, { initiative: 10 })).toMatchObject({ hpCurrent: 0, hpMax: 0, deathState: 'none' });
    await change(wolf, { initiative: 20 });
    expect((await dm.post(`/api/v1/encounters/${fight}/start`)).body.currentCombatantId).toBe(wolf);

    // It gets its turn, before and after somebody hits it, and nobody reads that it is down.
    expect((await dm.post(`/api/v1/encounters/${fight}/next-turn`).send({})).body.currentCombatantId).toBe(guard);
    expect(await change(guard, { hpDelta: -5 })).toMatchObject({ hpCurrent: 0, deathState: 'none' });
    await dm.post(`/api/v1/encounters/${fight}/next-turn`).send({});
    expect((await dm.post(`/api/v1/encounters/${fight}/next-turn`).send({})).body.currentCombatantId).toBe(guard);
    for (const monsterHpDisplay of ['hidden', 'exact', 'band']) {
      expect((await dm.patch(`/api/v1/encounters/${fight}`).send({ monsterHpDisplay })).body).toMatchObject({ monsterHpDisplay });
      const { combatants } = (await player.get(`/api/v1/encounters/${fight}`).expect(200)).body;
      expect(combatants.find((c: { id: number }) => c.id === guard)).toMatchObject({ hpBand: null });
    }

    // Once the hit points are filled in it is at full, and can fall like any other.
    expect(await change(guard, { hpMax: 20 })).toMatchObject({ hpCurrent: 20, hpMax: 20 });
    await change(guard, { hpDelta: -5 });
    expect(await change(guard, { hpMax: 30 })).toMatchObject({ hpCurrent: 15, hpMax: 30 });
    await change(guard, { hpSet: 0 });
    await add({ kind: 'npc', name: 'Ghost' });
    // A compendium creature whose entry says nothing about hit points.
    const db = ctx.app.get<DrizzleDb>(DB);
    const at = { createdAt: '2026-01-01', updatedAt: '2026-01-01' };
    const pack = db.insert(rulePacks).values({ slug: `blank-${campaign}`, name: 'Blank', installedAt: at.createdAt }).returning().get();
    const entry = db.insert(ruleEntries).values({ packId: pack.id, slug: 'shade', name: 'Shade', type: 'monster', dataJson: '{}', ...at }).returning().get();
    await add({ kind: 'monster', ruleEntryId: entry.id });
    expect((await dm.post(`/api/v1/encounters/${fight}/end`).send({})).status).toBeLessThan(300);
    const { outcome } = (await dm.get(`/api/v1/encounters/${fight}/aftermath`)).body;
    expect(outcome.dead.map((c: { name: string }) => c.name)).toEqual(['Guard']);
    expect(outcome.survivors.map((c: { name: string }) => c.name)).toEqual(['Wolf', 'Ghost', 'Shade']);
    const { encounters } = (await dm.get(`/api/v1/campaigns/${campaign}/summary`)).body;
    expect(encounters[0]).toMatchObject({ combatantCount: 4, downCount: 1, monstersDefeated: 0 });
  });

  it('brings back a character that died without hit points when its sheet is filled in', async () => {
    const { id } = await rest(undefined, { name: 'Eda' });
    const fight = (await dm.post(`/api/v1/campaigns/${campaignId}/encounters`).send({ name: 'Fight' })).body.id;
    await dm.post(`/api/v1/encounters/${fight}/combatants`).send({ kind: 'character', characterId: id });
    await rest(id, { deathState: 'dead', deathSaveFailures: 3 });
    await rest(id, { status: 'active' });
    const alive = { hpCurrent: 12, hpMax: 12, deathState: 'none', deathSaveFailures: 0 };
    expect(await rest(id, essentials)).toMatchObject({ status: 'active', ...alive });
    const { combatants } = (await dm.get(`/api/v1/encounters/${fight}`)).body;
    expect(combatants.find((c: { characterId: number }) => c.characterId === id)).toMatchObject(alive);
  });
});
