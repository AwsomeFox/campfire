import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import type { AiDmTranscriptEvent } from '@campfire/schema';
import { createAiEvalHarness, dm, player, type AiEvalHarness } from './ai-eval-harness';
import { AiProviderError } from '../src/modules/ai-dm/providers/errors';
import { AI_PROVIDER_RESOLVER, type AiProviderResolver } from '../src/modules/ai-driver/ai-provider-resolver';
import { AiDmTranscriptService } from '../src/modules/ai-driver/ai-driver-transcript.service';
import { AiDriverService } from '../src/modules/ai-driver/ai-driver.service';
import { NotificationsService } from '../src/modules/notifications/notifications.service';
import type { MockAiProvider } from '../src/modules/ai-dm/providers/mock-provider';

/** Retry, a hint and a dispute: each is done once, and the story says what became of it. */
describe('ai-dm driver — Retry, hints and disputes', () => {
  let h: AiEvalHarness;
  let campaignId: number;

  beforeEach(async () => {
    h = await createAiEvalHarness({ model: 'lever-model' });
    // Otherwise supertest gives out no answer while the request of a lever that waits is still open.
    await h.ctx.app.listen(0);
    await h.enableExperimental();
    campaignId = await h.createCampaign('Levers');
    await seat({ approveChanges: false });
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await h.close();
  });

  const url = (rest: string): string => `/api/v1/campaigns/${campaignId}/${rest}`;
  const seat = async (settings: { approveChanges: boolean }): Promise<void> => {
    expect((await h.configureSeat(campaignId, { mode: 'driver', tokenBudget: 10_000_000, ...settings } as never)).status).toBe(200);
  };
  const pause = async (paused: boolean): Promise<void> => {
    expect((await request(h.server).post(url('ai-dm/pause')).set(dm).send({ paused })).status).toBe(201);
  };
  const say = (input: string) => h.sendMessage(campaignId, { input }, player);
  const sent = (n: number): string => h.mock.received[n].messages.map((m) => m.content ?? '').join('\n');
  /** What this reader finds in the story about each use of a lever. */
  async function levers(who = player): Promise<Array<Record<string, unknown>>> {
    const res = await request(h.server).get(url('ai-dm/transcript?limit=200')).set(who);
    return (res.body.items as AiDmTranscriptEvent[])
      .filter((e) => e.kind === 'control' && ['retry', 'dispute'].includes(String(e.payload.control)))
      .map((e) => e.payload);
  }
  /** What the table is told about a dispute from now on, outside the story. */
  function disputeNotices(): () => string[] {
    const notify = jest.spyOn(h.ctx.app.get(NotificationsService), 'notifyCampaign');
    return () => notify.mock.calls.map(([, , notice]) => notice).filter((n) => n.title === 'A ruling was disputed').map((n) => n.body ?? '');
  }
  /** `act` happens while the AI writes its next answer. */
  function whileWriting(act: () => Promise<unknown>): void {
    const real = h.mock.stream.bind(h.mock);
    const stream: MockAiProvider['stream'] = async function* (req, opts) {
      await act();
      yield* real(req, opts);
    };
    jest.spyOn(h.mock, 'stream').mockImplementationOnce(stream);
  }
  /** Use a lever and come back once it is in the story. Its answer is a promise of its own. */
  async function pull(lever: 'nudge' | 'flag', body: Record<string, unknown>): Promise<{ answer: Promise<number> }> {
    const before = (await levers()).length;
    const answer = h.lever(campaignId, lever, body, player).then((res) => res.status);
    for (let i = 0; i < 200; i += 1) {
      if ((await levers()).length > before) return { answer };
      await new Promise((done) => setTimeout(done, 10));
    }
    throw new Error(`${lever} was not accepted`);
  }
  const moment = () => new Promise((done) => setTimeout(done, 1_000));
  const failOnce = async (input: string): Promise<void> => {
    h.script({ text: '', throwError: new AiProviderError('auth', 'mock: provider down', { provider: 'mock' }) });
    await say(input);
    h.resetMock();
  };

  describe('two people press Retry for the same turn', () => {
    it('at the same moment: it is repeated once, and the second is told so', async () => {
      await failOnce('I pull the lever.');
      h.script({ text: 'The gate opens.' }, { text: 'The gate opens again.' });
      // An AI takes its time.
      whileWriting(moment);
      const answers = await Promise.all([player, dm].map((who) => h.lever(campaignId, 'nudge', {}, who)));
      expect(answers.map((res) => res.status).sort()).toEqual([201, 409]);
      expect(answers.find((res) => res.status === 409)!.body.code).toBe('AI_DM_ALREADY_ANSWERING');
      expect(h.mock.received).toHaveLength(1);
      expect(await levers()).toEqual([{ control: 'retry' }]);
    });

    it('while it is being repeated', async () => {
      await failOnce('I pull the lever.');
      h.script({ text: 'The gate opens.' }, { text: 'The gate opens again.' });
      let second = 0;
      whileWriting(async () => {
        const answer = h.lever(campaignId, 'nudge', {}, dm).then((res) => { second = res.status; });
        // One that waited would hold this up for good.
        await Promise.race([answer, moment()]);
      });
      expect((await h.lever(campaignId, 'nudge', {}, player)).status).toBe(201);
      expect(second).toBe(409);
      expect(h.mock.received).toHaveLength(1);
    });

    it('after the greeting failed', async () => {
      h.script({ text: '', throwError: new AiProviderError('auth', 'mock: provider down', { provider: 'mock' }) });
      await request(h.server).post(url('ai-dm/start-session')).set(player);
      h.resetMock();
      h.script({ text: 'Welcome.' }, { text: 'Welcome again.' });
      // An AI takes its time.
      whileWriting(moment);
      const answers = await Promise.all([player, dm].map((who) => h.lever(campaignId, 'nudge', {}, who)));
      expect(answers.find((res) => res.status !== 201)?.body.code).toBe('AI_DM_ALREADY_ANSWERING');
      expect(h.mock.received).toHaveLength(1);
      expect(await levers()).toEqual([{ control: 'retry' }]);
    });
  });

  describe.each([
    ['a hint', 'nudge', { hint: 'Look up.' }, { control: 'retry', text: 'Look up.' }],
    ['a dispute', 'flag', { objection: 'That is not what happened.' }, { control: 'dispute', objection: 'That is not what happened.' }],
  ] as const)('%s', (_what, lever, body, line) => {
    const words = Object.values(body)[0];
    beforeEach(async () => {
      h.script({ text: 'The gate opens.' });
      await say('I pull the lever.');
      h.resetMock();
    });

    it('waits while the AI writes, and is answered then', async () => {
      h.script({ text: 'You go in.' }, { text: 'The gate stays shut.' });
      const told = disputeNotices();
      let waiting: { answer: Promise<number> } | undefined;
      whileWriting(async () => {
        // It is about the message that is being repeated now, and says something new.
        waiting = await pull(lever, body);
        expect((await levers()).at(-1)).toEqual({ ...line, unread: 'waiting' });
      });
      await h.lever(campaignId, 'nudge', {}, dm);
      expect(await waiting?.answer).toBe(201);
      expect(await levers()).toEqual([{ control: 'retry' }, line]);
      expect(sent(1)).toContain(words);
      expect(told()).toEqual(lever === 'flag' ? [expect.stringContaining(words)] : []);
    });

    it('is marked when the AI is paused before it was read, and Retry leaves it out', async () => {
      let waiting: { answer: Promise<number> } | undefined;
      whileWriting(async () => {
        waiting = await pull(lever, body);
        await pause(true);
      });
      await h.lever(campaignId, 'nudge', {}, dm);
      expect(await waiting?.answer).toBe(503);
      expect(await levers()).toEqual([{ control: 'retry' }, { ...line, unread: 'dropped' }]);

      await pause(false);
      await h.lever(campaignId, 'nudge', {}, player);
      expect(h.mock.received).toHaveLength(2);
      expect(sent(1)).toContain('I pull the lever.');
      expect(sent(1)).not.toContain(words);
    });

    it('is marked when its turn could not begin, and Retry leaves it out', async () => {
      const provider = h.ctx.app.get<AiProviderResolver>(AI_PROVIDER_RESOLVER);
      jest.spyOn(provider, 'resolve').mockRejectedValueOnce(new Error('mock: no network'));
      expect((await h.lever(campaignId, lever, body, player)).status).toBe(500);
      expect(await levers()).toEqual([{ ...line, unread: 'dropped' }]);

      await h.lever(campaignId, 'nudge', {}, player);
      expect(sent(0)).toContain('I pull the lever.');
      expect(sent(0)).not.toContain(words);
    });

    it('is marked after a restart', async () => {
      const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'campfire-test-'));
      let waiting: { answer: Promise<number> } | undefined;
      whileWriting(async () => {
        waiting = await pull(lever, body);
        fs.cpSync(h.ctx.dataDir, copy, { recursive: true });
      });
      await h.lever(campaignId, 'nudge', {}, dm);
      await waiting?.answer;
      await h.close();
      h = await createAiEvalHarness({ model: 'lever-model', dataDir: copy });
      expect(await levers()).toEqual([{ control: 'retry' }, { ...line, unread: 'dropped' }]);
    });

    it('is not in the story when it was refused, and nobody is told that the AI decides again', async () => {
      await pause(true);
      const told = disputeNotices();
      expect((await h.lever(campaignId, lever, body, player)).status).toBe(503);
      expect(await levers()).toEqual([]);
      expect(told()).toEqual([]);
    });

    it.each([
      ['what the AI wrote is only for DMs', 'The trap kills Mira.', true, 'She is gone.'],
      ['the AI wrote nothing and a DM rejected its change', '', true, ''],
      ['the AI wrote nothing and only looked something up', '', false, ''],
    ])('of a DM is only for DMs when %s', async (_when, text, asksForChange, ending) => {
      await seat({ approveChanges: true });
      const characterId = (await request(h.server).post(url('characters')).set(dm).send({ name: 'Mira', hpCurrent: 20, hpMax: 20 })).body.id;
      const call = asksForChange ? { name: 'update_character_hp', arguments: { characterId, delta: -20 } } : { name: 'get_party', arguments: { campaignId } };
      h.script({ text, toolCalls: [{ id: 'c', ...call }] }, { text: ending });
      await say('I step on the plate.');
      if (asksForChange) {
        const [change] = (await request(h.server).get(url('ai-dm/tool-confirmations')).set(dm)).body;
        const answered = await request(h.server).post(url('ai-dm/tool-confirmation')).set(dm).send({ action: 'reject', confirmationId: change.id });
        expect(answered.status).toBeLessThan(300);
      }
      const notify = jest.spyOn(h.ctx.app.get(NotificationsService), 'notifyCampaign');
      const notices = () => JSON.stringify(notify.mock.calls);
      const whatPlayersGet = async () => JSON.stringify([
        (await request(h.server).get(url('ai-dm/transcript?limit=200')).set(player)).body,
        (await request(h.server).get(url('ai-dm/transcript/export')).set(player)).body,
      ]);
      // The page tells a DM who will read the words before they are sent.
      const session = async (who: typeof dm) => (await request(h.server).get(url('ai-dm/session')).set(who)).body;
      expect(await session(dm)).toMatchObject({ leverForDms: true });
      expect(await session(player)).not.toHaveProperty('leverForDms');

      h.script({ text: 'The trap clicks.' }, { text: 'It clicks again.' });
      expect((await h.lever(campaignId, lever, body, dm)).status).toBe(201);
      expect(await levers()).toEqual([]);
      expect(await levers(dm)).toEqual([{ ...line, dmOnly: true }]);
      expect(notices()).not.toContain(words);
      expect(await whatPlayersGet()).not.toContain(words);

      // Players have the AI's last reply, so what a DM says now is for everybody again.
      expect(await session(dm)).toMatchObject({ leverForDms: false });
      expect((await h.lever(campaignId, lever, body, dm)).status).toBe(201);
      expect(await levers()).toEqual([line]);
      if (lever === 'flag') expect(notices()).toContain(words);
    });

    it.each([
      ['changed something and wrote nothing', '"name":"update_character_hp"'],
      ['broke off in the middle of its reply', '"narration":"The gate'],
    ])('of a DM is for everybody when players could follow the last turn, in which the AI %s', async (what, playersSee) => {
      const characterId = (await request(h.server).post(url('characters')).set(dm).send({ name: 'Mira', hpCurrent: 20, hpMax: 20 })).body.id;
      const hurt = (id: string) => [{ id, name: 'update_character_hp', arguments: { characterId, delta: -1 } }];
      // A turn before it that only DMs could follow.
      await seat({ approveChanges: true });
      h.script({ text: '', toolCalls: hurt('a') }, { text: '' });
      await say('I step on the plate.');
      const [change] = (await request(h.server).get(url('ai-dm/tool-confirmations')).set(dm)).body;
      await request(h.server).post(url('ai-dm/tool-confirmation')).set(dm).send({ action: 'reject', confirmationId: change.id });
      await seat({ approveChanges: false });
      h.resetMock();
      if (what.startsWith('changed')) h.script({ text: '', toolCalls: hurt('b') }, { text: '' });
      else h.script({ text: 'The gate creaks and opens.', throwAfterChunks: 2, throwError: new AiProviderError('auth', 'mock: provider down', { provider: 'mock' }) });
      await say('I look at the gate.');
      h.resetMock();
      expect((await request(h.server).get(url('ai-dm/transcript/export')).set(player)).text).toContain(playersSee);

      h.script({ text: 'The gate stays shut.' });
      const told = disputeNotices();
      expect((await request(h.server).get(url('ai-dm/session')).set(dm)).body).toMatchObject({ leverForDms: false });
      expect((await h.lever(campaignId, lever, body, dm)).status).toBe(201);
      expect(await levers()).toEqual([line]);
      expect(told()).toEqual(lever === 'flag' ? [expect.stringContaining(words)] : []);
    });
  });

  it('a turn that asked a DM for something stays with the DMs when it only looked something up after that', () => {
    const transcript = h.ctx.app.get(AiDmTranscriptService);
    const tool = (visibility: 'all' | 'dm') => transcript.record({ campaignId, kind: 'tool', turnId: 'one', visibility, payload: {} });
    tool('dm');
    // Approval was switched on in the middle of the turn, so this line stays for everybody.
    tool('all');
    expect(transcript.lastTurnForDms(campaignId)).toBe(true);
  });

  it("a dispute that the AI never read leaves the server's own prompt what it was", async () => {
    h.script({ text: 'Mira is hurt.' });
    await say('I step on the plate.');
    const driver = h.ctx.app.get(AiDriverService);
    h.script({ text: 'A bell rings.' }, { text: 'It rings again.' });
    await driver.runTurn(campaignId, driver.systemActor(), 'Tell what the bell does.', { proactive: true });
    const provider = h.ctx.app.get<AiProviderResolver>(AI_PROVIDER_RESOLVER);
    jest.spyOn(provider, 'resolve').mockRejectedValueOnce(new Error('mock: no network'));
    await h.lever(campaignId, 'flag', { objection: 'There is no bell.' }, player);
    await h.lever(campaignId, 'nudge', {}, player);
    // As it is, and not fenced as the words of a player.
    expect(h.mock.received.at(-1)!.messages.map((m) => m.content)).toContain('Tell what the bell does.');
  });
});
