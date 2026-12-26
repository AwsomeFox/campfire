import request from 'supertest';
import { eq } from 'drizzle-orm';
import type { ActionResolveResult, ActionUndoToken, Combatant, EncounterEvent } from '@campfire/schema';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { DB, type DrizzleDb } from '../src/db/db.module';
import { actionApplyChains } from '../src/db/schema';
import { closeTestApp, createTestAppNoDevAuth, type TestAppContext } from './test-app';

type Role = 'dm' | 'player';
type Applied = { undoToken: ActionUndoToken };
type Used = ActionResolveResult & Applied;
const PASSWORD = 'token-password-1';

// DC 21 against a +0 save always fails, so the outcome never depends on the dice.
const area = (name: string, outcome: object) => ({
  name,
  kind: 'spell',
  toHit: '',
  damage: '',
  notes: '',
  spec: {
    mode: 'save',
    save: { ability: 'DEX', dc: { kind: 'fixed', dc: 21 } },
    targets: { count: 0, allow: 'any' },
    cost: { slot: '', count: 0 },
    outcomes: { failure: outcome },
  },
});

/** An undo token tells a player no more about a creature than their view of the fight does. */
describe('the undo token and the log a player gets (e2e, REST + MCP)', () => {
  let ctx: TestAppContext;
  const tokens = {} as Record<Role, string>;
  let playerClient: Client;
  let playerUserId: number;
  let encounterId: number;
  let hero: number;
  let friend: number;
  let ogre: number;

  const rest = async <T = { id: number }>(role: Role, method: 'get' | 'post' | 'patch', path: string, body?: object): Promise<T> => {
    const res = await request(ctx.app.getHttpServer())[method](`/api/v1${path}`).set('Authorization', `Bearer ${tokens[role]}`).send(body);
    if (res.status >= 300) throw new Error(JSON.stringify(res.body));
    return res.body as T;
  };
  const mcp = async <T>(name: string, args: Record<string, unknown>): Promise<T> => {
    const res = (await playerClient.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
    if (res.isError) throw new Error(res.content[0].text);
    return JSON.parse(res.content[0].text) as T;
  };
  const surfaces = {
    REST: {
      resolve: (body: object) => rest<Used>('player', 'post', `/encounters/${encounterId}/actions/resolve`, body),
      apply: (chainId: string) => rest<Applied>('player', 'post', `/encounters/${encounterId}/actions/apply`, { chainId }),
      undo: (token: ActionUndoToken) => rest('player', 'post', `/encounters/${encounterId}/actions/undo`, token),
      log: () => rest<EncounterEvent[]>('player', 'get', `/encounters/${encounterId}/events`),
    },
    MCP: {
      resolve: (body: object) => mcp<Used>('resolve_action', { encounterId, ...body }),
      apply: (chainId: string) => mcp<Applied>('apply_action', { encounterId, chainId }),
      undo: (token: ActionUndoToken) => mcp('undo_action', { ...token }),
      log: () => mcp<EncounterEvent[]>('list_encounter_events', { encounterId }),
    },
  };

  const patchOgre = (body: object) => rest('dm', 'patch', `/encounters/${encounterId}/combatants/${ogre}`, body);
  const showHp = (monsterHpDisplay: string) => rest('dm', 'patch', `/encounters/${encounterId}`, { monsterHpDisplay });
  const ogreNow = async (): Promise<Combatant> =>
    (await rest<{ combatants: Combatant[] }>('dm', 'get', `/encounters/${encounterId}`)).combatants.find((c) => c.id === ogre)!;
  const useOn = (actionName: string, targetIds: number[], commit = true) => ({ actorCombatantId: hero, actionName, targetIds, commit });
  const targetsOf = ({ undoToken }: Applied): number[] => undoToken.targets.map((t) => t.combatantId);
  const storedTargets = (chainId: string): string =>
    ctx.app.get<DrizzleDb>(DB).select().from(actionApplyChains).where(eq(actionApplyChains.id, chainId)).get()!.targetsJson;

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    await ctx.app.listen(0);
    const server = ctx.app.getHttpServer();
    const dmAgent = request.agent(server);
    await dmAgent.post('/api/v1/auth/setup').send({ username: 'token-dm', password: PASSWORD });
    const campaignId = (await dmAgent.post('/api/v1/campaigns').send({ name: 'Undo tokens' })).body.id;
    tokens.dm = (await dmAgent.post('/api/v1/tokens').send({ name: 'dm', scope: 'dm', writeScope: 'direct' })).body.token;
    playerUserId = (await dmAgent.post('/api/v1/users').send({ username: 'token-player', password: PASSWORD, serverRole: 'user' })).body.id;
    await dmAgent.post(`/api/v1/campaigns/${campaignId}/members`).send({ userId: playerUserId, role: 'player' });
    const playerAgent = request.agent(server);
    await playerAgent.post('/api/v1/auth/login').send({ username: 'token-player', password: PASSWORD });
    tokens.player = (await playerAgent.post('/api/v1/tokens').send({ name: 'player', scope: 'player', writeScope: 'direct', campaignId })).body.token;
    playerClient = new Client({ name: 'token-player', version: '0.0.1' });
    const url = new URL(`http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`);
    await playerClient.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${tokens.player}` } } }));

    const addCharacter = (name: string, more: object) =>
      rest('dm', 'post', `/campaigns/${campaignId}/characters`, { name, ac: 12, hpCurrent: 40, hpMax: 40, ownerUserId: String(playerUserId), ...more });
    await addCharacter('Hero', {
      actions: [
        area('Spark', { damage: [{ flat: 3, type: 'fire' }], effects: [{ condition: 'prone' }] }),
        area('Meteor', { damage: [{ flat: 999, type: 'force' }] }),
        area('Mend', { healing: '1d4+400' }),
        area('Shield', { tempHp: '1d4+195' }),
      ],
    });
    await addCharacter('Friend', {});
    const encounter = await rest<{ id: number; combatants: Combatant[] }>('dm', 'post', `/campaigns/${campaignId}/encounters`, { name: 'Ogre', hidden: false });
    encounterId = encounter.id;
    hero = encounter.combatants.find((c) => c.name === 'Hero')!.id;
    friend = encounter.combatants.find((c) => c.name === 'Friend')!.id;
    for (const [id, initiative] of [[hero, 20], [friend, 15]]) {
      await rest('dm', 'patch', `/encounters/${encounterId}/combatants/${id}`, { initiative });
    }
    await rest('dm', 'post', `/encounters/${encounterId}/start`, {});
  });

  // A new ogre each time, because how often one has dropped counts for the whole fight.
  beforeEach(async () => {
    ogre = (await rest('dm', 'post', `/encounters/${encounterId}/combatants`, { kind: 'monster', name: 'Ogre', hpMax: 973 })).id;
    await rest('dm', 'post', `/encounters/${encounterId}/combatants/${ogre}/turn-state`, { concentration: 'Hold Person' });
    await patchOgre({ initiative: 10, hpSet: 737, hpTemp: 191 });
  });

  afterAll(async () => {
    await playerClient.close().catch(() => undefined);
    await closeTestApp(ctx);
  });

  const expectRestored = async () => expect(await ogreNow()).toMatchObject({ hpCurrent: 737, hpTemp: 191, conditions: [], deathState: 'none' });

  describe.each(['REST', 'MCP'] as const)('over %s', (surface) => {
    const player = surfaces[surface];

    it.each(['hidden', 'band'])('leaves out a creature whose hit points are not shown (%s), and still undoes the action', async (mode) => {
      await showHp(mode);
      const used = await player.resolve(useOn('Spark', [ogre, friend]));
      expect(targetsOf(used)).toEqual([friend]);
      expect(JSON.stringify(used)).not.toMatch(/737|191/);
      expect((await ogreNow()).hpTemp).toBe(188);
      await player.undo(used.undoToken);
      await expectRestored();

      // Look first, then use it. A repeat of the same request answers from the stored action.
      const { chainId } = await player.resolve(useOn('Spark', [ogre, friend], false));
      const first = await player.apply(chainId);
      const again = await player.apply(chainId);
      for (const reply of [first, again]) {
        expect(targetsOf(reply)).toEqual([friend]);
        expect(JSON.stringify(reply)).not.toMatch(/737|191/);
      }
      // A token from before the update still holds everything.
      const old = { ...again.undoToken, targets: JSON.parse(storedTargets(chainId)) } as ActionUndoToken;
      expect(old.targets.find((t) => t.combatantId === ogre)).toMatchObject({ hpBefore: 737, hpTempBefore: 191 });
      await player.undo(old);
      await expectRestored();
    });

    it('keeps a creature whose hit points are shown, without the concentration save it owes', async () => {
      // The first hit makes the ogre owe a save, which no player view shows.
      await patchOgre({ hpDelta: -3 });
      await patchOgre({ hpSet: 737, hpTemp: 191 });
      expect((await ogreNow()).turnState.pendingConcentrationChecks.length).toBeGreaterThan(0);
      const expectShown = async () => {
        const used = await player.resolve(useOn('Spark', [ogre]));
        expect(used.undoToken.targets).toMatchObject([{ combatantId: ogre, hpBefore: 737, hpTempBefore: 191 }]);
        expect(JSON.stringify(used)).not.toMatch(/"dc|\\"dc/);
        await player.undo(used.undoToken);
        await expectRestored();
      };
      await showHp('exact');
      await expectShown();
      await showHp('hidden');
      await patchOgre({ controllerUserId: playerUserId });
      await expectShown();
      await patchOgre({ controllerUserId: null });
    });

    it('logs what the action did to a creature, not what the creature had left', async () => {
      await showHp('hidden');
      const known = (await player.log()).at(-1)!.id;
      let healing = 0;
      for (const actionName of ['Meteor', 'Mend', 'Shield']) {
        const used = await player.resolve(useOn(actionName, [ogre]));
        healing += used.resolution.targets[0].healing;
        await player.undo(used.undoToken);
      }
      await expectRestored();
      const news = (await player.log()).filter((e) => e.id > known);
      expect(news.filter((e) => e.phase === 'consequence').map((e) => e.detail)).toEqual(['took 999 damage', 'dropped to 0 HP', `healed ${healing} HP`]);
      expect(news.find((e) => e.phase === 'ruling' && e.metadata.actionName === 'Shield')?.detail).toContain('temp HP');

      // The party's hit points are open to all, so their lines still tell what was lost.
      const used = await player.resolve(useOn('Meteor', [friend]));
      expect((await player.log()).filter((e) => e.phase === 'consequence').map((e) => e.detail)).toContain('took 40 damage');
      await player.undo(used.undoToken);
    });
  });

  it.each(['REST', 'MCP'] as const)('does not let use and undo search for the hit points of a creature (%s)', async (surface) => {
    const player = surfaces[surface];
    const hit = (flat: number) =>
      player.resolve({ actorCombatantId: hero, actionName: 'Probe', targetIds: [ogre], commit: true, spec: { ...area('Probe', { damage: [{ flat, type: 'force' }] }).spec } });
    await showHp('hidden');

    // One mistaken kill can be taken back, and so can any number of hits that leave it standing.
    for (const flat of [999, 100, 100]) {
      await player.undo((await hit(flat)).undoToken);
      await expectRestored();
    }
    // A second drop stays, also when the creature is healed first or an earlier hit is undone.
    const early = await hit(500);
    const late = await hit(500);
    await expect(player.undo(late.undoToken)).rejects.toThrow('ask the DM');
    await player.resolve(useOn('Mend', [ogre]));
    await expect(player.undo(late.undoToken)).rejects.toThrow('ask the DM');
    await expect(player.undo(early.undoToken)).rejects.toThrow('ask the DM');
    expect((await ogreNow()).hpCurrent).toBeGreaterThan(400);

    // Whoever may read the hit points can take it back, and so can the DM.
    await showHp('exact');
    await player.undo(late.undoToken);
    await showHp('hidden');
    await rest('dm', 'post', `/encounters/${encounterId}/actions/undo`, early.undoToken);
    await expectRestored();
  });

  it('logs what the DM entered for a creature, not what the creature had left', async () => {
    await showHp('hidden');
    const known = (await surfaces.REST.log()).at(-1)!.id;
    await patchOgre({ hpDelta: -5000 });
    await patchOgre({ hpDelta: 5000 });
    await patchOgre({ hpDelta: -9 });
    await patchOgre({ hpSet: 0 });
    await rest('dm', 'patch', `/encounters/${encounterId}/combatants/${friend}`, { hpDelta: -50 });
    await rest('dm', 'patch', `/encounters/${encounterId}/combatants/${friend}`, { hpDelta: 50 });
    const details = (await surfaces.REST.log()).filter((e) => e.id > known).map((e) => e.detail);
    expect(details.filter((d) => /took|healed|dropped/.test(d))).toEqual([
      'took 5000 damage',
      'dropped to 0 HP',
      'healed 5000 HP',
      'took 9 damage',
      'dropped to 0 HP',
      'took 40 damage',
      'healed 40 HP',
    ]);
  });

  it('gives the DM the whole token', async () => {
    await showHp('hidden');
    const used = await rest<Applied>('dm', 'post', `/encounters/${encounterId}/actions/resolve`, useOn('Spark', [ogre, friend]));
    expect(targetsOf(used)).toEqual([ogre, friend]);
    expect(used.undoToken.targets[0]).toMatchObject({ hpBefore: 737, hpTempBefore: 191, conditionsBefore: [], turnStateBeforeJson: expect.stringContaining('Hold Person') });
    await rest('dm', 'post', `/encounters/${encounterId}/actions/undo`, used.undoToken);
    await expectRestored();
  });
});
