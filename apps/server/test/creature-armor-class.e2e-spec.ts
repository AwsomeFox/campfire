import request from 'supertest';
import { eq } from 'drizzle-orm';
import { createTestApp, closeTestApp, type TestAppContext } from './test-app';
import { DB, type DrizzleDb } from '../src/db/db.module';
import { campaigns, combatants, ruleEntries, rulePacks } from '../src/db/schema';
import { CURRENT_SCHEMA_REVISION } from '../src/modules/backup/backup-manifest';

/**
 * Issue #2228 — an attack must read the armor class a creature actually has: the linked
 * character's sheet, then the creature's own statblock, then its compendium entry, and a clear
 * refusal when none of them states one. The DM-facing `vsValue` is the number the roll was
 * compared against, so nothing here depends on the dice.
 */
const dm = { 'x-dev-role': 'dm', 'x-dev-user': 'dm-1' };
const player = { 'x-dev-role': 'player', 'x-dev-user': 'p-1' };

const attack = {
  mode: 'attack',
  attack: { bonus: '+5', ability: '' },
  cost: { slot: 'action', count: 1 },
  targets: { count: 1, allow: 'any' },
  outcomes: { hit: { damage: [{ flat: 1, type: 'slashing' }] } },
};

describe('creature armor class in attacks (issue #2228)', () => {
  let ctx: TestAppContext;
  let packId: number;
  let slug = 0;

  beforeAll(async () => {
    ctx = await createTestApp();
    const ts = new Date().toISOString();
    const [pack] = await db().insert(rulePacks).values({ slug: 'ac-pack', name: 'AC Pack', installedAt: ts }).returning();
    packId = pack.id;
  });
  afterAll(() => closeTestApp(ctx));

  const http = () => request(ctx.app.getHttpServer());
  const db = () => ctx.app.get<DrizzleDb>(DB);

  async function entry(data: Record<string, unknown>): Promise<number> {
    const ts = new Date().toISOString();
    const [row] = await db()
      .insert(ruleEntries)
      .values({ packId, slug: `creature-${++slug}`, name: 'Creature', type: 'monster', dataJson: JSON.stringify(data), createdAt: ts, updatedAt: ts })
      .returning();
    return row.id;
  }

  async function fight(ruleSystem = '', character?: Record<string, unknown>) {
    const campaignId: number = (await http().post('/api/v1/campaigns').set(dm).send({ name: 'AC' })).body.id;
    if (ruleSystem) await db().update(campaigns).set({ ruleSystem }).where(eq(campaigns.id, campaignId));
    if (character) {
      const res = await http().post(`/api/v1/campaigns/${campaignId}/characters`).set(dm).send({ name: 'Hero', hpCurrent: 20, hpMax: 20, ownerUserId: 'dev:p-1', ...character });
      expect(res.status).toBe(201);
    }
    const encounter = (await http().post(`/api/v1/campaigns/${campaignId}/encounters`).set(dm).send({ name: 'Fight', hidden: false })).body;
    const add = async (body: Record<string, unknown>): Promise<number> => {
      const res = await http().post(`/api/v1/encounters/${encounter.id}/combatants`).set(dm).send({ kind: 'monster', name: 'Target', hpMax: 20, initMod: 0, ...body });
      expect(res.status).toBe(201);
      return res.body.id;
    };
    const attacker = await add({ name: 'Attacker' });
    const resolve = (targetId: number, spec: Record<string, unknown> = attack, rest: Record<string, unknown> = {}) =>
      http().post(`/api/v1/encounters/${encounter.id}/actions/resolve`).set(dm).send({ actorCombatantId: attacker, spec, targetIds: [targetId], ...rest });
    return {
      campaignId,
      encounterId: encounter.id as number,
      heroId: encounter.combatants[0]?.id as number,
      attacker,
      add,
      resolve,
      vs: async (targetId: number): Promise<number> => {
        const res = await resolve(targetId);
        expect(res.status).toBe(200);
        return res.body.resolution.targets[0].vsValue;
      },
      patch: async (targetId: number, body: Record<string, unknown>) =>
        expect((await http().patch(`/api/v1/encounters/${encounter.id}/combatants/${targetId}`).set(dm).send(body)).status).toBe(200),
    };
  }

  it('reads hand-made, library and homebrew creatures', async () => {
    const f = await fight();
    expect(await f.vs(await f.add({ statblock: { ac: 18 } }))).toBe(18);

    const library = await http().post(`/api/v1/campaigns/${f.campaignId}/library/monsters`).set(dm).send({ name: 'Brute', statblock: { ac: 19, hp: 30 } });
    expect(library.status).toBe(201);
    expect(await f.vs(await f.add({ libraryMonsterId: library.body.id }))).toBe(19);

    // The homebrew form saves armor class under `ac`.
    const homebrew = await http()
      .post(`/api/v1/campaigns/${f.campaignId}/homebrew`)
      .set(dm)
      .send({ slug: 'brew', name: 'Brew', type: 'monster', rightsStatus: 'private_original', data: { ac: 16, hp: 20 } });
    expect(homebrew.status).toBe(201);
    expect(await f.vs(await f.add({ ruleEntryId: homebrew.body.id }))).toBe(16);
  });

  it('uses an armor class edited in the fight, including 10, and the compendium one when it was not set', async () => {
    const f = await fight();
    const mimic = await f.add({ ruleEntryId: await entry({ armor_class: 17, hit_points: 58 }) });
    expect(await f.vs(mimic)).toBe(17);
    await f.patch(mimic, { statblock: { notes: 'changed something else' } });
    expect(await f.vs(mimic)).toBe(17);
    await f.patch(mimic, { statblock: { ac: 5 } });
    expect(await f.vs(mimic)).toBe(5);
    await f.patch(mimic, { statblock: { ac: 10 } });
    expect(await f.vs(mimic)).toBe(10);
    await f.patch(mimic, { statblock: { ac: null } });
    expect(await f.vs(mimic)).toBe(17);
  });

  it('refuses rather than guessing when no armor class is stated anywhere', async () => {
    const f = await fight();
    for (const body of [{}, { statblock: { notes: 'no armor class' } }, { statblock: { ac: null } }, { ruleEntryId: await entry({ ac: null, hit_points: 5 }) }]) {
      const res = await f.resolve(await f.add(body));
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/has no known AC.*Edit statblock/);
    }
  });

  it('keeps the sheet of a linked character first', async () => {
    const f = await fight('', { ac: 14 });
    await f.patch(f.heroId, { statblock: { ac: 3 } });
    expect(await f.vs(f.heroId)).toBe(14);
  });

  it('reads Starfinder kinetic armor class, including one edited in the fight', async () => {
    const f = await fight('starfinder-1e', { eac: 12, kac: 15 });
    expect(await f.vs(f.heroId)).toBe(15);

    const compendium = await f.add({ ruleEntryId: await entry({ eac: 10, kac: 12, hp: 20 }) });
    expect(await f.vs(compendium)).toBe(12);
    await f.patch(compendium, { statblock: { ac: 16 } });
    expect(await f.vs(compendium)).toBe(16);
    await f.patch(compendium, { kac: 14 });
    expect(await f.vs(compendium)).toBe(14);

    expect(await f.vs(await f.add({ statblock: { ac: 18 } }))).toBe(18);
    expect(await f.vs(await f.add({ ruleEntryId: await entry({ ac: 13, hp: 20 }) }))).toBe(13);
  });

  it('attacks the Starfinder energy armor class with energy damage only, and names the one it used', async () => {
    const f = await fight('starfinder-1e', { eac: 12, kac: 15 });
    const lineIn = async (resolve: typeof f.resolve, targetId: number, ...types: string[]): Promise<string> => {
      const res = await resolve(targetId, { ...attack, outcomes: { hit: { damage: types.map((type) => ({ flat: 1, type })) } } });
      expect(res.status).toBe(200);
      const { vsValue, dmText } = res.body.resolution.targets[0];
      const named = /vs ([A-Z]+ \d+)/.exec(dmText)![1];
      expect(named).toContain(` ${vsValue}`);
      return named;
    };
    const line = (targetId: number, ...types: string[]) => lineIn(f.resolve, targetId, ...types);
    for (const type of ['acid', 'cold', 'electricity', 'Fire', 'sonic', 'E & F']) expect(await line(f.heroId, type)).toBe('EAC 12');
    expect(await line(f.heroId, 'fire', 'cold')).toBe('EAC 12');
    for (const types of [['piercing'], [''], ['force'], [], ['fire', 'slashing']]) expect(await line(f.heroId, ...types)).toBe('KAC 15');

    const creature = await f.add({ ruleEntryId: await entry({ eac: 10, kac: 12, hp: 20 }) });
    expect(await line(creature, 'fire')).toBe('EAC 10');
    await f.patch(creature, { eac: 11 });
    expect(await line(creature, 'fire')).toBe('EAC 11');
    // Nobody stated its energy armor class.
    expect(await line(await f.add({ statblock: { ac: 18 } }), 'fire')).toBe('KAC 18');

    const dnd = await fight('', { ac: 14, eac: 3 });
    expect(await lineIn(dnd.resolve, dnd.heroId, 'fire')).toBe('AC 14');
  });

  it('takes Starfinder damage from temporary hit points, then Stamina, then hit points, and undoes all three', async () => {
    const pools = { hpTemp: 3, spCurrent: 4, spMax: 4, rpCurrent: 2, rpMax: 2, hpCurrent: 20, hpMax: 20 };
    const f = await fight('starfinder-1e', { eac: 1, kac: 1, ...pools });
    await f.patch(f.heroId, { initiative: 10 });
    await f.patch(f.attacker, { initiative: 20 });
    expect((await http().post(`/api/v1/encounters/${f.encounterId}/start`).set(dm).send({})).status).toBe(201);
    const now = async () => {
      const { combatants } = (await http().get(`/api/v1/encounters/${f.encounterId}`).set(dm)).body;
      const hero = combatants.find((c: { id: number }) => c.id === f.heroId);
      const sheet = (await http().get(`/api/v1/characters/${hero.characterId}`).set(dm)).body;
      for (const key of Object.keys(pools)) expect([key, sheet[key]]).toEqual([key, hero[key]]);
      return hero;
    };
    expect(await now()).toMatchObject(pools);
    const save = { ...attack, mode: 'save', save: { ability: 'DEX', dc: { kind: 'fixed', dc: 60 } }, outcomes: { failure: { damage: [{ flat: 9, type: 'fire' }] } } };
    const hit = await f.resolve(f.heroId, save, { commit: true });
    expect(hit.body).toMatchObject({ applied: true, resolution: { targets: [{ totalDamage: 9 }] } });
    expect(await now()).toMatchObject({ hpTemp: 0, spCurrent: 0, hpCurrent: 18, rpCurrent: 2 });
    expect((await http().post(`/api/v1/encounters/${f.encounterId}/actions/undo`).set(dm).send(hit.body.undoToken)).status).toBeLessThan(300);
    expect(await now()).toMatchObject(pools);

    expect((await http().post(`/api/v1/encounters/${f.encounterId}/end`).set(dm).send({})).status).toBeLessThan(300);
    expect(await now()).toMatchObject(pools);
  });

  it('leaves a creature that falls to 0 simply down in Starfinder, while a character is dying', async () => {
    const f = await fight('starfinder-1e', { eac: 1, kac: 1, rpCurrent: 2, rpMax: 2 });
    const goblin = await f.add({ name: 'Goblin', hpMax: 6 });
    const hit = { ...attack, cost: { slot: '' }, mode: 'save', save: { ability: 'DEX', dc: { kind: 'fixed', dc: 60 } }, outcomes: { failure: { damage: [{ flat: 20, type: 'fire' }] } } };
    const state = async (id: number) => (await db().select().from(combatants).where(eq(combatants.id, id)))[0];
    for (let i = 0; i < 2; i++) {
      expect((await f.resolve(goblin, hit, { commit: true })).body).toMatchObject({ applied: true });
      expect(await state(goblin)).toMatchObject({ hpCurrent: 0, deathState: 'none' });
    }
    expect((await f.resolve(f.heroId, hit, { commit: true })).body).toMatchObject({ applied: true });
    expect(await state(f.heroId)).toMatchObject({ hpCurrent: 0, deathState: 'dying' });
  });

  it('leaves it down with the damage buttons too, and takes none of its Resolve', async () => {
    const f = await fight('starfinder-1e', { rpCurrent: 2, rpMax: 2 });
    const state = async (id: number) => (await db().select().from(combatants).where(eq(combatants.id, id)))[0];
    const creatures = [await f.add({ name: 'Goblin', hpMax: 6 }), await f.add({ kind: 'npc', name: 'Captain', hpMax: 6, ruleEntryId: await entry({ resolve: 3 }) })];
    for (const id of creatures) {
      const { rpCurrent } = await state(id);
      // To 0, again while it is down, and far past its maximum.
      for (const hpDelta of [-6, -1, -40]) {
        await f.patch(id, { hpDelta });
        expect(await state(id)).toMatchObject({ hpCurrent: 0, deathState: 'none', rpCurrent });
      }
    }
    const hit = { ...attack, cost: { slot: '' }, mode: 'save', save: { ability: 'DEX', dc: { kind: 'fixed', dc: 60 } }, outcomes: { failure: { damage: [{ flat: 20, type: 'fire' }] } } };
    expect((await f.resolve(creatures[1], hit, { commit: true })).body).toMatchObject({ applied: true });
    expect(await state(creatures[1])).toMatchObject({ hpCurrent: 0, deathState: 'none', rpCurrent: 3 });

    await f.patch(f.heroId, { hpDelta: -20 });
    expect(await state(f.heroId)).toMatchObject({ hpCurrent: 0, deathState: 'dying', rpCurrent: 2 });
    await f.patch(f.heroId, { hpDelta: -1 });
    expect(await state(f.heroId)).toMatchObject({ deathState: 'dying', rpCurrent: 1 });
    await f.patch(f.heroId, { hpDelta: -1 });
    expect(await state(f.heroId)).toMatchObject({ deathState: 'dead', rpCurrent: 0 });
  });

  it('keeps Stamina and Resolve on the sheet after a fight that a character joined without them', async () => {
    const f = await fight('starfinder-1e', { spCurrent: 4, spMax: 4, rpCurrent: 2, rpMax: 2 });
    // How party members joined before they brought these along.
    await db().update(combatants).set({ spCurrent: 0, spMax: 0, rpCurrent: 0, rpMax: 0 }).where(eq(combatants.id, f.heroId));
    await f.patch(f.heroId, { initiative: 10 });
    await f.patch(f.attacker, { initiative: 20 });
    expect((await http().post(`/api/v1/encounters/${f.encounterId}/start`).set(dm).send({})).status).toBe(201);
    await f.patch(f.heroId, { hpDelta: -1 });
    expect((await http().post(`/api/v1/encounters/${f.encounterId}/end`).set(dm).send({})).status).toBeLessThan(300);
    const [sheet] = (await http().get(`/api/v1/campaigns/${f.campaignId}/characters`).set(dm)).body;
    expect(sheet).toMatchObject({ hpCurrent: 19, spCurrent: 4, spMax: 4, rpCurrent: 2, rpMax: 2 });
  });

  it('reads Open Legend Guard and descending armor class', async () => {
    const legend = await fight('open-legend');
    const guard = await legend.add({ ruleEntryId: await entry({ defenses: { guard: 14 }, hp: 20 }) });
    expect(await legend.vs(guard)).toBe(14);
    await legend.patch(guard, { statblock: { ac: 11 } });
    expect(await legend.vs(guard)).toBe(11);
    expect(await legend.vs(await legend.add({ ruleEntryId: await entry({ ac: 13, hp: 20 }) }))).toBe(13);

    const osr = await fight('basic-fantasy');
    expect(await osr.vs(await osr.add({ statblock: { ac: 4 } }))).toBe(4);
  });

  it('does not show a player the armor class of a creature', async () => {
    const f = await fight('', { ac: 14 });
    const target = await f.add({ statblock: { ac: 18, notes: 'secret' } });
    await f.patch(f.heroId, { initiative: 20 });
    await f.patch(target, { initiative: 10 });
    await f.patch(f.attacker, { initiative: 5 });
    expect((await http().post(`/api/v1/encounters/${f.encounterId}/start`).set(dm).send({})).status).toBe(201);

    const res = await http()
      .post(`/api/v1/encounters/${f.encounterId}/actions/resolve`)
      .set(player)
      .send({ actorCombatantId: f.heroId, spec: attack, targetIds: [target], commit: true });
    expect(res.status).toBe(200);
    expect(res.body.applied).toBe(true);
    expect(res.body.resolution.targets[0]).toMatchObject({ vsValue: null, dmText: '' });
    expect(res.body.resolution.dmSummary).toBe('');
    expect(res.body.resolution.playerSummary).not.toBe('');

    const events = `/api/v1/encounters/${f.encounterId}/events`;
    const seenByPlayer = await http().get(events).set(player);
    expect(seenByPlayer.status).toBe(200);
    expect(JSON.stringify(seenByPlayer.body)).not.toMatch(/vsValue|dmText|AC 18/);
    expect(JSON.stringify((await http().get(events).set(dm)).body)).toMatch(/"vsValue":18/);
  });

  it('drops a filled-in 10 when importing an export made before armor class could be unset', async () => {
    const f = await fight();
    const source = await entry({ armor_class: 17 });
    const save = async (name: string, statblock: Record<string, unknown>, sourceRuleEntryId?: number) =>
      expect(
        (await http().post(`/api/v1/campaigns/${f.campaignId}/library/monsters`).set(dm).send({ name, statblock, sourceRuleEntryId })).status,
      ).toBe(201);
    await save('Copied', { ac: 10 }, source);
    await save('Edited', { ac: 12 }, source);
    await save('Handmade', { ac: 10 });
    const exported = (await http().get(`/api/v1/campaigns/${f.campaignId}/export`).set(dm)).body;
    expect(exported.schemaVersion).toBe(CURRENT_SCHEMA_REVISION);

    const importedArmor = async (doc: Record<string, unknown>) => {
      const res = await http().post('/api/v1/campaigns/import').set(dm).send(doc);
      expect(res.status).toBe(201);
      const list = await http().get(`/api/v1/campaigns/${res.body.id}/library/monsters`).set(dm);
      return Object.fromEntries((list.body as Array<{ name: string; statblock: { ac: number | null } }>).map((m) => [m.name, m.statblock.ac]));
    };
    // A current export says so, so its 10 was stated by someone and is kept.
    expect(await importedArmor(exported)).toEqual({ Copied: 10, Edited: 12, Handmade: 10 });
    const { schemaVersion: _added, ...older } = exported;
    expect(await importedArmor(older)).toEqual({ Copied: null, Edited: 12, Handmade: 10 });
  });
});
