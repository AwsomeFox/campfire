import request from 'supertest';
import { asc, eq } from 'drizzle-orm';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestAppNoDevAuth, closeTestApp, type TestAppContext } from './test-app';
import { DB, openDatabase, type DrizzleDb } from '../src/db/db.module';
import { diceRolls, encounterEvents } from '../src/db/schema';

/**
 * A quick roll for no creature is logged under the name of whoever made it: in the dice log as `actor` and in
 * front of `label`, in the fight log as `actor`. The names follow the account; those of creatures stay.
 */
describe('quick rolls follow the name of the account (e2e)', () => {
  let ctx: TestAppContext;
  let owner: ReturnType<typeof request.agent>;
  let dana: ReturnType<typeof request.agent>;
  let pat: ReturnType<typeof request.agent>;
  let campaignId: number;
  let danaId: number;
  let patId: number;

  const logs = () => {
    const db = ctx.app.get<DrizzleDb>(DB);
    return {
      dice: db.select().from(diceRolls).where(eq(diceRolls.campaignId, campaignId)).orderBy(asc(diceRolls.id)).all()
        .map((roll) => [roll.rollerName, roll.actor, roll.label]),
      fight: db.select().from(encounterEvents).where(eq(encounterEvents.type, 'roll')).orderBy(asc(encounterEvents.id)).all()
        .map((event) => event.actor),
    };
  };

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    const server = ctx.app.getHttpServer();
    const agent = async (username: string) => {
      const session = request.agent(server);
      await session.post('/api/v1/auth/login').send({ username, password: 'some-password-1' }).expect(201);
      return session;
    };
    owner = request.agent(server);
    await owner.post('/api/v1/auth/setup').send({ username: 'owner', password: 'some-password-1' }).expect(201);
    const user = async (username: string, displayName: string) =>
      (await owner.post('/api/v1/users').send({ username, displayName, password: 'some-password-1', serverRole: 'user' }).expect(201)).body.id as number;
    danaId = await user('dana', 'Dana');
    patId = await user('pat', 'Pat');
    campaignId = (await owner.post('/api/v1/campaigns').send({ name: 'Names' }).expect(201)).body.id;
    await owner.post(`/api/v1/campaigns/${campaignId}/members`).send({ userId: danaId, role: 'dm' }).expect(201);
    await owner.post(`/api/v1/campaigns/${campaignId}/members`).send({ userId: patId, role: 'player' }).expect(201);
    [dana, pat] = [await agent('dana'), await agent('pat')];

    const { id } = (await dana.post(`/api/v1/campaigns/${campaignId}/encounters`).send({ name: 'Bridge', hidden: false }).expect(201)).body;
    // A creature that is called like the DM.
    const creature = await dana.post(`/api/v1/encounters/${id}/combatants`).send({ kind: 'monster', name: 'Dana', hpMax: 9 }).expect(201);
    const roll = (who: typeof dana, body: object) =>
      who.post(`/api/v1/encounters/${id}/quick-roll`).send({ actionName: 'Shove', kind: 'to-hit', expr: '+3', ...body }).expect(201);
    await roll(pat, {});
    await roll(dana, { kind: 'damage', expr: '1d6' });
    await roll(dana, { actorName: 'Fire trap' });
    await roll(dana, { combatantId: creature.body.id });
    // Before 0.16.1 a dice roll did not say which creature it was for.
    ctx.app.get<DrizzleDb>(DB).update(diceRolls).set({ combatantId: null, kind: null }).run();
  });
  afterAll(async () => {
    if (ctx) await closeTestApp(ctx);
  });

  const expected = (danaNow: string, patNow: string) => ({
    dice: [
      [patNow, patNow, `${patNow} · Shove (to-hit)`],
      [danaNow, danaNow, `${danaNow} · Shove (damage)`],
      [danaNow, 'Fire trap', 'Fire trap · Shove (to-hit)'],
      [danaNow, 'Dana', 'Dana · Shove (to-hit)'],
    ],
    fight: [patNow, danaNow, 'Fire trap', 'Dana'],
  });

  it('when it is renamed, also a second time', async () => {
    expect(logs()).toEqual(expected('Dana', 'Pat'));
    await dana.patch('/api/v1/me/preferences').send({ displayName: 'Dana the Great' }).expect(200);
    await pat.patch('/api/v1/me/preferences').send({ displayName: 'P · 100% "x"' }).expect(200);
    expect(logs()).toEqual(expected('Dana the Great', 'P · 100% "x"'));
    await pat.patch('/api/v1/me/preferences').send({ displayName: 'سالم' }).expect(200);
    expect(logs()).toEqual(expected('Dana the Great', 'سالم'));
  });

  it('but not a name the DM typed, also when the account takes that name for a while', async () => {
    for (const displayName of ['Fire trap', 'Dana', 'Fire trap']) {
      await dana.patch('/api/v1/me/preferences').send({ displayName }).expect(200);
      expect(logs()).toEqual(expected(displayName, 'سالم'));
    }
  });

  it('when it is deleted', async () => {
    await owner.delete(`/api/v1/users/${patId}`).expect(204);
    await owner.delete(`/api/v1/users/${danaId}`).expect(204);
    expect(logs()).toEqual(expected('Deleted user', 'Deleted user'));
  });
});

