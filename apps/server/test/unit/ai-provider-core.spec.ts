import { createAiProvider } from '../../src/modules/ai-dm/providers/factory';
import { OpenAiProvider } from '../../src/modules/ai-dm/providers/openai-provider';
import { AnthropicProvider } from '../../src/modules/ai-dm/providers/anthropic-provider';
import { MockAiProvider } from '../../src/modules/ai-dm/providers/mock-provider';
import { AiProviderError, classifyHttpStatus, describeProviderFailure, getHttpStatusText, parseRetryAfterMs } from '../../src/modules/ai-dm/providers/errors';
import { parseSse, backoffDelayMs, DEFAULT_RETRY } from '../../src/modules/ai-dm/providers/http';
import {
  mcpToolsToAiSchemas,
  aiToolCallsToMcpInvocations,
  aiToolCallToMcpInvocation,
} from '../../src/modules/ai-dm/providers/tool-registry';
import { ProviderBackedAiDmProvider } from '../../src/modules/ai-dm/providers/ai-dm-bridge';
import { sseStream } from './ai-provider-fixtures';

/**
 * Cross-cutting provider-layer tests (#309): the config-driven factory, the error taxonomy,
 * backoff/SSE plumbing, MCP tool normalization (one registry → neutral schemas → MCP
 * invocations), and the bridge onto the existing AiDmProvider seam (real usage replaces the
 * old estimate).
 */

describe('createAiProvider — config-driven selection', () => {
  it('builds an OpenAiProvider for providerType openai', () => {
    const p = createAiProvider({ providerType: 'openai', model: 'gpt-4o-mini', apiKey: 'k', baseUrl: 'https://x/v1' });
    expect(p).toBeInstanceOf(OpenAiProvider);
    expect(p.providerType).toBe('openai');
  });

  it('builds an AnthropicProvider for providerType anthropic', () => {
    const p = createAiProvider({ providerType: 'anthropic', model: 'claude-3-5-sonnet', apiKey: 'k' });
    expect(p).toBeInstanceOf(AnthropicProvider);
  });

  it('builds a MockAiProvider for providerType mock (no key needed)', () => {
    const p = createAiProvider({ providerType: 'mock', model: 'm' });
    expect(p).toBeInstanceOf(MockAiProvider);
  });

  it('throws a typed auth error when a real provider has no API key', () => {
    expect(() => createAiProvider({ providerType: 'openai', model: 'm' })).toThrow(AiProviderError);
    try {
      createAiProvider({ providerType: 'anthropic', model: 'm' });
    } catch (e) {
      expect((e as AiProviderError).kind).toBe('auth');
    }
  });

  it('refuses to build noop/custom (they bind via the DI seam)', () => {
    expect(() => createAiProvider({ providerType: 'custom', model: 'm' })).toThrow(/AI_DM_PROVIDER/);
    expect(() => createAiProvider({ providerType: 'noop', model: 'm' })).toThrow(AiProviderError);
  });
});

describe('error taxonomy', () => {
  it('classifies HTTP statuses into kinds', () => {
    expect(classifyHttpStatus(401)).toBe('auth');
    expect(classifyHttpStatus(403)).toBe('auth');
    expect(classifyHttpStatus(429)).toBe('rate_limit');
    expect(classifyHttpStatus(500)).toBe('server');
    expect(classifyHttpStatus(400, 'invalid model')).toBe('invalid_request');
    expect(classifyHttpStatus(400, 'maximum context length exceeded')).toBe('context_length');
    expect(classifyHttpStatus(400, 'prompt is too long')).toBe('context_length');
  });

  it('maps HTTP status codes to standard human-readable descriptions', () => {
    expect(getHttpStatusText(401)).toBe('unauthorized');
    expect(getHttpStatusText(500)).toBe('internal server error');
    expect(getHttpStatusText(403)).toBe('forbidden');
    expect(getHttpStatusText(429)).toBe('too many requests');
    expect(getHttpStatusText(400)).toBe('bad request');
  });

  it('defaults retryable from the kind and supports rawBody', () => {
    const err = new AiProviderError('rate_limit', 'x', { rawBody: 'raw error' });
    expect(err.retryable).toBe(true);
    expect(err.rawBody).toBe('raw error');
    expect(new AiProviderError('server', 'x').retryable).toBe(true);
    expect(new AiProviderError('auth', 'x').retryable).toBe(false);
    expect(new AiProviderError('context_length', 'x').retryable).toBe(false);
  });

  it('parses Retry-After seconds', () => {
    expect(parseRetryAfterMs('2')).toBe(2000);
    expect(parseRetryAfterMs(null)).toBeUndefined();
    expect(parseRetryAfterMs('garbage')).toBeUndefined();
  });
});

