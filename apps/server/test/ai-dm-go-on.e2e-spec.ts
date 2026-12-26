import request from 'supertest';
import type { AiDmTranscriptEvent } from '@campfire/schema';
import { createAiEvalHarness, dm, player, viewer, type AiEvalHarness } from './ai-eval-harness';
import { CharactersService } from '../src/modules/characters/characters.service';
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

  it('when the AI does not answer, Retry takes over: the same message, with the outcome, and nothing twice', async () => {
    const t = await table();
    await t.ai([t.hit(-1), t.hit(-2)]);
    const [first, second] = await t.waiting();
    await t.answer(first.id, 'approve');
    await t.answer(second.id, 'reject', 'Not her.');
    script([], OUTAGE);
    expect((await t.tap()).body.stopReason).toBe('provider_error');
    await t.expectNoOffer();
    script([t.hit(-1), t.hit(-2)], { text: 'Dust settles.' });
    expect((await h.lever(t.campaignId, 'nudge', {}, player)).body.stopReason).toBe('complete');
    expect(sent()).toContain('"noteFromDm":"Not her."');
    expect(h.mock.received[0].messages.some((m) => m.content?.includes('[PLAYER_MESSAGE_START]\n' + MESSAGE))).toBe(true);
    expect(await t.waiting()).toEqual([]);
    expect(await t.hp()).toBe(89);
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
