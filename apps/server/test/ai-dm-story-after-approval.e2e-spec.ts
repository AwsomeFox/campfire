import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { createAiEvalHarness, dm, player, viewer, type AiEvalHarness } from './ai-eval-harness';
import { AiProviderError } from '../src/modules/ai-dm/providers/errors';
import { GO_ON_PROMPT, REPLY_UNREAD } from '../src/modules/ai-driver/ai-driver.service';
import { CampaignEventsService } from '../src/modules/events/campaign-events.service';
import { McpToolsService } from '../src/modules/mcp/mcp-tools';
import { ProposalsService } from '../src/modules/proposals/proposals.service';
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
      quest: async (title: string): Promise<number> => (await ok('post', `${at}/quests`, { title, status: 'active' })).id,
      proposals: async (): Promise<number[]> =>
        (await ok('get', `${at}/proposals?status=pending`)).map((p: { id: number }) => p.id).sort((a: number, b: number) => a - b),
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

  // Edits of quests, NPCs, places and recaps are proposals: they wait on the Proposals page as well (#2484).
  const DEAD = 'The baron is dead, the quest is done.';
  const done = (...questIds: number[]) => ({
    text: '',
    toolCalls: questIds.map((questId, i) => ({ id: `quest_${i}`, name: 'set_quest_status', arguments: { questId, status: 'completed' } })),
  });
  const restart = async () => {
    for (const close of open.splice(0)) close();
    const { dataDir } = h.ctx;
    await h.ctx.app.close();
    await start(dataDir);
  };
  const storyOf = async (campaignId: number, headers = player): Promise<string> =>
    JSON.stringify([
      await ok('get', `campaigns/${campaignId}/ai-dm/session`, undefined, headers),
      await ok('get', `campaigns/${campaignId}/ai-dm/transcript?limit=200`, undefined, headers),
    ]);

  it('a proposal holds the text like any other change, until any DM approves it', async () => {
    const t = await table();
    const quest = await t.quest('Kill the baron');
    h.script(done(quest), { text: DEAD });
    expect((await t.say()).body).toMatchObject({ narration: '', toolCalls: [], dmOnly: 'all' });
    expect(await t.waiting()).toEqual([]);
    expect(await t.players()).not.toMatch(/baron is dead|set_quest_status|proposalId/);
    expect(await t.dms()).toContain(DEAD);
    expect(await t.session()).toMatchObject({ waitingForDm: true });
    expect((await t.say('Hello?')).body).toMatchObject({ code: 'AI_DM_WAITING_FOR_DM' });
    expect((await ok('get', `${t.at}/ai-dm/go-on`)).offered).toBe(false);

    const [id] = await t.proposals();
    await ok('post', `proposals/${id}/approve`, {}, { ...dm, 'x-dev-user': 'another-dm' });
    await until('the players read it', () => t.live.player().includes(DEAD));
    expect(await t.session()).toMatchObject({ lastNarration: DEAD, waitingForDm: false });
    expect(await t.players()).not.toContain('set_quest_status');
    expect(h.mock.received).toHaveLength(2);
  });

  it('a rejected proposal: players never get the text, and the AI is told', async () => {
    const t = await table();
    const quest = await t.quest('Kill the baron');
    h.script(done(quest), { text: DEAD });
    await t.say();
    // One that somebody else filed has nothing to do with it.
    await ok('post', `${t.at}/quests?proposed=true`, { title: 'Find the cat' }, player);
    const [id, other] = await t.proposals();
    await ok('post', `proposals/${other}/approve`, {});
    expect(await t.session()).toMatchObject({ waitingForDm: true });
    await ok('post', `proposals/${id}/reject`, { note: 'He lives.' });
    expect(await t.session()).toMatchObject({ lastNarration: null, waitingForDm: false });
    h.script({ text: 'The baron laughs.' });
    expect((await t.say('Is he dead?')).body.narration).toBe('The baron laughs.');
    expect(sent(2)).toMatch(/set_quest_status: rejected by the DM\. It did not happen\./);
    expect(sent(2)).not.toContain(DEAD);
    expect(await t.players()).not.toMatch(/baron is dead|He lives/);
  });

  it('several proposals and a change on the AI table: the text comes when the last of them is approved, also after a restart', async () => {
    const t = await table();
    const quests = [await t.quest('Kill the baron'), await t.quest('Free the town')];
    h.script(done(...quests), { text: '', toolCalls: [{ id: 'hp', name: 'update_character_hp', arguments: { characterId: t.mira, delta: -7 } }] }, { text: DEAD });
    await t.say();
    const { campaignId } = t;
    await restart();
    expect(await storyOf(campaignId)).not.toContain('baron is dead');
    expect((await h.sendMessage(campaignId, { input: 'Hello?' }, player)).status).toBe(409);
    await t.answerAll('approve');
    expect(await storyOf(campaignId)).not.toContain('baron is dead');
    await restart();
    expect(await storyOf(campaignId)).toContain('"waitingForDm":true');
    const tools = h.ctx.app.get(McpToolsService).buildToolset({ id: 'dev:mcp-dm', name: 'mcp-dm', serverRole: 'user', devRole: 'dm' });
    const res = await tools.call('batch_approve_proposals', { ids: await t.proposals() });
    expect(JSON.parse(res.text).results).toEqual([expect.objectContaining({ ok: true }), expect.objectContaining({ ok: true })]);
    expect(await storyOf(campaignId)).toContain(DEAD);
    expect(await storyOf(campaignId)).toContain('"waitingForDm":false');
    expect(await storyOf(campaignId)).not.toContain('set_quest_status');
  });

  it('proposals approved only in part, in one batch each: the AI tells it again', async () => {
    const t = await table();
    const quests = [await t.quest('Kill the baron'), await t.quest('Free the town')];
    h.script(done(...quests), { text: DEAD }, { text: 'The baron is dead, but the town is not free.' });
    await t.say();
    const [first, second] = await t.proposals();
    await ok('post', 'proposals/batch/approve', { ids: [first] });
    expect(await t.session()).toMatchObject({ waitingForDm: true });
    await ok('post', 'proposals/batch/reject', { ids: [second] });
    await until('the new text', async () => (await t.session()).lastNarration === 'The baron is dead, but the town is not free.');
    expect(sent(2)).toContain(GO_ON_PROMPT);
    expect(await t.players()).not.toContain(DEAD);
  });

  it('a proposal that is revised still waits, and one that is withdrawn holds nothing up', async () => {
    const t = await table();
    const quest = await t.quest('Kill the baron');
    const proposals = h.ctx.app.get(ProposalsService);
    const ai = { id: `ai-dm:${t.campaignId}`, name: 'AI', serverRole: 'user' as const };
    h.script(done(quest), { text: DEAD });
    await t.say();
    await proposals.revise((await t.proposals())[0], { payload: { status: 'failed' } }, ai, 'dm');
    expect(await t.session()).toMatchObject({ waitingForDm: true });
    await ok('post', `proposals/${(await t.proposals())[0]}/approve`, {});
    expect(await t.players()).toContain(DEAD);

    h.resetMock();
    h.script(done(await t.quest('Free the town')), { text: 'The town cheers.' });
    await t.say();
    await proposals.withdraw((await t.proposals())[0], ai, 'dm');
    expect(await t.session()).toMatchObject({ waitingForDm: false });
    expect(await t.players()).not.toContain('The town cheers.');
    h.script({ text: 'It is quiet.' });
    expect((await t.say('Hello?')).body.narration).toBe('It is quiet.');
  });

  it('a proposal answered while the AI still writes, and proposals that are not from the turn', async () => {
    const t = await table();
    h.script({ text: 'Rain falls.' });
    await ok('post', `${t.at}/quests?proposed=true`, { title: 'Find the cat' }, player);
    expect((await t.say()).body).toMatchObject({ narration: 'Rain falls.' });
    expect(await t.session()).toMatchObject({ waitingForDm: false });

    h.script(done(await t.quest('Kill the baron')), { text: DEAD });
    whileWriting(async () => {
      expect(await t.session()).toMatchObject({ waitingForDm: true });
      await ok('post', `proposals/${(await t.proposals()).at(-1)}/approve`, {});
      expect(await t.players()).not.toContain('baron is dead');
    }, 2);
    expect((await t.say()).body).toMatchObject({ narration: DEAD });
    expect(await t.players()).toContain(DEAD);
  });

  it('an approval that fails publishes nothing, and the proposal still waits', async () => {
    const t = await table();
    const quest = await t.quest('Kill the baron');
    h.script(done(quest), { text: DEAD });
    await t.say();
    const [id] = await t.proposals();
    await ok('patch', `quests/${quest}`, { title: 'Kill the old baron' });
    expect((await api('post', `proposals/${id}/approve`, {})).status).toBe(409);
    expect(await t.players()).not.toContain('baron is dead');
    expect(await t.session()).toMatchObject({ waitingForDm: true });
  });

  const hit = (delta: unknown, characterId: unknown, text = '') => ({
    text, toolCalls: [{ id: 'a', name: 'update_character_hp', arguments: { characterId, delta } }],
  });
  const FALLS = 'It crushes Mira, who falls dead.';

  it('a change that is refused: what was said up to then stays with the DMs, what follows is for everybody', async () => {
    const t = await table();
    h.script(
      { text: 'The ogre swings.', toolCalls: [{ id: 'r', name: 'roll_dice', arguments: { campaignId: t.campaignId, expression: '1d20' } }] },
      hit('seven', t.mira, FALLS),
      { text: 'Your move.' },
    );
    expect((await t.say()).body).toMatchObject({ stopReason: 'complete', narration: 'Your move.' });
    expect(await t.players()).not.toMatch(/falls dead|swings/);
    expect(await t.players()).toContain('Your move.');
    expect(await t.session()).toMatchObject({ lastNarration: 'Your move.', waitingForDm: false });
    expect(await t.dms()).toContain(FALLS);
    // Said and refused, and nothing more: that is no reply.
    h.resetMock();
    h.script(hit('seven', t.mira, FALLS), { text: '' });
    expect((await t.say()).body).toMatchObject({ narration: '' });
    expect(await t.players()).not.toContain('falls dead');
  });

  // What the server cannot tell apart: a refused change that the AI puts right, and another one like it.
  it.each<[string, unknown[]]>([
    ['made properly the second time', ['seven', -7]],
    ['made properly the third time', ['seven', 'minus 7', -7]],
    ['followed by another change of the same kind', ['dead', 1]],
  ])('a change that is refused, %s: once the DM approves, the AI tells it again', async (_what, deltas) => {
    const t = await table();
    h.script(...deltas.map((delta, i) => hit(delta, t.mira, i ? '' : FALLS)), { text: 'Your move.' }, { text: 'Mira still stands. Your move.' });
    await t.say();
    expect(await t.players()).not.toMatch(/falls dead|Your move/);
    await t.answerAll('approve');
    await until('the new text', async () => (await t.session()).lastNarration === 'Mira still stands. Your move.');
    await t.settled();
    expect(sent(deltas.length + 1)).toContain(REPLY_UNREAD);
    expect(sent(deltas.length + 1)).not.toContain('falls dead');
    expect(await t.players()).not.toContain('falls dead');
    expect(await t.dms()).toContain(FALLS);
    // That was one turn, and it does not go on from there.
    expect(h.mock.received).toHaveLength(deltas.length + 2);
    expect(await t.waiting()).toEqual([]);
  });

  it('a refused change with nothing said before it holds nothing back', async () => {
    const t = await table();
    h.script(hit('seven', t.mira), hit(-7, t.mira), { text: STORY });
    await t.say();
    expect(await t.players()).not.toContain('blade');
    await t.answerAll('approve');
    expect(await t.players()).toContain(STORY);
    expect(h.mock.received).toHaveLength(3);
  });

  it('a refused change and one that is rejected, also after a restart: players get nothing of it', async () => {
    const t = await table();
    h.script(hit('seven', t.mira, FALLS), hit(-7, t.mira), { text: 'Your move.' });
    await t.say();
    await restart();
    await t.answerAll('reject');
    expect(await storyOf(t.campaignId)).not.toMatch(/falls dead|Your move/);
    expect(h.mock.received).toHaveLength(0);
  });

  it('a refused change and an approved one, after a restart: the AI tells it again', async () => {
    const t = await table();
    const { id: finn } = await ok('post', `${t.at}/characters`, { name: 'Finn', hpCurrent: 20, hpMax: 20 });
    h.script(hit(-3, finn, 'Finn is cut.'), hit('seven', t.mira, FALLS), { text: 'Your move.' });
    await t.say();
    await restart();
    expect(await storyOf(t.campaignId)).not.toMatch(/falls dead|Finn is cut|Your move/);
    h.script({ text: 'Finn bleeds. Your move.' });
    await t.answerAll('approve');
    await until('the new text', async () => (await t.session()).lastNarration === 'Finn bleeds. Your move.');
    expect(await storyOf(t.campaignId)).not.toMatch(/falls dead|Finn is cut/);
    expect(await storyOf(t.campaignId, dm)).toContain('falls dead');
  });

  it('the proposals of a turn name it, for DMs over REST and MCP, until they are answered (#2484)', async () => {
    const t = await table();
    const quests = [await t.quest('Kill the baron'), await t.quest('Free the town'), await t.quest('Find the cat')];
    await ok('post', `${t.at}/quests?proposed=true`, { title: 'A wish' }, player);
    const byAnApp = (await ok('post', `${t.at}/quests?proposed=true`, { title: 'From a script' })).id;
    const hp = { id: 'hp', name: 'update_character_hp', arguments: { characterId: t.mira, delta: -7 } };
    h.script({ text: '', toolCalls: [...done(...quests).toolCalls, hp] }, { text: DEAD });
    await t.say();

    type Listed = { id: number; aiTurnId?: string; updatedAt: string };
    const listed = async (status = 'pending', headers = dm): Promise<Listed[]> => ok('get', `${t.at}/proposals?status=${status}`, undefined, headers);
    const [{ turnId }] = (await t.waiting()) as unknown as Array<{ turnId: string }>;
    const ofTurn = (await listed()).filter((p) => p.aiTurnId !== undefined).sort((a, b) => a.id - b.id);
    expect(ofTurn.map((p) => p.aiTurnId)).toEqual([turnId, turnId, turnId]);
    // Those of people and apps say nothing of the kind.
    expect(await listed()).toHaveLength(5);
    expect(ofTurn.map((p) => p.id)).not.toContain(byAnApp);
    const tools = h.ctx.app.get(McpToolsService).buildToolset({ id: 'dev:mcp-dm', name: 'mcp-dm', serverRole: 'user', devRole: 'dm' });
    expect(JSON.parse((await tools.call('list_proposals', { campaignId: t.campaignId, status: 'pending' })).text)).toEqual(await listed());
    // Players: their own, and nothing of the turn.
    expect(await listed('pending', player)).toEqual([expect.not.objectContaining({ aiTurnId: expect.anything() })]);
    expect(JSON.stringify(await ok('get', `${t.at}/export`))).not.toContain('aiTurnId');

    // One is answered: other open pages of DMs hear of it, players do not.
    const states = (raw: string) => raw.split('"type":"state"').length;
    const [dmsHeard, playersHeard] = [states(t.live.dm()), states(t.live.player())];
    await ok('post', `proposals/${ofTurn[0].id}/reject`, {});
    await until('the other DM pages hear of it', () => states(t.live.dm()) > dmsHeard);
    expect(states(t.live.player())).toBe(playersHeard);
    expect((await listed('rejected'))[0]).not.toHaveProperty('aiTurnId');

    // One cannot be applied: it says why with a code, and the other one is approved all the same.
    await ok('patch', `quests/${quests[1]}`, { title: 'Free the old town' });
    const expectedUpdatedAt = Object.fromEntries(ofTurn.map((p) => [p.id, p.updatedAt]));
    const { results } = await ok('post', 'proposals/batch/approve', { ids: [ofTurn[1].id, ofTurn[2].id], expectedUpdatedAt });
    expect(results).toMatchObject([{ ok: false, status: 409, code: 'STALE_PROPOSAL_TARGET' }, { ok: true }]);
    expect((await listed()).filter((p) => p.aiTurnId).map((p) => p.id)).toEqual([ofTurn[1].id]);
    // The version that the DM saw is not the one that waits.
    const late = await ok('post', 'proposals/batch/approve', { ids: [ofTurn[1].id], expectedUpdatedAt: { [ofTurn[1].id]: '2020-01-01T00:00:00.000Z' } });
    expect(late.results).toMatchObject([{ ok: false, code: 'PROPOSAL_CHANGED' }]);
  });

  it('a change of the turn does not make its proposal for the same character, NPC or place outdated (#2484)', async () => {
    const t = await table();
    const { id: ada } = await ok('post', `${t.at}/npcs`, { name: 'Ada', disposition: 'friendly' });
    const { id: mill } = await ok('post', `${t.at}/locations`, { name: 'Mill', status: 'unexplored' });
    const ids = { campaignId: t.campaignId };
    h.script(
      { text: '', toolCalls: [
        { id: 'a', name: 'set_npc_disposition', arguments: { npcId: ada, disposition: 'hostile' } },
        { id: 'b', name: 'upsert_npc', arguments: { ...ids, npcId: ada, name: 'Ada', body: 'Ada draws a knife.' } },
        { id: 'c', name: 'update_character_hp', arguments: { characterId: t.mira, delta: -7 } },
        { id: 'd', name: 'upsert_character', arguments: { ...ids, characterId: t.mira, name: 'Mira', notes: 'Cut by Ada.' } },
        { id: 'e', name: 'set_location_discovery', arguments: { locationId: mill, status: 'explored' } },
        { id: 'f', name: 'upsert_location', arguments: { ...ids, locationId: mill, name: 'Mill', body: 'Burnt down.' } },
      ] },
      { text: STORY },
    );
    await t.say();
    expect(await t.waiting()).toHaveLength(3);
    const proposed: Array<{ id: number; updatedAt: string }> = await ok('get', `${t.at}/proposals?status=pending`);
    expect(proposed).toHaveLength(3);

    // What "Approve all" sends, with the versions that the DM read before.
    expect(await t.answerAll('approve')).toMatchObject({ failed: null, waiting: [] });
    const { results } = await ok('post', 'proposals/batch/approve', {
      ids: proposed.map((p) => p.id),
      expectedUpdatedAt: Object.fromEntries(proposed.map((p) => [p.id, p.updatedAt])),
    });
    expect(results.map((r: { ok: boolean; error?: string }) => r.error ?? r.ok)).toEqual([true, true, true]);
    expect(await ok('get', `npcs/${ada}`)).toMatchObject({ disposition: 'hostile', body: 'Ada draws a knife.' });
    expect(await ok('get', `characters/${t.mira}`)).toMatchObject({ hpCurrent: 83, notes: 'Cut by Ada.' });
    expect(await ok('get', `locations/${mill}`)).toMatchObject({ status: 'explored', body: 'Burnt down.' });
    expect(await t.session()).toMatchObject({ lastNarration: STORY, waitingForDm: false });
  });

  it.each<[string, (npcId: number) => Promise<unknown>, object]>([
    ['somebody else edited it before', (id) => ok('patch', `npcs/${id}`, { role: 'Miller' }), { body: 'Ada draws a knife.' }],
    ['it would take the change back', async () => undefined, { disposition: 'neutral' }],
  ])('the proposal stays outdated when %s (#2484)', async (_when, before, update) => {
    const t = await table();
    const { id: ada } = await ok('post', `${t.at}/npcs`, { name: 'Ada', disposition: 'friendly' });
    h.script(
      { text: '', toolCalls: [
        { id: 'a', name: 'set_npc_disposition', arguments: { npcId: ada, disposition: 'hostile' } },
        { id: 'b', name: 'upsert_npc', arguments: { campaignId: t.campaignId, npcId: ada, name: 'Ada', ...update } },
      ] },
      { text: STORY },
    );
    await t.say();
    await before(ada);
    await t.answerAll('approve');
    const { results } = await ok('post', 'proposals/batch/approve', { ids: await t.proposals() });
    expect(results).toMatchObject([{ ok: false, code: 'STALE_PROPOSAL_TARGET' }]);
    expect(await ok('get', `npcs/${ada}`)).toMatchObject({ disposition: 'hostile' });
  });

  it('an AI that acts alone files proposals that belong to no waiting turn (#2484)', async () => {
    const t = await table(false);
    h.script(done(await t.quest('Kill the baron')), { text: DEAD });
    await t.say();
    const waiting = await ok('get', `${t.at}/proposals?status=pending`);
    expect(waiting).toHaveLength(1);
    expect(waiting[0]).not.toHaveProperty('aiTurnId');
  });

  it('two proposals for one quest: the second cannot be approved, and the AI tells it again once it is rejected', async () => {
    const t = await table();
    const quest = await t.quest('Kill the baron');
    h.script(
      { text: '', toolCalls: [
        { id: 'a', name: 'set_quest_status', arguments: { questId: quest, status: 'completed' } },
        { id: 'b', name: 'update_quest', arguments: { questId: quest, reward: '100 gp' } },
      ] },
      { text: DEAD },
      { text: 'The baron is dead.' },
    );
    await t.say();
    const { results } = await ok('post', 'proposals/batch/approve', { ids: await t.proposals() });
    expect(results).toMatchObject([{ ok: true }, { ok: false, status: 409 }]);
    expect(await t.session()).toMatchObject({ waitingForDm: true });
    expect(await t.players()).not.toContain(DEAD);
    await ok('post', `proposals/${(await t.proposals())[0]}/reject`, {});
    await until('the new text', async () => (await t.session()).lastNarration === 'The baron is dead.');
    expect(await t.players()).not.toContain(DEAD);
  });

  describe('approval switched on in the middle of a turn', () => {
    /** The AI files a proposal on its own, and a DM asks to approve every change before it goes on. */
    const switched = async () => {
      const t = await table(false);
      h.script(done(await t.quest('Kill the baron')), { text: DEAD });
      whileWriting(async () => {
        expect(await t.session()).toMatchObject({ waitingForDm: false });
        await ok('post', `${t.at}/ai-dm/collaborative`, { enabled: true });
      }, 2);
      await t.say();
      expect(await t.players()).not.toMatch(/baron is dead|proposalId/);
      expect(await t.session()).toMatchObject({ waitingForDm: true });
      return t;
    };

    it.each<[string, (id: number) => Promise<unknown>]>([
      ['approved', (id) => ok('post', `proposals/${id}/approve`, {})],
      ['approved in a batch', (id) => ok('post', 'proposals/batch/approve', { ids: [id] })],
    ])('a proposal from before holds the text until it is %s, also after a restart', async (_how, answer) => {
      const t = await switched();
      await restart();
      expect(await storyOf(t.campaignId)).not.toContain('baron is dead');
      expect((await h.sendMessage(t.campaignId, { input: 'Hello?' }, player)).status).toBe(409);
      await answer((await t.proposals())[0]);
      expect(await storyOf(t.campaignId)).toContain(DEAD);
      expect(await t.session()).toMatchObject({ waitingForDm: false });
    });

    it.each<[string, (t: Table, id: number) => Promise<unknown>]>([
      ['rejected', (_t, id) => ok('post', `proposals/${id}/reject`, {})],
      ['withdrawn', (t, id) => h.ctx.app.get(ProposalsService).withdraw(id, { id: `ai-dm:${t.campaignId}`, name: 'AI', serverRole: 'user' }, 'dm')],
    ])('when it is %s, players never get the text', async (_how, answer) => {
      const t = await switched();
      await answer(t, (await t.proposals())[0]);
      expect(await t.session()).toMatchObject({ lastNarration: null, waitingForDm: false });
      expect(await t.players()).not.toContain('baron is dead');
    });

    it('what the AI had already done alone counts as made, so it is told again after a rejection', async () => {
      const t = await table(false);
      h.script(hit(-7, t.mira, 'Steel flashes.'), hit(-2, t.mira, STORY), { text: 'Your move.' });
      whileWriting(() => ok('post', `${t.at}/ai-dm/collaborative`, { enabled: true }), 2);
      await t.say();
      expect(await t.hp()).toBe(83);
      expect(await t.players()).not.toContain('blade');
      h.script({ text: 'Mira has a scratch.' });
      await t.answerAll('reject');
      await until('the new text', async () => (await t.session()).lastNarration === 'Mira has a scratch.');
      expect(await t.players()).not.toContain('blade');
    });

    it('a proposal of an AI that acts alone holds nothing, now or when approval is switched on later', async () => {
      const t = await table(false);
      h.script(done(await t.quest('Kill the baron')), { text: DEAD });
      expect((await t.say()).body).toMatchObject({ narration: DEAD });
      expect(await t.dms()).not.toContain('"held"');
      expect(await t.session()).toMatchObject({ waitingForDm: false });
      await ok('post', `${t.at}/ai-dm/collaborative`, { enabled: true });
      expect(await t.session()).toMatchObject({ waitingForDm: false });
      expect(await t.players()).toContain('set_quest_status');
    });
  });

  it('a lookup or a roll that fails holds nothing', async () => {
    const t = await table();
    h.script(
      { text: 'The door creaks.', toolCalls: [
        { id: 'a', name: 'get_quest', arguments: { questId: 99999 } },
        { id: 'b', name: 'roll_dice', arguments: { campaignId: t.campaignId, expression: 'nonsense' } },
      ] },
      { text: 'Nobody is there.' },
    );
    await t.say();
    expect(await t.players()).toContain('The door creaks.');
    expect(await t.players()).toContain('Nobody is there.');
  });

  it('a Retry in which the AI asks again for what the DM rejected: that text stays with the DMs', async () => {
    const t = await table();
    t.script([-7]);
    await t.say();
    await t.answerAll('reject');
    h.resetMock();
    h.script(hit(-7, t.mira, FALLS), { text: 'Mira ducks.' });
    await h.lever(t.campaignId, 'nudge', {}, player);
    expect(await t.waiting()).toEqual([]);
    expect(await t.players()).toContain('Mira ducks.');
    expect(await t.players()).not.toContain('falls dead');
  });

  it('approval switched off before the answers: the AI that tells it again knows that nobody read its reply', async () => {
    const t = await table();
    t.script([-7, -2]);
    await t.say();
    await ok('post', `${t.at}/ai-dm/collaborative`, { enabled: false });
    const [first, second] = await t.waiting();
    await t.answer(first.id, 'approve');
    h.script({ text: 'The blade only grazes Mira.' });
    await t.answer(second.id, 'reject');
    await until('the new text', async () => (await t.session()).lastNarration === 'The blade only grazes Mira.');
    expect(sent(2)).toContain(REPLY_UNREAD);
    await t.settled();
    h.script({ text: 'It is quiet.' });
    await t.say('I wait.');
    expect(sent(3)).not.toContain(REPLY_UNREAD);
  });

  it('approval switched off in the middle of a turn: what then ran at once counts as made', async () => {
    const t = await table();
    h.script(hit(-7, t.mira, 'Steel flashes.'), hit(-2, t.mira), { text: STORY });
    whileWriting(() => ok('post', `${t.at}/ai-dm/collaborative`, { enabled: false }), 2);
    await t.say();
    expect(await t.hp()).toBe(88);
    expect(await t.players()).not.toMatch(/Steel|blade/);
    h.script({ text: 'Mira has a scratch.' });
    await t.answerAll('reject');
    await until('the new text', async () => (await t.session()).lastNarration === 'Mira has a scratch.');
    expect(await t.players()).not.toMatch(/Steel|blade/);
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