/**
 * Issue #2215: the OpenAI account-had-no-credits report read as an ordinary rate limit
 * because every non-2xx body collapsed to one generic sentence. These pin the closed set of
 * reasons `describeProviderFailure` recognizes from each vendor's DOCUMENTED error shape, and
 * that it returns nothing for anything else — including a body that merely LOOKS like a provider
 * error (no vendor code/type) or a custom baseUrl's own JSON, so nothing provider-authored ever
 * reaches the sentence.
 */
describe('describeProviderFailure (#2215)', () => {
  it('recognizes OpenAI out-of-credits (insufficient_quota) and marks it non-retryable', () => {
    const body = JSON.stringify({ error: { message: 'You exceeded your current quota...', type: 'insufficient_quota', code: 'insufficient_quota' } });
    const d = describeProviderFailure(429, body);
    expect(d).toEqual({ reason: 'out_of_credits', retryable: false, sentence: expect.stringContaining('no remaining credits') });
  });

  it('recognizes OpenAI credit_balance_exhausted', () => {
    const body = JSON.stringify({ error: { message: 'prepaid balance depleted', type: 'insufficient_quota', code: 'credit_balance_exhausted' } });
    expect(describeProviderFailure(429, body)).toMatchObject({ reason: 'out_of_credits', retryable: false });
  });

  it.each(['organization_spend_limit_exceeded', 'project_spend_limit_exceeded', 'api_key_spend_limit_exceeded', 'organization_usage_limit_exceeded'])(
    'recognizes OpenAI %s as account_restricted and non-retryable',
    (code) => {
      const body = JSON.stringify({ error: { message: 'limit reached', type: 'rate_limit_error', code } });
      expect(describeProviderFailure(429, body)).toMatchObject({ reason: 'account_restricted', retryable: false });
    },
  );

  it('recognizes OpenAI model_not_found (404) as model_unavailable', () => {
    const body = JSON.stringify({ error: { message: 'The model `gpt-5.6-terra` does not exist', type: 'invalid_request_error', code: 'model_not_found', param: 'model' } });
    expect(describeProviderFailure(404, body)).toMatchObject({ reason: 'model_unavailable', retryable: false });
  });

  it('recognizes ordinary OpenAI rate limiting (rate_limit_exceeded/slow_down) as retryable', () => {
    expect(describeProviderFailure(429, JSON.stringify({ error: { message: 'Rate limit reached', type: 'requests', code: 'rate_limit_exceeded' } }))).toMatchObject({
      reason: 'rate_limited',
      retryable: true,
    });
    expect(describeProviderFailure(429, JSON.stringify({ error: { message: 'slow down', code: 'slow_down' } }))).toMatchObject({
      reason: 'rate_limited',
      retryable: true,
    });
  });

  it('recognizes Anthropic rate_limit_error, and its spend-cap error_code as account_restricted', () => {
    const plain = JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'Your account has hit a rate limit.' } });
    expect(describeProviderFailure(429, plain)).toMatchObject({ reason: 'rate_limited', retryable: true });

    const spendCap = JSON.stringify({
      type: 'error',
      error: { type: 'rate_limit_error', message: 'You have reached your API usage limits', details: { error_code: 'enforced_spend_limit_reached' } },
    });
    expect(describeProviderFailure(429, spendCap)).toMatchObject({ reason: 'account_restricted', retryable: false });
  });

  it('recognizes Anthropic low credit balance (400 invalid_request_error)', () => {
    const body = JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } });
    expect(describeProviderFailure(400, body)).toMatchObject({ reason: 'out_of_credits', retryable: false });
  });

  it('recognizes Gemini RESOURCE_EXHAUSTED, splitting billing wording from plain quota/rate exhaustion', () => {
    const billing = JSON.stringify({ error: { code: 429, message: 'You exceeded your current quota, please check your plan and billing details.', status: 'RESOURCE_EXHAUSTED' } });
    expect(describeProviderFailure(429, billing)).toMatchObject({ reason: 'out_of_credits', retryable: false });

    const bare = JSON.stringify({ error: { code: 429, message: 'Resource has been exhausted (e.g. check quota).', status: 'RESOURCE_EXHAUSTED' } });
    expect(describeProviderFailure(429, bare)).toMatchObject({ reason: 'rate_limited', retryable: true });
  });

  it('returns undefined for an unrecognized body, a non-JSON body, or a custom baseUrl echoing unrelated JSON', () => {
    expect(describeProviderFailure(429, 'too many requests')).toBeUndefined();
    expect(describeProviderFailure(429, '')).toBeUndefined();
    expect(describeProviderFailure(401, JSON.stringify({ error: 'unauthorized', rawToken: 'sk-leak-9988' }))).toBeUndefined();
    expect(describeProviderFailure(429, JSON.stringify({ status: 'rejected', reason: 'custom proxy says no' }))).toBeUndefined();
  });

  it('never returns provider-supplied text — only the fixed, closed-set sentence', () => {
    const secret = 'sk-should-never-appear-in-the-sentence-1234';
    const d = describeProviderFailure(429, JSON.stringify({ error: { message: `leaked ${secret}`, type: 'insufficient_quota', code: 'insufficient_quota' } }));
    expect(d?.sentence).not.toContain(secret);
  });
});

