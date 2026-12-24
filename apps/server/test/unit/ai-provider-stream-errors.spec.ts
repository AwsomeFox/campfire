import { AnthropicProvider } from '../../src/modules/ai-dm/providers/anthropic-provider';
import { GeminiProvider } from '../../src/modules/ai-dm/providers/gemini-provider';
import { OpenAiProvider } from '../../src/modules/ai-dm/providers/openai-provider';
import { collect, fakeFetch, streamResponse } from './ai-provider-fixtures';

/** Failures and empty answers that arrive after the server already said 200 (#2231). */

const SECRET = 'internal-detail sk-live-123';
const data = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
const make = {
  responses: (chunks: string[]) => new OpenAiProvider({ apiKey: 'k', model: 'm', fetchImpl: fakeFetch(streamResponse(chunks)).fetchImpl }),
  chat: (chunks: string[]) =>
    new OpenAiProvider({ apiKey: 'k', model: 'm', endpointMode: 'chat_completions', fetchImpl: fakeFetch(streamResponse(chunks)).fetchImpl }),
  claude: (chunks: string[]) => new AnthropicProvider({ apiKey: 'k', model: 'm', fetchImpl: fakeFetch(streamResponse(chunks)).fetchImpl }),
  gemini: (chunks: string[]) => new GeminiProvider({ apiKey: 'k', model: 'm', fetchImpl: fakeFetch(streamResponse(chunks)).fetchImpl }),
};
type Kind = keyof typeof make;
const run = (kind: Kind, chunks: string[]) => collect(make[kind](chunks).stream({ model: '', messages: [{ role: 'user', content: 'hi' }] }));
const failure = async (kind: Kind, chunks: string[]) =>
  run(kind, chunks).then(
    () => { throw new Error('the stream did not fail'); },
    (err: unknown) => err as Record<string, unknown> & { message: string },
  );

const responsesFailed = (code: string) =>
  data({ type: 'response.failed', response: { status: 'failed', error: { code, message: SECRET } } });
const claudeError = (type: string, message = SECRET) => `event: error\n${data({ type: 'error', error: { type, message } })}`;

