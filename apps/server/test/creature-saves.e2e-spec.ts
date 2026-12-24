import crypto from 'node:crypto';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import type { ActionResolveResult, EncounterEvent, ResolvedTarget } from '@campfire/schema';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import open5e from './fixtures/open5e-srd-5.2-creatures.json';
import { DB, type DrizzleDb } from '../src/db/db.module';
import { campaigns, ruleEntries, rulePacks } from '../src/db/schema';
import { mapCreature } from '../src/modules/rules/open5e-importer';
import { closeTestApp, createTestAppNoDevAuth, type TestAppContext } from './test-app';

type Role = 'dm' | 'player';
const PASSWORD = 'saves-password-1';
const FACE = 10;

const saveAction = (ability: string, mode = 'save') => ({
  name: `${ability} ${mode}`,
  kind: 'spell',
  spec: {
    mode,
    save: { ability, dc: { kind: 'fixed', dc: 30 } },
    cost: { slot: '' },
    targets: { count: 1, allow: 'any' },
    outcomes: { failure: { damage: [{ flat: 1, type: 'fire' }] } },
  },
});

/** An action asks a creature for a saving throw: the creature's own numbers must count. */
describe('creature saving throws (e2e, REST + MCP)', () => {
  let ctx: TestAppContext;
  let db: DrizzleDb;
  let packId: number;
  let playerUserId: number;
  const tokens = {} as Record<Role, string>;
  const clients = {} as Record<Role, Client>;
  const ts = new Date().toISOString();

  const rest = async (role: Role, method: 'get' | 'post' | 'patch' | 'delete', path: string, body?: object): Promise<unknown> => {
    const res = await request(ctx.app.getHttpServer())[method](`/api/v1${path}`).set('Authorization', `Bearer ${tokens[role]}`).send(body);
    if (res.status >= 300) throw new Error(JSON.stringify(res.body));
    return res.body;
  };
  const patch = (path: string, body: object): Promise<unknown> => rest('dm', 'patch', path, body);
  const mcp = async (role: Role, name: string, args: Record<string, unknown>): Promise<unknown> => {
    const res = (await clients[role].callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
    if (res.isError) throw new Error(res.content[0].text);
    return JSON.parse(res.content[0].text);
  };
  const surfaces: Array<[string, (role: Role, encounterId: number, body: object) => Promise<ActionResolveResult>]> = [
    ['REST', async (role, encounterId, body) => (await rest(role, 'post', `/encounters/${encounterId}/actions/resolve`, body)) as ActionResolveResult],
    ['MCP', async (role, encounterId, body) => (await mcp(role, 'resolve_action', { encounterId, ...body })) as ActionResolveResult],
  ];

  const id = async (reply: Promise<unknown>): Promise<number> => ((await reply) as { id: number }).id;
  const entry = async (name: string, data: object | string): Promise<number> => {
    const [row] = await db
      .insert(ruleEntries)
      .values({ packId, slug: name.toLowerCase(), type: 'monster', name, dataJson: typeof data === 'string' ? data : JSON.stringify(data), createdAt: ts, updatedAt: ts })
      .returning();
    return row.id;
  };
  const fight = async (ruleSystem: string): Promise<{ campaignId: number; encounterId: number; casterId: number }> => {
    const campaignId = await id(rest('dm', 'post', '/campaigns', { name: ruleSystem }));
    await db.update(campaigns).set({ ruleSystem }).where(eq(campaigns.id, campaignId));
    const encounterId = await id(rest('dm', 'post', `/campaigns/${campaignId}/encounters`, { name: 'Fight', hidden: false }));
    return { campaignId, encounterId, casterId: await add(encounterId, { name: 'Caster' }) };
  };
  const add = (encounterId: number, body: object): Promise<number> =>
    id(rest('dm', 'post', `/encounters/${encounterId}/combatants`, { kind: 'monster', name: 'Creature', hpMax: 40, ...body }));

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    db = ctx.app.get<DrizzleDb>(DB);
    await ctx.app.listen(0);
    const server = ctx.app.getHttpServer();
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const [pack] = await db.insert(rulePacks).values({ slug: 'open5e-srd', name: 'Open5e', installedAt: ts }).returning();
    packId = pack.id;

    const dm = request.agent(server);
    await dm.post('/api/v1/auth/setup').send({ username: 'saves-dm', password: PASSWORD });
    tokens.dm = (await dm.post('/api/v1/tokens').send({ name: 'dm', scope: 'dm', writeScope: 'direct' })).body.token;
    playerUserId = (await dm.post('/api/v1/users').send({ username: 'saves-player', password: PASSWORD, serverRole: 'user' })).body.id;
    const player = request.agent(server);
    await player.post('/api/v1/auth/login').send({ username: 'saves-player', password: PASSWORD });
    tokens.player = (await player.post('/api/v1/tokens').send({ name: 'player', scope: 'player', writeScope: 'direct' })).body.token;
    for (const role of ['dm', 'player'] as const) {
      clients[role] = new Client({ name: `saves-${role}`, version: '0.0.1' });
      await clients[role].connect(
        new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${tokens[role]}` } } }),
      );
    }
  });
  beforeEach(() => {
    (jest.spyOn(crypto, 'randomInt') as unknown as jest.Mock).mockImplementation(() => FACE);
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    for (const client of Object.values(clients)) await client.close();
    await closeTestApp(ctx);
  });

  /** The bonus each surface adds to the save. */
  async function bonuses(at: { encounterId: number; casterId: number }, targetId: number, ability: string, mode?: string): Promise<number[]> {
    const out: number[] = [];
    for (const [, resolve] of surfaces) {
      const { spec } = saveAction(ability, mode);
      const { resolution } = await resolve('dm', at.encounterId, { actorCombatantId: at.casterId, spec, targetIds: [targetId] });
      out.push(resolution.targets[0].saveTotal! - FACE);
    }
    return out;
  }

  describe('D&D 5e', () => {
    let at: Awaited<ReturnType<typeof fight>>;
    let assassin: number;
    beforeAll(async () => {
      at = await fight('open5e-srd');
      const row = (open5e.results as Array<Record<string, unknown>>).find((r) => r.name === 'Assassin')!;
      assassin = await entry('Assassin', mapCreature(row).dataJson!);
    });

    it('uses the ability scores of a hand-made creature', async () => {
      const target = await add(at.encounterId, { statblock: { abilityScores: { DEX: 18, WIS: 6 } } });
      expect(await bonuses(at, target, 'DEX')).toEqual([4, 4]);
      expect(await bonuses(at, target, 'wisdom')).toEqual([-2, -2]);
      // Not stated: no bonus is made up.
      expect(await bonuses(at, target, 'CON')).toEqual([0, 0]);
    });

    it('uses the save bonus printed for an imported monster before its ability', async () => {
      const target = await add(at.encounterId, { ruleEntryId: assassin });
      expect(await bonuses(at, target, 'DEX')).toEqual([7, 7]); // DEX 18 is only +4
      expect(await bonuses(at, target, 'STR')).toEqual([0, 0]);
      // An ability check does not use a save bonus.
      expect(await bonuses(at, target, 'DEX', 'check')).toEqual([4, 4]);
    });

    it('uses the ability of an imported monster that prints no save', async () => {
      const target = await add(at.encounterId, { ruleEntryId: await entry('Plain', { abilityScores: { strength: 16, dexterity: 14 } }) });
      expect(await bonuses(at, target, 'DEX')).toEqual([2, 2]);
    });

    it('uses the edited ability of an imported monster, and its printed saves', async () => {
      const plain = await entry('Edited', { abilityScores: { strength: 16, dexterity: 14 }, saves: { wisdom: 5 } });
      const target = await add(at.encounterId, { ruleEntryId: plain, statblock: { abilityScores: { DEX: 20, WIS: 10 } } });
      expect(await bonuses(at, target, 'DEX')).toEqual([5, 5]);
      expect(await bonuses(at, target, 'WIS')).toEqual([5, 5]);
    });

    it('still rolls +0 for a creature without a statblock', async () => {
      expect(await bonuses(at, await add(at.encounterId, {}), 'DEX')).toEqual([0, 0]);
    });

    it('lists the same ability check for the hand-made creature on the fight page', async () => {
      const target = await add(at.encounterId, { statblock: { abilityScores: { DEX: 18 } } });
      const dex = expect.objectContaining({ id: 'ability:DEX', modifier: 4 });
      expect(await rest('dm', 'get', `/encounters/${at.encounterId}/combatants/${target}/checks`)).toContainEqual(dex);
      expect(await mcp('dm', 'list_creature_checks', { encounterId: at.encounterId, combatantId: target })).toContainEqual(dex);
    });
  });

  it('Pathfinder 2e: reads Reflex, Fortitude and Will, and modifiers as modifiers', async () => {
    const at = await fight('pf2e');
    const imported = await add(at.encounterId, {
      ruleEntryId: await entry('Pathfinder', { abilityMods: { strength: 3, dexterity: 4, wisdom: 1 }, saves: { fortitude: 8, reflex: 10 }, perception: 6 }),
    });
    expect(await bonuses(at, imported, 'DEX')).toEqual([10, 10]);
    expect(await bonuses(at, imported, 'Reflex')).toEqual([10, 10]);
    expect(await bonuses(at, imported, 'CON')).toEqual([8, 8]);
    expect(await bonuses(at, imported, 'Will')).toEqual([1, 1]);
    expect(await bonuses(at, imported, 'perception', 'check')).toEqual([6, 6]);
    const own = await add(at.encounterId, { statblock: { abilityScores: { DEX: 18 } } });
    expect(await bonuses(at, own, 'Reflex')).toEqual([4, 4]);
  });

  it('Open Legend: uses its own attributes and ignores d20 ability scores', async () => {
    const at = await fight('open-legend-srd');
    const imported = await add(at.encounterId, { ruleEntryId: await entry('Legend', { attributes: { agility: 5, will: 3 } }) });
    expect(await bonuses(at, imported, 'AGILITY')).toEqual([5, 5]);
    expect(await bonuses(at, imported, 'WILL')).toEqual([3, 3]);
    // The default scores of a hand-made creature are all 10, which is no Open Legend bonus.
    const own = await add(at.encounterId, { statblock: { actions: [] } });
    expect(await bonuses(at, own, 'DEX')).toEqual([0, 0]);
  });

  it('B/X: a save target number is not a bonus', async () => {
    const at = await fight('basic-fantasy');
    const target = await add(at.encounterId, { ruleEntryId: await entry('Ogre', { abilityScores: { dexterity: 10 }, saves: { death: 12 } }) });
    expect(await bonuses(at, target, 'Death')).toEqual([0, 0]);
  });

  it('a player sees whether the creature saved, never its save total', async () => {
    const at = await fight('open5e-srd');
    await rest('dm', 'post', `/campaigns/${at.campaignId}/members`, { userId: playerUserId, role: 'player' });
    await rest('dm', 'post', `/campaigns/${at.campaignId}/characters`, {
      name: 'Hero',
      hpCurrent: 40,
      hpMax: 40,
      stats: { DEX: 14 },
      ownerUserId: String(playerUserId),
      actions: [{ ...saveAction('DEX'), name: 'Flame' }],
    });
    await rest('dm', 'post', `/campaigns/${at.campaignId}/characters`, { name: 'Friend', hpCurrent: 40, hpMax: 40, stats: { DEX: 14 } });
    const encounterId = await id(rest('dm', 'post', `/campaigns/${at.campaignId}/encounters`, { name: 'Secrets', hidden: false }));
    const { combatants } = (await rest('dm', 'get', `/encounters/${encounterId}`)) as { combatants: Array<{ id: number; name: string }> };
    const heroId = combatants.find((c) => c.name === 'Hero')!.id;
    const friendId = combatants.find((c) => c.name === 'Friend')!.id;
    const npcId = await id(rest('dm', 'post', `/campaigns/${at.campaignId}/npcs`, { name: 'Vexara', hidden: true }));
    const statblock = { abilityScores: { DEX: 18 } };
    const creatures = [await add(encounterId, { statblock }), await add(encounterId, { kind: 'npc', npcId, statblock })];

    await patch(`/encounters/${encounterId}/combatants/${heroId}`, { initiative: 20 });
    for (const other of [friendId, ...creatures]) await patch(`/encounters/${encounterId}/combatants/${other}`, { initiative: 5 });
    await rest('dm', 'post', `/encounters/${encounterId}/start`, {});

    const seen: Array<Partial<ResolvedTarget>> = [];
    for (const [, resolve] of surfaces) {
      for (const targetId of creatures) {
        const { resolution } = await resolve('player', encounterId, { actorCombatantId: heroId, actionName: 'Flame', targetIds: [targetId], commit: true });
        seen.push(resolution.targets[0]);
      }
    }
    for (const target of seen) expect(target).toMatchObject({ outcome: 'failure', naturalRoll: FACE, saveTotal: null, dmText: '' });
    // The party's own total stays readable.
    const [friend] = (await surfaces[0][1]('player', encounterId, { actorCombatantId: heroId, actionName: 'Flame', targetIds: [friendId], commit: true })).resolution.targets;
    expect(friend.saveTotal).toBe(FACE + 2);

    const logs = async (role: Role): Promise<EncounterEvent[][]> => [
      (await rest(role, 'get', `/encounters/${encounterId}/events`)) as EncounterEvent[],
      (await mcp(role, 'list_encounter_events', { encounterId })) as EncounterEvent[],
    ];
    const totals = (events: EncounterEvent[]) => events.filter((e) => e.metadata.saveTotal != null).map((e) => [e.targetId, e.metadata.saveTotal]);
    for (const events of await logs('player')) expect(totals(events)).toEqual([[friendId, FACE + 2]]);
    for (const events of await logs('dm')) expect(totals(events)).toContainEqual([creatures[1], FACE + 4]);
    // Nothing links a removed creature to its kind any more, so its total stays hidden.
    await rest('dm', 'delete', `/encounters/${encounterId}/combatants/${creatures[1]}`);
    for (const events of await logs('player')) expect(totals(events)).toEqual([[friendId, FACE + 2]]);
  });
});
