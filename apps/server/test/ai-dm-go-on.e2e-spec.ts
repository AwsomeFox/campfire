import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import type { AiDmTranscriptEvent } from '@campfire/schema';
import { createAiEvalHarness, dm, player, viewer, type AiEvalHarness } from './ai-eval-harness';
import { CharactersService } from '../src/modules/characters/characters.service';
import { DB_HOLDER, type DbHolder } from '../src/db/db.module';
import { AI_PROVIDER_RESOLVER, type AiProviderResolver } from '../src/modules/ai-driver/ai-provider-resolver';
import { AiProviderError } from '../src/modules/ai-dm/providers/errors';
import { GO_ON_PROMPT, REPLY_UNREAD } from '../src/modules/ai-driver/ai-driver.service';
import type { MockAiProvider } from '../src/modules/ai-dm/providers/mock-provider';

/**
 * #2381 — once a DM has answered the AI's changes, they can let it go on with one tap. When they approved
 * only some, it goes on by itself, because players have not read its reply (#2452).
 */
describe('ai-dm driver — the AI goes on after the answers (#2381)', () => {
  let h: AiEvalHarness;

  beforeEach(async () => {
    h = await createAiEvalHarness({ model: 'go-on-model' });
    await h.enableExperimental();
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await h.close();
  });

  type Call = [tool: string, args: Record<string, unknown>];
  const OUTAGE = { text: '', throwError: new AiProviderError('auth', 'mock: provider down', { provider: 'mock' }) };
  const MESSAGE = 'I pull the lever.';

  async function restart(): Promise<void> {
    const { dataDir } = h.ctx;
    await h.ctx.app.close();
    h = await createAiEvalHarness({ model: 'go-on-model', dataDir });
  }
  const api = (method: 'get' | 'post' | 'put' | 'patch', url: string, body?: object, headers = dm) => {
    const req = request(h.server)[method](`/api/v1/${url}`).set(headers);
    return body ? req.send(body) : req;
  };
  const ok = async (method: 'get' | 'post' | 'put' | 'patch', url: string, body?: object) => {
    const res = await api(method, url, body);
    if (res.status >= 300) throw new Error(`${url}: ${res.status} ${res.text}`);
    return res.body;
  };
  const script = (calls: Call[], last: Parameters<typeof h.script>[0]) => {
    h.resetMock();
    h.script(...calls.map(([name, args], i) => ({ text: '', toolCalls: [{ id: `call_${i}`, name, arguments: args }] })), last);
  };
  /** Run `act` once, when the model is asked and before it answers. */
  const whileWriting = (act: () => Promise<unknown>) => {
    const real = h.mock.stream.bind(h.mock);
    let done = false;
    const stream: MockAiProvider['stream'] = async function* (req, opts) {
      if (!done) {
        done = true;
        await act();
      }
      yield* real(req, opts);
    };
    jest.spyOn(h.mock, 'stream').mockImplementation(stream);
  };
  /** All that the model was sent in its nth request since the last script. */
  const sent = (n = 0): string => h.mock.received[n].messages.map((m) => m.content ?? '').join('\n');

  async function table() {
    const campaignId = await h.createCampaign('Go on');
    const at = `campaigns/${campaignId}`;
    expect((await h.configureSeat(campaignId, { mode: 'driver', approveChanges: false, tokenBudget: 10_000_000 })).status).toBe(200);
    const { id: mira } = await ok('post', `${at}/characters`, { name: 'Mira', hpCurrent: 90, hpMax: 90 });
    await ok('post', `${at}/ai-dm/collaborative`, { enabled: true });
    const t = {
      campaignId,
      at,
      hit: (delta: number): Call => ['update_character_hp', { characterId: mira, delta }],
      ai: async (calls: Call[], input = MESSAGE) => {
        script(calls, { text: `The air crackles (${Math.random()}).` });
        expect((await h.sendMessage(campaignId, { input }, player)).status).toBe(201);
      },
      waiting: async (): Promise<Array<{ id: string; args: { delta?: number } }>> => ok('get', `${at}/ai-dm/tool-confirmations`),
      answer: async (id: string, action: 'approve' | 'reject', reason?: string) =>
        ok('post', `${at}/ai-dm/tool-confirmation`, { action, confirmationId: id, reason }),
      /** Approves some and rejects some while the AI is paused, so that it does not go on by itself. */
      answerPaused: async (answers: () => Promise<unknown>) => {
        await ok('post', `${at}/ai-dm/pause`, { paused: true });
        await answers();
        await ok('post', `${at}/ai-dm/pause`, { paused: false });
      },
      approveAll: async () => {
        for (const { id } of await t.waiting()) await t.answer(id, 'approve');
      },
      offered: async (): Promise<boolean> => (await ok('get', `${at}/ai-dm/go-on`)).offered,
      tap: (headers = dm) => api('post', `${at}/ai-dm/go-on`, undefined, headers),
      /** Not offered, and a tap from an old page starts nothing. */
      expectNoOffer: async (status = 409) => {
        const requests = h.mock.received.length;
        expect(await t.offered()).toBe(false);
        expect((await t.tap()).status).toBe(status);
        expect(h.mock.received).toHaveLength(requests);
      },
      hp: async (): Promise<number> => (await ok('get', `characters/${mira}`)).hpCurrent,
      story: async (headers = player): Promise<AiDmTranscriptEvent[]> =>
        (await api('get', `${at}/ai-dm/transcript?limit=200`, undefined, headers)).body.items,
    };
    return t;
  }

  it('goes on with the outcome, once a DM taps', async () => {
    const t = await table();
    const reason = 'Mira has cover, take the statue.';
    await t.ai([t.hit(-1), t.hit(-2), t.hit(-4)]);
    await t.expectNoOffer();
    const [first, second, third] = await t.waiting();
    await t.answer(first.id, 'approve');
    await t.answer(second.id, 'reject', reason);
    await t.expectNoOffer(); // one of the turn still waits
    await t.answerPaused(() => t.answer(third.id, 'approve'));
    expect(await t.hp()).toBe(85);

    script([t.hit(-8)], { text: 'Stone splinters fly from the statue.' });
    expect(await t.offered()).toBe(true);
    expect(h.mock.received).toHaveLength(0);

    const before = await t.story(dm);
    const res = await t.tap();
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ stopReason: 'complete', narration: 'Stone splinters fly from the statue.' });
    expect(sent()).toMatch(/update_character_hp: approved by the DM, and done\.[^]*update_character_hp: rejected by the DM\. It did not happen\./);
    expect(sent()).toContain(`"noteFromDm":"${reason}"`);
    // The server's prompt is not put to the AI as something a player wrote.
    expect(h.mock.received[0].messages.map((m) => m.content)).toContain(GO_ON_PROMPT);
    // The AI hears that the players have not read what was not approved as a whole (#2452).
    expect(sent()).toContain(REPLY_UNREAD);
    // The players' message is in the history, and is not put to the AI as if it were said again.
    expect(sent().split(MESSAGE)).toHaveLength(2);
    expect((await t.waiting()).map((c) => c.args.delta)).toEqual([-8]);
    expect(await t.hp()).toBe(85);
    expect((await h.getAudit(t.campaignId)).body.filter((e: { action: string }) => e.action === 'ai-dm.driver.go_on')).toHaveLength(1);

    // The story gets the AI's reply and no word about the answers, for anyone.
    const added = (await t.story(dm)).slice(before.length);
    expect(added.map((e) => e.kind)).toEqual(['tool', 'narration', 'turn.ended']);
    const seen = JSON.stringify([await t.story(), (await api('get', `${t.at}/ai-dm/session`, undefined, player)).body]);
    expect(seen).not.toMatch(/has cover|noteFromDm|DM has answered/);
    expect((await t.story()).filter((e) => e.kind === 'player.action')).toHaveLength(1);

    // It asked for something new, so it can go on again after that is answered, and only once.
    await t.expectNoOffer();
    await t.approveAll();
    script([], { text: 'Mira slides down the wall.' });
    expect((await t.tap()).status).toBe(201);
    // All of that one was approved, so the players have read it.
    expect(sent()).not.toContain(REPLY_UNREAD);
    expect(await t.hp()).toBe(77);
    await t.expectNoOffer();
  });

  it('is for a DM only', async () => {
    const t = await table();
    await t.ai([t.hit(-1)]);
    await t.approveAll();
    h.resetMock();
    for (const who of [player, viewer]) {
      expect((await api('get', `${t.at}/ai-dm/go-on`, undefined, who)).status).toBe(403);
      expect((await t.tap(who)).status).toBe(403);
    }
    expect(h.mock.received).toHaveLength(0);
    expect(await t.offered()).toBe(true);
  });

  it.each([
    ['paused', 'post', 'ai-dm/pause', { paused: true }, 503],
    ['stopped for safety', 'post', 'safety/hold', {}, 503],
    ['taken over by a person', 'post', 'ai-dm/grant-takeover', {}, 503],
    ['switched off', 'put', 'ai-dm', { mode: 'off', enabled: false }, 403],
    ['out of tokens', 'put', 'ai-dm', { tokenBudget: 1 }, 403],
    ['done for today', 'post', 'ai-dm/wrap-up', undefined, 409],
  ] as const)('is not offered while the AI is %s', async (_, method, path, body, status) => {
    const t = await table();
    await t.ai([t.hit(-1)]);
    await t.approveAll();
    expect(await t.offered()).toBe(true);
    script([], { text: 'Goodbye.' });
    await ok(method, `${t.at}/${path}`, body);
    await t.expectNoOffer(status);
  });

  it('is offered again after a pause, and not after the AI was switched off and on', async () => {
    const t = await table();
    await t.ai([t.hit(-1)]);
    await t.approveAll();
    await ok('post', `${t.at}/ai-dm/pause`, { paused: true });
    await ok('post', `${t.at}/ai-dm/pause`, { paused: false });
    expect(await t.offered()).toBe(true);

    await t.ai([t.hit(-2)]);
    // The changes are closed, and the AI starts afresh.
    for (const mode of ['off', 'driver'] as const) await h.configureSeat(t.campaignId, { mode, enabled: mode === 'driver', tokenBudget: 10_000_000 });
    expect(await t.waiting()).toEqual([]);
    await t.expectNoOffer();
  });

  it('a double tap, or two DMs at once, start one turn', async () => {
    const t = await table();
    await t.ai([t.hit(-1)]);
    await t.approveAll();
    script([], { text: 'The floor gives way.' });
    whileWriting(async () => {
      await t.expectNoOffer(); // it is writing
    });
    const taps = await Promise.all([t.tap(), t.tap(), t.tap()]);
    expect(taps.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    expect((await t.tap()).status).toBe(409); // a late one
    expect(h.mock.received).toHaveLength(1);
    expect((await t.story()).filter((e) => e.kind === 'narration')).toHaveLength(2);
  });

  it('is still right after a restart, before and after the tap', async () => {
    const t = await table();
    await t.ai([t.hit(-1), t.hit(-2)]);
    await restart();
    expect(await t.offered()).toBe(false);
    const [first, second] = await t.waiting();
    await t.answer(first.id, 'approve');
    await t.answerPaused(() => t.answer(second.id, 'reject', 'Not her.'));
    await restart();
    expect(await t.offered()).toBe(true);
    script([], { text: 'Dust settles.' });
    expect((await t.tap()).status).toBe(201);
    expect(sent()).toContain('"noteFromDm":"Not her."');
    expect(await t.hp()).toBe(89);
    await restart();
    await t.expectNoOffer();
  });

  it('is gone when a new message comes in between, or a player lets the AI try again', async () => {
    const t = await table();
    await t.ai([t.hit(-1)]);
    await t.approveAll();
    expect(await t.offered()).toBe(true);
    await t.ai([], 'I listen at the door.');
    await t.expectNoOffer();

    await t.ai([t.hit(-1)]);
    await t.approveAll();
    script([], { text: 'Silence.' });
    await h.lever(t.campaignId, 'nudge', {}, player);
    await t.expectNoOffer();
  });

  it('covers an answer to a change from before the last message, and tells each answer once', async () => {
    const t = await table();
    // An AI that acts alone may take new messages while such a change waits.
    await ok('post', `${t.at}/ai-dm/collaborative`, { enabled: false });
    for (const name of ['Bridge', 'Cave']) {
      const { id } = await ok('post', `${t.at}/encounters`, { name, hidden: true });
      await t.ai([['begin_encounter', { encounterId: id }]], `To the ${name}.`);
    }
    for (const { id } of await t.waiting()) await t.answer(id, 'reject');
    script([], { text: 'All is quiet.' });
    expect((await t.tap()).status).toBe(201);
    expect(sent().match(/begin_encounter: rejected by the DM/g)).toHaveLength(2);
    await t.expectNoOffer();
    await t.ai([], 'I listen at the door.');
    expect(sent()).not.toContain('begin_encounter');
  });

  it('is offered for answers that came while the AI was still writing', async () => {
    const t = await table();
    script([t.hit(-1)], { text: 'The air crackles.' });
    const real = h.mock.stream.bind(h.mock);
    jest.spyOn(h.mock, 'stream').mockImplementation(async function* (req, opts) {
      await t.approveAll();
      yield* real(req, opts);
    });
    await h.sendMessage(t.campaignId, { input: MESSAGE }, player);
    expect(await t.hp()).toBe(89);
    expect(await t.offered()).toBe(true);
  });

  it.each(['tap again', 'Retry'])('when the AI does not answer, it can still go on: %s', async (how) => {
    const t = await table();
    await t.ai([t.hit(-1), t.hit(-2)]);
    const [first, second] = await t.waiting();
    await t.answer(first.id, 'approve');
    await t.answerPaused(() => t.answer(second.id, 'reject', 'Not her.'));
    script([], OUTAGE);
    expect((await t.tap()).body.stopReason).toBe('provider_error');
    expect(await t.offered()).toBe(true);
    await restart();
    script([], { text: 'Dust settles.' });
    const res = how === 'Retry' ? await h.lever(t.campaignId, 'nudge', { hint: 'Hurry up.' }, player) : await t.tap();
    expect(res.body.stopReason).toBe('complete');
    expect(sent()).toContain('"noteFromDm":"Not her."');
    expect(h.mock.received[0].messages.map((m) => m.content)).toContain(GO_ON_PROMPT);
    expect(sent().split(MESSAGE)).toHaveLength(2);
    await t.expectNoOffer();
  });

  it('Retry makes nothing twice that the failed turn already made', async () => {
    const t = await table();
    await t.ai([t.hit(-1)]);
    await t.approveAll();
    await ok('post', `${t.at}/ai-dm/collaborative`, { enabled: false });
    script([t.hit(-2)], OUTAGE);
    expect((await t.tap()).body.stopReason).toBe('provider_error');
    expect(await t.hp()).toBe(87);
    script([t.hit(-2), t.hit(-4)], { text: 'Dust settles.' });
    expect((await h.lever(t.campaignId, 'nudge', {}, player)).body.stopReason).toBe('complete');
    expect(await t.hp()).toBe(83);
  });

  it('a player can dispute what the AI told when it went on', async () => {
    const t = await table();
    await t.ai([t.hit(-1)]);
    await t.approveAll();
    script([], { text: 'Mira falls down the stairs.' });
    await t.tap();
    script([], { text: 'Mira catches the rail.' });
    const res = await h.lever(t.campaignId, 'flag', { objection: 'Mira is not near the stairs.' }, player);
    expect(res.body).toMatchObject({ stopReason: 'complete', narration: 'Mira catches the rail.' });
    expect(sent()).toMatch(/Your last ruling was: "Mira falls down the stairs\."[^]*DISPUTES[^]*Mira is not near the stairs\./);
    expect(JSON.stringify(await t.story())).not.toContain('DM has answered');
    await t.expectNoOffer();
  });

  it.each(['pause', 'safety stop', 'restart'])('is offered again when a %s cut the turn short before the AI wrote anything', async (how) => {
    const t = await table();
    await t.ai([t.hit(-1)]);
    await t.approveAll();
    script([], { text: 'The floor gives way.' });
    if (how === 'restart') {
      // The server dies while the AI service is thinking: what is saved then is what counts.
      const saved = mkdtempSync(join(tmpdir(), 'campfire-go-on-'));
      cpSync(h.ctx.dataDir, saved, { recursive: true, filter: (file) => !file.includes('campfire.db') });
      whileWriting(async () => {
        h.ctx.app.get<DbHolder>(DB_HOLDER).raw.exec(`VACUUM INTO '${join(saved, 'campfire.db')}'`);
      });
      await t.tap();
      await h.close();
      h = await createAiEvalHarness({ model: 'go-on-model', dataDir: saved });
    } else {
      whileWriting(async () => {
        await (how === 'pause' ? ok('post', `${t.at}/ai-dm/pause`, { paused: true }) : ok('post', `${t.at}/safety/hold`, {}));
      });
      expect((await t.tap()).body).toMatchObject({ stopReason: 'frozen', narration: '' });
      if (how === 'safety stop') await ok('post', `${t.at}/safety/release`, { recovery: 'resume' });
    }
    await t.expectNoOffer(503);
    await ok('post', `${t.at}/ai-dm/pause`, { paused: false });
    expect(await t.offered()).toBe(true);
    script([], { text: 'The floor gives way.' });
    expect((await t.tap()).body.stopReason).toBe('complete');
    expect(sent()).toContain('approved by the DM, and done');
    await t.expectNoOffer();
  });

  it('goes on after a turn that broke off, knowing what was made and what the players said', async () => {
    const t = await table();
    script([t.hit(-1)], OUTAGE);
    expect((await h.sendMessage(t.campaignId, { input: MESSAGE }, player)).body.stopReason).toBe('provider_error');
    await t.approveAll();
    script([], { text: 'A dart hits Mira.' });
    expect((await t.tap()).body.stopReason).toBe('complete');
    expect(sent().split(MESSAGE)).toHaveLength(2);
    expect(sent()).toContain('approved by the DM, and done');
  });

  it('answers a message whose turn failed, and does not say that the players are silent', async () => {
    const t = await table();
    const unanswered = 'I run to the door and open it!';
    await h.ctx.app.listen(0, '127.0.0.1'); // Two requests at once, and one ends long before the other.
    script([t.hit(-1)], { text: 'The air crackles.' });
    h.script(OUTAGE);
    let message: Promise<{ body: { stopReason?: string } }> | undefined;
    whileWriting(async () => {
      message = h.sendMessage(t.campaignId, { input: unanswered }, player).then((r) => r);
      for (let i = 0; i < 100 && !JSON.stringify(await t.story()).includes(unanswered); i += 1) await new Promise((r) => setTimeout(r, 10));
    });
    await h.sendMessage(t.campaignId, { input: MESSAGE }, player);
    await t.approveAll();
    // It waited for the DM, and the AI does not answer.
    expect((await message)?.body.stopReason).toBe('provider_error');
    // The same when that turn fails too and somebody presses Retry.
    for (const how of ['tap', 'Retry']) {
      script([], OUTAGE);
      await (how === 'tap' ? t.tap() : h.lever(t.campaignId, 'nudge', {}, player));
      expect(sent().split(unanswered)).toHaveLength(2);
      expect(sent()).toMatch(/If the players wrote something that you have not answered yet, answer\s+it now/);
      expect(sent()).not.toContain('nothing new');
    }
  });

  it('knows what its last turn made without approval, and may still make an equal change', async () => {
    const t = await table();
    const { id: questId } = await ok('post', `${t.at}/quests`, { title: 'Hidden bell', hidden: true });
    await ok('post', `${t.at}/ai-dm/collaborative`, { enabled: false });
    await t.ai([t.hit(-5), ['update_quest', { questId, title: 'New bell' }]]);
    expect(await t.hp()).toBe(85);
    const [{ id }] = await ok('get', `${t.at}/proposals`);
    await ok('post', `proposals/${id}/approve`);
    const made = /do not repeat them\.\n- update_character_hp: done\.\n[^]*delta\\":-5/;
    script([], OUTAGE);
    expect((await t.tap()).body.stopReason).toBe('provider_error');
    expect(sent()).toMatch(made);
    expect(sent().match(/update_quest: /g)).toHaveLength(1);
    await restart();
    script([t.hit(-5)], { text: 'The bell rings, and Mira falls again.' });
    await h.lever(t.campaignId, 'nudge', {}, player);
    expect(sent()).toMatch(made);
    expect(await t.hp()).toBe(80);
    // Settled now: the next message is not told about that turn again.
    await t.ai([], 'I listen.');
    expect(sent()).not.toContain('update_character_hp');
  });

  it('leaves a message that comes in while it starts to the next turn', async () => {
    const t = await table();
    await t.ai([t.hit(-1)]);
    await t.approveAll();
    script([], { text: 'Dust settles.' });
    h.script({ text: 'The door is locked.' });
    const provider = h.ctx.app.get<AiProviderResolver>(AI_PROVIDER_RESOLVER);
    const resolve = provider.resolve.bind(provider);
    let message: Promise<unknown> | undefined;
    jest.spyOn(provider, 'resolve').mockImplementation(async (id: number) => {
      if (!message) {
        message = h.sendMessage(t.campaignId, { input: 'I run to the door!' }, player).then((r) => r);
        for (let i = 0; i < 100 && !JSON.stringify(await t.story()).includes('I run'); i += 1) await new Promise((r) => setTimeout(r, 10));
      }
      return resolve(id);
    });
    expect((await t.tap()).body.narration).toBe('Dust settles.');
    await message;
    expect(h.mock.received).toHaveLength(2);
    expect(sent(0)).not.toContain('I run to the door!');
    expect(sent(1)).toContain('I run to the door!');
  });

  describe('in a fight', () => {
    async function fight() {
      const t = await table();
      const strike = {
        name: 'Strike', kind: 'melee', toHit: '', damage: '1 bludgeoning', notes: '',
        spec: {
          mode: 'save',
          save: { ability: 'DEX', dc: { kind: 'fixed', dc: 1 } },
          cost: { slot: 'action', count: 1 },
          targets: { count: 1, allow: 'any' },
          outcomes: { failure: { damage: [{ flat: 6, type: 'bludgeoning' }] }, success: { halfDamage: true } },
        },
      };
      for (const name of ['Ash', 'Birch', 'Cedar']) await ok('post', `${t.at}/characters`, { name, hpCurrent: 9, hpMax: 9, actions: [strike] });
      const { id: encounterId, combatants } = await ok('post', `${t.at}/encounters`, { name: 'Ambush', hidden: false });
      const idOf = (name: string): number => combatants.find((c: { name: string }) => c.name === name).id;
      for (const [name, initiative] of Object.entries({ Ash: 20, Birch: 15, Cedar: 10, Mira: 5 })) {
        await ok('patch', `encounters/${encounterId}/combatants/${idOf(name)}`, { initiative });
      }
      await ok('post', `encounters/${encounterId}/start`);
      const now = () => ok('get', `encounters/${encounterId}`);
      return {
        ...t,
        attack: (name: string): Call => [
          'resolve_action',
          { encounterId, actorCombatantId: idOf(name), actionIndex: 0, targetIds: [idOf('Mira')], commit: true },
        ],
        next: ['next_turn', { encounterId }] as Call,
        nextTurn: () => ok('post', `encounters/${encounterId}/next-turn`, {}),
        asked: async () => (await t.waiting()).map((c) => (c as unknown as { tool: string }).tool),
        turnOf: async (): Promise<string> => {
          const { combatants: all, currentCombatantId, round } = await now();
          return `${round} ${all.find((c: { id: number }) => c.id === currentCombatantId).name}`;
        },
        miraHp: async (): Promise<number> => (await now()).combatants.find((c: { name: string }) => c.name === 'Mira').hpCurrent,
      };
    }

    it('each creature can end its turn, tap after tap', async () => {
      const t = await fight();
      await t.ai([t.attack('Ash'), t.next]);
      await t.approveAll();
      for (const [name, turn] of [['Birch', '1 Birch'], ['Cedar', '1 Cedar']]) {
        expect(await t.turnOf()).toBe(turn);
        script([t.attack(name), t.next], { text: `${name} strikes.` });
        expect((await t.tap()).status).toBe(201);
        expect(await t.asked()).toEqual(['resolve_action', 'next_turn']);
        await t.approveAll();
      }
      expect(await t.turnOf()).toBe('1 Mira');
    });

    it('a creature can make the same attack a round later', async () => {
      const t = await fight();
      await t.ai([t.attack('Ash'), t.next]);
      await t.approveAll();
      for (let i = 0; i < 3; i += 1) await t.nextTurn();
      expect(await t.turnOf()).toBe('2 Ash');
      const hp = await t.miraHp();
      await restart();
      script([t.attack('Ash'), t.next], { text: 'Ash strikes again.' });
      expect((await t.tap()).status).toBe(201);
      expect(await t.asked()).toEqual(['resolve_action', 'next_turn']);
      await t.approveAll();
      expect(await t.miraHp()).toBeLessThan(hp);
      expect(await t.turnOf()).toBe('2 Birch');
    });
  });

  it('waits for a proposal of the same turn, and not for an older one', async () => {
    const t = await table();
    const propose = (title: string): Call => ['create_quest', { campaignId: t.campaignId, title }];
    // From before a DM approved every change: nobody waits for its answer.
    const { id: questId } = await ok('post', `${t.at}/quests`, { title: 'Hidden bell', hidden: true });
    await ok('post', `${t.at}/ai-dm/collaborative`, { enabled: false });
    await t.ai([['update_quest', { questId, title: 'Old bell' }]]);
    await ok('post', `${t.at}/ai-dm/collaborative`, { enabled: true });
    await t.ai([propose('New bell'), t.hit(-1)]);
    await t.approveAll();
    await t.expectNoOffer();
    const filed: Array<{ id: number; payload: { title: string } }> = await ok('get', `${t.at}/proposals`);
    await t.answerPaused(() =>
      ok('post', `proposals/${filed.find((p) => JSON.stringify(p).includes('New bell'))!.id}/reject`, { note: 'No bells.' }));
    expect(await t.offered()).toBe(true);
    script([], { text: 'No bell rings.' });
    expect((await t.tap()).status).toBe(201);
    expect(sent()).toContain('No bells.');
    await t.expectNoOffer();
    // The old one is answered at last, which the AI has not heard.
    await ok('post', `proposals/${filed.find((p) => JSON.stringify(p).includes('Old bell'))!.id}/approve`);
    expect(await t.offered()).toBe(true);
  });

  it('waits until the DM has looked at a change that may have happened', async () => {
    const t = await table();
    await t.ai([t.hit(-1)]);
    const [{ id }] = await t.waiting();
    jest.spyOn(h.ctx.app.get(CharactersService), 'patchHp').mockRejectedValueOnce(new Error('SQLITE_IOERR'));
    await t.answer(id, 'approve');
    await t.expectNoOffer();
    await t.answer(id, 'reject');
    expect(await t.offered()).toBe(true);
    script([], { text: 'Mira looks up.' });
    await t.tap();
    expect(sent()).toContain('result unknown');
    expect(await t.hp()).toBe(90);
  });
});
