import request from 'supertest';
import { createAiEvalHarness, dm, type AiEvalHarness } from './ai-eval-harness';
import { DB, type DrizzleDb } from '../src/db/db.module';
import { aiDriverControlState, ruleEntries, rulePacks } from '../src/db/schema';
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
  let coDmCookie: string;
  let coDmId: number;
  let campaignId: number;

  type Combatant = { id: number; kind: string; name: string; hpCurrent: number | null; hpMax: number | null; npcId: number | null };
  type Fight = { id: number; status: string; hidden: boolean; combatants: Combatant[] };
  type ToolRun = { name: string; isError: boolean; pendingConfirmation?: boolean; encounterId?: number };
  type Notice = { type: string; entityId: number | null; campaignId: number; body: string };
  const PASSWORD = 'runs-fights-password-1';

  const api = (method: 'get' | 'post' | 'patch' | 'put', path: string, body?: object) =>
    request(h.server)[method](`/api/v1/${path}`).set(dm).send(body);
  const as = (cookie: string, path: string) => request(h.server).get(`/api/v1/${path}`).set('Cookie', cookie);
  const asPlayer = (path: string) => as(playerCookie, path);
  const made = async <T>(path: string, body: object): Promise<T> => {
    const res = await api('post', path, body);
    if (res.status >= 300) throw new Error(`${path}: ${res.status} ${res.text}`);
    return res.body as T;
  };
  const say = async (input = 'We go on.', cookie = playerCookie) => {
    const res = await request(h.server).post(`/api/v1/campaigns/${campaignId}/ai-dm/message`).set('Cookie', cookie).send({ input });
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
  const notices = async (type: string, cookie = playerCookie) =>
    (await as(cookie, 'notifications')).body.items.filter((n: Notice) => n.type === type && n.campaignId === campaignId) as Notice[];
  /** The same, once the notices that are still on their way have arrived. */
  const noticesSoon = async (type: string, cookie = playerCookie) => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    return notices(type, cookie);
  };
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
  /** Let the character be the first to act, so that starting tells their player that it is their turn. */
  async function characterFirst(id: number): Promise<void> {
    const { combatants } = await fightAs(id);
    for (const c of combatants) {
      await api('patch', `encounters/${id}/combatants/${c.id}`, { initiative: c.kind === 'character' ? 30 : 1 });
    }
  }
  /** A person's hidden fight that already runs. */
  async function dmRunsHidden(name: string): Promise<number> {
    const id = await dmPrepares(name, true);
    await made(`encounters/${id}/start`, {});
    return id;
  }

  beforeAll(async () => {
    h = await createAiEvalHarness({ model: 'fight-model' });
    await h.enableExperimental();
    const admin = request.agent(h.server);
    await admin.post('/api/v1/auth/setup').send({ username: 'fights-admin', password: PASSWORD });
    const join = async (username: string): Promise<[number, string]> => {
      const { id } = (await admin.post('/api/v1/users').send({ username, password: PASSWORD, serverRole: 'user' })).body;
      const login = await request(h.server).post('/api/v1/auth/login').send({ username, password: PASSWORD });
      return [id, (login.headers['set-cookie'] as unknown as string[]).map((c) => c.split(';')[0]).join('; ')];
    };
    [playerId, playerCookie] = await join('fights-player');
    [coDmId, coDmCookie] = await join('fights-dm');
  });
  beforeEach(async () => {
    campaignId = await h.createCampaign('Table without a DM');
    await made(`campaigns/${campaignId}/members`, { userId: playerId, role: 'player' });
    await made(`campaigns/${campaignId}/members`, { userId: coDmId, role: 'dm' });
    await made(`campaigns/${campaignId}/characters`, { name: 'Mira', hpCurrent: 20, hpMax: 20, ownerUserId: String(playerId) });
    await h.configureSeat(campaignId, { mode: 'driver', approveChanges: false, tokenBudget: 1_000_000 });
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
    // ... and they are told that players do not see it.
    expect((await noticesSoon('encounter_started', coDmCookie)).map((n) => n.body)).toEqual([
      "Encounter 'The Lich King' has begun. Players cannot see it yet.",
    ]);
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

  type Change = (id: number, wolf: string) => Promise<void>;
  const patch = async (path: string, body: object) => expect((await api('patch', path, body)).status).toBe(200);
  it.each<[string, Change]>([
    ['hides it again', async (id) => {
      await patch(`encounters/${id}`, { hidden: false });
      await patch(`encounters/${id}`, { hidden: true });
    }],
    ['puts a map on it', async (id) => {
      const map = await made<{ attachmentId: number }>(`campaigns/${campaignId}/maps/generate`, { kind: 'cave', size: 'small' });
      await patch(`encounters/${id}`, { mapAttachmentId: map.attachmentId });
    }],
    ['gives it another name', (id) => patch(`encounters/${id}`, { name: 'The regent dies here' })],
    ['gives it another name with a token that is named like the AI', async (id) => {
      const minted = await request(h.server)
        .post('/api/v1/tokens')
        .set('Cookie', coDmCookie)
        .send({ name: `ai-dm-seat:${campaignId}`, scope: 'dm', writeScope: 'direct' });
      const res = await request(h.server).patch(`/api/v1/encounters/${id}`).set('Authorization', `Bearer ${minted.body.token}`).send({ name: 'The regent' });
      expect(res.status).toBe(200);
    }],
    ['adds a creature', async (id) => {
      await made(`encounters/${id}/combatants`, { kind: 'monster', name: 'The regent', hpMax: 9 });
    }],
    ['removes a creature', async (_id, wolf) => {
      expect((await request(h.server).delete(`/api/v1/${wolf}`).set(dm)).status).toBeLessThan(300);
    }],
    ['adds three creatures at once, of which the AI removes the first', async (id) => {
      const { id: first } = await made<Combatant>(`encounters/${id}/combatants`, { kind: 'monster', name: 'Traitor Queen', hpMax: 9, count: 3 });
      expect(await turn(call('remove_combatant', { encounterId: id, combatantId: first }), call('roll_initiative', { encounterId: id }))).toEqual([
        waits('remove_combatant'),
        waits('roll_initiative'),
      ]);
      // A DM lets it remove the first one, so the log has that as a change of the AI.
      const { id: confirmationId } = (await waiting()).find((c) => c.tool === 'remove_combatant')!;
      await made(`campaigns/${campaignId}/ai-dm/tool-confirmation`, { action: 'approve', confirmationId });
      expect((await fightAs(id)).combatants.filter((c) => c.name.startsWith('Traitor Queen'))).toHaveLength(2);
    }],
    ['deletes its map', async (id) => {
      await turn(call('generate_map', { campaignId, encounterId: id, kind: 'cave', size: 'small' }));
      const { mapAttachmentId } = (await api('get', `encounters/${id}`)).body as { mapAttachmentId: number };
      expect(mapAttachmentId).toEqual(expect.any(Number));
      expect((await request(h.server).delete(`/api/v1/attachments/${mapAttachmentId}`).set(dm)).status).toBeLessThan(300);
    }],
    ['changes only hit points', (_id, wolf) => patch(wolf, { hpDelta: -1 })],
    ['moves only a token', (_id, wolf) => patch(wolf, { tokenX: 10, tokenY: 10 })],
    ['changes only a turn state', async (_id, wolf) => {
      await made(`${wolf}/turn-state`, { readied: 'Flees with the letter' });
    }],
    ['changes only the initiative', (_id, wolf) => patch(wolf, { initiative: 25 })],
  ])('asks the DM about its own fight once a person %s', async (_name, change) => {
    const id = await aiPrepares();
    const wolf = (await fightAs(id)).combatants.find((c) => c.name === 'Dire wolf')!.id;
    await change(id, `encounters/${id}/combatants/${wolf}`);
    expect(await turn(call('begin_encounter', { encounterId: id }))).toEqual([waits('begin_encounter')]);
    expect(await fightAs(id)).toMatchObject({ status: 'preparing', hidden: true });
  });

  it('is not held up by a change to another fight', async () => {
    const [id, other] = [await aiPrepares(), await aiPrepares('Another')];
    await patch(`encounters/${other}`, { name: 'Another name' });
    const wolf = (await fightAs(other)).combatants.find((c) => c.name === 'Dire wolf')!.id;
    await request(h.server).delete(`/api/v1/encounters/${other}/combatants/${wolf}`).set(dm);
    expect(await turn(call('begin_encounter', { encounterId: id }))).toEqual([ran('begin_encounter')]);
  });

  it('says that a DM has to act, and tells the DM, while a fight it may not end runs', async () => {
    const id = await aiPrepares();
    const theirs = await dmRunsHidden('The Lich King');
    const alerts = async () => (await notices('ai_dm_alert', coDmCookie)).filter((n) => n.body.includes('cannot start its fight'));
    for (let i = 0; i < 2; i += 1) {
      expect(await turn(call('begin_encounter', { encounterId: id }))).toEqual([refused('begin_encounter')]);
      expect(told()).toContain('only a DM can end it or show it');
      const answer = h.mock.received[1].messages.at(-1)!.content;
      expect(answer).not.toContain('Lich');
      expect(answer).not.toContain(`${theirs}`);
    }
    // Once, and without the name of the fight.
    expect(await alerts()).toHaveLength(1);
    expect(JSON.stringify(await alerts())).not.toContain('Lich');
    expect(await notices('ai_dm_alert')).toEqual([]);

    // A fight players can see is one the AI can end by itself, so nobody has to act.
    await patch(`encounters/${theirs}`, { hidden: false });
    expect(await turn(call('begin_encounter', { encounterId: id }))).toEqual([refused('begin_encounter')]);
    expect(told()).toContain(`Encounter ${theirs} is still running`);
    expect(await alerts()).toHaveLength(1);
    expect(await turn(call('end_encounter', { encounterId: theirs }), call('begin_encounter', { encounterId: id }))).toEqual([
      ran('end_encounter'),
      ran('begin_encounter'),
    ]);
  });

  it('commits a generated fight hidden, and only with a map it made itself', async () => {
    const db = h.ctx.app.get<DrizzleDb>(DB);
    const ts = new Date().toISOString();
    const pack = db.insert(rulePacks).values({ slug: 'bog', name: 'Bog', installedAt: ts }).returning({ id: rulePacks.id }).get();
    const entry = db
      .insert(ruleEntries)
      .values({ packId: pack.id, slug: `bog-${campaignId}`, name: 'Bog troll', type: 'monster', dataJson: '{"hit_points":30}', createdAt: ts, updatedAt: ts })
      .returning({ id: ruleEntries.id })
      .get();
    const commit = (name: string, more: object = {}) =>
      call('commit_encounter', { campaignId, idempotencyKey: name, name, roster: [{ slotId: 's1', ruleEntryId: entry.id, count: 1, seed: 1 }], hidden: false, ...more });
    const theirMap = await made<{ attachmentId: number }>(`campaigns/${campaignId}/maps/generate`, { kind: 'cave', size: 'small' });
    expect(await turn(commit('On their map', { map: { mapAttachmentId: theirMap.attachmentId } }))).toEqual([refused('commit_encounter')]);
    expect(told()).toContain('forbidden_map_link');

    await turn(call('generate_map', { campaignId, kind: 'cave', size: 'small' }));
    const maps = (await api('get', `campaigns/${campaignId}/attachments`)).body as Array<{ id: number }>;
    const ownMap = Math.max(...maps.map((m) => m.id));
    expect(await turn(commit('On its map', { map: { mapAttachmentId: ownMap } }))).toEqual([ran('commit_encounter')]);
    const [fight] = (await api('get', `campaigns/${campaignId}/encounters`)).body as Fight[];
    expect(fight).toMatchObject({ name: 'On its map', hidden: true, mapAttachmentId: ownMap });
    expect((await asPlayer(`encounters/${fight.id}`)).status).toBe(404);

    // It is the AI's own in every way: it can read it, start it and show it.
    await turn(call('get_encounter', { encounterId: fight.id }), call('roll_initiative', { encounterId: fight.id }));
    expect(told()).toContain('Bog troll');
    expect(await turn(call('begin_encounter', { encounterId: fight.id }))).toEqual([ran('begin_encounter')]);
  });

  it('tells nobody about a hidden fight that they may not see', async () => {
    const id = await dmPrepares('The Lich King', true);
    await characterFirst(id);
    const asked = await (async () => {
      h.resetMock();
      h.script({ text: '', toolCalls: [call('begin_encounter', { encounterId: id })] }, { text: 'Wait.' });
      return say();
    })();
    expect(asked.toolCalls).toEqual([expect.objectContaining({ name: 'begin_encounter', pendingConfirmation: true })]);
    expect(asked.toolCalls[0]).not.toHaveProperty('encounterId');
    const [{ id: confirmationId }] = await waiting();
    await made(`campaigns/${campaignId}/ai-dm/tool-confirmation`, { action: 'approve', confirmationId });
    const { combatants } = await fightAs(id);
    for (let i = 0; i < combatants.length; i += 1) await made(`encounters/${id}/next-turn`, {});
    expect(await noticesSoon('encounter_turn')).toEqual([]);
    expect(await notices('encounter_started')).toEqual([]);

    // A DM may know which fight it was; nobody gets the internal flag.
    h.resetMock();
    h.script({ text: '', toolCalls: [call('get_encounter', { encounterId: id })] }, { text: 'So.' });
    const { toolCalls } = await say('And now?', coDmCookie);
    expect(toolCalls).toEqual([{ name: 'get_encounter', isError: false, proposed: false, encounterId: id }]);

    // Once players see it, they hear about it as usual: whose turn it is now, and each turn after that.
    await patch(`encounters/${id}`, { hidden: false });
    expect((await noticesSoon('encounter_turn')).map((n) => n.entityId)).toEqual([id]);
    for (let i = 0; i < combatants.length; i += 1) await made(`encounters/${id}/next-turn`, {});
    expect((await noticesSoon('encounter_turn')).map((n) => n.entityId)).toEqual([id, id]);
    h.resetMock();
    h.script({ text: '', toolCalls: [call('get_encounter', { encounterId: id })] }, { text: 'So.' });
    expect((await say()).toolCalls).toEqual([{ name: 'get_encounter', isError: false, proposed: false, encounterId: id }]);
  });

  it('tells players about a fight that a person starts hidden as soon as it is shown, once', async () => {
    const id = await dmPrepares('Bridge fight', true);
    await characterFirst(id);
    await made(`encounters/${id}/start`, {});
    // The other DM may see it, so they hear of it at once. A player hears nothing yet.
    expect(await noticesSoon('encounter_started')).toEqual([]);
    expect(await notices('encounter_turn')).toEqual([]);
    expect((await notices('encounter_started', coDmCookie)).map((n) => n.entityId)).toEqual([id]);
    // What they were told is as secret as the fight: a token of theirs that reads as a player does not get it.
    const { token } = (await request(h.server).post('/api/v1/tokens').set('Cookie', coDmCookie).send({ name: 'reader', scope: 'player' })).body;
    expect(token).toEqual(expect.any(String));
    const read = await request(h.server).get('/api/v1/notifications').set('Authorization', `Bearer ${token}`);
    expect(read.status).toBe(200);
    expect(JSON.stringify(read.body)).not.toContain('Bridge fight');

    // The second request of the button "Start and show to players".
    await patch(`encounters/${id}`, { hidden: false });
    expect((await noticesSoon('encounter_started')).map((n) => n.body)).toEqual(["Encounter 'Bridge fight' has begun."]);
    expect((await notices('encounter_turn')).map((n) => n.body)).toEqual(["It's Mira's turn in 'Bridge fight'."]);

    // Hiding and showing it again tells nobody the same thing twice.
    await patch(`encounters/${id}`, { hidden: true });
    await patch(`encounters/${id}`, { hidden: false });
    expect(await noticesSoon('encounter_started')).toHaveLength(1);
    expect(await notices('encounter_turn')).toHaveLength(1);
    expect(await notices('encounter_started', coDmCookie)).toHaveLength(1);

    // It ends hidden: only the DM hears of it.
    await patch(`encounters/${id}`, { hidden: true });
    await made(`encounters/${id}/end`, {});
    expect(await noticesSoon('encounter_ended')).toEqual([]);
    expect((await notices('encounter_ended', coDmCookie)).map((n) => n.entityId)).toEqual([id]);
  });

  it('tells nobody about a fight that is shown before it starts, until it starts', async () => {
    const id = await dmPrepares('Bridge fight', true);
    await patch(`encounters/${id}`, { hidden: false });
    expect(await noticesSoon('encounter_started')).toEqual([]);
    await made(`encounters/${id}/start`, {});
    expect(await noticesSoon('encounter_started')).toHaveLength(1);
  });

  it('is told in both modes who shows a fight', async () => {
    const texts = async () => {
      await turn();
      const { system, tools } = h.mock.received[0];
      const of = (name: string) => tools!.find((t) => t.name === name)!.description;
      return { system, create: of('create_encounter'), commit: of('commit_encounter'), update: of('update_encounter'), begin: of('begin_encounter') };
    };
    await aiPrepares();
    const alone = await texts();
    expect(alone.system).toContain('until begin_encounter starts them and shows them');
    expect(alone.create).toContain('hidden from players until begin_encounter starts it');
    expect(alone.commit).toContain('hidden from players until begin_encounter starts it');
    expect(alone.update).toContain('begin_encounter shows your own fight when it starts');
    expect(alone.begin).toContain('also shows it to players');

    await made(`campaigns/${campaignId}/ai-dm/collaborative`, { enabled: true });
    const approved = await texts();
    expect(approved.system).toContain('until the human DM reveals them');
    expect(approved.create).toContain('hidden from players until the DM shows it');
    expect(approved.commit).toContain('hidden from players until the DM shows it');
    expect(approved.update).toContain("showing an encounter to players is the DM's call");
    expect(approved.begin).toContain('does not show it to players');
  });

  it('starts its own fight on a map it made itself', async () => {
    const id = await aiPrepares();
    await turn(call('generate_map', { campaignId, encounterId: id, kind: 'cave', size: 'small' }));
    expect(await turn(call('begin_encounter', { encounterId: id }))).toEqual([ran('begin_encounter')]);
  });

  it('keeps a hidden creature in the fight a secret after the start', async () => {
    const id = await aiPrepares();
    const npc = await made<{ id: number }>(`campaigns/${campaignId}/npcs`, { name: 'Vexara the Betrayer', hidden: true });
    await turn(call('add_combatant', { encounterId: id, kind: 'npc', npcId: npc.id, hpMax: 9137 }), call('roll_initiative', { encounterId: id }));
    // First in the turn order, so that it is in the part of a long answer that the AI reads.
    const combatantId = (await fightAs(id)).combatants.find((c) => c.npcId === npc.id)!.id;
    await turn(call('update_combatant', { encounterId: id, combatantId, initiative: 40 }));
    expect(await turn(call('begin_encounter', { encounterId: id }))).toEqual([ran('begin_encounter')]);
    // The AI is told what the players see: no hidden name and no exact numbers.
    expect(told()).toContain(UNKNOWN_COMBATANT_LABEL);
    expect(told()).not.toMatch(/Vexara|9137/);

    const seen = await asPlayer(`encounters/${id}`);
    expect((seen.body as Fight).combatants.find((c) => c.name === UNKNOWN_COMBATANT_LABEL)).toMatchObject({ npcId: null, hpMax: null });
    const all = JSON.stringify([seen.body, (await asPlayer(`encounters/${id}/events`)).body, (await asPlayer(`encounters/${id}/turn`)).body, (await asPlayer('notifications')).body]);
    expect(all).not.toContain('Vexara');
  });

  it('waits for the DM with every step while a DM approves all changes', async () => {
    const id = await aiPrepares();
    await made(`campaigns/${campaignId}/ai-dm/collaborative`, { enabled: true });
    // The player who sent the message is not told what waits (#2452).
    expect(await turn(call('begin_encounter', { encounterId: id }))).toEqual([]);
    expect(await fightAs(id)).toMatchObject({ status: 'preparing', hidden: true });

    const [{ id: confirmationId, tool }] = await waiting();
    expect(tool).toBe('begin_encounter');
    await made(`campaigns/${campaignId}/ai-dm/tool-confirmation`, { action: 'approve', confirmationId });
    // As before, starting does not show it.
    expect(await fightAs(id)).toMatchObject({ status: 'running', hidden: true });
    await turn(call('end_encounter', { encounterId: id }));
    expect((await waiting()).map((entry) => entry.tool)).toEqual(['end_encounter']);
    expect(await notices('encounter_started')).toEqual([]);
    expect(h.mock.received[0].system).toContain('until the human DM reveals them');
  });

  it('gives XP and loot at once after a fight, also after one that the AI ended alone', async () => {
    const id = await aiPrepares();
    await turn(call('begin_encounter', { encounterId: id }), call('end_encounter', { encounterId: id }));
    expect((await fightAs(id)).status).toBe('ended');
    const rewards = [
      call('award_xp', { campaignId, amount: 500 }),
      call('adjust_treasury', { campaignId, delta: { gp: 5 } }),
    ];
    expect(await turn(...rewards)).toEqual([ran('award_xp'), ran('adjust_treasury')]);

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
    // Who created a fight is in the activity log alone: what the AI's session remembers is not needed.
    h.ctx.app.get<DrizzleDb>(DB).delete(aiDriverControlState).run();
    await h.ctx.app.close();
    h = await createAiEvalHarness({ model: 'fight-model', dataDir: h.ctx.dataDir });

    await turn(call('get_encounter', { encounterId: own }));
    expect(h.mock.received[0].system).toContain('Before the restart');
    expect(told()).toContain('Dire wolf');
    expect(await turn(call('begin_encounter', { encounterId: theirs }))).toEqual([waits('begin_encounter')]);
    expect(await turn(call('begin_encounter', { encounterId: own }))).toEqual([ran('begin_encounter')]);
    expect((await asPlayer(`encounters/${own}`)).body).toMatchObject({ status: 'running', hidden: false });
    expect((await asPlayer(`encounters/${theirs}`)).status).toBe(404);
  });
});