describe('backoff', () => {
  it('grows exponentially and respects the retry-after hint / max ceiling', () => {
    const cfg = { maxRetries: 3, baseDelayMs: 100, maxDelayMs: 1000 };
    const noJitter = () => 1; // pin jitter to the top of the range
    expect(backoffDelayMs(0, cfg, undefined, noJitter)).toBe(100);
    expect(backoffDelayMs(1, cfg, undefined, noJitter)).toBe(200);
    expect(backoffDelayMs(4, cfg, undefined, noJitter)).toBe(1000); // capped
    expect(backoffDelayMs(0, cfg, 250)).toBe(250); // retry-after wins
    expect(backoffDelayMs(0, cfg, 5000)).toBe(1000); // retry-after still capped
  });
});

describe('parseSse', () => {
  it('parses multi-line data and event fields across split byte chunks', async () => {
    const frames = ['event: a\ndata: {"x":1}\n\n', 'data: line1\nda', 'ta: line2\n\n', ': heartbeat\n\ndata: [DONE]\n\n'];
    const out: { event: string | null; data: string }[] = [];
    for await (const rec of parseSse(sseStream(frames))) out.push(rec);
    expect(out[0]).toEqual({ event: 'a', data: '{"x":1}' });
    expect(out[1]).toEqual({ event: null, data: 'line1\nline2' });
    expect(out[2]).toEqual({ event: null, data: '[DONE]' });
  });
});

