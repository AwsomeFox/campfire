import { checkProviderActions } from '../../src/modules/ai-provider-config/provider-action-check';
import { AiProviderError, type AiGenerateOptions, type AiGenerateRequest, type AiProvider, type AiStreamEvent } from '../../src/modules/ai-dm/providers';
import { OpenAiProvider } from '../../src/modules/ai-dm/providers/openai-provider';

/** #2231 — the outcomes that need control over timing or the finish reason. The rest is covered over HTTP. */

const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };

function provider(step: (req: AiGenerateRequest, n: number, opts?: AiGenerateOptions) => AsyncIterable<AiStreamEvent>): AiProvider {
  let n = 0;
  return {
    name: 'fake',
    providerType: 'openai',
    generate: () => Promise.reject(new Error('the check must stream, as the AI DM does')),
    stream: (req, opts) => step(req, n++, opts),
  };
}

/** Never finishes; ends only when the check gives up. */
async function* stall(signal: AbortSignal | undefined, first?: AiStreamEvent): AsyncIterable<AiStreamEvent> {
  if (first) yield first;
  await new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new AiProviderError('timeout', 'fake: stream aborted'))));
}

describe('checkProviderActions (#2231)', () => {
  it('reports a timeout when nothing ever answers', async () => {
    const p = provider((_req, _n, opts) => stall(opts?.signal));
    await expect(checkProviderActions(p, 'm', 20)).rejects.toMatchObject({ kind: 'timeout', message: expect.stringContaining('longer than') });
  });

  it('does not call a slow provider broken: it answered, but the test could not finish', async () => {
    const p = provider((_req, _n, opts) => stall(opts?.signal, { type: 'text', delta: 'Hmm' }));
    await expect(checkProviderActions(p, 'm', 20)).resolves.toEqual({ actions: 'not_tested', error: null });
  });

  it('counts a model that is still thinking as answering', async () => {
    const p = provider((_req, _n, opts) => stall(opts?.signal, { type: 'thinking' }));
    await expect(checkProviderActions(p, 'm', 20)).resolves.toEqual({ actions: 'not_tested', error: null });
  });

  it('does so over the real adapter, for a server that only streams thoughts', async () => {
    const thought = new TextEncoder().encode('data: {"type":"response.reasoning_text.delta","delta":"Hmm"}\n\n');
    const body = new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(thought) });
    const fetchImpl = async () => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => '', body });
    const p = new OpenAiProvider({ apiKey: 'k', model: 'm', fetchImpl });
    await expect(checkProviderActions(p, 'm', 50)).resolves.toEqual({ actions: 'not_tested', error: null });
  });

  it('draws no conclusion when the action was cut off before its details were complete', async () => {
    const p = provider(async function* () {
      const toolCalls = [{ id: 'c', name: 'connection_check', arguments: {} }];
      yield { type: 'done', result: { text: '', toolCalls, usage, finishReason: 'length', model: 'm' } };
    });
    await expect(checkProviderActions(p, 'm')).resolves.toEqual({ actions: 'not_tested', error: null });
  });

  it('draws no conclusion when the model ran out of room before acting', async () => {
    const p = provider(async function* () {
      yield { type: 'done', result: { text: '', toolCalls: [], usage, finishReason: 'length', model: 'm' } };
    });
    await expect(checkProviderActions(p, 'm')).resolves.toEqual({ actions: 'not_tested', error: null });
  });

  it('keeps an account problem on the follow-up an ordinary failure with its reason', async () => {
    const out = new AiProviderError('rate_limit', 'no credits', { reason: 'out_of_credits' });
    const p = provider(async function* (_req, n) {
      if (n === 1) throw out;
      const toolCalls = [{ id: 'c', name: 'connection_check', arguments: { code: 'campfire-7' } }];
      yield { type: 'done', result: { text: '', toolCalls, usage, finishReason: 'tool_calls', model: 'm' } };
    });
    await expect(checkProviderActions(p, 'm')).rejects.toBe(out);
  });

  it('never forces the action, which the newest Claude models refuse, and keeps the request small', async () => {
    const seen: AiGenerateRequest[] = [];
    const p = provider(async function* (req) {
      seen.push(req);
      yield { type: 'done', result: { text: 'hi', toolCalls: [], usage, finishReason: 'stop', model: 'm' } };
    });
    await expect(checkProviderActions(p, 'm')).resolves.toEqual({ actions: 'failed', error: null });
    expect(seen).toHaveLength(1);
    expect(seen[0].toolChoice).toBe('auto');
    expect(seen[0].maxTokens).toBeLessThanOrEqual(1024);
  });
});
