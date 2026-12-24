import crypto from 'node:crypto';
import request from 'supertest';
import { expandStatblockActions, ruleSystemAdapter } from '@campfire/schema';
import { createTestApp, closeTestApp, type TestAppContext } from './test-app';
import { DB, type DrizzleDb } from '../src/db/db.module';
import { ruleEntries, rulePacks } from '../src/db/schema';
import { mapCreature } from '../src/modules/rules/open5e-importer';
import srdActions from './fixtures/open5e-srd-actions.json';

/**
 * Issue #2245 — damage the importer read from the rules text, seen as hit points in a fight.
 * The dice are fixed, so each result is the printed roll and nothing else.
 */
const dm = { 'x-dev-role': 'dm', 'x-dev-user': 'dm-1' };
const times = (n: number, face: number): number[] => Array<number>(n).fill(face);

describe('imported Open5e damage in an encounter (issue #2245)', () => {
  let ctx: TestAppContext;
  let encounterId: number;
  let packId: number;
  let heroId: number;

  const http = () => request(ctx.app.getHttpServer());
  const db = () => ctx.app.get<DrizzleDb>(DB);

  beforeAll(async () => {
    ctx = await createTestApp();
    const [pack] = await db().insert(rulePacks).values({ slug: 'open5e', name: 'Open5e', installedAt: new Date().toISOString() }).returning();
    packId = pack.id;
    const campaignId: number = (await http().post('/api/v1/campaigns').set(dm).send({ name: 'Imported Damage' })).body.id;
    await http().post(`/api/v1/campaigns/${campaignId}/characters`).set(dm).send({ name: 'Hero', stats: { DEX: 10 }, ac: 10, hpCurrent: 500, hpMax: 500 });
    const encounter = (await http().post(`/api/v1/campaigns/${campaignId}/encounters`).set(dm).send({ name: 'Fight' })).body;
    encounterId = encounter.id;
    heroId = encounter.combatants[0].id;
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(() => closeTestApp(ctx));

  const heroHp = async (): Promise<number> =>
    (await http().get(`/api/v1/encounters/${encounterId}`).set(dm)).body.combatants.find((c: { id: number }) => c.id === heroId).hpCurrent;

  it.each([
    ['SRD 5.1 save, failed', 'srd_adult-black-dragon/Acid Breath', [1, ...times(12, 5)], 60],
    ['SRD 5.1 save, succeeded', 'srd_adult-black-dragon/Acid Breath', [20, ...times(12, 5)], 30],
    ['SRD 5.2 save, failed', 'srd-2024_adult-black-dragon/Acid Breath', [1, ...times(12, 5)], 60],
    ['SRD 5.2 save, succeeded', 'srd-2024_adult-black-dragon/Acid Breath', [20, ...times(12, 5)], 30],
    ['save with more than 20 dice', 'srd-2024_ancient-red-dragon/Fire Breath', [1, ...times(26, 3)], 78],
    ['attack with extra damage', 'srd-2024_assassin/Shortsword', [15, 3, ...times(5, 2)], 3 + 4 + 10],
    ['attack for a fixed number', 'srd_rat/Bite', [15], 1],
    ['critical hit for a fixed number', 'srd_rat/Bite', [20], 1],
  ] as const)('%s', async (_what, key, dice, lost) => {
    const action = srdActions.actions[key];
    const slug = `${key}-${dice[0]}`;
    const { dataJson } = mapCreature({ key: slug, name: key, hit_points: 10, actions: [action] });
    const ts = new Date().toISOString();
    const [entry] = await db().insert(ruleEntries).values({ packId, slug, name: key, type: 'monster', dataJson, createdAt: ts, updatedAt: ts }).returning();
    const actor = await http().post(`/api/v1/encounters/${encounterId}/combatants`).set(dm).send({ kind: 'monster', name: 'Attacker', initMod: 0, ruleEntryId: entry.id });
    expect(actor.status).toBe(201);
    const before = await heroHp();

    const spy = jest.spyOn(crypto, 'randomInt') as unknown as jest.Mock;
    for (const face of dice) spy.mockImplementationOnce(() => face);
    const res = await http()
      .post(`/api/v1/encounters/${encounterId}/actions/resolve`)
      .set(dm)
      .send({ actorCombatantId: actor.body.id, actionName: action.name, targetIds: [heroId], commit: true });
    expect(res.status).toBe(200);
    expect(before - (await heroHp())).toBe(lost);
  });

  it.each([
    ['srd-2024_ancient-red-dragon/Fire Breath', times(26, 3), `20d6+6d6 (${times(26, 3).join(', ')}) = 78`],
    ['srd-2024_assassin/Shortsword', [3, ...times(5, 2)], '1d6+4+5d6 (3, 2, 2, 2, 2, 2) = 17: 7 Piercing + 10 Poison'],
    ['srd_rat/Bite', [], '+1 = 1'],
  ] as const)('the quick damage button of %s rolls the same damage', async (key, dice, breakdown) => {
    const { dataJson } = mapCreature({ key, name: key, hit_points: 10, actions: [srdActions.actions[key]] });
    const [action] = expandStatblockActions(JSON.parse(dataJson!), ruleSystemAdapter('open5e-srd'));
    const spy = jest.spyOn(crypto, 'randomInt') as unknown as jest.Mock;
    for (const face of dice) spy.mockImplementationOnce(() => face);
    const res = await http()
      .post(`/api/v1/encounters/${encounterId}/quick-roll`)
      .set(dm)
      .send({ actionName: action.name, kind: 'damage', expr: action.damage });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ breakdown, total: Number(/= (\d+)/.exec(breakdown)![1]), roll: { rolls: dice }, event: { detail: expect.stringContaining(breakdown) } });
  });
});
