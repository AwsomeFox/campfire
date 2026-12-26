import request from 'supertest';
import { createAiEvalHarness, dm, type AiEvalHarness } from './ai-eval-harness';
import { fakeFetch, sentBody, streamResponse } from './unit/ai-provider-fixtures';
import type { CampaignEvent } from '@campfire/schema';
import { AiDmStreamService } from '../src/modules/ai-driver/ai-driver-stream.service';
import {
  DRIVER_STREAM_IDLE_TIMEOUT_MS,
  DRIVER_THINKING_LIMIT_MS,
  setDriverStreamIdleTimeoutMsForTests,
  setDriverThinkingLimitMsForTests,
  setRetrySleepForTests,
} from '../src/modules/ai-driver/ai-driver.service';
import { AI_PROVIDER_RESOLVER, type AiProviderResolver } from '../src/modules/ai-driver/ai-provider-resolver';
import { OpenAiProvider } from '../src/modules/ai-dm/providers/openai-provider';

/**
 * Each action the model asks for runs exactly once (#2231), whatever the server's stream looks
 * like. These go through the real driver, tools and OpenAI adapter; only the network is faked.
 */
describe('ai-dm driver — one action per call over the OpenAI adapter (#2231)', () => {
  let h: AiEvalHarness;
  let realResolve: AiProviderResolver['resolve'];
  let resolver: AiProviderResolver;

  beforeAll(async () => {
    h = await createAiEvalHarness({ model: 'driver-model', fallback: { model: 'fallback-model' } });
    await h.enableExperimental();
    resolver = h.ctx.app.get<AiProviderResolver>(AI_PROVIDER_RESOLVER);
    realResolve = resolver.resolve;
    setRetrySleepForTests(() => Promise.resolve());
  });
  beforeEach(() => h.resetMock());
  afterAll(async () => {
    resolver.resolve = realResolve;
    setRetrySleepForTests((ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve()));
    await h.close();
  });

  type Item = Record<string, unknown> & { type: string };
  const data = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
  const blank: Item = { type: 'message', id: 'msg_0', role: 'assistant', content: [{ type: 'output_text', text: '\n\n' }] };
  /** The two events that announce and finish one item. */
  const live = (item: Item, output_index: number) => [
    { type: 'response.output_item.added', output_index, item: { ...item, ...(item.type === 'function_call' ? { arguments: '' } : {}) } },
    { type: 'response.output_item.done', output_index, item },
  ];
  const completed = (output: Item[]) => ({ type: 'response.completed', response: { status: 'completed', output } });
  const answer = [{ type: 'response.output_text.delta', delta: 'The blow lands.' }, completed([])];

  /** One turn against a 30 HP hero. `replies` gets a maker of "hit the hero" calls. */
  async function turn(replies: (hit: (id: string, delta: number) => Item) => unknown[][], endpointMode: 'responses' | 'chat_completions' = 'responses') {
    const campaignId = await h.createCampaign('One action per call');
    await h.configureSeat(campaignId, { mode: 'driver', approveChanges: false, tokenBudget: 100_000 });
    const hero = await request(h.server).post(`/api/v1/campaigns/${campaignId}/characters`).set(dm).send({ name: 'Aldric', hpMax: 30, hpCurrent: 30 });
    const hit = (id: string, delta: number): Item => ({
      type: 'function_call', id: `fc_${id}`, call_id: `call_${id}`, name: 'update_character_hp',
      arguments: JSON.stringify({ characterId: hero.body.id, delta }),
    });
    const queue = replies(hit);
    let n = 0;
    const { fetchImpl, calls } = fakeFetch(() => streamResponse(queue[Math.min(n++, queue.length - 1)].map(data)));
    resolver.resolve = async () => new OpenAiProvider({ apiKey: 'k', model: 'm', endpointMode, fetchImpl });
    const events: CampaignEvent[] = [];
    const sub = h.ctx.app.get(AiDmStreamService).streamFor(campaignId).subscribe((e) => events.push(e));
    const res = await h.sendMessage(campaignId, { input: 'The trap springs.' });
    sub.unsubscribe();
    const after = await request(h.server).get(`/api/v1/characters/${hero.body.id}`).set(dm);
    const input = (n: number) => sentBody(calls[n].init).input as Item[];
    return {
      res,
      events,
      hp: after.body.hpCurrent as number,
      requests: calls.length,
      input,
      /** The calls and results in request `n`, by call id. */
      sentBack: (n = 1) => input(n).filter((i) => i.type.startsWith('function_call')).map((i) => i.call_id),
    };
  }

  it('runs a call once when the final frame repeats it under new ids (vLLM up to 0.31)', async () => {
    const r = await turn((hit) => [[...live(hit('a', -5), 0), completed([hit('b', -5)])], answer]);
    expect(r.res.body.stopReason).toBe('complete');
    expect(r.hp).toBe(25);
    expect(r.sentBack()).toEqual(['call_a', 'call_a']);
  });

  it('does so when the final frame also drops a blank message, which shifts the positions', async () => {
    const r = await turn((hit) => [[...live(blank, 0), ...live(hit('a', -5), 1), completed([hit('b', -5)])], answer]);
    expect(r.hp).toBe(25);
    expect(r.sentBack()).toEqual(['call_a', 'call_a']);
  });

  it('runs a call once when a closing event renames it', async () => {
    const r = await turn((hit) => [[live(hit('a', -5), 0)[0], { type: 'response.function_call_arguments.done', item_id: 'fc_a', arguments: hit('a', -5).arguments }, live(hit('b', -5), 0)[1], completed([])], answer]);
    expect(r.hp).toBe(25);
    expect(r.sentBack()).toEqual(['call_a', 'call_a']);
  });

  it('fills in the details from the final frame when the ids match', async () => {
    const r = await turn((hit) => [[live(hit('a', -5), 0)[0], completed([hit('a', -5)])], answer]);
    expect(r.hp).toBe(25);
    expect(r.sentBack()).toEqual(['call_a', 'call_a']);
  });

  it.each([
    ['the same ids', ['a', 'b']],
    ['new ids', ['x', 'y']],
  ])('runs two parallel calls once each when the final frame has %s', async (_, [first, second]) => {
    const r = await turn((hit) => [[...live(hit('a', -5), 0), ...live(hit('b', -3), 1), completed([hit(first, -5), hit(second, -3)])], answer]);
    expect(r.hp).toBe(22);
    expect(r.sentBack()).toEqual(['call_a', 'call_b', 'call_a', 'call_b']);
  });

  it('runs calls that only the final frame mentions', async () => {
    const r = await turn((hit) => [[completed([hit('a', -5), hit('b', -3)])], answer]);
    expect(r.hp).toBe(22);
    expect(r.sentBack()).toEqual(['call_a', 'call_b', 'call_a', 'call_b']);
  });

  const failed = (code: string) => ({ type: 'response.failed', response: { status: 'failed', error: { code, message: 'internal-detail' }, output: [] } });
  const overloaded = { type: 'error', error: { type: 'overloaded_error', message: 'internal-detail' } };

  it('recovers when the reply after an action is overloaded, without repeating anything', async () => {
    // The failed reply had already asked for a second hit. That call must not run.
    const r = await turn((hit) => [
      [...live(hit('a', -5), 0), completed([])],
      [...live(hit('lost', -7), 0), overloaded],
      answer,
    ]);
    expect(r.res.body).toMatchObject({ stopReason: 'complete', narration: 'The blow lands.' });
    expect(r.hp).toBe(25);
    expect(r.requests).toBe(3);
    expect(r.sentBack(2)).toEqual(['call_a', 'call_a']);
    expect(r.input(2)).toEqual(r.input(1));
    expect(h.fallbackMock!.received).toHaveLength(0);
  });

  it('hands the action and its result to the backup when the provider stays overloaded', async () => {
    h.scriptFallback({ text: 'The backup speaks.' });
    const r = await turn((hit) => [[...live(hit('a', -5), 0), completed([])], [...live(hit('lost', -7), 0), overloaded]]);
    expect(r.res.body).toMatchObject({ stopReason: 'complete', narration: 'The backup speaks.' });
    expect(r.hp).toBe(25);
    expect(r.requests).toBe(3);
    const [sent] = h.fallbackMock!.received;
    expect(sent.messages.flatMap((m) => m.toolCalls ?? []).map((c) => c.id)).toEqual(['call_a']);
    expect(sent.messages.filter((m) => m.role === 'tool').map((m) => m.toolCallId)).toEqual(['call_a']);
  });

  it('does not ask again when the key is refused, and says why without the provider’s own words', async () => {
    const r = await turn((hit) => [[...live(hit('a', -5), 0), completed([])], [failed('invalid_api_key')]]);
    expect(r.res.body.stopReason).toBe('provider_error');
    expect(JSON.stringify(r.res.body)).not.toContain('internal-detail');
    expect(r.hp).toBe(25);
    expect(r.requests).toBe(2);
    expect(h.fallbackMock!.received).toHaveLength(0);
  });

  it('goes straight to the backup when the account is out of credits', async () => {
    h.scriptFallback({ text: 'The backup speaks.' });
    const r = await turn(() => [[failed('insufficient_quota')]]);
    expect(r.requests).toBe(1);
    expect(r.res.body.narration).toBe('The backup speaks.');
  });

  it.each([
    ['response.failed: server_is_overloaded', failed('server_is_overloaded')],
    ['response.failed: slow_down', failed('slow_down')],
    ['error event: server_is_overloaded', { type: 'error', error: { code: 'server_is_overloaded', message: 'internal-detail' } }],
    ['error event: slow_down', { type: 'error', code: 'slow_down', message: 'internal-detail' }],
  ])('tries again after an action, then goes to the backup, on %s', async (_name, stop) => {
    const again = await turn((hit) => [[...live(hit('a', -5), 0), completed([])], [stop], answer]);
    expect(again.res.body.stopReason).toBe('complete');
    expect([again.hp, again.requests]).toEqual([25, 3]);

    h.scriptFallback({ text: 'The backup speaks.' });
    const backup = await turn((hit) => [[...live(hit('a', -5), 0), completed([])], [stop]]);
    expect(backup.res.body.narration).toBe('The backup speaks.');
    expect([backup.hp, backup.requests]).toEqual([25, 3]);
  });

  /** A Chat Completions reply that asks for one hit. */
  const chatHit = (item: Item) => [
    { choices: [{ delta: { tool_calls: [{ index: 0, id: item.call_id, function: { name: item.name, arguments: item.arguments } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
  ];

  it.each([
    { code: 'server_is_overloaded' },
    { code: 'slow_down' },
    { code: '503' },
    { code: '429', type: 'throttling_error' },
    { type: 'internal_server_error' },
  ])('does so on Chat Completions for %j', async (error) => {
    const r = await turn((hit) => [chatHit(hit('a', -5)), [{ error }], [{ choices: [{ delta: { content: 'The blow lands.' }, finish_reason: 'stop' }] }]], 'chat_completions');
    expect(r.res.body).toMatchObject({ stopReason: 'complete', narration: 'The blow lands.' });
    expect([r.hp, r.requests]).toEqual([25, 3]);
  });

  const text = 'The alchemist leans in and explains the first step, slowly and clearly, one careful word at a time.';
  it.each([
    ['response.failed', 'responses', failed('bio_policy')],
    ['an error event', 'responses', { type: 'error', error: { code: 'bio_policy', message: 'internal-detail' } }],
    ['an error event typed as a bad request', 'responses', { type: 'error', error: { code: 'bio_policy', type: 'invalid_request_error', message: 'internal-detail' } }],
    ['a Chat Completions error', 'chat_completions', { error: { code: 'content_filter', message: 'internal-detail' } }],
  ] as const)('withholds a reply stopped for policy reasons by %s, after an action', async (_name, mode, stop) => {
    const responses = mode === 'responses';
    const r = await turn((hit) => [
      responses ? [...live(hit('a', -5), 0), completed([])] : chatHit(hit('a', -5)),
      [responses ? { type: 'response.output_text.delta', delta: text } : { choices: [{ delta: { content: text } }] }, stop],
      answer,
    ], mode);
    expect(r.res.body.stopReason).toBe('content_withheld');
    expect(r.res.body.narration).toBe('');
    expect(r.events.filter((e) => e.type === 'narration.withheld')).toMatchObject([{ reason: 'content_filter' }]);
    expect(r.events.some((e) => e.type === 'narration.delta')).toBe(false);
    expect(JSON.stringify([r.res.body, r.events])).not.toMatch(/alchemist|internal-detail/);
    expect([r.hp, r.requests]).toEqual([25, 2]);
    expect(h.fallbackMock!.received).toHaveLength(0);
  });

  it.each([null, ''])('keeps two parallel calls apart when the item id is %j', async (id) => {
    const shapes = (calls: Item[]) => {
      const [added, done] = [0, 1].map((n) => calls.map((c, i) => live(c, i)[n]));
      const args = calls.map((c, i) => ({ type: 'response.function_call_arguments.done', item_id: id, output_index: i, arguments: c.arguments }));
      const pieces = calls.flatMap((c, i) => {
        const whole = String(c.arguments);
        return [whole.slice(0, 5), whole.slice(5)].map((delta) => ({ type: 'response.function_call_arguments.delta', item_id: id, output_index: i, delta }));
      });
      return [
        [...added, ...args, ...done, completed(calls)],
        [...added, ...pieces, ...done, completed([])],
        [...done, completed([])],
        [completed(calls)],
      ];
    };
    for (const shape of [0, 1, 2, 3]) {
      const r = await turn((hit) => [shapes([{ ...hit('a', -5), id }, { ...hit('b', -3), id }])[shape], answer]);
      expect([shape, r.hp]).toEqual([shape, 22]);
      expect(r.sentBack()).toEqual(['call_a', 'call_b', 'call_a', 'call_b']);
    }
  });

  describe('a model that only thinks', () => {
    const [idle, limit] = [DRIVER_STREAM_IDLE_TIMEOUT_MS, DRIVER_THINKING_LIMIT_MS];
    afterEach(() => {
      setDriverStreamIdleTimeoutMsForTests(idle);
      setDriverThinkingLimitMsForTests(limit);
    });

    /** Thoughts every 20 ms: for ever, or until `thinkMs` has passed and the answer follows. */
    async function think(thinkMs = Infinity) {
      setDriverStreamIdleTimeoutMsForTests(150);
      setDriverThinkingLimitMsForTests(400);
      const campaignId = await h.createCampaign('Only thinking');
      await h.configureSeat(campaignId, { mode: 'driver', approveChanges: false, tokenBudget: 100_000 });
      let requests = 0;
      resolver.resolve = async () => ({
        name: 'thinker',
        providerType: 'openai',
        generate: () => Promise.reject(new Error('the driver streams')),
        async *stream(_req, opts) {
          requests += 1;
          for (const start = Date.now(); Date.now() - start < thinkMs; ) {
            if (opts?.signal?.aborted) throw opts.signal.reason;
            yield { type: 'thinking' };
            await new Promise((r) => setTimeout(r, 20));
          }
          yield { type: 'text', delta: 'Done thinking.' };
        },
      });
      const started = Date.now();
      const res = await h.sendMessage(campaignId, { input: 'What now?' });
      return { res, requests, ms: Date.now() - started };
    }

    it('may outlast the silence limit', async () => {
      const r = await think(300);
      expect(r.res.body).toMatchObject({ stopReason: 'complete', narration: 'Done thinking.' });
      expect(r.requests).toBe(1);
    });

    it('is stopped at the thinking limit like a silent one: tried again, then the backup', async () => {
      h.scriptFallback({ text: 'The backup speaks.' });
      const r = await think();
      expect(r.res.body).toMatchObject({ stopReason: 'complete', narration: 'The backup speaks.' });
      expect(r.requests).toBe(2);
      expect(r.ms).toBeGreaterThan(800);
    });
  });
});
