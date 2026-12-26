import crypto from 'node:crypto';
import request from 'supertest';
import type { ActionResolveResult, ActionUndoToken, Combatant, UsableAction } from '@campfire/schema';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import srd51 from './fixtures/open5e-srd-5.1-creatures.json';
import open5e from './fixtures/open5e-srd-5.2-creatures.json';
import { DB, type DrizzleDb } from '../src/db/db.module';
import { ruleEntries, rulePacks } from '../src/db/schema';
import { ActionResolverService } from '../src/modules/encounters/action-resolver.service';
import { mapCreature } from '../src/modules/rules/open5e-importer';
import { closeTestApp, createTestAppNoDevAuth, type TestAppContext } from './test-app';

type Role = 'dm' | 'player';
const PASSWORD = 'area-password-1';
/** Every d20 shows 3. Other dice show 1, 2, 3, … in turn, so that two rolls differ: the first 12d8 is 46, the second 62. */
const D20 = 3;

/** Issue #2308: a save action covers an area (`targets.count` 0) and may be aimed at any number of targets. */
describe('save actions aimed at several targets (e2e, REST + MCP)', () => {
  let ctx: TestAppContext;
  const tokens = {} as Record<Role, string>;
  let dmClient: Client;
  let encounterId: number;
  let dragon: number;
  let ghost: number;
  let lich: number;
  const heroes = {} as Record<'slow' | 'quick' | 'resistant' | 'away', number>;

  const rest = async <T = { id: number }>(role: Role, method: 'get' | 'post' | 'patch', path: string, body?: object): Promise<T> => {
    const res = await request(ctx.app.getHttpServer())[method](`/api/v1${path}`).set('Authorization', `Bearer ${tokens[role]}`).send(body);
    if (res.status >= 300) throw new Error(JSON.stringify(res.body));
    return res.body as T;
  };
  const mcp = async <T>(name: string, args: Record<string, unknown>): Promise<T> => {
    const res = (await dmClient.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
    if (res.isError) throw new Error(res.content[0].text);
    return JSON.parse(res.content[0].text) as T;
  };
  type Applied = { undoToken: ActionUndoToken };
  const surfaces = {
    REST: {
      resolve: (body: object) => rest<ActionResolveResult>('dm', 'post', `/encounters/${encounterId}/actions/resolve`, body),
      apply: (chainId: string) => rest<Applied>('dm', 'post', `/encounters/${encounterId}/actions/apply`, { chainId }),
      undo: (token: ActionUndoToken) => rest('dm', 'post', `/encounters/${encounterId}/actions/undo`, token),
    },
    MCP: {
      resolve: (body: object) => mcp<ActionResolveResult>('resolve_action', { encounterId, ...body }),
      apply: (chainId: string) => mcp<Applied>('apply_action', { encounterId, chainId }),
      undo: (token: ActionUndoToken) => mcp('undo_action', { ...token }),
    },
  };

  const fighters = async () => (await rest<{ combatants: Combatant[] }>('dm', 'get', `/encounters/${encounterId}`)).combatants;
  const hp = async (): Promise<Record<string, number | null>> => {
    const rows = await fighters();
    return Object.fromEntries(Object.entries(heroes).map(([name, id]) => [name, rows.find((c) => c.id === id)!.hpCurrent]));
  };
  const breath = async (): Promise<UsableAction> =>
    (await rest<UsableAction[]>('dm', 'get', `/encounters/${encounterId}/combatants/${dragon}/actions`)).find((a) => a.name === 'Acid Breath')!;
  const FULL = { slow: 60, quick: 60, resistant: 60, away: 60 };

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    await ctx.app.listen(0);
    const server = ctx.app.getHttpServer();
    const dm = request.agent(server);
    await dm.post('/api/v1/auth/setup').send({ username: 'area-dm', password: PASSWORD });
    tokens.dm = (await dm.post('/api/v1/tokens').send({ name: 'dm', scope: 'dm', writeScope: 'direct' })).body.token;
    const playerUserId = (await dm.post('/api/v1/users').send({ username: 'area-player', password: PASSWORD, serverRole: 'user' })).body.id;
    const player = request.agent(server);
    await player.post('/api/v1/auth/login').send({ username: 'area-player', password: PASSWORD });
    tokens.player = (await player.post('/api/v1/tokens').send({ name: 'player', scope: 'player', writeScope: 'direct' })).body.token;
    dmClient = new Client({ name: 'area-dm', version: '0.0.1' });
    await dmClient.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${tokens.dm}` } },
      }),
    );

    const db = ctx.app.get<DrizzleDb>(DB);
    const ts = new Date().toISOString();
    const [pack] = await db.insert(rulePacks).values({ slug: 'open5e-srd', name: 'Open5e', installedAt: ts }).returning();
    const imported = async (rows: unknown[], creature: string): Promise<number> => {
      const { name, dataJson } = mapCreature((rows as Array<Record<string, unknown>>).find((row) => row.name === creature)!);
      const [entry] = await db
        .insert(ruleEntries)
        .values({ packId: pack.id, slug: creature, type: 'monster', name, dataJson: dataJson!, createdAt: ts, updatedAt: ts })
        .returning();
      return entry.id;
    };

    const { id: campaignId } = await rest('dm', 'post', '/campaigns', { name: 'Breath', ruleSystem: 'open5e-srd' });
    await rest('dm', 'post', `/campaigns/${campaignId}/members`, { userId: playerUserId, role: 'player' });
    encounterId = (await rest('dm', 'post', `/campaigns/${campaignId}/encounters`, { name: 'Lair', hidden: false })).id;
    const hero = async (heroName: string, sheet: object = {}): Promise<number> => {
      const { id: characterId } = await rest('dm', 'post', `/campaigns/${campaignId}/characters`, { name: heroName, ac: 12, hpCurrent: 60, hpMax: 60, ...sheet });
      return (await rest('dm', 'post', `/encounters/${encounterId}/combatants`, { kind: 'character', characterId })).id;
    };
    heroes.slow = await hero('Slow', {
      ownerUserId: String(playerUserId),
      actions: [
        {
          name: 'Burning Hands',
          kind: 'spell',
          spec: {
            mode: 'save',
            save: { ability: 'DEX', dc: { kind: 'fixed', dc: 30 } },
            uses: { spellLevel: 1 },
            targets: { count: 0, allow: 'enemy' },
            outcomes: { failure: { damage: [{ flat: 5, type: 'fire' }] }, success: { halfDamage: true } },
          },
        },
      ],
      spellSlots: { '1': { max: 2, used: 0 } },
    });
    heroes.quick = await hero('Quick', { level: 20, stats: { DEX: 30 }, saveProficiencies: ['DEX'] });
    heroes.resistant = await hero('Resistant', { resistances: ['acid'] });
    heroes.away = await hero('Away');
    dragon = (await rest('dm', 'post', `/encounters/${encounterId}/combatants`, { kind: 'monster', ruleEntryId: await imported(open5e.results, 'Adult Black Dragon') })).id;
    lich = (await rest('dm', 'post', `/encounters/${encounterId}/combatants`, { kind: 'monster', ruleEntryId: await imported(srd51.results, 'Lich') })).id;
    // A creature that carries its own copy of the action, as running fights already do.
    const wail = {
      name: 'Horrifying Visage',
      kind: 'action',
      spec: {
        mode: 'save',
        save: { ability: 'WIS', dc: { kind: 'fixed', dc: 30 } },
        targets: { count: 0, allow: 'enemy' },
        outcomes: { failure: { effects: [{ condition: 'frightened', rounds: 10 }] } },
      },
    };
    ghost = (await rest('dm', 'post', `/encounters/${encounterId}/combatants`, { kind: 'monster', name: 'Ghost', hpMax: 40, statblock: { ac: 11, actions: [wail] } })).id;
    for (const [index, id] of [heroes.slow, dragon, ghost, lich, heroes.quick, heroes.resistant, heroes.away].entries()) {
      await rest('dm', 'patch', `/encounters/${encounterId}/combatants/${id}`, { initiative: 20 - index });
    }
    await rest('dm', 'post', `/encounters/${encounterId}/start`, {});
  });
  beforeEach(() => {
    let rolled = 0;
    (jest.spyOn(crypto, 'randomInt') as unknown as jest.Mock).mockImplementation((_min: number, end: number) => (end === 21 ? D20 : (rolled++ % (end - 1)) + 1));
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    await dmClient.close();
    await closeTestApp(ctx);
  });

  describe.each(['REST', 'MCP'] as const)('%s', (surface) => {
    const api = surfaces[surface];

    it('an imported breath hurts each chosen target by its own save, and undo gives everything back', async () => {
      const action = await breath();
      expect(action.spec!.targets).toEqual({ count: 0, allow: 'enemy' });
      const targetIds = [heroes.slow, heroes.quick, heroes.resistant];
      const { resolution, chainId } = await api.resolve({ actorCombatantId: dragon, actionIndex: action.index, actionName: action.name, targetIds });
      expect(resolution.targets.map((t) => [t.name, t.outcome, t.totalDamage])).toEqual([
        ['Slow', 'failure', 46],
        ['Quick', 'success', 23],
        ['Resistant', 'failure', 23],
      ]);
      expect(await hp()).toEqual(FULL);
      expect((await breath()).uses).toMatchObject({ spent: 0 });

      const { undoToken } = await api.apply(chainId);
      expect(await hp()).toEqual({ slow: 14, quick: 37, resistant: 37, away: 60 });
      expect((await breath()).uses).toMatchObject({ spent: 1, available: 0 });

      await api.undo(undoToken);
      expect(await hp()).toEqual(FULL);
      expect((await breath()).uses).toMatchObject({ spent: 0, available: 1 });
    });

    it('each use of the breath has a roll of its own, the same for everyone in it', async () => {
      const use = async () => {
        const { resolution } = await api.resolve({ actorCombatantId: dragon, actionName: 'Acid Breath', targetIds: [heroes.slow, heroes.away] });
        return resolution.targets.map((t) => t.totalDamage);
      };
      expect(await use()).toEqual([46, 46]);
      expect(await use()).toEqual([62, 62]);
    });

    it('an attack on several separate targets rolls damage for each', async () => {
      const spec = {
        mode: 'attack',
        attack: { bonus: '+30' },
        targets: { count: 2, allow: 'enemy' },
        outcomes: { hit: { damage: [{ formula: '2d8', type: 'fire' }] } },
      };
      const { resolution } = await api.resolve({ actorCombatantId: dragon, spec, targetIds: [heroes.slow, heroes.away] });
      expect(resolution.targets.map((t) => t.totalDamage)).toEqual([3, 7]);
    });

    it('says before it is spent that an action without known consequences needs the DM', async () => {
      const { resolution, chainId } = await api.resolve({ actorCombatantId: lich, actionName: 'Frightening Gaze', targetIds: [heroes.slow] });
      expect(resolution.targets).toMatchObject([{ outcome: 'failure', totalDamage: 0, effects: [] }]);
      const words = 'Lich uses Frightening Gaze. This action has no automatic effect: the DM must read its text. | Slow: ';
      expect(resolution.playerSummary).toContain(words);
      expect(resolution.dmSummary).toContain('Lich · Frightening Gaze — no automatic effect, read the text of the action | Slow: ');
      // What the DM reads when an AI's use of the action waits for approval.
      const review = ctx.app
        .get(ActionResolverService)
        .reviewPendingResolution(encounterId, chainId, { results: [], undoneChainIds: [], turnChanges: 0, mayRestore: false });
      expect(review!.summary).toContain('no automatic effect, read the text of the action');

      const { undoToken } = await api.apply(chainId);
      const log = await rest<Array<{ metadata: { playerText?: string } | null }>>('dm', 'get', `/encounters/${encounterId}/events`);
      expect(JSON.stringify(log)).toContain(words);
      await api.undo(undoToken);
    });

    it('a gaze at one creature takes one target, and costs what it says', async () => {
      const gaze = { actorCombatantId: lich, actionName: 'Frightening Gaze' };
      await expect(api.resolve({ ...gaze, targetIds: [heroes.slow, heroes.away] })).rejects.toThrow('targets at most 1');
      const listed = (await rest<UsableAction[]>('dm', 'get', `/encounters/${encounterId}/combatants/${lich}/actions`)).filter((a) =>
        ['Frightening Gaze', 'Disrupt Life'].includes(a.name),
      );
      const facts = listed.map((a) => [a.name, a.spec!.targets.count, a.spec!.cost]);
      expect(facts).toEqual(
        expect.arrayContaining([
          ['Frightening Gaze', 1, { slot: 'legendary', count: 2 }],
          // "Each non-undead creature within 20 feet" stays an area.
          ['Disrupt Life', 0, { slot: 'legendary', count: 3 }],
        ]),
      );
    });

    it('says that nobody is affected before the breath is spent on nobody', async () => {
      const { resolution, chainId } = await api.resolve({ actorCombatantId: dragon, actionName: 'Acid Breath' });
      expect(resolution.playerSummary).toMatch(/uses Acid Breath\. Nobody is affected\.$/);
      expect(resolution.dmSummary).toMatch(/Acid Breath — nobody is affected$/);
      expect((await breath()).uses).toMatchObject({ spent: 0 });
      const { undoToken } = await api.apply(chainId);
      expect(await hp()).toEqual(FULL);
      expect((await breath()).uses).toMatchObject({ spent: 1 });
      await api.undo(undoToken);
    });

    it('a creature with its own copy of an action puts the condition on everyone chosen', async () => {
      const frightened = async () => (await fighters()).filter((c) => c.conditions.includes('frightened')).map((c) => c.id).sort();
      const { undoToken } = await api.resolve({ actorCombatantId: ghost, actionIndex: 0, targetIds: [heroes.slow, heroes.away], commit: true });
      expect(await frightened()).toEqual([heroes.slow, heroes.away].sort());
      await api.undo(undoToken!);
      expect(await frightened()).toEqual([]);
    });
  });

  it('a player hits several creatures with a save spell for one spell slot', async () => {
    const before = new Map((await fighters()).map((c) => [c.id, c.hpCurrent!]));
    const { resolution } = await rest<ActionResolveResult>('player', 'post', `/encounters/${encounterId}/actions/resolve`, {
      actorCombatantId: heroes.slow,
      actionIndex: 0,
      targetIds: [dragon, ghost],
      commit: true,
    });
    expect(resolution.spellLevelSpent).toBe(1);
    const after = new Map((await fighters()).map((c) => [c.id, c.hpCurrent!]));
    expect([dragon, ghost].map((id) => before.get(id)! - after.get(id)!)).toEqual([5, 5]);
  });
});
