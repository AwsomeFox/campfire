import request from 'supertest';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import type { ActionResolveResult, ActionUndoToken, Combatant } from '@campfire/schema';
import { EncountersController } from '../src/modules/encounters/encounters.controller';
import { EncounterMapController } from '../src/modules/maps/maps.controller';
import { McpToolsService, type DriverToolset } from '../src/modules/mcp/mcp-tools';
import { closeTestApp, createTestAppNoDevAuth, type TestAppContext } from './test-app';

type Role = 'dm' | 'player' | 'viewer';
type Method = 'get' | 'post' | 'patch' | 'delete';
type Answer = { status: number; text: string };
type Fight = { id: number; combatants: Combatant[] };
const PASSWORD = 'hidden-fight-password-1';
const MISSING = 987654;
const KEY = '7b0c4f0e-4a53-4c2b-9a51-1d0b6d6f7a11';

const strike = {
  name: 'Strike',
  kind: 'attack',
  toHit: '',
  damage: '',
  notes: '',
  spec: {
    mode: 'save',
    save: { ability: 'DEX', dc: { kind: 'fixed', dc: 21 } },
    targets: { count: 0, allow: 'any' },
    cost: { slot: '', count: 0 },
    outcomes: { failure: { damage: [{ flat: 3, type: 'fire' }] } },
  },
};