/**
 * #1052 review — A BODY THAT DIES IS A TRANSPORT FAULT, NOT AN UNKNOWN ONE.
 *
 * This is the failure step-level retry exists for: the POST returned, headers arrived, and the
 * connection then reset before the first SSE frame. `reader.read()` rejects with a NATIVE error
 * there, and forwarding it unchanged made it unclassifiable — `unknown` is `give_up`, so the
 * canonical case got neither the primary retry nor the configured fallback.
 *
 * These tests pin the CLASSIFICATION. That the classification then retries and fails over is
 * pinned end-to-end in `ai-dm-driver-provider-retry.e2e-spec.ts`, which drives a `transport`
 * error through the driver's attempt loop onto the fallback provider — so the two together
 * cover "body errors before the first frame → retried → failed over" without this spec having
 * to stand up an HTTP server.
 */
describe('parseSse — a dead connection classifies as retryable transport (#1052 review)', () => {
  /** A body that accepts the read, then errors the stream — the post-headers, pre-frame case. */
  function bodyThatErrors(cause: unknown, framesFirst: string[] = []): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    const queue = framesFirst.map((c) => encoder.encode(c));
    let i = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (i < queue.length) controller.enqueue(queue[i++]);
        else controller.error(cause);
      },
    });
  }

  async function drain(stream: ReadableStream<Uint8Array>, opts = {}): Promise<unknown> {
    try {
      for await (const _rec of parseSse(stream, { provider: 'testprov', ...opts })) void _rec;
      return undefined;
    } catch (err) {
      return err;
    }
  }

  it('classifies a native read rejection before the first frame as retryable transport', async () => {
    const err = await drain(bodyThatErrors(new TypeError('terminated')));
    expect(err).toBeInstanceOf(AiProviderError);
    const provErr = err as AiProviderError;
    expect(provErr.kind).toBe('transport');
    // The retry policy reads this flag as a narrowing veto — false here would refuse the retry.
    expect(provErr.retryable).toBe(true);
    expect(provErr.provider).toBe('testprov');
    // The native error is preserved for logs rather than flattened away.
    expect((provErr.cause as Error).message).toBe('terminated');
  });

  it('classifies the same way when frames arrived first, since narration gating is not its job', async () => {
    const err = (await drain(bodyThatErrors(new TypeError('terminated'), ['data: {"x":1}\n\n']))) as AiProviderError;
    expect(err.kind).toBe('transport');
    // Whether a retry is SAFE after prose reached the table is `decideStepRetry`'s
    // `already_broadcast` guard, not a matter of how the fault is classified. Conflating the
    // two here would silently make the broadcast guard unreachable.
    expect(err.retryable).toBe(true);
  });

  it('classifies on the no-deadline shortcut too, which used to hand back the raw promise', async () => {
    // `raceRead` returns `read` unchanged when there is no idle deadline and no signal. That
    // path skipped the race entirely, so a reset socket escaped unclassified through it.
    const err = await drain(bodyThatErrors(new TypeError('terminated')), { idleTimeoutMs: 0 });
    expect(err).toBeInstanceOf(AiProviderError);
    expect((err as AiProviderError).kind).toBe('transport');
  });

  it('does NOT reclassify an AiProviderError the caller already classified', async () => {
    // A stop control or the idle watchdog aborts with its own typed, deliberately
    // NON-retryable error. Overwriting that with a retryable `transport` would re-issue a step
    // a human just stopped.
    const stop = new AiProviderError('timeout', 'stopped by a human', { provider: 'testprov', retryable: false });
    const err = (await drain(bodyThatErrors(stop))) as AiProviderError;
    expect(err).toBe(stop);
    expect(err.retryable).toBe(false);
  });

  it('leaves a PARSER-side failure unclassified, so our own bugs are never retried', async () => {
    // The boundary that makes this fix safe: only the awaited `reader.read()` is classified.
    // Decoding and frame parsing happen after that await, so a fault there still escapes as a
    // native error and still reaches `give_up`. Re-issuing a prompt on the table's budget to
    // obtain the identical bytes and the identical crash is not resilience.
    const encoder = new TextEncoder();
    const boom = new RangeError('parser exploded');
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(encoder.encode('data: {"x":1}\n\n'));
        controller.close();
      },
    });
    let caught: unknown;
    try {
      for await (const _rec of parseSse(stream, { provider: 'testprov' })) {
        void _rec;
        throw boom; // stands in for a fault in the consuming/parsing half
      }
    } catch (err) {
      caught = err;
    }
    expect(caught).toBe(boom);
    expect(caught).not.toBeInstanceOf(AiProviderError);
  });
});

