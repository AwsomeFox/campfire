import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { sql } from 'drizzle-orm';
import type { AiDmTranscriptEvent } from '@campfire/schema';
import { createAiEvalHarness, dm, player, type AiEvalHarness } from './ai-eval-harness';
import { DB, type DrizzleDb } from '../src/db/db.module';
import { campaignMembers, users } from '../src/db/schema';
import { AiDriverService } from '../src/modules/ai-driver/ai-driver.service';
import { CharactersService } from '../src/modules/characters/characters.service';
import { ActionResolverService } from '../src/modules/encounters/action-resolver.service';

/**
 * #2292 — changes that wait for the DM's approval survive a restart. Every restart here closes the
 * whole application and starts a new one on the same data folder.
 */
describe('ai-dm driver — waiting changes survive a restart (#2292)', () => {
  let h: AiEvalHarness;

  beforeEach(async () => {
    h = await createAiEvalHarness({ model: 'restart-model' });
    await h.enableExperimental();
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await h.close();
  });

  type Entry = { id: string; tool: string; args: Record<string, unknown>; summary?: string; mayHaveHappened?: boolean };
  type Call = [tool: string, args: Record<string, unknown>];

  async function restart(dataDir = h.ctx.dataDir): Promise<void> {
    await h.ctx.app.close();
    if (dataDir !== h.ctx.dataDir) fs.rmSync(h.ctx.dataDir, { recursive: true, force: true });
    h = await createAiEvalHarness({ model: 'restart-model', dataDir });
  }
  const db = () => h.ctx.app.get<DrizzleDb>(DB);
  const api = (method: 'get' | 'post' | 'patch' | 'put' | 'delete', url: string, body?: object, headers = dm) => {
    const req = request(h.server)[method](`/api/v1/${url}`).set(headers);
    return body ? req.send(body) : req;
  };
  const made = async (url: string, body: object = {}) => {
    const res = await api('post', url, body);
    if (res.status >= 300) throw new Error(`${url}: ${res.status} ${res.text}`);
    return res.body;
  };

  async function table({ coDm = true } = {}) {
    const campaignId = await h.createCampaign('Restart');
    expect((await h.configureSeat(campaignId, { mode: 'driver', approveChanges: false, tokenBudget: 10_000_000 })).status).toBe(200);
    const mira = await made(`campaigns/${campaignId}/characters`, {
      name: 'Mira', ac: 5, hpCurrent: 90, hpMax: 90, stats: { DEX: 10 }, ownerUserId: 'ai-eval-player',
    });
    if (coDm) await api('post', `campaigns/${campaignId}/ai-dm/collaborative`, { enabled: true });
    const answer = (id: string, action = 'approve', headers = dm) =>
      api('post', `campaigns/${campaignId}/ai-dm/tool-confirmation`, { action, confirmationId: id }, headers);
    return {
      campaignId,
      mira: mira.id as number,
      hit: (delta: number): Call => ['update_character_hp', { characterId: mira.id, delta }],
      /** The AI makes these calls for one message. Like Gemini, it numbers every one of them call_0. */
      ai: async (...calls: Call[]) => {
        h.resetMock();
        h.script(
          ...calls.map(([name, args]) => ({ text: '', toolCalls: [{ id: 'call_0', name, arguments: args }] })),
          { text: `The air crackles (${Math.random()}).` },
        );
        const res = await h.sendMessage(campaignId, { input: 'Go on.' }, player);
        expect(res.status).toBe(201);
        return res.body.toolCalls as Array<{ isError: boolean; pendingConfirmation?: boolean }>;
      },
      waiting: async (): Promise<Entry[]> => (await api('get', `campaigns/${campaignId}/ai-dm/tool-confirmations`)).body,
      answer,
      approve: async (id: string) => expect((await answer(id)).body.result).toMatchObject({ isError: false }),
      /** What the story says became of each change that had to wait, oldest first (#2309). */
      story: async (): Promise<unknown[]> =>
        ((await api('get', `campaigns/${campaignId}/ai-dm/transcript`)).body.items as AiDmTranscriptEvent[])
          .filter((e) => e.payload.pendingConfirmation)
          .sort((a, b) => a.seq - b.seq)
          .map((e) => e.payload.outcome),
      hp: async (): Promise<number> => (await api('get', `characters/${mira.id}`)).body.hpCurrent,
      audit: async (action: string): Promise<Array<{ actor: string; detail: string }>> =>
        (await h.getAudit(campaignId)).body.filter((e: { action: string }) => e.action === `ai-dm.driver.confirmation.${action}`),
    };
  }
  type Table = Awaited<ReturnType<typeof table>>;

  /** A running fight in which a goblin attacks Mira and always hits. */
  async function goblin(t: Table): Promise<{ encounterId: number; attack: Call }> {
    const { id: encounterId } = await made(`campaigns/${t.campaignId}/encounters`, { name: 'Ambush', hidden: false });
    await made(`encounters/${encounterId}/combatants`, { kind: 'monster', name: 'Goblin', hpMax: 20, statblock: { ac: 14, dex: 10 } });
    const { combatants } = (await api('get', `encounters/${encounterId}`)).body as { combatants: Array<{ id: number; name: string }> };
    for (const c of combatants) await api('patch', `encounters/${encounterId}/combatants/${c.id}`, { initiative: c.name === 'Goblin' ? 20 : 10 });
    await made(`encounters/${encounterId}/start`);
    const [actor, target] = ['Goblin', 'Mira'].map((name) => combatants.find((c) => c.name === name)!.id);
    const spec = {
      mode: 'save',
      save: { ability: 'DEX', dc: { kind: 'fixed', dc: 60 } },
      targets: { count: 1, allow: 'any' },
      outcomes: { failure: { damage: [{ formula: '3d6', type: 'fire' }] } },
    };
    return {
      encounterId,
      attack: ['resolve_action', { encounterId, actorCombatantId: actor, actionName: 'Fire Breath', spec, targetIds: [target], commit: true }],
    };
  }
  const chains = (encounterId: number): number[] =>
    db()
      .all<{ awaiting: number }>(sql`select awaiting_confirmation as awaiting from action_pending_resolutions where encounter_id = ${encounterId}`)
      .map((row) => row.awaiting);
  /** The disk as it is right now, for a server that dies at this moment. */
  function diskNow(): string {
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'campfire-test-'));
    fs.cpSync(h.ctx.dataDir, copy, { recursive: true });
    return copy;
  }
  /** Real members, because only they get notifications. Returns the AI DM's notices to one of them. */
  function people(t: Table) {
    const [dm1, dm2, player1] = (['dm', 'dm', 'player'] as const).map((role, i) => {
      const at = { createdAt: '2026-07-27T00:00:00.000Z', updatedAt: '2026-07-27T00:00:00.000Z' };
      const { id: userId } = db().insert(users).values({ username: `member-${i}`, passwordHash: 'x', serverRole: 'user', ...at }).returning({ id: users.id }).get();
      db().insert(campaignMembers).values({ campaignId: t.campaignId, userId, role, ...at }).run();
      return userId;
    });
    const notices = async (userId: number): Promise<string[]> => {
      await new Promise((done) => setTimeout(done, 200)); // they are sent in the background
      return db()
        .all<{ body: string }>(sql`select body from notifications where type = 'ai_dm_alert' and user_id = ${userId} order by id`)
        .map((row) => row.body);
    };
    return { dm1, dm2, player1, notices };
  }
  const seatRow = (t: Table, enabled: boolean) =>
    db().run(sql`update ai_dm_seats set enabled = ${enabled ? 1 : 0} where campaign_id = ${t.campaignId}`);
  /** While this is in place, the stored state of the AI DM can be neither changed nor deleted. */
  function noSpace(): () => void {
    const events = ['update', 'delete'];
    for (const event of events) {
      db().run(sql.raw(`create trigger no_space_${event} before ${event} on ai_driver_control_state begin select raise(abort, 'disk full'); end`));
    }
    return () => events.forEach((event) => db().run(sql.raw(`drop trigger no_space_${event}`)));
  }
  /** Change the stored entries while the application is stopped. */
  async function restartWith(t: Table, change: (stored: string) => string): Promise<void> {
    const where = sql`where campaign_id = ${t.campaignId}`;
    const { stored } = db().get<{ stored: string }>(sql`select pending_tool_confirmations as stored from ai_driver_control_state ${where}`);
    db().run(sql`update ai_driver_control_state set pending_tool_confirmations = ${change(stored)} ${where}`);
    await restart();
  }

  it('brings back the same changes in the same order, and approving applies the result rolled before', async () => {
    const t = await table();
    const { attack } = await goblin(t);
    await t.ai(t.hit(-3), attack, t.hit(-4));
    const before = await t.waiting();
    expect(before.map((e) => e.tool)).toEqual(['update_character_hp', 'resolve_action', 'update_character_hp']);
    const damage = Number(/(\d+) (fire )?damage/.exec(before[1].summary ?? '')?.[1]);
    expect(damage).toBeGreaterThan(0);

    await restart();
    expect(await t.waiting()).toEqual(before);
    expect(await t.hp()).toBe(90);

    // Until a DM has answered, there is no Retry (#2452).
    expect((await h.lever(t.campaignId, 'nudge', {}, player)).status).toBe(409);
    for (const { id } of before) await t.approve(id);
    expect(await t.hp()).toBe(90 - 3 - damage - 4);
    // Retry of the same message knows that these are made, and asks for none of them again.
    h.script({ text: '', toolCalls: [{ id: 'x', name: t.hit(-3)[0], arguments: t.hit(-3)[1] }] }, { text: 'She staggers.' });
    expect((await h.lever(t.campaignId, 'nudge', {}, player)).status).toBe(201);
    expect(JSON.stringify(h.mock.received.at(-1)?.messages)).toContain('not_repeated');
    expect(await t.waiting()).toEqual([]);
    // What the AI asks for now does not get the id of an entry from before the restart.
    await t.ai(t.hit(-5));
    const [after] = await t.waiting();
    expect(before.map((e) => e.id)).not.toContain(after.id);
  });

  it('a change that was being applied when the server died may have happened, and never runs again', async () => {
    const t = await table();
    const { dm1, dm2, player1, notices } = people(t);
    await t.ai(t.hit(-3), t.hit(-4));
    const [first, second] = await t.waiting();

    // The server dies when the change is made, but its result is not noted yet.
    let crashed = '';
    const characters = h.ctx.app.get(CharactersService);
    const real = characters.patchHp.bind(characters);
    jest.spyOn(characters, 'patchHp').mockImplementationOnce(async (...args) => {
      const done = await real(...args);
      crashed = diskNow();
      return done;
    });
    await t.approve(first.id);
    await restart(crashed);

    expect(await t.hp()).toBe(87);
    expect(await t.waiting()).toEqual([{ ...first, mayHaveHappened: true }, second]);
    expect(await t.story()).toEqual(['unknown', 'waiting']);
    const again = await t.answer(first.id);
    expect(again.status).toBe(409);
    expect(again.body.message).toContain('may already have happened');
    expect(await t.hp()).toBe(87);
    await t.approve(second.id);
    expect(await t.hp()).toBe(83);

    // It stays until a DM dismisses it, and is reported once: to every DM, and to no player.
    await restart();
    expect((await t.waiting()).map((e) => e.id)).toEqual([first.id]);
    const interrupted = await t.audit('interrupted');
    expect(interrupted).toHaveLength(1);
    expect(interrupted[0].detail).toContain('approved by ai-eval-dm (user dev:ai-eval-dm), was being applied');
    for (const userId of [dm1, dm2]) {
      expect((await notices(userId)).filter((body) => body.includes('while an approved change by the AI DM was being made'))).toHaveLength(1);
    }
    expect(await notices(player1)).toEqual([]);
    expect((await t.answer(first.id, 'reject')).status).toBe(201);
    expect(await t.waiting()).toEqual([]);
    expect(await t.audit('dismissed')).toHaveLength(1);
    // Dismissing it does not claim that it was rejected.
    expect(await t.story()).toEqual(['unknown', 'applied']);
    expect(await t.hp()).toBe(83);
  });

  it('the same goes for a change that failed part-way', async () => {
    const t = await table();
    await t.ai(t.hit(-3));
    const [entry] = await t.waiting();
    const characters = h.ctx.app.get(CharactersService);
    const real = characters.patchHp.bind(characters);
    jest.spyOn(characters, 'patchHp').mockImplementationOnce(async (...args) => {
      await real(...args);
      throw new Error('disk gone');
    });
    const { body } = await t.answer(entry.id);
    expect(body).toMatchObject({ confirmation: { mayHaveHappened: true }, result: { isError: true } });
    expect(await t.waiting()).toEqual([{ ...entry, mayHaveHappened: true }]);
    expect(await t.story()).toEqual(['unknown']);
    expect((await t.answer(entry.id)).status).toBe(409);
    expect(await t.hp()).toBe(87);
  });

  it.each(['approve', 'reject'])('changes nothing when the answer (%s) cannot be saved', async (action) => {
    const t = await table();
    const { encounterId, attack } = await goblin(t);
    await t.ai(attack, t.hit(-3));
    const entries = await t.waiting();
    const spaceAgain = noSpace();
    for (const { id } of entries) expect((await t.answer(id, action)).status).toBe(503);
    expect(await t.hp()).toBe(90);
    expect(chains(encounterId)).toEqual([1]);
    expect([...(await t.audit('rejected')), ...(await t.audit('approved'))]).toEqual([]);
    spaceAgain();
    expect(await t.waiting()).toEqual(entries);
    expect(await t.story()).toEqual(['waiting', 'waiting']);
    for (const { id } of entries) expect((await t.answer(id, action)).status).toBe(201);
    await restart();
    expect(await t.waiting()).toEqual([]);
  });

  it('a server that dies during a turn keeps what waits already, and the retry does not ask for it again', async () => {
    const t = await table();
    const { attack } = await goblin(t);
    let crashed = '';
    const resolver = h.ctx.app.get(ActionResolverService);
    const real = resolver.retainPendingChainForConfirmation.bind(resolver);
    jest.spyOn(resolver, 'retainPendingChainForConfirmation').mockImplementationOnce((...args) => {
      crashed = diskNow();
      return real(...args);
    });
    await t.ai(t.hit(-3), attack);
    const [first] = await t.waiting();
    await restart(crashed);

    expect(await t.waiting()).toEqual([first]);
    expect((await h.getDriverSession(t.campaignId)).body.state).toBe('paused');
    expect((await h.lever(t.campaignId, 'resume')).status).toBe(201);
    await t.approve(first.id);
    h.script({ text: '', toolCalls: [{ id: 'x', name: t.hit(-3)[0], arguments: t.hit(-3)[1] }] }, { text: 'She staggers.' });
    expect((await h.lever(t.campaignId, 'nudge', {}, player)).status).toBe(201);
    expect(await t.waiting()).toEqual([]);
    expect(await t.hp()).toBe(87);
  });

  it.each([
    ['is told that the AI is paused after a crash', undefined],
    ['is not told so when the first thing after it is that the AI is switched off', { mode: 'off' }],
    ['nor when it is disabled', { enabled: false }],
  ])('the table %s', async (_, seat) => {
    const t = await table();
    const { player1, notices } = people(t);
    let crashed = '';
    const characters = h.ctx.app.get(CharactersService);
    h.resetMock();
    // Not in co-DM mode, so the change is made during the turn.
    await api('post', `campaigns/${t.campaignId}/ai-dm/collaborative`, { enabled: false });
    const real = characters.patchHp.bind(characters);
    jest.spyOn(characters, 'patchHp').mockImplementationOnce(async (...args) => {
      crashed = diskNow();
      return real(...args);
    });
    await t.ai(t.hit(-3));
    await restart(crashed);
    if (seat) expect((await api('put', `campaigns/${t.campaignId}/ai-dm`, seat)).status).toBe(200);
    else await h.getDriverSession(t.campaignId);
    const paused = (await notices(player1)).filter((body) => body.includes('paused until a DM resumes it'));
    expect(paused).toHaveLength(seat ? 0 : 1);
    if (!seat) return;
    // Switched on again, the AI plays on. The pause after the crash went with the session.
    expect((await api('put', `campaigns/${t.campaignId}/ai-dm`, { mode: 'driver', enabled: true })).status).toBe(200);
    await t.ai();
    expect(await notices(player1)).toEqual([]);
  });

  it.each([
    ['is told that opening the session was cut off by a crash', undefined, 1],
    ['is not told so when the first thing after it is that the AI is switched off', { mode: 'off' }, 0],
    ['nor when it is disabled', { enabled: false }, 0],
  ])('the table %s', async (_, seat, told) => {
    const t = await table();
    const { player1, notices } = people(t);
    let crashed = '';
    h.script({ text: 'Welcome back.' });
    const real = h.mock.stream.bind(h.mock);
    jest.spyOn(h.mock, 'stream').mockImplementationOnce((...args) => {
      crashed = diskNow();
      return real(...args);
    });
    await made(`campaigns/${t.campaignId}/ai-dm/start-session`);
    await restart(crashed);
    if (seat) expect((await api('put', `campaigns/${t.campaignId}/ai-dm`, seat)).status).toBe(200);
    else await h.getDriverSession(t.campaignId);
    expect((await notices(player1)).filter((body) => body.includes('opening the session'))).toHaveLength(told);
  });

  it('a seat that an older version saved as switched on with mode off is off after an update', async () => {
    const t = await table();
    db().run(sql`update ai_dm_seats set enabled = 1, mode = 'off' where campaign_id = ${t.campaignId}`);
    await restart();
    expect((await h.getSeat(t.campaignId)).body).toMatchObject({ enabled: false, mode: 'off' });
  });

  it('a seat that an older version disabled while a person ran the game starts afresh when it is switched on', async () => {
    const t = await table();
    await made(`campaigns/${t.campaignId}/ai-dm/grant-takeover`);
    seatRow(t, false);
    await restart();
    expect((await api('put', `campaigns/${t.campaignId}/ai-dm`, { enabled: true })).body).toMatchObject({ enabled: true, mode: 'driver' });
    await t.ai();
  });

  it('still runs what waited because a DM approves every change, after a restart, with that switched off and another fight ended (#2303)', async () => {
    const t = await table();
    const fight = async () => {
      const { id } = await made(`campaigns/${t.campaignId}/encounters`, { name: 'Short fight' });
      await made(`encounters/${id}/combatants`, { kind: 'monster', name: 'Rat', hpMax: 1 });
      await made(`encounters/${id}/roll-initiative`);
      await made(`encounters/${id}/start`);
      await made(`encounters/${id}/end`);
    };
    await fight();
    await t.ai(['adjust_treasury', { campaignId: t.campaignId, delta: { gp: 7 } }]);
    await restart();
    await api('post', `campaigns/${t.campaignId}/ai-dm/collaborative`, { enabled: false });
    await fight();
    const [loot] = await t.waiting();
    await t.approve(loot.id);
    expect((await api('get', `campaigns/${t.campaignId}/treasury`)).body.gp).toBe(7);
  });

  it('checks rights and the game when the DM answers, and two answers at once count once', async () => {
    const t = await table();
    const { encounterId, attack } = await goblin(t);
    await t.ai(attack, t.hit(-3), t.hit(-4));
    await restart();
    const [strike, first, second] = await t.waiting();

    expect((await t.answer(first.id, 'approve', player)).status).toBe(403);
    expect((await api('get', `campaigns/${t.campaignId}/ai-dm/tool-confirmations`, undefined, player)).status).toBe(403);

    const both = await Promise.all([t.answer(first.id), t.answer(first.id)]);
    expect(both.map((res) => res.status).sort()).toEqual([201, 400]);
    expect(await t.hp()).toBe(87);

    expect((await api('delete', `encounters/${encounterId}`)).status).toBeLessThan(300);
    expect((await t.answer(strike.id)).status).toBe(409);
    expect(await t.waiting()).toEqual([strike, second]);
    expect((await t.answer(strike.id, 'reject')).status).toBe(201);
    expect(chains(encounterId)).toEqual([0]);

    expect((await api('patch', `campaigns/${t.campaignId}`, { status: 'paused' })).status).toBe(200);
    expect((await t.answer(second.id)).status).toBe(403);
    expect((await api('patch', `campaigns/${t.campaignId}`, { status: 'active' })).status).toBe(200);
    expect(await t.waiting()).toEqual([second]);
    expect(await t.hp()).toBe(87);
  });

  it('a change to a fight the AI made itself can still be approved', async () => {
    const t = await table();
    await t.ai(['create_encounter', { campaignId: t.campaignId, name: 'Draft' }]);
    await t.approve((await t.waiting())[0].id);
    const [{ id }] = (await api('get', `campaigns/${t.campaignId}/encounters`)).body;
    await t.ai(['update_encounter', { encounterId: id, name: 'The Bridge' }]);
    await restart();
    await t.approve((await t.waiting())[0].id);
    expect((await api('get', `encounters/${id}`)).body.name).toBe('The Bridge');
  });

  it('takes over entries of the version before, and one whose tool is gone does no harm', async () => {
    const t = await table();
    await t.ai(t.hit(-3), t.hit(-4));
    await restartWith(t, (stored) => {
      const [a, b] = Object.values(JSON.parse(stored) as Record<string, Entry>);
      return JSON.stringify({
        'update_character_hp:call_0': { ...a, id: 'confirm-1' },
        'retired_tool:call_1': { ...b, id: 'confirm-2', tool: 'retired_tool' },
        // This one exists, but the AI may not use it.
        'delete_character:call_2': { ...b, id: 'confirm-3', tool: 'delete_character', args: { characterId: t.mira } },
      });
    });
    expect((await t.waiting()).map((e) => e.id)).toEqual(['confirm-1', 'confirm-2', 'confirm-3']);
    // Paused, so that the AI does not tell its story again after the last answer (#2452).
    await made(`campaigns/${t.campaignId}/ai-dm/pause`, { paused: true });
    await t.approve('confirm-1');
    expect(await t.hp()).toBe(87);
    for (const id of ['confirm-2', 'confirm-3']) {
      const res = await t.answer(id);
      expect(res.status).toBe(409);
      expect(res.body.message).toContain('may not use');
      expect((await t.waiting()).some((e) => e.id === id && !e.mayHaveHappened)).toBe(true);
      expect((await t.answer(id, 'reject')).status).toBe(201);
    }
    await made(`campaigns/${t.campaignId}/ai-dm/pause`, { paused: false });
    await t.ai(t.hit(-5));
    expect(await t.waiting()).toHaveLength(1);
    expect(await t.hp()).toBe(87);
  });

  it('tells the DM about entries that cannot be read, and keeps the others', async () => {
    const t = await table();
    await t.ai(t.hit(-3), t.hit(-4));
    const [first, second] = await t.waiting();
    await restartWith(t, (stored) => {
      const map = JSON.parse(stored) as Record<string, object>;
      return JSON.stringify(Object.fromEntries(Object.entries(map).map(([k, e], i) => [k, i === 0 ? { ...e, summary: 7 } : e])));
    });
    expect(await t.waiting()).toEqual([second]);
    expect((await t.answer(first.id)).status).toBe(400);
    await restartWith(t, () => '{"broken');
    expect(await t.waiting()).toEqual([]);
    expect(await t.audit('unreadable')).toHaveLength(2);
  });

  it('two changes with the same call id both wait when no co-DM mode is on', async () => {
    const t = await table({ coDm: false });
    const ids: number[] = [];
    for (const name of ['One', 'Two']) ids.push((await made(`campaigns/${t.campaignId}/encounters`, { name })).id);
    await t.ai(...ids.map((encounterId): Call => ['begin_encounter', { encounterId }]));
    expect((await t.waiting()).map((e) => e.args.encounterId)).toEqual(ids);
  });

  it.each([
    ['another mode, first thing after a restart', { mode: 'co_dm' }],
    ['off', { mode: 'off' }],
    ['disabled', { enabled: false }],
  ])('closes what waits when the seat is switched to %s, with an audit entry', async (_, seat) => {
    const t = await table();
    const { encounterId, attack } = await goblin(t);
    await t.ai(attack, t.hit(-3));
    const entries = await t.waiting();
    expect(chains(encounterId)).toEqual([1]);
    await restart();
    expect((await api('put', `campaigns/${t.campaignId}/ai-dm`, seat)).status).toBe(200);

    expect(await t.waiting()).toEqual([]);
    expect(await t.story()).toEqual(['failed', 'failed']);
    const closed = await t.audit('closed');
    expect(closed).toHaveLength(2);
    for (const entry of entries) expect(closed.some((row) => row.detail.includes(entry.id) && row.actor.includes('ai-eval-dm'))).toBe(true);
    expect(chains(encounterId)).toEqual([0]);
    expect((await t.answer(entries[1].id)).status).toBe(400);
    await restart();
    expect(await t.waiting()).toEqual([]);
    expect(await t.hp()).toBe(90);
  });

  it.each([{ mode: 'off' }, { enabled: false }])('switching off (%j) works when it cannot be saved, and what waited does not come back', async (seat) => {
    const t = await table();
    const { encounterId, attack } = await goblin(t);
    await t.ai(attack, t.hit(-3));
    const spaceAgain = noSpace();
    expect((await api('put', `campaigns/${t.campaignId}/ai-dm`, seat)).status).toBe(200);
    expect(await t.waiting()).toEqual([]);
    spaceAgain();
    await restart();
    expect(await t.waiting()).toEqual([]);
    expect((await api('put', `campaigns/${t.campaignId}/ai-dm`, { mode: 'driver', enabled: true })).status).toBe(200);
    await restart();
    expect(await t.waiting()).toEqual([]);
    expect(chains(encounterId)).toEqual([0]);
  });

  it.each([
    ['when it is loaded', false],
    ['when the AI is switched on before anything looked', true],
  ])('closes what an older version left on a seat that is off, %s', async (_, switchOn) => {
    const t = await table();
    const { encounterId, attack } = await goblin(t);
    await t.ai(attack, t.hit(-3));
    seatRow(t, false);
    await restart();
    if (switchOn) expect((await api('put', `campaigns/${t.campaignId}/ai-dm`, { enabled: true })).status).toBe(200);
    expect(await t.waiting()).toEqual([]);
    expect(await t.audit('closed')).toHaveLength(2);
    expect(chains(encounterId)).toEqual([0]);
    await restart();
    expect(await t.audit('closed')).toHaveLength(2);
  });

  it('refuses an approval while the AI is off on the server or in the campaign, and says why', async () => {
    const t = await table();
    await t.ai(t.hit(-3));
    const [entry] = await t.waiting();
    expect((await api('patch', 'settings', { experimentalAiDm: false })).status).toBe(200);
    const onServer = await t.answer(entry.id);
    expect(onServer.status).toBe(409);
    expect(onServer.body.message).toContain('AI is turned off on this server');
    await h.enableExperimental();

    seatRow(t, false);
    const inCampaign = await t.answer(entry.id);
    expect(inCampaign.status).toBe(409);
    expect(inCampaign.body.message).toContain('does not run the game in this campaign');
    expect(await t.hp()).toBe(90);
    seatRow(t, true);
    expect(await t.waiting()).toEqual([entry]);
    await t.approve(entry.id);
  });

  it.each([{ mode: 'off' }, { enabled: false }])('a change that fails after the seat was switched off meanwhile (%j) does not wait on it', async (seat) => {
    const t = await table();
    const { encounterId, attack } = await goblin(t);
    await t.ai(attack, t.hit(-3));
    const [strike, hit] = await t.waiting();
    const switchOff = async () => expect((await api('put', `campaigns/${t.campaignId}/ai-dm`, seat)).status).toBe(200);
    const characters = h.ctx.app.get(CharactersService);
    jest.spyOn(characters, 'patchHp').mockImplementationOnce(async () => {
      await switchOff();
      throw new Error('disk gone');
    });
    expect((await t.answer(hit.id)).body.result.isError).toBe(true);
    expect(await t.waiting()).toEqual([]);
    expect(await t.story()).toEqual(['failed', 'unknown']);
    expect((await t.audit('closed')).map((row) => row.detail.includes('it may have happened before'))).toEqual(
      expect.arrayContaining([true, false]),
    );
    expect((await t.answer(strike.id)).status).toBe(400);
    expect(chains(encounterId)).toEqual([0]);
    await restart();
    expect(await t.waiting()).toEqual([]);
  });

  /** Runs `change` after the AI's action was rolled and before it is added to the list. */
  async function whileRolling(t: Table, attack: Call, change: () => unknown): Promise<void> {
    const resolver = h.ctx.app.get(ActionResolverService);
    const real = resolver.retainPendingChainForConfirmation.bind(resolver);
    jest.spyOn(resolver, 'retainPendingChainForConfirmation').mockImplementationOnce((...args) => {
      const kept = real(...args);
      change();
      return kept;
    });
    await t.ai(attack);
  }

  it.each([
    ['switched to another mode', (t: Table) => h.ctx.app.get(AiDriverService).teardownSession(t.campaignId)],
    ['disabled', (t: Table) => seatRow(t, false)],
  ])('adds nothing when the seat is %s while an action is being rolled', async (_, switchOff) => {
    const t = await table();
    const { encounterId, attack } = await goblin(t);
    await whileRolling(t, attack, () => switchOff(t));
    expect(await t.waiting()).toEqual([]);
    expect(await t.audit('queued')).toEqual([]);
    expect(chains(encounterId)).toEqual([0]);
  });

  it('adds nothing when the seat is disabled while the fight of the change is being looked up (#2309)', async () => {
    const t = await table();
    const { encounterId, attack } = await goblin(t);
    type Lookup = { resolveToolResourceIdentity: (...args: unknown[]) => Promise<unknown> };
    const driver = h.ctx.app.get(AiDriverService) as unknown as Lookup;
    const real = driver.resolveToolResourceIdentity.bind(driver);
    jest.spyOn(driver, 'resolveToolResourceIdentity').mockImplementationOnce(async (...args) => {
      const found = await real(...args);
      seatRow(t, false);
      return found;
    });
    await t.ai(attack);
    expect(await t.audit('queued')).toEqual([]);
    expect(await t.story()).toEqual([]);
    expect(chains(encounterId)).toEqual([0]);
  });

  it('keeps the rolled change when a DM pauses the AI while it is being rolled', async () => {
    const t = await table();
    const { encounterId, attack } = await goblin(t);
    await whileRolling(t, attack, () => h.ctx.app.get(AiDriverService).setPaused(t.campaignId, true));
    const [strike] = await t.waiting();
    expect(strike.tool).toBe('resolve_action');
    expect(chains(encounterId)).toEqual([1]);
    await t.approve(strike.id);
    expect(await t.hp()).toBeLessThan(90);
  });
});