it('an upgrade repairs the quick rolls of accounts that were renamed or deleted before', () => {
  const dir = mkdtempSync(join(tmpdir(), 'campfire-migration-'));
  try {
    const { sqlite } = openDatabase(dir);
    sqlite.pragma('foreign_keys = OFF');
    sqlite.exec("DELETE FROM __migrations WHERE name = '0197_quick_roll_names_of_accounts'");
    sqlite.exec(`INSERT INTO users (id, username, display_name, password_hash, server_role, created_at, updated_at) VALUES (1, 'robin', 'New Name', '', 'user', '', '')`);
    const addEvent = sqlite.prepare(`
      INSERT INTO encounter_events (encounter_id, type, phase, actor, actor_id, performed_by_json, metadata_json, created_at)
      VALUES (1, 'roll', 'roll', @actor, @actorId, json_object('userId', @userId, 'role', @role), json_object('actionName', 'Shove', 'kind', 'to-hit', 'total', @total), '')`);
    const addRoll = sqlite.prepare(`
      INSERT INTO dice_rolls (campaign_id, encounter_id, roller_user_id, expr, actor, label, total, created_at)
      VALUES (1, 1, @userId, '1d20', @actor, @actor || ' · Shove (to-hit)', @total, '')`);
    // [who rolled, as what, under which name, for which creature] and what it should say after the upgrade.
    const cases: Array<[string, string, string, number | null, string]> = [
      ['1', 'player', 'Old Name', null, 'New Name'],
      ['1', 'dm', 'Old Name', null, 'New Name'], // known from the roll as a player
      ['1', 'dm', 'robin', null, 'New Name'],
      ['1', 'dm', 'Goblin', null, 'Goblin'],
      ['1', 'player', 'Old Name', 7, 'Old Name'], // a character of that name
      ['2', 'player', 'Gone', null, 'Deleted user'],
      ['proxy-user', 'player', 'Proxy', null, 'Proxy'], // no account of this server
    ];
    cases.forEach(([userId, role, actor, actorId], total) => {
      addEvent.run({ userId, role, actor, actorId, total });
      addRoll.run({ userId, actor, total });
    });
    sqlite.close();

    const upgraded = openDatabase(dir).sqlite;
    const names = cases.map((row) => row[4]);
    expect(upgraded.prepare('SELECT actor FROM encounter_events ORDER BY id').pluck().all()).toEqual(names);
    expect(upgraded.prepare('SELECT actor FROM dice_rolls ORDER BY id').pluck().all()).toEqual(names);
    expect(upgraded.prepare('SELECT label FROM dice_rolls ORDER BY id').pluck().all()).toEqual(names.map((name) => `${name} · Shove (to-hit)`));
    // The name that may be a creature's stays also when the account takes it later.
    expect(upgraded.prepare("SELECT actor FROM encounter_events WHERE json_extract(metadata_json, '$.typedName')").pluck().all()).toEqual(['Goblin']);
    upgraded.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