describe('MCP tool normalization', () => {
  const tools = [
    { name: 'roll_dice', description: 'Roll dice', inputSchema: { type: 'object', properties: { sides: { type: 'number' } } } },
    { name: 'set_scene', description: 'Set the scene', inputSchema: { properties: { text: { type: 'string' } } } },
  ];

  it('maps MCP tools to neutral AiToolSchema and guarantees a type:object root', () => {
    const schemas = mcpToolsToAiSchemas(tools);
    expect(schemas[0]).toEqual({ name: 'roll_dice', description: 'Roll dice', parameters: { type: 'object', properties: { sides: { type: 'number' } } } });
    // set_scene's schema lacked a root `type` — normalized in.
    expect(schemas[1].parameters).toEqual({ type: 'object', properties: { text: { type: 'string' } } });
  });

  it('maps tool calls back to MCP invocations, dropping calls outside the registry', () => {
    const calls = [
      { id: 'c1', name: 'roll_dice', arguments: { sides: 20 } },
      { id: 'c2', name: 'hallucinated_tool', arguments: {} },
    ];
    const invocations = aiToolCallsToMcpInvocations(calls, tools);
    expect(invocations).toEqual([{ callId: 'c1', name: 'roll_dice', arguments: { sides: 20 } }]);
  });

  it('single-call mapping validates against an allow-set', () => {
    expect(aiToolCallToMcpInvocation({ id: 'c', name: 'x', arguments: {} }, new Set(['x']))).toEqual({ callId: 'c', name: 'x', arguments: {} });
    expect(aiToolCallToMcpInvocation({ id: 'c', name: 'y', arguments: {} }, new Set(['x']))).toBeUndefined();
  });
});

describe('ProviderBackedAiDmProvider — bridge onto the existing seam', () => {
  it('forwards instructions as system + prompt as a user message and reports REAL total usage', async () => {
    const mock = new MockAiProvider({ responses: [{ text: 'Narration.', usage: { promptTokens: 30, completionTokens: 20, totalTokens: 50 } }] });
    const bridge = new ProviderBackedAiDmProvider(mock);
    const result = await bridge.generate({ campaignId: 1, kind: 'narrate', prompt: 'players act', instructions: 'be terse', model: 'm', maxTokens: 100 });

    expect(result.narration).toBe('Narration.');
    expect(result.tokensUsed).toBe(50); // real usage, not an estimate
    expect(bridge.name).toBe('mock');
    expect(mock.received[0].system).toBe('be terse');
    expect(mock.received[0].messages).toEqual([{ role: 'user', content: 'players act' }]);
    expect(mock.received[0].maxTokens).toBe(100);
  });

  it('appends a readable note when the model issues tool calls', async () => {
    const mock = new MockAiProvider({ responses: [{ text: 'Rolling.', toolCalls: [{ id: 'c1', name: 'roll_dice', arguments: { sides: 20 } }] }] });
    const bridge = new ProviderBackedAiDmProvider(mock);
    const result = await bridge.generate({ campaignId: 1, kind: 'combat', prompt: 'attack', instructions: '', model: 'm', maxTokens: 50 });
    expect(result.narration).toContain('Rolling.');
    expect(result.narration).toContain('[tool calls: roll_dice({"sides":20})]');
  });
});

describe('DEFAULT_RETRY sanity', () => {
  it('exposes a bounded default retry policy', () => {
    expect(DEFAULT_RETRY.maxRetries).toBeGreaterThanOrEqual(1);
    expect(DEFAULT_RETRY.maxDelayMs).toBeGreaterThan(DEFAULT_RETRY.baseDelayMs);
  });
});
