import request from 'supertest';
import { createAiEvalHarness, dm, player, type AiEvalHarness } from './ai-eval-harness';
import { GREETING_PROMPT } from '../src/modules/ai-driver/ai-driver.service';
import { AI_PROVIDER_RESOLVER, type AiProviderResolver } from '../src/modules/ai-driver/ai-provider-resolver';
import { AiProviderError } from '../src/modules/ai-dm/providers/errors';
import type { MockAiProvider } from '../src/modules/ai-dm/providers/mock-provider';

/** Messages that come in while the AI writes: each is answered once, in order, and none is forgotten. */
describe('ai-dm driver — messages that wait for their turn', () => {
  let h: AiEvalHarness;
  let campaignId: number;

  beforeEach(async () => {
    h = await createAiEvalHarness({ model: 'waiting-model' });
    await h.enableExperimental();
    campaignId = await h.createCampaign('Waiting');
    expect((await h.configureSeat(campaignId, { mode: 'driver', approveChanges: false, tokenBudget: 10_000_000 })).status).toBe(200);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await h.close();
  });

  /** What the model was sent in its nth request, without the system prompt. */
  const sent = (n: number): string => h.mock.received[n].messages.map((m) => m.content ?? '').join('\n');
  /** Send a message and come back once the table can read it. The answer is a promise of its own. */
  async function say(input: string): Promise<{ answer: Promise<number> }> {
    const answer = h.sendMessage(campaignId, { input }, player).then((res) => res.status);
    for (let i = 0; i < 200; i += 1) {
      const story = await request(h.server).get(`/api/v1/campaigns/${campaignId}/ai-dm/transcript?limit=200`).set(dm);
      if (JSON.stringify(story.body.items).includes(input)) return { answer };
      await new Promise((done) => setTimeout(done, 10));
    }
    throw new Error(`"${input}" was not accepted`);
  }
  /** Run `act` once, when the model is asked and before it answers. */
  function whileWriting(act: () => Promise<unknown>): void {
    const real = h.mock.stream.bind(h.mock);
    const stream: MockAiProvider['stream'] = async function* (req, opts) {
      await act();
      yield* real(req, opts);
    };
    jest.spyOn(h.mock, 'stream').mockImplementationOnce(stream);
  }

  it('a message that waited is answered with the reply before it in mind, and without those behind it', async () => {
    h.script({ text: 'The door swings open.' }, { text: 'Behind it stands Bram.' }, { text: 'Bram nods.' });
    const waiting: Array<{ answer: Promise<number> }> = [];
    whileWriting(async () => {
      waiting.push(await say('I look behind the door.'), await say('I greet whoever is there.'));
    });
    expect((await h.sendMessage(campaignId, { input: 'I open the door.' }, player)).status).toBe(201);
    expect(await Promise.all(waiting.map((message) => message.answer))).toEqual([201, 201]);

    expect(sent(1)).toMatch(/I open the door\.[^]*The door swings open\.[^]*I look behind the door\./);
    expect(sent(1)).not.toContain('I greet whoever is there.');
    // In the order in which the table read it.
    expect(sent(2)).toMatch(/I look behind the door\.[^]*The door swings open\.[^]*Behind it stands Bram\.[^]*I greet whoever is there\./);
    expect(sent(2).split('I greet whoever is there.')).toHaveLength(2);
  });

  it('a message that comes in while a Retry starts is left to its own turn', async () => {
    h.script({ text: '', throwError: new AiProviderError('auth', 'mock: provider down', { provider: 'mock' }) });
    await h.sendMessage(campaignId, { input: 'I pull the lever.' }, player);
    h.resetMock();
    h.script({ text: 'The lever snaps.' }, { text: 'You fall.' });
    const provider = h.ctx.app.get<AiProviderResolver>(AI_PROVIDER_RESOLVER);
    const resolve = provider.resolve.bind(provider);
    let late: { answer: Promise<number> } | undefined;
    jest.spyOn(provider, 'resolve').mockImplementationOnce(async (id: number) => {
      late = await say('I jump into the pit.');
      return resolve(id);
    });
    expect((await h.lever(campaignId, 'nudge', {}, player)).body.narration).toBe('The lever snaps.');
    expect(await late?.answer).toBe(201);
    expect(h.mock.received).toHaveLength(2);
    expect(sent(0)).not.toContain('I jump into the pit.');
    expect(sent(1)).toMatch(/The lever snaps\.[^]*I jump into the pit\./);
  });

  it('every message that waits gets an answer when the AI is paused meanwhile', async () => {
    h.script({ text: 'A bell rings.' });
    const waiting: Array<{ answer: Promise<number> }> = [];
    whileWriting(async () => {
      for (const input of ['First.', 'Second.', 'Third.']) waiting.push(await say(input));
      const res = await request(h.server).post(`/api/v1/campaigns/${campaignId}/ai-dm/pause`).set(dm).send({ paused: true });
      expect(res.status).toBe(201);
    });
    await h.sendMessage(campaignId, { input: 'I ring the bell.' }, player);
    // Those behind the first one used to get none, and their senders waited for ever.
    expect(await Promise.all(waiting.map((message) => message.answer))).toEqual([503, 503, 503]);
  });

  it("a dispute after the greeting does not send the server's own prompt as something a player wrote", async () => {
    h.script({ text: 'Welcome back. Last time you slew the dragon.' }, { text: 'You are right, it fled.' });
    expect((await request(h.server).post(`/api/v1/campaigns/${campaignId}/ai-dm/start-session`).set(dm)).status).toBe(201);
    const res = await h.lever(campaignId, 'flag', { objection: 'The dragon fled.' }, player);
    expect(res.body.narration).toBe('You are right, it fled.');
    expect(sent(1)).not.toContain(GREETING_PROMPT.split('\n')[0]);
    expect(sent(1)).toMatch(/Your last ruling was: "Welcome back[^]*DISPUTES[^]*The dragon fled/);
  });
});
