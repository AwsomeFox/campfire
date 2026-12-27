import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { sql } from 'drizzle-orm';
import type { AiDmTranscriptEvent, CampaignEvent } from '@campfire/schema';
import { createAiEvalHarness, dm, player, type AiEvalHarness } from './ai-eval-harness';
import { DB, type DrizzleDb } from '../src/db/db.module';
import { AiDmStreamService } from '../src/modules/ai-driver/ai-driver-stream.service';
import { AI_PROVIDER_RESOLVER, type AiProviderResolver } from '../src/modules/ai-driver/ai-provider-resolver';
import type { MockAiProvider } from '../src/modules/ai-dm/providers/mock-provider';

/** A message that a player sent is answered, or the story says that the AI did not read it. */
describe('ai-dm driver — messages that the AI does not read (#2497)', () => {
  let h: AiEvalHarness;
  let campaignId: number;

  beforeEach(async () => {
    h = await createAiEvalHarness({ model: 'unread-model' });
    // Otherwise supertest gives out no answer while the request of a message that waits is still open.
    await h.ctx.app.listen(0);
    await h.enableExperimental();
    campaignId = await h.createCampaign('Unread');
    await seat({ approveChanges: false });
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await h.close();
  });

  const url = (rest: string): string => `/api/v1/campaigns/${campaignId}/${rest}`;
  const seat = async (settings: { approveChanges?: boolean; mode?: 'driver' | 'off'; tokenBudget?: number }): Promise<void> => {
    const res = await h.configureSeat(campaignId, { mode: 'driver', tokenBudget: 10_000_000, ...settings } as never);
    expect(res.status).toBe(200);
  };
  const table = async (lever: string, body: object = {}): Promise<void> => {
    const res = await request(h.server).post(url(`ai-dm/${lever}`)).set(dm).send(body);
    if (res.status >= 300) throw new Error(`${lever}: ${res.status} ${res.text}`);
  };
  const db = () => h.ctx.app.get<DrizzleDb>(DB);
  const sent = (n: number): string => h.mock.received[n].messages.map((m) => m.content ?? '').join('\n');
  /** What a player reads in the story about each message: waiting, dropped, or nothing. */
  async function story(): Promise<Record<string, unknown>> {
    const res = await request(h.server).get(url('ai-dm/transcript?limit=200')).set(player);
    return Object.fromEntries((res.body.items as AiDmTranscriptEvent[])
      .filter((e) => e.kind === 'player.action')
      .map((e) => [e.payload.text, e.payload.unread ?? 'read']));
  }
  /** Send a message and come back once it is in the story. Its answer is a promise of its own. */
  async function say(input: string): Promise<{ answer: Promise<number> }> {
    const answer = h.sendMessage(campaignId, { input }, player).then((res) => res.status);
    for (let i = 0; i < 200; i += 1) {
      if (input in (await story())) return { answer };
      await new Promise((done) => setTimeout(done, 10));
    }
    throw new Error(`"${input}" was not accepted`);
  }
  /** The first message is being answered while two more come in; then `act` happens. Returns their answers. */
  async function twoWait(act: () => Promise<unknown>): Promise<number[]> {
    const waiting: Array<{ answer: Promise<number> }> = [];
    const real = h.mock.stream.bind(h.mock);
    const stream: MockAiProvider['stream'] = async function* (req, opts) {
      waiting.push(await say('Second.'), await say('Third.'));
      expect(await story()).toEqual({ 'First.': 'read', 'Second.': 'waiting', 'Third.': 'waiting' });
      await act();
      yield* real(req, opts);
    };
    jest.spyOn(h.mock, 'stream').mockImplementationOnce(stream);
    await h.sendMessage(campaignId, { input: 'First.' }, player);
    return Promise.all(waiting.map((message) => message.answer));
  }
  const NOT_READ = { 'First.': 'read', 'Second.': 'dropped', 'Third.': 'dropped' };

  it.each([
    ['a DM pauses the AI', () => table('pause', { paused: true }), 503],
    ['a DM switches the AI off', () => seat({ mode: 'off' }), 409],
    ['a DM takes over', () => table('grant-takeover'), 503],
    ['somebody stops the table for safety', async () => {
      expect((await request(h.server).post(url('safety/hold')).set(player).send({})).status).toBeLessThan(300);
    }, 503],
    ['the token budget is used up', async () => {
      db().run(sql`update ai_dm_seats set token_budget = 1 where campaign_id = ${campaignId}`);
    }, 403],
  ])('says so when %s', async (_when, act, status) => {
    expect(await twoWait(act)).toEqual([status, status]);
    expect(await story()).toEqual(NOT_READ);
  });

  it('says so when they waited for too long', async () => {
    const now = Date.now();
    expect(await twoWait(async () => jest.spyOn(Date, 'now').mockReturnValue(now + 120_000))).toEqual([409, 409]);
    expect(await story()).toEqual(NOT_READ);
  });

  it('says so after a restart, although no request is left that could', async () => {
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'campfire-test-'));
    h.script({ text: 'One.' }, { text: 'Two.' }, { text: 'Three.' });
    // The disk as it is now, for a server that dies at this moment.
    expect(await twoWait(async () => fs.cpSync(h.ctx.dataDir, copy, { recursive: true }))).toEqual([201, 201]);
    await h.close();
    h = await createAiEvalHarness({ model: 'unread-model', dataDir: copy });
    expect(await story()).toEqual(NOT_READ);
  });

  it('tells every open page when a message waits, is taken up, or is dropped', async () => {
    const lines: unknown[] = [];
    const sub = h.ctx.app.get(AiDmStreamService).streamFor(campaignId).subscribe((e: CampaignEvent) => {
      if (e.type === 'transcript' && e.event.kind === 'player.action') lines.push([e.event.payload.text, e.event.payload.unread]);
    });
    h.script({ text: 'One.' }, { text: 'Two.' }, { text: 'Three.' });
    await twoWait(async () => undefined);
    expect(lines).toEqual([['First.', undefined], ['Second.', 'waiting'], ['Third.', 'waiting'], ['Second.', undefined], ['Third.', undefined]]);
    await table('pause', { paused: false });
    lines.length = 0;
    await twoWait(() => table('pause', { paused: true })).catch(() => undefined);
    expect(lines.slice(-2)).toEqual([['Second.', 'dropped'], ['Third.', 'dropped']]);
    sub.unsubscribe();
  });

  it('does not show the AI a dropped message later, so that sending it again gets one answer', async () => {
    await twoWait(() => table('pause', { paused: true }));
    await table('resume');
    h.resetMock();
    h.script({ text: 'The bell rings.' });
    expect((await h.sendMessage(campaignId, { input: 'Third.' }, player)).status).toBe(201);
    expect(sent(0)).toContain('First.');
    expect(sent(0)).not.toContain('Second.');
    expect(sent(0).split('Third.')).toHaveLength(2);
  });

  it('a message whose turn could not begin is marked, and Retry keeps to the one before it', async () => {
    h.script({ text: 'A bell rings.' }, { text: 'It rings again.' });
    await h.sendMessage(campaignId, { input: 'I ring the bell.' }, player);
    const provider = h.ctx.app.get<AiProviderResolver>(AI_PROVIDER_RESOLVER);
    jest.spyOn(provider, 'resolve').mockRejectedValueOnce(new Error('mock: no network'));
    expect((await h.sendMessage(campaignId, { input: 'I leave.' }, player)).status).toBe(500);
    expect(await story()).toEqual({ 'I ring the bell.': 'read', 'I leave.': 'dropped' });

    expect((await h.lever(campaignId, 'nudge', {}, player)).body.narration).toBe('It rings again.');
    expect(sent(1)).toContain('I ring the bell.');
    expect(sent(1)).not.toContain('I leave.');
  });

  it('says so when the campaign is archived while they wait, and Retry keeps to the message that the AI had', async () => {
    const status = async (to: string) =>
      expect((await request(h.server).patch(`/api/v1/campaigns/${campaignId}`).set(dm).send({ status: to })).status).toBe(200);
    await twoWait(() => status('paused'));
    expect(await story()).toEqual(NOT_READ);
    expect(h.mock.received).toHaveLength(1);

    await status('active');
    expect((await h.lever(campaignId, 'nudge', {}, player)).status).toBe(201);
    expect(sent(1)).toContain('First.');
    expect(sent(1)).not.toMatch(/Second|Third/);
  });

  it('after a pause, Retry repeats the message that the AI was working on', async () => {
    await twoWait(() => table('pause', { paused: true }));
    await table('resume');
    expect((await h.lever(campaignId, 'nudge', {}, player)).status).toBe(201);
    expect(sent(1)).toContain('First.');
    expect(sent(1)).not.toMatch(/Second|Third/);
  });

  describe.each([
    ['pauses the AI', () => table('pause', { paused: true })],
    ['takes over', () => table('grant-takeover')],
    ['switches the AI off', () => seat({ mode: 'off' })],
  ])('a DM %s after the turn of a message began, but before the AI was asked', (_what, act) => {
    /** `act` happens while the server gets the provider ready for the next turn. */
    const beforeTheAiIsAsked = (): void => {
      const provider = h.ctx.app.get<AiProviderResolver>(AI_PROVIDER_RESOLVER);
      const real = provider.resolve.bind(provider);
      jest.spyOn(provider, 'resolve').mockImplementationOnce(async (...args) => {
        await act();
        return real(...args);
      });
    };

    it('says so for a message that had waited', async () => {
      await twoWait(async () => beforeTheAiIsAsked());
      expect(await story()).toEqual(NOT_READ);
      expect(h.mock.received).toHaveLength(1);
    });

    it('says so for a message that had not', async () => {
      beforeTheAiIsAsked();
      await h.sendMessage(campaignId, { input: 'First.' }, player);
      expect(await story()).toEqual({ 'First.': 'dropped' });
      expect(h.mock.received).toHaveLength(0);
    });
  });

  describe('while changes wait for a DM', () => {
    let characterId: number;
    beforeEach(async () => {
      await seat({ approveChanges: true });
      characterId = (await request(h.server).post(url('characters')).set(dm).send({ name: 'Mira', hpCurrent: 20, hpMax: 20 })).body.id;
      h.script(
        { text: 'The trap snaps.', toolCalls: [{ id: 'c', name: 'update_character_hp', arguments: { characterId, delta: -5 } }] },
        { text: 'Mira is hurt.' },
        { text: 'You find a key.' },
      );
    });
    /** One message waits behind a turn whose change waits for the DM. */
    async function behindAChange(): Promise<{ answer: Promise<number>; decide: (action: string) => Promise<number> }> {
      let waiting: { answer: Promise<number> } | undefined;
      const real = h.mock.stream.bind(h.mock);
      const stream: MockAiProvider['stream'] = async function* (req, opts) {
        waiting = await say('I search.');
        yield* real(req, opts);
      };
      jest.spyOn(h.mock, 'stream').mockImplementationOnce(stream);
      await h.sendMessage(campaignId, { input: 'I step on the plate.' }, player);
      expect(await story()).toEqual({ 'I step on the plate.': 'read', 'I search.': 'waiting' });
      const [change] = (await request(h.server).get(url('ai-dm/tool-confirmations')).set(dm)).body;
      const decide = async (action: string) =>
        (await request(h.server).post(url('ai-dm/tool-confirmation')).set(dm).send({ action, confirmationId: change.id })).status;
      return { answer: waiting!.answer, decide };
    }

    it.each(['approve', 'reject'])('it is answered once the DM decides: %s', async (action) => {
      const { answer, decide } = await behindAChange();
      expect(await decide(action)).toBeLessThan(300);
      expect(await answer).toBe(201);
      expect(await story()).toEqual({ 'I step on the plate.': 'read', 'I search.': 'read' });
      expect(sent(h.mock.received.length - 1)).toContain('I search.');
    });

    it('the story says so when the AI was paused before the DM decided', async () => {
      const { answer, decide } = await behindAChange();
      await table('pause', { paused: true });
      await decide('reject');
      expect(await answer).toBe(503);
      expect(await story()).toEqual({ 'I step on the plate.': 'read', 'I search.': 'dropped' });
    });

    it('the story says so when the AI is switched off instead', async () => {
      const { answer } = await behindAChange();
      await seat({ mode: 'off' });
      expect(await answer).toBe(409);
      expect(await story()).toEqual({ 'I step on the plate.': 'read', 'I search.': 'dropped' });
    });
  });
});
