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
import type { MockAiProvider } from '../src/modules/ai-dm/providers/mock-provider';

/** #2381 — once a DM has answered the AI's changes, they can let it go on with one tap. */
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
    expect((await h.configureSeat(campaignId, { mode: 'driver', tokenBudget: 10_000_000 })).status).toBe(200);
    const { id: mira } = await ok('post', `${at}/characters`, { name: 'Mira', hpCurrent: 90, hpMax: 90 });
    await ok('post', `${at}/ai-dm/collaborative`, { enabled: true });
    const t = {
      campaignId,
      at,
      hit: (delta: number): Call => ['update_character_hp', { characterId: mira, delta }],
      xp: ['award_xp', { campaignId, characterId: mira, amount: 50 }] as Call,
      miraXp: async (): Promise<number> => (await ok('get', `characters/${mira}`)).xp,
      /** From here on only what is important waits for a DM. */
      fewerApprovals: () => ok('post', `${at}/ai-dm/collaborative`, { enabled: false }),
      ai: async (calls: Call[], input = MESSAGE) => {
        script(calls, { text: `The air crackles (${Math.random()}).` });
        expect((await h.sendMessage(campaignId, { input }, player)).status).toBe(201);
      },
      waiting: async (): Promise<Array<{ id: string; args: { delta?: number } }>> => ok('get', `${at}/ai-dm/tool-confirmations`),
      answer: async (id: string, action: 'approve' | 'reject', reason?: string) =>
        ok('post', `${at}/ai-dm/tool-confirmation`, { action, confirmationId: id, reason }),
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

  it('goes on with the outcome, once a DM taps: nothing answered is made or asked for again', async () => {
    const t = await table();
    const reason = 'Mira has cover, take the statue.';
    await t.ai([t.hit(-1), t.hit(-2), t.hit(-4)]);
    await t.expectNoOffer();
    const [first, second, third] = await t.waiting();
    await t.answer(first.id, 'approve');
    await t.answer(second.id, 'reject', reason);
    await t.expectNoOffer(); // one of the turn still waits
    await t.answer(third.id, 'approve');
    expect(await t.hp()).toBe(85);

    // Nothing goes on by itself.
    script([t.hit(-1), t.hit(-2), t.hit(-4), t.hit(-8)], { text: 'Stone splinters fly from the statue.' });
    expect(await t.offered()).toBe(true);
    expect(h.mock.received).toHaveLength(0);

    const before = await t.story();
    const res = await t.tap();
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ stopReason: 'complete', narration: 'Stone splinters fly from the statue.' });
    expect(sent()).toMatch(/update_character_hp: approved by the DM, and done\.[^]*update_character_hp: rejected by the DM\. It did not happen\./);
    expect(sent()).toContain(`"noteFromDm":"${reason}"`);
    // The players' message is in the history, and is not put to the AI as if it were said again.
    expect(sent().split(MESSAGE)).toHaveLength(2);
    // Only what is new was asked for, and nothing was made.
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
    for (const mode of ['off', 'driver'] as const) await h.configureSeat(t.campaignId, { mode, enabled: mode === 'driver', tokenBudget: 10_000_000 });
    // Nobody answered the change: it was closed.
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
    await t.answer(second.id, 'reject', 'Not her.');
    await restart();
    expect(await t.offered()).toBe(true);
    script([t.hit(-1), t.hit(-2)], { text: 'Dust settles.' });
    expect((await t.tap()).status).toBe(201);
    expect(sent()).toContain('"noteFromDm":"Not her."');
    expect(await t.waiting()).toEqual([]);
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

  it('covers an answer to a change from before the last message, which is not made again either', async () => {
    const t = await table();
    await t.ai([t.hit(-1)]);
    await t.ai([t.hit(-2)], 'I listen at the door.');
    await t.approveAll();
    expect(await t.hp()).toBe(87);
    script([t.hit(-1), t.hit(-2), t.hit(-4)], { text: 'The door holds.' });
    expect((await t.tap()).status).toBe(201);
    expect((await t.waiting()).map((c) => c.args.delta)).toEqual([-4]);
    expect(await t.hp()).toBe(87);

    // The next time it is told only what is new, and still makes none of them again.
    await t.approveAll();
    script([t.hit(-1), t.hit(-2), t.hit(-4)], { text: 'The hinges give.' });
    expect((await t.tap()).status).toBe(201);
    expect(sent().match(/approved by the DM, and done/g)).toHaveLength(1);
    expect(await t.waiting()).toEqual([]);
    expect(await t.hp()).toBe(83);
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

  it.each([
    ['tap again', false],
    ['Retry', false],
    ['tap again, after the AI was switched off and on', true],
    ['Retry, after the AI was switched off and on', true],
  ])('when the AI does not answer, it can still go on: %s', async (how, offAndOn) => {
    const t = await table();
    await t.ai([t.hit(-1), t.hit(-2)]);
    const [first, second] = await t.waiting();
    await t.answer(first.id, 'approve');
    await t.answer(second.id, 'reject', 'Not her.');
    if (offAndOn) {
      for (const mode of ['off', 'driver'] as const) await h.configureSeat(t.campaignId, { mode, enabled: mode === 'driver', tokenBudget: 10_000_000 });
    }
    script([], OUTAGE);
    expect((await t.tap()).body.stopReason).toBe('provider_error');
    expect(await t.offered()).toBe(true);
    script([t.hit(-1), t.hit(-2)], { text: 'Dust settles.' });
    const res = how.startsWith('Retry') ? await h.lever(t.campaignId, 'nudge', {}, player) : await t.tap();
    expect(res.body.stopReason).toBe('complete');
    expect(sent()).toContain('"noteFromDm":"Not her."');
    expect(sent()).toContain('lets you go on');
    expect(sent().split(MESSAGE)).toHaveLength(2);
    expect(await t.waiting()).toEqual([]);
    expect(await t.hp()).toBe(89);
    await t.expectNoOffer();
  });

  it('Retry does not go on from an answer that came after the failed turn: only a DM does', async () => {
    const t = await table();
    await t.ai([t.hit(-1)]);
    await t.approveAll();
    script([t.hit(-2)], OUTAGE);
    expect((await t.tap()).body.stopReason).toBe('provider_error');
    await t.approveAll();
    expect(await t.offered()).toBe(true);
    script([t.hit(-1), t.hit(-2), t.hit(-2)], { text: 'Dust settles.' });
    expect((await h.lever(t.campaignId, 'nudge', {}, player)).body.stopReason).toBe('complete');
    expect(sent()).not.toContain('lets you go on');
    expect(await t.waiting()).toEqual([]);
    expect(await t.hp()).toBe(87);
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
    script([t.hit(-1)], { text: 'The floor gives way.' });
    expect((await t.tap()).body.stopReason).toBe('complete');
    expect(sent()).toContain('is in the story already');
    expect(await t.waiting()).toEqual([]);
    await t.expectNoOffer();
  });

  it('asks for the whole story when the last turn broke off before it told anything', async () => {
    const t = await table();
    script([t.hit(-1)], OUTAGE);
    expect((await h.sendMessage(t.campaignId, { input: MESSAGE }, player)).body.stopReason).toBe('provider_error');
    await t.approveAll();
    script([], { text: 'A dart hits Mira.' });
    expect((await t.tap()).body.stopReason).toBe('complete');
    expect(sent()).toContain('Your last turn broke off');
    expect(sent()).not.toContain('is in the story already');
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
        /** Send the last turn again, one call in each reply: nothing is made, and nothing asked for. */
        expectNothingAgain: async (calls: Call[]) => {
          const state = async () => [await now(), await t.waiting(), await t.miraXp()];
          const before = await state();
          script(calls, { text: `Silence (${Math.random()}).` });
          expect((await t.tap()).body.stopReason).toBe('complete');
          expect(await state()).toEqual(before);
        },
        remove: async (name: string) => {
          expect((await request(h.server).delete(`/api/v1/encounters/${encounterId}/combatants/${idOf(name)}`).set(dm)).status).toBeLessThan(300);
        },
        end: () => ok('post', `encounters/${encounterId}/end`, {}),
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

    it('sending the whole last turn again makes none of it twice', async () => {
      const t = await fight();
      await t.ai([t.attack('Ash'), t.next]);
      await t.approveAll();
      const hp = await t.miraHp();
      script([t.attack('Ash'), t.next], { text: 'Ash grins.' });
      expect((await t.tap()).status).toBe(201);
      expect(await t.asked()).toEqual([]);
      expect(await t.miraHp()).toBe(hp);
      expect(await t.turnOf()).toBe('1 Birch');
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

    it('two equal hits sent again, one in each reply, are not made a third time', async () => {
      const t = await fight();
      await t.fewerApprovals();
      const turn = [t.hit(-3), t.hit(-3), t.xp];
      await t.ai(turn);
      expect(await t.asked()).toEqual(['award_xp']);
      expect(await t.hp()).toBe(84);
      await t.approveAll();
      await t.expectNothingAgain(turn);
      expect(await t.hp()).toBe(84);
    });

    it('sending a turn again that begins with the end of a turn ends no other one', async () => {
      const t = await fight();
      await t.fewerApprovals();
      const turn = [t.next, t.attack('Birch'), t.next, t.xp];
      await t.ai(turn);
      expect(await t.turnOf()).toBe('1 Cedar');
      await t.approveAll();
      await t.expectNothingAgain(turn);
      expect(await t.turnOf()).toBe('1 Cedar');
    });

    it('a creature whose turn the DM did not let end can do something else and end it', async () => {
      const t = await fight();
      await t.ai([t.attack('Ash'), t.next]);
      for (const { id } of await t.waiting()) await t.answer(id, 'reject', 'Hit harder.');
      script([t.hit(-5), t.next], { text: 'Ash swings again.' });
      await t.tap();
      expect(await t.asked()).toEqual(['update_character_hp', 'next_turn']);
      await t.approveAll();
      expect(await t.turnOf()).toBe('1 Birch');
    });

    it('a turn the DM did not let end can end later, when the DM has done the rest', async () => {
      const t = await fight();
      await t.ai([t.next]);
      await t.answer((await t.waiting())[0].id, 'reject', 'Wait.');
      script([t.next, t.next], { text: 'Ash steps back.' });
      await t.tap();
      expect(sent(1)).toContain('send this same call again');
      expect(await t.asked()).toEqual(['next_turn']);
    });

    it.each(['approve', 'reject'] as const)('a round later, XP and notes are as old as before (%s)', async (action) => {
      const t = await fight();
      const turn = [t.xp, t.hit(-2), ['add_note', { campaignId: t.campaignId, body: 'A bell rings.' }] as Call];
      await t.ai(turn);
      expect(await t.waiting()).toHaveLength(3);
      for (const { id } of await t.waiting()) await t.answer(id, action);
      for (let i = 0; i < 4; i += 1) await t.nextTurn();
      expect(await t.turnOf()).toBe('2 Ash');
      await t.expectNothingAgain(turn);
    });

    it('a creature can attack a round later although another one has left', async () => {
      const t = await fight();
      for (let i = 0; i < 2; i += 1) await t.nextTurn();
      await t.ai([t.attack('Cedar'), t.next]);
      const [attack, next] = await t.waiting();
      await t.answer(attack.id, 'reject', 'Held this round.');
      await t.answer(next.id, 'approve');
      await t.remove('Ash');
      for (let i = 0; i < 2; i += 1) await t.nextTurn();
      expect(await t.turnOf()).toBe('2 Cedar');
      script([t.attack('Cedar'), t.next], { text: 'Cedar strikes.' });
      await t.tap();
      expect(await t.asked()).toEqual(['resolve_action', 'next_turn']);
    });

    it('XP that a DM had to approve needs approval again, also right after the fight', async () => {
      const t = await fight();
      await t.fewerApprovals();
      await t.ai([t.xp]);
      await t.approveAll();
      await t.end();
      script([t.xp, t.xp], { text: 'The dust settles.' });
      await t.tap();
      expect(await t.miraXp()).toBe(50);
      expect(await t.asked()).toEqual(['award_xp']);
      await t.approveAll();
      expect(await t.miraXp()).toBe(100);
    });
  });

  it('can make a new change that looks like an approved one, once it has been told of that one', async () => {
    const t = await table();
    await t.ai([t.hit(-3)]);
    await t.approveAll();
    const call = (id: string) => ({ text: '', toolCalls: [{ id, name: t.hit(-3)[0], arguments: t.hit(-3)[1] }] });
    script([t.hit(-3)], call('again'));
    h.script({ text: 'A second dart hits Mira.' });
    expect((await t.tap()).status).toBe(201);
    expect(sent(1)).toContain('send this same call again');
    expect((await t.waiting()).map((c) => c.args.delta)).toEqual([-3]);
    await t.approveAll();
    expect(await t.hp()).toBe(84);
  });

  it('waits for a proposal of the same turn, and not for an older one', async () => {
    const t = await table();
    const propose = (title: string): Call => ['create_quest', { campaignId: t.campaignId, title }];
    await t.ai([propose('Old bell')]);
    await t.ai([propose('New bell'), t.hit(-1)]);
    await t.approveAll();
    await t.expectNoOffer();
    const filed: Array<{ id: number; payload: { title: string } }> = await ok('get', `${t.at}/proposals`);
    await ok('post', `proposals/${filed.find((p) => JSON.stringify(p).includes('New bell'))!.id}/reject`, { note: 'No bells.' });
    expect(await t.offered()).toBe(true);
    script([propose('New bell')], { text: 'No bell rings.' });
    expect((await t.tap()).status).toBe(201);
    expect(sent()).toContain('No bells.');
    expect(await ok('get', `${t.at}/proposals?status=pending`)).toHaveLength(1);
    // The old one is answered at last: that is no reason to go on.
    await ok('post', `proposals/${filed.find((p) => JSON.stringify(p).includes('Old bell'))!.id}/approve`);
    await t.expectNoOffer();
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
    script([t.hit(-1)], { text: 'Mira looks up.' });
    await t.tap();
    expect(sent()).toContain('result unknown');
    expect(await t.waiting()).toEqual([]);
    expect(await t.hp()).toBe(90);
  });
});
