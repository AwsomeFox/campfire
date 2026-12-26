import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { createAiEvalHarness, dm, player, viewer, type AiEvalHarness } from './ai-eval-harness';
import { AiProviderError } from '../src/modules/ai-dm/providers/errors';
import { GO_ON_PROMPT } from '../src/modules/ai-driver/ai-driver.service';
import { CampaignEventsService } from '../src/modules/events/campaign-events.service';
import { CampaignAccessService } from '../src/modules/membership/campaign-access.service';
import type { MockAiProvider } from '../src/modules/ai-dm/providers/mock-provider';

/** #2452 — while a DM approves every change, players read the AI's story only once it is true. */
describe('ai-dm driver — the story after the approval (#2452)', () => {
  let h: AiEvalHarness;
  const open: Array<() => void> = [];

  const start = async (dataDir?: string) => {
    h = await createAiEvalHarness({ model: 'story-model', dataDir });
    await h.ctx.app.listen(0, '127.0.0.1');
  };
  beforeEach(async () => {
    await start();
    await h.enableExperimental();
  });
  afterEach(async () => {
    for (const close of open.splice(0)) close();
    jest.restoreAllMocks();
    await h.close();
  });

  const api = (method: 'get' | 'post' | 'put' | 'patch', url: string, body?: object, headers = dm) => {
    const req = request(h.server)[method](`/api/v1/${url}`).set(headers);
    return body ? req.send(body) : req;
  };
  const ok = async (method: 'get' | 'post' | 'put' | 'patch', url: string, body?: object, headers = dm) => {
    const res = await api(method, url, body, headers);
    if (res.status >= 300) throw new Error(`${url}: ${res.status} ${res.text}`);
    return res.body;
  };
  /** Everything this person's page is sent from now on, as it goes over the wire. */
  const listen = async (campaignId: number, headers: Record<string, string>): Promise<() => string> => {
    let raw = '';
    await new Promise<void>((resolve, reject) => {
      const { port } = h.server.address() as AddressInfo;
      const req = http.get({ host: '127.0.0.1', port, path: `/api/v1/campaigns/${campaignId}/events`, headers }, (res) => {
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (raw += chunk));
        resolve();
      });
      req.on('error', (err) => (raw ? undefined : reject(err)));
      open.push(() => req.destroy());
    });
    return () => raw;
  };
  const until = async (what: string, done: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 300; i += 1) {
      if (await done()) return;
      await new Promise((next) => setTimeout(next, 10));
    }
    throw new Error(`never: ${what}`);
  };
  /** Run `act` once, when the model is asked for the nth time from now, before it answers. */
  const whileWriting = (act: () => Promise<unknown>, nth = 1) => {
    const real = h.mock.stream.bind(h.mock);
    let asked = 0;
    const stream: MockAiProvider['stream'] = async function* (req, opts) {
      asked += 1;
      if (asked === nth) await act();
      yield* real(req, opts);
    };
    jest.spyOn(h.mock, 'stream').mockImplementation(stream);
  };
  const sent = (n: number): string => h.mock.received[n].messages.map((m) => m.content ?? '').join('\n');

  const STORY = 'The blade bites deep and Mira staggers.';
  async function table(approveChanges = true) {
    const campaignId = await h.createCampaign('Story');
    const at = `campaigns/${campaignId}`;
    expect((await h.configureSeat(campaignId, { mode: 'driver', approveChanges, tokenBudget: 10_000_000 })).status).toBe(200);
    const { id: mira } = await ok('post', `${at}/characters`, { name: 'Mira', hpCurrent: 90, hpMax: 90 });
    const live = { dm: await listen(campaignId, dm), player: await listen(campaignId, player), viewer: await listen(campaignId, viewer) };
    const read = async (path: string, headers = player) => JSON.stringify(await ok('get', `${at}/ai-dm/${path}`, undefined, headers));
    const t = {
      campaignId,
      at,
      mira,
      live,
      script: (deltas: number[], text = STORY) =>
        h.script(
          ...(deltas.length
            ? [{ text: '', toolCalls: deltas.map((delta, i) => ({ id: `call_${i}`, name: 'update_character_hp', arguments: { characterId: mira, delta } })) }]
            : []),
          { text },
        ),
      say: (input = 'I strike.', headers = player) => h.sendMessage(campaignId, { input }, headers),
      waiting: async (): Promise<Array<{ id: string }>> => ok('get', `${at}/ai-dm/tool-confirmations`),
      answer: (id: string, action: 'approve' | 'reject', reason?: string) =>
        ok('post', `${at}/ai-dm/tool-confirmation`, { action, confirmationId: id, reason }),
      answerAll: async (action: 'approve' | 'reject') =>
        ok('post', `${at}/ai-dm/tool-confirmations`, { action, confirmationIds: (await t.waiting()).map((c) => c.id) }),
      session: async (headers = player) => ok('get', `${at}/ai-dm/session`, undefined, headers),
      /** All that a player can get at: what was sent to the page, and what a new page reads. */
      players: async (): Promise<string> =>
        [
          live.player(),
          live.viewer(),
          await read('session'),
          await read('transcript?limit=200'),
          await read('transcript?after=0&limit=200'),
          (await api('get', `${at}/ai-dm/transcript/export`, undefined, player)).text,
          await read('grounding'),
          JSON.stringify(await ok('get', `${at}/notifications`, undefined, player).catch(() => '')),
        ].join('\n'),
      dms: async (): Promise<string> => live.dm() + (await read('transcript?limit=200', dm)),
      hp: async (): Promise<number> => (await ok('get', `characters/${mira}`)).hpCurrent,
      settled: () => until('no turn runs', async () => (await t.session()).status !== 'running'),
    };
    return t;
  }

  it('a turn without changes: DMs follow it, and everybody gets the text when it is over', async () => {
    const t = await table();
    h.script({ text: '', toolCalls: [{ id: 'a', name: 'roll_dice', arguments: { campaignId: t.campaignId, expression: '1d20' } }] }, { text: 'Rain drums on the roof.' });
    let early = '';
    whileWriting(async () => {
      early = await t.players();
    }, 2);
    const res = await t.say();
    expect(res.body).toMatchObject({ narration: 'Rain drums on the roof.' });
    // The reply to the player says no more of the turn than the page does.
    expect(res.body).toMatchObject({ toolCalls: [], grounding: { retrievals: [] } });
    await until('the live text', () => t.live.player().includes('Rain drums'));
    expect(early).not.toContain('roll_dice');
    // As one text at the end, and not piece by piece before anybody knows that it is true.
    expect(t.live.player()).not.toContain('narration.delta');
    expect(t.live.dm()).toContain('narration.delta');
    expect(t.live.dm()).toContain('roll_dice');
    const story = (await ok('get', `${t.at}/ai-dm/transcript?limit=200`, undefined, player)).items;
    expect(story.map((e: { kind: string }) => e.kind)).toEqual(expect.arrayContaining(['narration', 'turn.ended']));
    expect(await t.session()).toMatchObject({ lastNarration: 'Rain drums on the roof.', waitingForDm: false });
  });

  it('with changes: DMs see text and card at once, players only that something waits, until it is approved', async () => {
    const t = await table();
    t.script([-7, -2]);
    const res = await t.say();
    expect(res.body).toMatchObject({ narration: '', toolCalls: [], dmOnly: 'all' });
    expect(res.body).not.toHaveProperty('grounding');
    await until('the DM reads the text', () => t.live.dm().includes(STORY));
    // Marked, for a page of a DM that the whole table looks at.
    expect(t.live.dm()).toMatch(new RegExp(`"narration.message",[^\\n]*"text":"${STORY}","dmOnly":true`));
    expect(t.live.dm()).toContain('"tool-confirmation"');

    const before = await t.players();
    expect(before).not.toMatch(/blade|staggers|update_character_hp|tool-confirmation|"delta"/);
    expect(await t.session()).toMatchObject({ lastNarration: null, waitingForDm: true });
    // What it is, nobody but a DM may ask.
    expect((await api('get', `${t.at}/ai-dm/tool-confirmations`, undefined, player)).status).toBe(403);

    // A page that reconnects asks for what came after the last thing it has.
    const seen = (await ok('get', `${t.at}/ai-dm/transcript?limit=200`, undefined, player)).items.at(-1).seq;
    const [first, second] = await t.waiting();
    await t.answer(first.id, 'approve');
    expect(await t.players()).not.toContain('blade');
    await t.answer(second.id, 'approve');
    expect(await t.hp()).toBe(81);

    await until('the players read it', () => t.live.player().includes(STORY));
    const missed = (await ok('get', `${t.at}/ai-dm/transcript?after=${seen}`, undefined, player)).items;
    expect(missed.map((e: { payload: { text?: string } }) => e.payload.text)).toEqual([STORY]);
    expect(await t.session()).toMatchObject({ lastNarration: STORY, waitingForDm: false });
    expect(t.live.player()).toContain(`"narration.message","campaignId":${t.campaignId},"text":"${STORY}"`);
    // What the AI did to get there stays with the DMs, and no DM reads the text twice.
    expect(await t.players()).not.toContain('update_character_hp');
    const dmStory = (await ok('get', `${t.at}/ai-dm/transcript?limit=200`)).items;
    expect(dmStory.filter((e: { kind: string }) => e.kind === 'narration')).toHaveLength(1);
    // It goes on with a story that everybody knows.
    h.script({ text: 'Mira grins.' });
    expect((await t.say('I laugh.')).status).toBe(201);
    expect(sent(2)).toContain(STORY);
  });

  it('rejected: players never get the text, and the AI does not go on from it', async () => {
    const t = await table();
    t.script([-7]);
    await t.say();
    await t.answerAll('reject');
    expect(await t.session()).toMatchObject({ lastNarration: null, waitingForDm: false });
    h.script({ text: 'Mira steps aside.' });
    expect((await t.say('What do I see?')).body.narration).toBe('Mira steps aside.');
    expect(sent(2)).not.toContain('blade');
    expect(sent(2)).toMatch(/update_character_hp: rejected by the DM\. It did not happen\./);
    expect(await t.players()).not.toMatch(/blade|staggers|update_character_hp|reject/);
    expect(await t.players()).toContain('Mira steps aside.');
    expect(await t.dms()).toContain(STORY);
  });

  it('partly approved: the AI tells it again from what really happened, in one more turn', async () => {
    const t = await table();
    t.script([-7, -2]);
    await t.say();
    const [first, second] = await t.waiting();
    await t.answer(first.id, 'approve');
    h.script({ text: 'The blade only grazes Mira.' });
    await t.answer(second.id, 'reject', 'She has cover.');
    await until('the new text', async () => (await t.session()).lastNarration === 'The blade only grazes Mira.');
    await t.settled();
    expect(h.mock.received).toHaveLength(3);
    expect(sent(2)).toContain(GO_ON_PROMPT);
    expect(sent(2)).not.toContain(STORY);
    const players = await t.players();
    expect(players).toContain('The blade only grazes Mira.');
    expect(players).not.toMatch(/staggers|update_character_hp|cover/);
    expect(await t.dms()).toContain(STORY);
    expect(await t.hp()).toBe(83);
  });

  it('partly approved while the AI is paused: nobody reads what is not true, and a DM can let it go on later', async () => {
    const t = await table();
    t.script([-7, -2]);
    await t.say();
    const [first, second] = await t.waiting();
    await t.answer(first.id, 'approve');
    await ok('post', `${t.at}/ai-dm/pause`, { paused: true });
    await t.answer(second.id, 'reject');
    expect(await t.players()).not.toContain('blade');
    await ok('post', `${t.at}/ai-dm/resume`);
    expect(await ok('get', `${t.at}/ai-dm/go-on`)).toMatchObject({ offered: true });
    expect(h.mock.received).toHaveLength(2);
  });

  it('takes no new turn while a change waits: messages and levers are refused', async () => {
    const t = await table();
    t.script([-7]);
    await t.say();
    const read = async () => (await ok('get', `${t.at}/ai-dm/transcript?limit=200`)).items;
    const story = await read();
    for (const res of [
      await t.say('Hello?'),
      await t.say('Hello?', dm),
      await h.lever(t.campaignId, 'nudge', {}, player),
      await h.lever(t.campaignId, 'flag', { objection: 'No!' }, player),
      await api('post', `${t.at}/ai-dm/start-session`),
    ]) {
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'AI_DM_WAITING_FOR_DM', message: 'Waiting for the DM.' });
    }
    expect(h.mock.received).toHaveLength(2);
    // Nothing of it is in the story, as if it had been said.
    expect(await read()).toEqual(story);
    // Nothing runs out, and another DM can answer.
    await ok('post', `${t.at}/ai-dm/tool-confirmations`, { action: 'approve', confirmationIds: [(await t.waiting())[0].id] }, { ...dm, 'x-dev-user': 'another-dm' });
    expect(await t.players()).toContain(STORY);
    h.script({ text: 'Hello.' });
    expect((await t.say('Hello?')).status).toBe(201);
  });

  it('a message from before the card keeps its place, and is answered after the DM, however long that takes', async () => {
    const t = await table();
    t.script([-7]);
    let late: Promise<request.Response> | undefined;
    whileWriting(async () => {
      late = t.say('I run.').then((res) => res); // Sent now, answered later.
      await until('the message is read', async () => (await t.players()).includes('I run.'));
    });
    await t.say();
    expect(h.mock.received).toHaveLength(2);
    h.script({ text: 'Mira runs.' });
    const now = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => now + 10 * 60_000);
    await t.answerAll('approve');
    const res = await late!;
    expect(res.status).toBe(201);
    expect(res.body.narration).toBe('Mira runs.');
    expect(sent(2)).toMatch(new RegExp(`${STORY}[^]*I run\\.`));
  });

  it('answers that come while the AI still writes: the story follows when the turn ends', async () => {
    const t = await table();
    t.script([-7]);
    whileWriting(async () => {
      expect(await t.session()).toMatchObject({ waitingForDm: true });
      await t.answerAll('approve');
      expect(await t.players()).not.toContain('update_character_hp');
    }, 2);
    const { body } = await t.say();
    expect(body.narration).toBe(STORY);
    expect(JSON.stringify(body)).not.toContain('update_character_hp');
    expect(await t.players()).toContain(STORY);
    expect(await t.players()).not.toContain('update_character_hp');

    h.resetMock();
    t.script([-7, -1], 'Mira falls down the stairs.');
    h.script({ text: 'Mira slips, and holds on.' });
    jest.restoreAllMocks();
    whileWriting(async () => {
      const [first, second] = await t.waiting();
      await t.answer(first.id, 'approve');
      await t.answer(second.id, 'reject');
    }, 2);
    await t.say('I climb the stairs.');
    await until('the new text', async () => (await t.session()).lastNarration === 'Mira slips, and holds on.');
    expect(await t.players()).not.toContain('falls down');
  });

  it('a turn that breaks off: what it wrote after asking for a change stays with the DMs', async () => {
    const t = await table();
    const broken = { throwError: new AiProviderError('auth', 'mock: cut', { provider: 'mock' }) };
    h.script(
      { text: 'Steel flashes.', toolCalls: [{ id: 'a', name: 'update_character_hp', arguments: { characterId: t.mira, delta: -7 } }] },
      { text: STORY, ...broken },
    );
    await t.say();
    await t.settled();
    expect(await t.players()).not.toMatch(/Steel|blade/);
    expect(await t.dms()).toContain('Steel flashes.');
    await t.answerAll('reject');
    expect(await t.players()).not.toMatch(/Steel|blade/);
  });

  type Table = Awaited<ReturnType<typeof table>>;
  // The server sends the last part of a reply only when it is over, so this is long enough to be read along.
  const CRUSH = `${'The ogre raises its club. '.repeat(20)}It crushes Mira, who falls dead.`;
  it.each<[string, (t: Table) => Promise<unknown>]>([
    ['a DM pauses it', (t) => ok('post', `${t.at}/ai-dm/pause`, { paused: true })],
    ['a player stops the table', (t) => ok('post', `${t.at}/safety/hold`, {}, player)],
    ['a DM takes over', (t) => ok('post', `${t.at}/ai-dm/grant-takeover`, {})],
    ['it is switched off', (t) => h.configureSeat(t.campaignId, { mode: 'off' })],
  ])('an AI that is cut off before it asks for the change it tells: only DMs have the text (%s)', async (_how, stop) => {
    const t = await table();
    h.script({ text: CRUSH, streamChunks: 2, stallAfterChunks: 1 });
    const turn = t.say().then((res) => res);
    await until('a DM reads along', () => t.live.dm().includes('The ogre'));
    expect(await t.players()).not.toContain('ogre');
    await stop(t);
    expect((await turn).body).toMatchObject({ narration: '', dmOnly: 'all' });
    await until('the turn is over', () => t.live.player().includes('turn.end'));
    expect(await t.players()).not.toContain('ogre');
    expect(await t.dms()).toContain('The ogre');
    expect(await t.waiting()).toEqual([]);
  });

  it('an AI whose provider fails, or whose changes are all refused: only DMs have the text', async () => {
    const t = await table();
    h.script({ text: CRUSH, streamChunks: 2, throwAfterChunks: 1, throwError: new AiProviderError('auth', 'mock: cut', { provider: 'mock' }) });
    expect((await t.say()).body).toMatchObject({ stopReason: 'provider_error', narration: '' });
    h.resetMock();
    const refused = { text: CRUSH, toolCalls: [{ id: 'a', name: 'update_character_hp', arguments: { characterId: t.mira, delta: 'seven' } }] };
    h.script(refused, refused, refused);
    expect((await t.say()).body).toMatchObject({ stopReason: 'tool_error', narration: '', toolCalls: [] });
    expect(await t.waiting()).toEqual([]);
    expect(await t.players()).not.toMatch(/ogre|update_character_hp/);
    expect(await t.dms()).toContain('The ogre');
  });

  it('a turn that breaks off after a change that is approved: the AI tells it again', async () => {
    const t = await table();
    h.script(
      { text: 'Steel flashes.', toolCalls: [{ id: 'a', name: 'update_character_hp', arguments: { characterId: t.mira, delta: -7 } }] },
      { text: CRUSH, streamChunks: 2, throwAfterChunks: 1, throwError: new AiProviderError('auth', 'mock: cut', { provider: 'mock' }) },
    );
    await t.say();
    await t.settled();
    h.resetMock();
    h.script({ text: 'Mira is hurt, but stands.' });
    await t.answerAll('approve');
    await until('the new text', async () => (await t.session()).lastNarration === 'Mira is hurt, but stands.');
    expect(await t.players()).not.toMatch(/Steel|ogre/);
    expect(await t.hp()).toBe(83);
  });

  it('a restart changes nothing: the text waits, and follows the answer', async () => {
    const t = await table();
    t.script([-7]);
    await t.say();
    const { campaignId } = t;
    for (const close of open.splice(0)) close();
    const { dataDir } = h.ctx;
    await h.ctx.app.close();
    await start(dataDir);
    const at = `campaigns/${campaignId}/ai-dm`;
    const story = async () => JSON.stringify([await ok('get', `${at}/session`, undefined, player), await ok('get', `${at}/transcript?limit=200`, undefined, player)]);
    expect(await story()).not.toContain('blade');
    expect(await ok('get', `${at}/session`, undefined, player)).toMatchObject({ waitingForDm: true });
    expect((await h.sendMessage(campaignId, { input: 'Hello?' }, player)).status).toBe(409);
    const [{ id }] = await ok('get', `${at}/tool-confirmations`);
    await ok('post', `${at}/tool-confirmation`, { action: 'approve', confirmationId: id });
    expect(await story()).toContain(STORY);
  });

  it('switching approval: off leaves a waiting story waiting, on holds the turn that runs', async () => {
    const t = await table();
    t.script([-7]);
    await t.say();
    await ok('post', `${t.at}/ai-dm/collaborative`, { enabled: false });
    expect(await t.players()).not.toContain('blade');
    expect(await t.session()).toMatchObject({ waitingForDm: true });
    await t.answerAll('reject');
    expect(await t.players()).not.toContain('blade');

    h.resetMock();
    t.script([-7], 'A second blow lands.');
    whileWriting(() => ok('post', `${t.at}/ai-dm/collaborative`, { enabled: true }));
    await t.say();
    expect(await t.waiting()).toHaveLength(1);
    expect(await t.players()).not.toContain('second blow');

    // Without the AI in the seat nothing can be approved any more, so it did not happen.
    await h.configureSeat(t.campaignId, { mode: 'off' });
    expect(await t.players()).not.toContain('second blow');
  });

  it('somebody who is no DM any more is sent nothing for DMs from then on, on the page that is open', async () => {
    const t = await table();
    // The page asks for the role again once it hears of a change.
    jest.spyOn(h.ctx.app.get(CampaignAccessService), 'effectiveRole').mockResolvedValue('player');
    h.ctx.app.get(CampaignEventsService).emit({
      type: 'membership.updated', campaignId: t.campaignId, userId: `dev:${dm['x-dev-user']}`, memberId: 1, role: 'player',
    });
    t.script([-7]);
    await t.say();
    await until('the turn is over', () => t.live.dm().includes('turn.end'));
    expect(t.live.dm()).not.toMatch(/blade|update_character_hp/);
  });

  it('an AI that acts alone tells its story at once, also when something it wants waits', async () => {
    const t = await table(false);
    t.script([-7]);
    expect((await t.say()).body).toMatchObject({ narration: STORY });
    await until('the live text', () => t.live.player().includes('narration.delta'));
    expect(t.live.player()).toContain('update_character_hp');
    const { id: encounterId } = await ok('post', `${t.at}/encounters`, { name: 'Prepared', hidden: true });
    h.resetMock();
    h.script({ text: '', toolCalls: [{ id: 'a', name: 'begin_encounter', arguments: { encounterId } }] }, { text: 'Something stirs.' });
    expect((await t.say()).body).toMatchObject({ narration: 'Something stirs.' });
    expect(await t.waiting()).toHaveLength(1);
    expect(await t.session()).toMatchObject({ waitingForDm: false });
    await t.answerAll('reject');
    h.script({ text: 'It is quiet.' });
    await ok('post', `${t.at}/ai-dm/go-on`);
    // The players have read all of it, so the AI is not told otherwise.
    const asked = h.mock.received.at(-1)!;
    expect(sent(h.mock.received.length - 1)).toContain('Something stirs.');
    expect(asked.system + sent(h.mock.received.length - 1)).not.toMatch(/(not|never) read/);
  });
});
