import request from 'supertest';
import { createAiEvalHarness, dm, type AiEvalHarness } from './ai-eval-harness';
import { UNKNOWN_COMBATANT_LABEL } from '../src/modules/encounters/encounters.logic';

/**
 * Issue #2311 — when the AI runs the game and nobody approves its changes, a table without a DM can
 * play a whole fight: the AI starts its own fight, which shows it to players, and ends it. A hidden
 * fight that a person prepared still waits for a DM, and so does everything with approval on.
 *
 * The players here are real accounts with real sessions, so what they see is what the server gives them.
 */
describe('ai-dm driver — runs a fight without a DM (#2311, e2e)', () => {
  let h: AiEvalHarness;
  let playerCookie: string;
  let playerId: number;
  let campaignId: number;

  type Combatant = { id: number; kind: string; name: string; hpCurrent: number | null; hpMax: number | null; npcId: number | null };
  type Fight = { id: number; status: string; hidden: boolean; combatants: Combatant[] };
  type ToolRun = { name: string; isError: boolean; pendingConfirmation?: boolean };
  type Notice = { type: string; entityId: number | null; campaignId: number; body: string };
  const PASSWORD = 'runs-fights-password-1';

  const api = (method: 'get' | 'post' | 'patch' | 'put', path: string, body?: object) =>
    request(h.server)[method](`/api/v1/${path}`).set(dm).send(body);
  const asPlayer = (path: string) => request(h.server).get(`/api/v1/${path}`).set('Cookie', playerCookie);
  const made = async <T>(path: string, body: object): Promise<T> => {
    const res = await api('post', path, body);
    if (res.status >= 300) throw new Error(`${path}: ${res.status} ${res.text}`);
    return res.body as T;
  };
  const say = async (input = 'We go on.') => {
    const res = await request(h.server).post(`/api/v1/campaigns/${campaignId}/ai-dm/message`).set('Cookie', playerCookie).send({ input });
    expect(res.status).toBe(201);
    return res.body as { toolCalls: ToolRun[]; stopReason: string };
  };
  let callNo = 0;
  const call = (name: string, args: Record<string, unknown>) => ({ id: `c${(callNo += 1)}`, name, arguments: args });
  /** One player message, answered by the AI with these calls and then a line of story. */
  const turn = async (...calls: ReturnType<typeof call>[]) => {
    h.resetMock();
    h.script({ text: '', toolCalls: calls }, { text: 'The story goes on.' });
    return outcomes(await say());
  };
  /** What became of each call: it ran, it failed, or it waits for a DM. */
  const outcomes = (res: { toolCalls: ToolRun[] }) =>
    res.toolCalls.map((c) => ({ name: c.name, is: c.pendingConfirmation ? 'waiting' : c.isError ? 'refused' : 'done' }));
  /** What the AI was told about its last calls. */
  const told = (n = 1) => JSON.stringify(h.mock.received[n].messages);
  const ran = (name: string) => ({ name, is: 'done' });
  const refused = (name: string) => ({ name, is: 'refused' });
  const waits = (name: string) => ({ name, is: 'waiting' });

  const fightAs = async (id: number): Promise<Fight> => (await api('get', `encounters/${id}`)).body;
  const waiting = async () => (await api('get', `campaigns/${campaignId}/ai-dm/tool-confirmations`)).body as Array<{ id: string; tool: string }>;
  const notices = async (type: string) =>
    (await asPlayer('notifications')).body.items.filter((n: Notice) => n.type === type && n.campaignId === campaignId) as Notice[];
  const log = async (action: string) =>
    ((await h.getAudit(campaignId)).body as Array<{ action: string; actor: string; entityId: number; detail: string }>).filter((e) => e.action === action);

  /** The AI creates and staffs a fight, still hidden. */
  async function aiPrepares(name = 'Reed ambush'): Promise<number> {
    await turn(call('create_encounter', { campaignId, name, hidden: false }));
    const id = ((await api('get', `campaigns/${campaignId}/encounters`)).body as Array<{ id: number; name: string }>).find((e) => e.name === name)!.id;
    await turn(call('add_combatant', { encounterId: id, kind: 'monster', name: 'Dire wolf', hpMax: 22, initMod: 2 }), call('roll_initiative', { encounterId: id }));
    return id;
  }
  /** A person prepares a fight that is ready to start. */
  async function dmPrepares(name: string, hidden: boolean): Promise<number> {
    const { id } = await made<Fight>(`campaigns/${campaignId}/encounters`, { name, hidden });
    await made(`encounters/${id}/combatants`, { kind: 'monster', name: 'Ogre', hpMax: 59, initMod: -1 });
    await made(`encounters/${id}/roll-initiative`, {});
    return id;
  }

  beforeAll(async () => {
    h = await createAiEvalHarness({ model: 'fight-model' });
    await h.enableExperimental();
    const admin = request.agent(h.server);
    await admin.post('/api/v1/auth/setup').send({ username: 'fights-admin', password: PASSWORD });
    playerId = (await admin.post('/api/v1/users').send({ username: 'fights-player', password: PASSWORD, serverRole: 'user' })).body.id;
    const login = await request(h.server).post('/api/v1/auth/login').send({ username: 'fights-player', password: PASSWORD });
    playerCookie = (login.headers['set-cookie'] as unknown as string[]).map((c) => c.split(';')[0]).join('; ');
  });
  beforeEach(async () => {
    campaignId = await h.createCampaign('Table without a DM');
    await made(`campaigns/${campaignId}/members`, { userId: playerId, role: 'player' });
    await made(`campaigns/${campaignId}/characters`, { name: 'Mira', hpCurrent: 20, hpMax: 20, ownerUserId: String(playerId) });
    await h.configureSeat(campaignId, { mode: 'driver', tokenBudget: 1_000_000 });
  });
  afterAll(() => h.close());

  it('plays a whole fight, from creating it to its end, and never asks a DM', async () => {
    const id = await aiPrepares();
    // Until the start the fight is a secret, whatever the players ask.
    expect((await asPlayer(`encounters/${id}`)).status).toBe(404);
    expect(await turn(call('update_encounter', { encounterId: id, hidden: false }))).toEqual([refused('update_encounter')]);
    expect((await asPlayer(`encounters/${id}`)).status).toBe(404);
    expect(await notices('encounter_started')).toEqual([]);

    expect(await turn(call('begin_encounter', { encounterId: id }))).toEqual([ran('begin_encounter')]);
    const seen: Fight = (await asPlayer(`encounters/${id}`)).body;
    expect(seen).toMatchObject({ status: 'running', hidden: false });
    const wolf = seen.combatants.find((c) => c.name === 'Dire wolf')!;
    // The usual view of a monster: no numbers.
    expect(wolf).toMatchObject({ hpCurrent: null, hpMax: null });
    expect((await notices('encounter_started')).map((n) => n.entityId)).toEqual([id]);

    expect(await turn(call('update_combatant', { encounterId: id, combatantId: wolf.id, hpDelta: -22 }), call('next_turn', { encounterId: id }))).toEqual([
      ran('update_combatant'),
      ran('next_turn'),
    ]);
    expect(await turn(call('end_encounter', { encounterId: id }))).toEqual([ran('end_encounter')]);
    expect((await asPlayer(`encounters/${id}`)).body.status).toBe('ended');
    expect(await waiting()).toEqual([]);

    // Each step is in the activity log as the AI's.
    const seat = `token:ai-dm-seat:${campaignId}`;
    expect(await log('encounter.start')).toEqual([
      expect.objectContaining({ actor: seat, entityId: id, detail: 'Started by the AI without a DM and shown to players' }),
    ]);
    expect(await log('encounter.end')).toEqual([expect.objectContaining({ actor: seat, entityId: id, detail: 'Ended by the AI without a DM' })]);
  });

  it('does it all in one message too, and removing a combatant from the running fight still waits', async () => {
    const id = await aiPrepares();
    const wolf = (await fightAs(id)).combatants.find((c) => c.name === 'Dire wolf')!.id;
    h.resetMock();
    h.script(
      { text: '', toolCalls: [call('begin_encounter', { encounterId: id }), call('remove_combatant', { encounterId: id, combatantId: wolf })] },
      { text: '', toolCalls: [call('end_encounter', { encounterId: id })] },
      { text: 'It is over.' },
    );
    expect(outcomes(await say())).toEqual([ran('begin_encounter'), waits('remove_combatant'), ran('end_encounter')]);
    // Ending is offered as soon as the fight runs.
    const offered = (n: number) => h.mock.received[n].tools!.map((t) => t.name);
    expect(offered(0)).not.toContain('end_encounter');
    expect(offered(1)).toContain('end_encounter');
  });

  it('starts nothing and shows nothing when the start fails', async () => {
    await turn(call('create_encounter', { campaignId, name: 'Not ready' }));
    const [{ id }] = (await api('get', `campaigns/${campaignId}/encounters`)).body as Fight[];
    expect(await turn(call('begin_encounter', { encounterId: id }))).toEqual([refused('begin_encounter')]);
    expect(await fightAs(id)).toMatchObject({ status: 'preparing', hidden: true });
    expect((await asPlayer(`encounters/${id}`)).status).toBe(404);
  });

  it('leaves a hidden fight that a person prepared to the DM, and says so without naming it', async () => {
    const id = await dmPrepares('The Lich King', true);
    expect(await turn(call('begin_encounter', { encounterId: id }))).toEqual([waits('begin_encounter')]);
    expect(told()).toContain('You may tell the players');
    expect(told()).not.toContain('Lich');
    expect(await fightAs(id)).toMatchObject({ status: 'preparing', hidden: true });
    expect((await asPlayer(`encounters/${id}`)).status).toBe(404);

    // The DM approves, as before: the fight runs and is still theirs to show.
    const [{ id: confirmationId }] = await waiting();
    await made(`campaigns/${campaignId}/ai-dm/tool-confirmation`, { action: 'approve', confirmationId });
    expect(await fightAs(id)).toMatchObject({ status: 'running', hidden: true });
    expect(await turn(call('end_encounter', { encounterId: id }))).toEqual([waits('end_encounter')]);
    expect((await fightAs(id)).status).toBe('running');
  });

  it('starts and ends a fight of a person that players can already see', async () => {
    const id = await dmPrepares('Bridge troll', false);
    expect(await turn(call('begin_encounter', { encounterId: id }))).toEqual([ran('begin_encounter')]);
    expect(await turn(call('end_encounter', { encounterId: id }))).toEqual([ran('end_encounter')]);
    expect((await fightAs(id)).status).toBe('ended');
    expect((await log('encounter.start'))[0].detail).toBe('Started by the AI without a DM');
  });

  it('asks the DM about its own fight once a person has hidden it again or put a map on it', async () => {
    const hiddenAgain = await aiPrepares('Hidden again');
    await api('patch', `encounters/${hiddenAgain}`, { hidden: false });
    await api('patch', `encounters/${hiddenAgain}`, { hidden: true });
    const onTheirMap = await aiPrepares('On a map');
    const map = await made<{ attachmentId: number }>(`campaigns/${campaignId}/maps/generate`, { kind: 'cave', size: 'small' });
    expect((await api('patch', `encounters/${onTheirMap}`, { mapAttachmentId: map.attachmentId })).status).toBe(200);

    for (const id of [hiddenAgain, onTheirMap]) {
      expect(await turn(call('begin_encounter', { encounterId: id }))).toEqual([waits('begin_encounter')]);
      expect(await fightAs(id)).toMatchObject({ status: 'preparing', hidden: true });
    }
  });

  it('starts its own fight on a map it made itself', async () => {
    const id = await aiPrepares();
    await turn(call('generate_map', { campaignId, encounterId: id, kind: 'cave', size: 'small' }));
    expect(await turn(call('begin_encounter', { encounterId: id }))).toEqual([ran('begin_encounter')]);
  });

  it('keeps a hidden creature in the fight a secret after the start', async () => {
    const id = await aiPrepares();
    const npc = await made<{ id: number }>(`campaigns/${campaignId}/npcs`, { name: 'Vexara the Betrayer', hidden: true });
    await made(`encounters/${id}/combatants`, { kind: 'npc', npcId: npc.id, hpMax: 90 });
    await made(`encounters/${id}/roll-initiative`, {});
    expect(await turn(call('begin_encounter', { encounterId: id }))).toEqual([ran('begin_encounter')]);

    const seen = await asPlayer(`encounters/${id}`);
    expect((seen.body as Fight).combatants.find((c) => c.name === UNKNOWN_COMBATANT_LABEL)).toMatchObject({ npcId: null, hpMax: null });
    const all = JSON.stringify([seen.body, (await asPlayer(`encounters/${id}/events`)).body, (await asPlayer(`encounters/${id}/turn`)).body, (await asPlayer('notifications')).body]);
    expect(all).not.toContain('Vexara');
  });

  it('waits for the DM with every step while a DM approves all changes', async () => {
    const id = await aiPrepares();
    await made(`campaigns/${campaignId}/ai-dm/collaborative`, { enabled: true });
    expect(await turn(call('begin_encounter', { encounterId: id }))).toEqual([waits('begin_encounter')]);
    expect(await fightAs(id)).toMatchObject({ status: 'preparing', hidden: true });

    const [{ id: confirmationId }] = await waiting();
    await made(`campaigns/${campaignId}/ai-dm/tool-confirmation`, { action: 'approve', confirmationId });
    // As before, starting does not show it.
    expect(await fightAs(id)).toMatchObject({ status: 'running', hidden: true });
    expect(await turn(call('end_encounter', { encounterId: id }))).toEqual([waits('end_encounter')]);
    expect(await notices('encounter_started')).toEqual([]);
    expect(h.mock.received[0].system).toContain('until the human DM reveals them');
  });

  it('keeps XP and loot waiting after a fight the AI ended alone', async () => {
    const id = await aiPrepares();
    await turn(call('begin_encounter', { encounterId: id }), call('end_encounter', { encounterId: id }));
    expect((await fightAs(id)).status).toBe('ended');
    const rewards = [
      call('award_xp', { campaignId, amount: 500 }),
      call('adjust_treasury', { campaignId, delta: { gp: 5 } }),
    ];
    expect(await turn(...rewards)).toEqual([waits('award_xp'), waits('adjust_treasury')]);

    // After a fight that a person ended, they run at once, as before.
    const byDm = await dmPrepares('Ended by the DM', false);
    await made(`encounters/${byDm}/start`, {});
    await made(`encounters/${byDm}/end`, {});
    expect(await turn(call('award_xp', { campaignId, amount: 5 }))).toEqual([ran('award_xp')]);
  });

  it('is stopped by the limit per turn when it starts and ends fights in a loop', async () => {
    const ids = [await aiPrepares('One'), await aiPrepares('Two'), await aiPrepares('Three')];
    const calls = ids.flatMap((encounterId) => [call('begin_encounter', { encounterId }), call('end_encounter', { encounterId })]);
    const done = await turn(...calls);
    expect(done.map((c) => c.is)).toEqual(['done', 'done', 'done', 'refused', 'refused', 'refused']);
    expect(told()).toContain('confirm_tool_rate_limit');
    expect((await fightAs(ids[2])).status).toBe('preparing');
  });

  it.each([
    ['a safety stop', () => api('post', `campaigns/${campaignId}/safety/hold`, {})],
    ['a pause', () => api('post', `campaigns/${campaignId}/ai-dm/pause`, { paused: true })],
    ['a take over', () => api('post', `campaigns/${campaignId}/ai-dm/grant-takeover`, {})],
    ['archiving', () => api('patch', `campaigns/${campaignId}`, { status: 'paused' })],
  ])('starts nothing after %s in the middle of its turn', async (_name, stop) => {
    const id = await aiPrepares();
    h.resetMock();
    h.script({ text: '', toolCalls: [call('begin_encounter', { encounterId: id })] }, { text: 'no' });
    const real = h.mock.stream.bind(h.mock);
    const spy = jest.spyOn(h.mock, 'stream').mockImplementation(async function* (req, opts) {
      expect((await stop()).status).toBeLessThan(300);
      yield* real(req, opts);
    });
    await request(h.server).post(`/api/v1/campaigns/${campaignId}/ai-dm/message`).set('Cookie', playerCookie).send({ input: 'Go.' });
    spy.mockRestore();
    expect(h.mock.received).toHaveLength(1);
    expect(await fightAs(id)).toMatchObject({ status: 'preparing', hidden: true });
    expect(await log('encounter.start')).toEqual([]);
  });

  it('still knows its own fight after a server restart', async () => {
    const own = await aiPrepares('Before the restart');
    const theirs = await dmPrepares('The Lich King', true);
    await h.ctx.app.close();
    h = await createAiEvalHarness({ model: 'fight-model', dataDir: h.ctx.dataDir });

    expect(await turn(call('begin_encounter', { encounterId: theirs }))).toEqual([waits('begin_encounter')]);
    expect(await turn(call('begin_encounter', { encounterId: own }))).toEqual([ran('begin_encounter')]);
    expect((await asPlayer(`encounters/${own}`)).body).toMatchObject({ status: 'running', hidden: false });
    expect((await asPlayer(`encounters/${theirs}`)).status).toBe(404);
  });
});
