import request from 'supertest';
import { eq } from 'drizzle-orm';
import type { Combatant, CombatantStatblock, RollCheckDefinition, UsableAction } from '@campfire/schema';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { closeTestApp, createTestAppNoDevAuth, type TestAppContext } from './test-app';
import open5e from './fixtures/open5e-srd-5.2-creatures.json';
import { DB, type DrizzleDb } from '../src/db/db.module';
import { campaigns, ruleEntries, rulePacks } from '../src/db/schema';
import { mapCreature } from '../src/modules/rules/open5e-importer';

type Result = { status: number; body: Record<string, unknown> };

/**
 * Issue #2241 — changing one statblock field in a fight keeps the rest, for a compendium monster
 * and for one with its own statblock. Every case runs over REST and over MCP, which is also the
 * tool the AI DM uses.
 */
describe('editing part of a combatant statblock (issue #2241)', () => {
  let ctx: TestAppContext;
  let db: DrizzleDb;
  let client: Client;
  let dm: ReturnType<typeof request.agent>;
  let packId: number;
  let dragonEntry: number;
  let oversizedEntry: number;
  let encounterId: number;
  let pf2eEncounterId: number;
  const ts = new Date().toISOString();

  const addEntry = async (values: { name: string; dataJson: string }) => {
    const [row] = await db
      .insert(ruleEntries)
      .values({ packId, slug: values.name.toLowerCase().replace(/\W+/g, '-'), type: 'monster', createdAt: ts, updatedAt: ts, ...values })
      .returning();
    return row.id;
  };
  const fight = async (ruleSystem: string) => {
    const campaignId = (await dm.post('/api/v1/campaigns').send({ name: ruleSystem })).body.id as number;
    await db.update(campaigns).set({ ruleSystem }).where(eq(campaigns.id, campaignId));
    return (await dm.post(`/api/v1/campaigns/${campaignId}/encounters`).send({ name: 'Fight' })).body.id as number;
  };

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    db = ctx.app.get<DrizzleDb>(DB);
    await ctx.app.listen(0);
    const baseUrl = `http://127.0.0.1:${(ctx.app.getHttpServer().address() as { port: number }).port}`;
    dm = request.agent(baseUrl);
    await dm.post('/api/v1/auth/setup').send({ username: 'dm2241', password: 'password123' });
    const [pack] = await db.insert(rulePacks).values({ slug: 'open5e-srd', name: 'Open5e', installedAt: ts }).returning();
    packId = pack.id;
    const dragon = (open5e.results as Array<Record<string, unknown>>).find((row) => row.name === 'Adult Black Dragon')!;
    const mapped = mapCreature(dragon);
    // A rollable attack with a recharge, to show that spent uses survive an edit.
    const data = JSON.parse(mapped.dataJson!) as { actions: Array<{ name: string; usage?: unknown }> };
    data.actions.push({ ...data.actions.find((a) => a.name === 'Rend')!, name: 'Tail', usage: { type: 'recharge', min: 5 } });
    dragonEntry = await addEntry({ name: mapped.name, dataJson: JSON.stringify(data) });
    const hit = { attackBonus: 6, damage: [{ expression: '1d8+4', type: 'piercing' }] };
    oversizedEntry = await addEntry({
      name: 'Homebrew Horror',
      dataJson: JSON.stringify({
        armorClass: 15,
        hitPoints: 60,
        abilityScores: { strength: 18, dexterity: 12 },
        actions: [
          { name: 'Bite', desc: 'It bites.', ...hit },
          { name: 'Slam', desc: 'It slams.', attackBonus: 7, damage: [{ expression: '2d6+4', type: 'bludgeoning, piercing, or slashing' }] },
          { name: 'Flurry', desc: 'It flails.', attackBonus: 7, damage: Array.from({ length: 6 }, () => ({ expression: '2d6+4', type: 'bludgeoning' })) },
          { name: 'Gaze', desc: 'It stares.', savingThrow: { dc: 70, ability: 'Wisdom' } },
          { name: 'Claw', desc: 'It claws.', ...hit },
        ],
      }),
    });
    encounterId = await fight('open5e-srd');
    pf2eEncounterId = await fight('pf2e');

    const token = (await dm.post('/api/v1/tokens').send({ name: 't', scope: 'dm', writeScope: 'direct' })).body.token as string;
    client = new Client({ name: 'campfire-2241', version: '0.0.1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  });
  afterAll(async () => {
    await client.close();
    await closeTestApp(ctx);
  });

  const viaRest = async (id: number, patch: object, enc = encounterId): Promise<Result> => {
    const res = await dm.patch(`/api/v1/encounters/${enc}/combatants/${id}`).send(patch);
    return { status: res.status, body: res.body };
  };
  const viaMcp = async (id: number, patch: object, enc = encounterId): Promise<Result> => {
    const res = await client.callTool({ name: 'update_combatant', arguments: { encounterId: enc, combatantId: id, ...patch } });
    const text = (res.content as Array<{ text: string }>)[0].text;
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(text);
    } catch {
      body = { message: text };
    }
    return { status: res.isError ? ((body.error as { status?: number } | undefined)?.status ?? 400) : 200, body };
  };

  const add = async (body: object, enc = encounterId): Promise<number> => {
    const res = await dm.post(`/api/v1/encounters/${enc}/combatants`).send({ kind: 'monster', name: 'Monster', hpMax: 20, ...body });
    expect(res.status).toBe(201);
    return res.body.id;
  };
  const statblock = async (id: number, enc = encounterId): Promise<CombatantStatblock | null> =>
    ((await dm.get(`/api/v1/encounters/${enc}`)).body.combatants as Combatant[]).find((c) => c.id === id)!.statblock;
  const actions = async (id: number): Promise<UsableAction[]> => (await dm.get(`/api/v1/encounters/${encounterId}/combatants/${id}/actions`)).body;
  const checks = async (id: number, enc = encounterId): Promise<RollCheckDefinition[]> =>
    (await dm.get(`/api/v1/encounters/${enc}/combatants/${id}/checks`)).body;

  describe.each([
    ['REST', viaRest],
    ['MCP', viaMcp],
  ])('over %s', (_name, patch) => {
    it('keeps a compendium monster’s actions, spent uses, abilities and saves when only its AC changes', async () => {
      const id = await add({ ruleEntryId: dragonEntry });
      expect((await patch(id, { actionUses: { actionName: 'Tail', spent: 1 } })).status).toBe(200);
      const before = { actions: await actions(id), checks: await checks(id) };
      expect(before.actions.find((a) => a.name === 'Tail')?.uses).toMatchObject({ available: 0 });
      expect(before.checks.some((c) => c.category === 'save')).toBe(true);

      expect((await patch(id, { statblock: { ac: 5 } })).status).toBe(200);
      expect(await statblock(id)).toMatchObject({ ac: 5, abilityScores: { STR: 23, DEX: 14 } });
      expect(await actions(id)).toEqual(before.actions);
      expect(await checks(id)).toEqual(before.checks);

      const hero = await add({ kind: 'character', name: 'Hero', statblock: { ac: 12 } });
      const resolve = (body: object) => dm.post(`/api/v1/encounters/${encounterId}/actions/resolve`).send(body);
      const rend = await resolve({ actorCombatantId: id, actionName: 'Rend', targetIds: [hero] });
      expect(rend.body).toMatchObject({ resolution: { targets: [{ vsValue: 12 }] } });
      const spec = { mode: 'attack', attack: { bonus: '+5' }, targets: { count: 1, allow: 'any' }, outcomes: { hit: { damage: [{ flat: 1 }] } } };
      const back = await resolve({ actorCombatantId: hero, spec, targetIds: [id] });
      expect(back.body).toMatchObject({ resolution: { targets: [{ vsValue: 5 }] } });
    });

    it('goes back to the compendium version with null, and refuses when there is none', async () => {
      const id = await add({ ruleEntryId: dragonEntry });
      const before = await actions(id);
      await patch(id, { statblock: { ac: 5, actions: [] } });
      expect(await actions(id)).toEqual([]);
      expect((await patch(id, { statblock: null })).status).toBe(200);
      expect(await statblock(id)).toBeNull();
      expect(await actions(id)).toEqual(before);

      const handMade = await add({ statblock: { ac: 13 } });
      const refused = await patch(handMade, { statblock: null });
      expect(refused.status).toBe(400);
      expect(JSON.stringify(refused.body)).toContain('no compendium entry');
      expect(await statblock(handMade)).toMatchObject({ ac: 13 });
    });

    it('keeps the other fields of a monster’s own statblock, and the abilities that were not named', async () => {
      const claw = { name: 'Claw', toHit: '+3' };
      const id = await add({
        statblock: { ac: 13, hp: 30, abilityScores: { STR: 18, DEX: 12 }, actions: [claw], traits: [{ name: 'Keen', text: 'Smells you.' }], notes: 'mine' },
      });
      const before = (await statblock(id))!;
      expect((await patch(id, { statblock: { ac: 9 } })).status).toBe(200);
      expect(await statblock(id)).toEqual({ ...before, ac: 9 });
      await patch(id, { statblock: { abilityScores: { strength: 8 } } });
      expect(await statblock(id)).toEqual({ ...before, ac: 9, abilityScores: { STR: 8, DEX: 12 } });
      await patch(id, { statblock: { actions: [] } });
      expect((await statblock(id))?.actions).toEqual([]);
    });

    it('takes a full statblock as it is, including an ability it leaves out', async () => {
      const id = await add({ ruleEntryId: dragonEntry });
      const full = { ac: 12, hp: null, abilityScores: { STR: 9 }, actions: [], resources: {}, spellSlots: {}, traits: [], notes: '' };
      expect((await patch(id, { statblock: full })).status).toBe(200);
      expect(await statblock(id)).toEqual(full);
    });

    it('edits and resets a compendium monster with actions past the statblock limits', async () => {
      const id = await add({ ruleEntryId: oversizedEntry });
      const before = await actions(id);
      expect(before.map((a) => [a.name, a.resolvable])).toEqual([['Bite', true], ['Slam', false], ['Flurry', false], ['Gaze', false], ['Claw', true]]);

      expect((await patch(id, { statblock: { ac: 5 } })).status).toBe(200);
      expect(await actions(id)).toEqual(before);
      const edited = (await statblock(id))!;
      expect(edited).toMatchObject({ ac: 5, abilityScores: { STR: 18, DEX: 12 } });
      // The actions Campfire can't roll keep their numbers as text.
      const text = (name: string) => JSON.stringify(edited.actions.find((a) => a.name === name));
      expect(text('Slam')).toMatch(/It slams.*Attack bonus: 7/);
      expect(text('Slam')).toContain('2d6+4 bludgeoning, piercing, or slashing');
      expect(text('Flurry')).toContain(`Damage: ${Array(6).fill('2d6+4 bludgeoning').join(' + ')}`);
      expect(text('Gaze')).toMatch(/DC 70 Wisdom save.*It stares/);

      expect((await patch(id, { statblock: null })).status).toBe(200);
      expect(await statblock(id)).toBeNull();
      const full = { ac: 12, hp: null, abilityScores: { STR: 9 }, actions: [], resources: {}, spellSlots: {}, traits: [], notes: '' };
      expect((await patch(id, { statblock: full })).status).toBe(200);
      expect(await statblock(id)).toEqual(full);
    });

    it('accepts the null statblock an unedited compendium monster shows as expectedStatblock', async () => {
      const id = await add({ ruleEntryId: dragonEntry });
      expect((await patch(id, { statblock: { ac: 5 }, expectedStatblock: null })).status).toBe(200);
      expect((await patch(id, { statblock: { ac: 6 }, expectedStatblock: null })).status).toBe(409);
      expect((await statblock(id))?.ac).toBe(5);
    });
  });

  const addRest = async (body: object): Promise<Result> => {
    const res = await dm.post(`/api/v1/encounters/${encounterId}/combatants`).send({ kind: 'monster', ...body });
    return { status: res.status === 201 ? 200 : res.status, body: res.body };
  };
  const addMcp = async (body: object): Promise<Result> => {
    const res = await client.callTool({ name: 'add_combatant', arguments: { encounterId, kind: 'monster', ...body } });
    return { status: res.isError ? 400 : 200, body: JSON.parse((res.content as Array<{ text: string }>)[0].text) };
  };
  describe.each([
    ['REST', addRest],
    ['MCP', addMcp],
  ])('adding with part of a statblock over %s (issue #2276)', (surface, create) => {
    const created = async (body: object): Promise<Combatant> => {
      const res = await create(body);
      expect(res).toMatchObject({ status: 200 });
      return res.body as unknown as Combatant;
    };

    it('gives the same creature as adding the entry and editing it afterwards', async () => {
      const plain = await created({ ruleEntryId: dragonEntry });
      const entryActions = await actions(plain.id);
      expect(entryActions.length).toBeGreaterThan(3);
      for (const statblockPatch of [{ ac: 5 }, { abilityScores: { DEX: 20 } }, { notes: 'mine' }, {}]) {
        const edited = await created({ ruleEntryId: dragonEntry });
        await viaRest(edited.id, { statblock: statblockPatch });
        const partial = await created({ ruleEntryId: dragonEntry, statblock: statblockPatch });
        expect(partial.statblock).toEqual(await statblock(edited.id));
        expect(partial).toMatchObject({ hpMax: 195, hpCurrent: 195, name: 'Adult Black Dragon', initMod: plain.initMod });
        expect(await actions(partial.id)).toEqual(entryActions);
        expect(await checks(partial.id)).toEqual(await checks(edited.id));
      }
    });

    it('keeps an empty list of actions empty, and takes the rest from the entry', async () => {
      const quiet = await created({ ruleEntryId: dragonEntry, statblock: { actions: [] } });
      expect(quiet.statblock).toMatchObject({ actions: [], ac: 19, hp: 195, abilityScores: { STR: 23 } });
      expect(await actions(quiet.id)).toEqual([]);
    });

    it('gives every copy the actions, and uses hit points that were sent', async () => {
      const name = `Pack ${surface}`;
      await created({ ruleEntryId: dragonEntry, name, count: 3, statblock: { hp: 60 } });
      const all = (await dm.get(`/api/v1/encounters/${encounterId}`)).body.combatants as Combatant[];
      const copies = all.filter((c) => c.name.startsWith(name));
      expect(copies.map((c) => c.hpMax)).toEqual([60, 60, 60]);
      for (const copy of copies) expect((await actions(copy.id)).map((a) => a.name)).toContain('Rend');
      expect(await created({ ruleEntryId: dragonEntry, hpMax: 70, statblock: { hp: 60 } })).toMatchObject({ hpMax: 70 });
    });

    it('keeps what a library monster has, with its credit', async () => {
      const saved = await dm
        .post(`/api/v1/campaigns/${(await dm.get(`/api/v1/encounters/${encounterId}`)).body.campaignId}/library/monsters`)
        .send({ name: 'Library Dragon', sourceRuleEntryId: dragonEntry });
      expect(saved.status).toBe(201);
      const base = saved.body.statblock as CombatantStatblock;
      expect(base.provenance?.source).toBe('Open5e');
      const from = { name: 'Library Dragon', libraryMonsterId: saved.body.id };
      expect(await created(from)).toMatchObject({ statblock: base, hpMax: 195 });
      expect(await created({ ...from, statblock: { ac: 5 } })).toMatchObject({ statblock: { ...base, ac: 5 }, hpMax: 195 });
      expect(await created({ ...from, statblock: { hp: 60, actions: [] } })).toMatchObject({ statblock: { ...base, hp: 60, actions: [] }, hpMax: 60 });
    });

    it('starts a duplicate from the creature it copies', async () => {
      const source = await created({ ruleEntryId: dragonEntry, statblock: { ac: 5, notes: 'mine' } });
      const copy = await created({ duplicateOfCombatantId: source.id, name: 'Copy', statblock: { ac: 7 } });
      expect(copy.statblock).toEqual({ ...source.statblock, ac: 7 });
      expect(copy.hpMax).toBe(195);
      expect(await created({ duplicateOfCombatantId: source.id, name: 'Weak copy', statblock: { hp: 30 } })).toMatchObject({ hpMax: 30, hpCurrent: 30 });
    });

    it('leaves a hand-made creature and a complete statblock as they are', async () => {
      const own = await created({ name: 'Own', hpMax: 9, statblock: { ac: 13, abilityScores: { DEX: 18 } } });
      const rest = { hp: null, actions: [], resources: {}, spellSlots: {}, traits: [], notes: '' };
      expect(own.statblock).toEqual({ ...rest, ac: 13, abilityScores: { DEX: 18 } });
      const scores = { STR: 10, DEX: 10, CON: 10, INT: 10, WIS: 10, CHA: 10 };
      expect((await created({ name: 'Own', hpMax: 9, statblock: { ac: 13 } })).statblock).toEqual({ ...rest, ac: 13, abilityScores: scores });
      expect((await create({ name: 'Own', statblock: { hp: 9 } })).status).toBe(400);
      const full = { ...rest, ac: 12, abilityScores: { STR: 9 } };
      expect((await created({ ruleEntryId: dragonEntry, statblock: full })).statblock).toEqual(full);
    });
  });

  it('keeps ability modifiers right in a system that publishes modifiers', async () => {
    const entry = await addEntry({
      name: 'Ogre Warrior',
      dataJson: JSON.stringify({ ac: 17, hp: 50, abilityMods: { str: 5, dex: -1 }, perception: 5, saves: { fort: 11 }, skills: { athletics: 9 } }),
    });
    const id = await add({ ruleEntryId: entry }, pf2eEncounterId);
    const before = await checks(id, pf2eEncounterId);
    expect(before.find((c) => c.id === 'ability:STR')?.modifier).toBe(5);
    expect((await viaRest(id, { statblock: { ac: 15 } }, pf2eEncounterId)).status).toBe(200);
    expect(await checks(id, pf2eEncounterId)).toEqual(before);
    await viaRest(id, { statblock: { abilityScores: { STR: 14 } } }, pf2eEncounterId);
    const after = await checks(id, pf2eEncounterId);
    expect(after.find((c) => c.id === 'ability:STR')?.modifier).toBe(2);
    expect(after.find((c) => c.id === 'ability:DEX')?.modifier).toBe(-1);
    expect(after.filter((c) => c.category !== 'ability')).toEqual(before.filter((c) => c.category !== 'ability'));
  });
});