describe('a failure reported inside the stream', () => {
  it.each<[Kind, string, Record<string, unknown>]>([
    ['responses', responsesFailed('insufficient_quota'), { kind: 'rate_limit', reason: 'out_of_credits', retryable: false }],
    ['responses', responsesFailed('organization_spend_limit_exceeded'), { kind: 'rate_limit', reason: 'account_restricted', retryable: false }],
    ['responses', responsesFailed('rate_limit_exceeded'), { kind: 'rate_limit', reason: 'rate_limited', retryable: true }],
    ['responses', responsesFailed('server_error'), { kind: 'server', retryable: true }],
    ['responses', responsesFailed('server_is_overloaded'), { kind: 'server', status: 503, retryable: true }],
    ['responses', responsesFailed('slow_down'), { kind: 'rate_limit', reason: 'rate_limited', retryable: true }],
    ['responses', data({ type: 'error', error: { code: 'server_is_overloaded', message: SECRET } }), { kind: 'server', status: 503 }],
    ['responses', data({ type: 'error', code: 'slow_down', message: SECRET }), { kind: 'rate_limit', reason: 'rate_limited' }],
    ['chat', data({ error: { code: 'server_is_overloaded', type: 'service_unavailable_error', message: SECRET } }), { kind: 'server', status: 503 }],
    ['chat', data({ error: { code: 'slow_down', message: SECRET } }), { kind: 'rate_limit', reason: 'rate_limited' }],
    ['chat', data({ error: { type: 'internal_server_error', message: SECRET } }), { kind: 'server', status: 500 }],
    ['chat', data({ error: { type: 'service_unavailable_error', message: SECRET } }), { kind: 'server', status: 503 }],
    ['chat', data({ error: { code: '503', message: SECRET } }), { kind: 'server', status: 503, retryable: true }],
    ['chat', data({ error: { code: '429', type: 'throttling_error', message: SECRET } }), { kind: 'rate_limit', retryable: true }],
    ['chat', data({ error: { code: '500', message: SECRET } }), { kind: 'server', status: 500 }],
    ['chat', data({ error: { code: '200', message: SECRET } }), { kind: 'unknown', retryable: false }],
    ['chat', data({ error: { code: '600', message: SECRET } }), { kind: 'unknown', retryable: false }],
    ['responses', responsesFailed('something_new'), { kind: 'unknown', retryable: false }],
    ['responses', data({ type: 'error', code: 'model_not_found', message: SECRET }), { reason: 'model_unavailable', retryable: false }],
    ['responses', data({ type: 'error', error: { type: 'insufficient_quota', message: SECRET } }), { reason: 'out_of_credits' }],
    ['chat', data({ error: { code: 'insufficient_quota', message: SECRET } }), { reason: 'out_of_credits' }],
    ['chat', data({ error: { code: 502, message: SECRET }, choices: [{ delta: { content: '' }, finish_reason: 'error' }] }), { kind: 'server', retryable: true }],
    ['chat', data({ error: SECRET }), { kind: 'unknown', retryable: false }],
    ['claude', claudeError('overloaded_error'), { kind: 'server', retryable: true }],
    ['claude', claudeError('rate_limit_error'), { kind: 'rate_limit', reason: 'rate_limited' }],
    ['claude', claudeError('invalid_request_error', 'Your credit balance is too low'), { reason: 'out_of_credits', retryable: false }],
    ['claude', claudeError('authentication_error'), { kind: 'auth', retryable: false }],
    ['gemini', data({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: `${SECRET} exceeded your current quota` } }), { kind: 'rate_limit', reason: 'out_of_credits' }],
    ['gemini', data({ error: { code: 503, status: 'UNAVAILABLE', message: SECRET } }), { kind: 'server', retryable: true }],
  ])('%s: %s', async (kind, frame, expected) => {
    const err = await failure(kind, [frame]);
    expect(err).toMatchObject({ name: 'AiProviderError', ...expected });
    expect(err.message).toMatch(/^AI provider reported an error in its reply/);
    expect(err.message).not.toContain('internal-detail');
    expect(err.message).not.toContain('credit balance');
  });

  const mix = { responses: data({ type: 'response.output_text.delta', delta: 'Mix ' }), chat: data({ choices: [{ delta: { content: 'Mix ' } }] }) };
  const claudeMix = `event: content_block_delta\n${data({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Mix ' } })}`;
  it.each<[Kind, string, string]>([
    ['responses', mix.responses, responsesFailed('bio_policy')],
    ['responses', mix.responses, data({ type: 'error', error: { code: 'bio_policy', message: SECRET } })],
    ['responses', mix.responses, data({ type: 'error', error: { code: 'cyber_policy', type: 'invalid_request_error', message: SECRET } })],
    ['responses', mix.responses, data({ type: 'error', code: 'content_filter', message: SECRET })],
    ['chat', mix.chat, data({ error: { code: 'content_filter', message: SECRET } })],
    ['chat', mix.chat, data({ error: { code: 'content_filter', type: 'invalid_request_error' }, choices: [{ delta: { content: 'more' }, finish_reason: 'error' }] })],
    ['claude', claudeMix, claudeError('invalid_request_error', 'Output blocked by content filtering policy')],
  ])('%s: withholds the reply when the provider stopped it for safety: %s%s', async (kind, text, stop) => {
    // Whatever follows the stop is not read: the reply is over.
    const events = await run(kind, [text, stop, text]);
    expect(events.filter((e) => e.type === 'text')).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: 'done', result: { finishReason: 'content_filter' } });
  });

  it('is a refusal, not a fault, once the model has declined', async () => {
    const chat = await run('chat', [data({ choices: [{ delta: { refusal: 'No.' } }] }), data({ error: { code: 500 } })]);
    expect(chat.at(-1)).toMatchObject({ type: 'done', result: { finishReason: 'refusal' } });
    const responses = await run('responses', [data({ type: 'response.refusal.delta', delta: 'No.' }), responsesFailed('server_error')]);
    expect(responses.at(-1)).toMatchObject({ type: 'done', result: { finishReason: 'refusal' } });
  });
});

describe('a 200 that is not a reply', () => {
  const kinds: Kind[] = ['responses', 'chat', 'claude', 'gemini'];
  it.each(kinds.flatMap((k) => [
    [k, 'a web page', ['<!doctype html>\n<html><body>internal-detail</body></html>\n']],
    [k, 'an empty body', []],
    [k, 'only keep-alives', [': ping\n\n', 'event: ping\ndata: {"type":"ping"}\n\n']],
    [k, 'JSON for something else', [data({ hello: 'world' })]],
  ] as [Kind, string, string[]][]))('%s: %s is a failure', async (kind, _name, chunks) => {
    const err = await failure(kind, chunks);
    expect(err).toMatchObject({ kind: 'invalid_response', retryable: false });
    expect(err.message).not.toContain('internal-detail');
  });
});

describe('a model that thinks first', () => {
  it.each<[Kind, string]>([
    ['responses', data({ type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_1' } })],
    ['responses', data({ type: 'response.reasoning_summary_text.delta', delta: SECRET })],
    ['responses', data({ type: 'response.reasoning_text.delta', delta: SECRET })],
    ['chat', data({ choices: [{ delta: { reasoning_content: SECRET } }] })],
    ['chat', data({ choices: [{ delta: { reasoning: SECRET } }] })],
    ['claude', `event: content_block_start\n${data({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } })}`],
    ['claude', `event: content_block_delta\n${data({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: SECRET } })}`],
  ])('%s shows that it is working, without the thoughts: %s', async (kind, frame) => {
    const events = await run(kind, [frame]);
    expect(events[0]).toEqual({ type: 'thinking' });
    expect(JSON.stringify(events)).not.toContain('internal-detail');
  });
});