/** To anyone but a DM, no request about a hidden fight may tell that the fight exists. */
describe('requests about a hidden fight (e2e, REST + MCP)', () => {
  let ctx: TestAppContext;
  const tokens = {} as Record<Role, string>;
  /** The MCP tools as each person has them, without the transport, which builds all of them anew for every call. */
  const toolsets = {} as Record<Role, DriverToolset>;
  let campaignId: number;
  let encounterId: number;
  let heroSheet: number;
  let hero: number;
  let ogre: number;

  const send = async (role: Role, method: Method, path: string, body?: object): Promise<Answer> => {
    const res = await request(ctx.app.getHttpServer())[method](`/api/v1${path}`).set('Authorization', `Bearer ${tokens[role]}`).send(body);
    return { status: res.status, text: res.text ?? '' };
  };
  const rest = async <T = { id: number }>(role: Role, method: Method, path: string, body?: object): Promise<T> => {
    const { status, text } = await send(role, method, path, body);
    if (status >= 300) throw new Error(`${status} ${text}`);
    return JSON.parse(text) as T;
  };
  const call = async (role: Role, name: string, args: object): Promise<Answer> => {
    const { text, isError } = await toolsets[role].call(name, { ...args });
    return { status: isError ? (JSON.parse(text) as { error: { status: number } }).error.status : 200, text };
  };
  const mcp = async <T>(role: Role, name: string, args: object): Promise<T> => {
    const { status, text } = await call(role, name, args);
    if (status !== 200) throw new Error(text);
    return JSON.parse(text) as T;
  };
  const hide = (hidden: boolean) => rest('dm', 'patch', `/encounters/${encounterId}`, { hidden });
  const undoToken = (id: number) => ({ encounterId: id, actorCombatantId: hero, chainId: 'none' });

  /** What a valid request needs, by path. A new route that needs more than `{}` fails below until it is here. */
  const bodies = (id: number): Record<string, object> => ({
    'POST aftermath/update-quest': { questId: 1 },
    'POST aftermath/add-timeline-event': { title: 'After' },
    'POST ping': { x: 1, y: 1 },
    'POST aoe-templates': { id: 'a', shape: 'circle', x: 1, y: 1, sizeFt: 10 },
    'PATCH aoe-templates/:templateId': { x: 2 },
    'POST map-objects': { id: 'o', iconSlug: 'chest', x: 1, y: 1 },
    'POST presence': { activity: 'viewing' },
    'POST combatants': { kind: 'monster', name: 'Goblin', hpMax: 5 },
    'PATCH combatants/:cid': { hpDelta: -1 },
    'POST combatants/:cid/resources': { spellLevel: 1, idempotencyKey: KEY },
    'POST combatants/:cid/death-save': { idempotencyKey: KEY },
    'POST combatants/:cid/roll-initiative': { idempotencyKey: KEY },
    'POST combatants/:cid/reorder': { afterCombatantId: 'top' },
    'POST combatants/:cid/checks/roll': { checkId: 'ability:STR' },
    'POST combatants/undo-remove': { undoToken: KEY },
    'POST token-batches/preview': { placements: [{ combatantId: ogre, x: 1, y: 1 }], mapAspect: 1 },
    'POST token-batches/apply': { previewToken: KEY, idempotencyKey: KEY },
    'POST token-batches/undo': { undoToken: KEY, idempotencyKey: KEY },
    'POST actions/resolve': { actorCombatantId: hero, actionName: 'Strike', targetIds: [ogre] },
    'POST actions/apply': { chainId: 'none' },
    'POST actions/undo': undoToken(id),
    'POST quick-roll': { combatantId: hero, actionName: 'Strike', kind: 'damage', expr: '1d6' },
  });

  const routes = [EncountersController, EncounterMapController].flatMap((controller) =>
    Object.getOwnPropertyNames(controller.prototype).flatMap((name) => {
      const handler = (controller.prototype as unknown as Record<string, object>)[name];
      const method = Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined;
      if (method === undefined) return [];
      const path = Reflect.getMetadata(PATH_METADATA, handler) as string;
      return [`${RequestMethod[method]} ${path.replace(/^:id\/?/, '')}`.trim()];
    }),
  );

  const askRest = (role: Role, route: string, id: number): Promise<Answer> => {
    const [verb, path = ''] = route.split(' ');
    const filled = path.replace(':cid', String(path.includes('checks') ? ogre : hero)).replace(/:\w+/, 'a');
    return send(role, verb.toLowerCase() as Method, `/encounters/${id}/${filled}`, verb === 'GET' ? undefined : (bodies(id)[route] ?? {}));
  };

  /** Values for the arguments that the tools about one fight require, by argument name. */
  const argsFor = (tool: string, id: number): Record<string, unknown> => ({
    ...{ encounterId: id, combatantId: tool.includes('creature_check') ? ogre : hero, actorCombatantId: hero, questId: 1 },
    ...{ title: 'After', operation: 'update', templateId: 'a', objectId: 'a', checkId: 'ability:STR', undoToken: KEY, idempotencyKey: KEY },
    ...{ x: 1, y: 1, w: 1, h: 1, id: 'o', iconSlug: 'chest', shape: 'circle', sizeFt: 10, afterCombatantId: 'top', chainId: 'none' },
    ...{ kind: 'monster', targetIds: [ogre], actionName: 'Strike' },
  });
  const also: Record<string, string[]> = { declare_aoe_template: ['x'], adjust_combatant_resource: ['idempotencyKey'], resolve_action: ['actionName'] };

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    const server = ctx.app.getHttpServer();
    const dmAgent = request.agent(server);
    await dmAgent.post('/api/v1/auth/setup').send({ username: 'hidden-dm', password: PASSWORD });
    campaignId = (await dmAgent.post('/api/v1/campaigns').send({ name: 'Hidden fights' })).body.id;
    const userIds = { dm: (await dmAgent.get('/api/v1/me')).body.user.id as number, player: 0, viewer: 0 };
    for (const role of ['dm', 'player', 'viewer'] as const) {
      let agent = dmAgent;
      if (role !== 'dm') {
        const username = `hidden-${role}`;
        userIds[role] = (await dmAgent.post('/api/v1/users').send({ username, password: PASSWORD, serverRole: 'user' })).body.id;
        await dmAgent.post(`/api/v1/campaigns/${campaignId}/members`).send({ userId: userIds[role], role });
        agent = request.agent(server);
        await agent.post('/api/v1/auth/login').send({ username, password: PASSWORD });
      }
      tokens[role] = (await agent.post('/api/v1/tokens').send({ name: role, scope: role, writeScope: 'direct', campaignId })).body.token;
      toolsets[role] = ctx.app.get(McpToolsService).buildToolset({ id: String(userIds[role]), name: role, serverRole: 'user' });
    }
    heroSheet = (
      await rest('dm', 'post', `/campaigns/${campaignId}/characters`, {
        ...{ name: 'Hero', ac: 12, hpCurrent: 40, hpMax: 40, ownerUserId: String(userIds.player), actions: [strike] },
      })
    ).id;
    const fight = await rest<Fight>('dm', 'post', `/campaigns/${campaignId}/encounters`, { name: 'Ambush', hidden: false });
    encounterId = fight.id;
    hero = fight.combatants[0].id;
    ogre = (await rest('dm', 'post', `/encounters/${encounterId}/combatants`, { kind: 'monster', name: 'Secret Ogre', hpMax: 500 })).id;
    await rest('dm', 'patch', `/encounters/${encounterId}/combatants/${hero}`, { initiative: 20 });
    await rest('dm', 'patch', `/encounters/${encounterId}/combatants/${ogre}`, { initiative: 10 });
    await rest('dm', 'post', `/encounters/${encounterId}/start`, {});
  });

  afterAll(() => closeTestApp(ctx));

  const strikeOgre = () => ({ actorCombatantId: hero, actionName: 'Strike', targetIds: [ogre], commit: true });

  /** Asks everything about the hidden fight and about a missing one, and compares all but the id and the request's own id. */
  const expectNoDifference = async (questions: Array<[about: string, ask: (id: number) => Promise<Answer>]>) => {
    const answers = async (id: number) => {
      const list: Array<Answer & { about: string }> = [];
      for (const [about, ask] of questions) {
        const { status, text } = await ask(id);
        const plain = text.replace(new RegExp(`(encounters?[/ ])${id}\\b`, 'gi'), '$1ID').replace(/"requestId":"[^"]*"/g, '');
        list.push({ about, status, text: plain });
      }
      return list;
    };
    const missing = await answers(MISSING);
    expect(missing.filter(({ status }) => status !== 404)).toEqual([]);
    expect(await answers(encounterId)).toEqual(missing);
  };

  describe.each(['active', 'paused'])('in a campaign that is %s', (status) => {
    beforeAll(async () => {
      await hide(true);
      await rest('dm', 'patch', `/campaigns/${campaignId}`, { status });
    });
    afterAll(async () => {
      await rest('dm', 'patch', `/campaigns/${campaignId}`, { status: 'active' });
      await hide(false);
    });

    it.each(['player', 'viewer'] as const)('answers a %s over REST as if there were no such fight', async (role) => {
      expect(routes.length).toBeGreaterThan(50);
      await expectNoDifference(routes.map((route) => [route, (id) => askRest(role, route, id)]));
    });

    it.each(['player', 'viewer'] as const)('answers a %s over MCP as if there were no such fight', async (role) => {
      const required = (schema: Record<string, unknown>) => (schema.required ?? []) as string[];
      const tools = toolsets[role].tools.filter((t) => required(t.inputSchema).includes('encounterId'));
      expect(tools.length).toBeGreaterThan(35);
      await expectNoDifference(
        tools.map(({ name, inputSchema }) => [
          name,
          (id) => {
            const values = argsFor(name, id);
            return call(role, name, Object.fromEntries([...required(inputSchema), ...(also[name] ?? [])].map((key) => [key, values[key]])));
          },
        ]),
      );
    });
  });

  it('stops an action that was used or looked at before the fight was hidden, until it is shown again', async () => {
    const used = await rest<{ undoToken: ActionUndoToken }>('player', 'post', `/encounters/${encounterId}/actions/resolve`, strikeOgre());
    const looked = await rest<ActionResolveResult>('player', 'post', `/encounters/${encounterId}/actions/resolve`, { ...strikeOgre(), commit: false });
    await hide(true);
    for (const [route, body] of [['undo', used.undoToken], ['apply', { chainId: looked.chainId }]] as const) {
      const answer = await send('player', 'post', `/encounters/${encounterId}/actions/${route}`, body);
      expect(answer.status).toBe(404);
      expect(answer.text).not.toContain('Ogre');
    }
    await hide(false);
    await rest('player', 'post', `/encounters/${encounterId}/actions/apply`, { chainId: looked.chainId });
    await rest('player', 'post', `/encounters/${encounterId}/actions/undo`, used.undoToken);
  });

  it('lets the DM go on with a hidden fight, and a player with their own sheet', async () => {
    await hide(true);
    const overRest = await rest<{ undoToken: ActionUndoToken }>('dm', 'post', `/encounters/${encounterId}/actions/resolve`, strikeOgre());
    await rest('dm', 'post', `/encounters/${encounterId}/actions/undo`, overRest.undoToken);
    const overMcp = await mcp<{ undoToken: ActionUndoToken }>('dm', 'resolve_action', { encounterId, ...strikeOgre() });
    await mcp('dm', 'undo_action', overMcp.undoToken);
    await rest('dm', 'get', `/encounters/${encounterId}/combatants/${ogre}/checks`);
    await rest('dm', 'post', `/encounters/${encounterId}/end-turn`, {});
    await rest('dm', 'post', `/encounters/${encounterId}/undo-turn`, {});

    await rest('player', 'post', `/characters/${heroSheet}/hp`, { delta: -5 });
    const inFight = (await rest<Fight>('dm', 'get', `/encounters/${encounterId}`)).combatants.find((c) => c.id === hero)!;
    expect(inFight.hpCurrent).toBe(35);
    const checks = await rest<Array<{ id: string }>>('player', 'get', `/characters/${heroSheet}/checks`);
    await rest('player', 'post', `/characters/${heroSheet}/checks/roll`, { checkId: checks[0].id });
    await hide(false);
  });
});
