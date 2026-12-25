import { GeminiProvider } from '../../src/modules/ai-dm/providers/gemini-provider';
import type { AiGenerateRequest, AiStreamEvent } from '../../src/modules/ai-dm/providers/ai-provider';
import { jsonResponse, streamResponse, fakeFetch, collect, sentBody } from './ai-provider-fixtures';

/**
 * Gemini adapter (#987) tool-call support (#1062). Offline fixtures via injected fake
 * fetch. Covers the tool loop the adapter previously dropped: assistant `functionCall`
 * parts and `functionResponse` results on the way out, and `functionCall` extraction
 * (single-shot + streaming) on the way back — plus the STOP→tool_calls finish-reason
 * normalization that keeps a bare tool-call turn from looking like empty narration.
 */

const req: AiGenerateRequest = {
  system: 'You are the DM.',
  messages: [{ role: 'user', content: 'The party opens the door.' }],
  model: 'gemini-1.5-pro',
  maxTokens: 300,
};

/** Google's documented stand-in on a call this model did not make itself (#2231). */
const thoughtSignature = 'skip_thought_signature_validator';

/** A minimal non-streaming Gemini response with the given parts. */
function response(parts: unknown[], finishReason = 'STOP') {
  return {
    candidates: [{ content: { role: 'model', parts }, finishReason }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, totalTokenCount: 14 },
  };
}

/** Wrap a Gemini JSON chunk as one SSE frame (the adapter requests `?alt=sse`). */
function frame(obj: unknown): string {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

describe('GeminiProvider — request mapping (#1062)', () => {
  it('sends x-goog-api-key, system instruction, and a user text content', async () => {
    const { fetchImpl, calls } = fakeFetch(jsonResponse(response([{ text: 'Hi.' }])));
    const p = new GeminiProvider({ apiKey: 'gk-test', model: 'default', fetchImpl });
    await p.generate(req);

    expect(calls[0].url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-pro:generateContent');
    expect(calls[0].init.headers['x-goog-api-key']).toBe('gk-test');
    const body = sentBody(calls[0].init);
    expect(body.systemInstruction).toEqual({ parts: [{ text: 'You are the DM.' }] });
    expect(body.contents).toEqual([{ role: 'user', parts: [{ text: 'The party opens the door.' }] }]);
  });

  it.each(['../../../other/gw/models/x', '..\\..\\other', 'a/../../b', './x', '..'])('refuses the model name "%s" and sends nothing', async (model) => {
    const { fetchImpl, calls } = fakeFetch(jsonResponse(response([{ text: 'Hi.' }])));
    const p = new GeminiProvider({ apiKey: 'k', model: 'm', baseUrl: 'https://gw.test/v1/mine', fetchImpl });
    await expect(p.generate({ ...req, model })).rejects.toMatchObject({ kind: 'invalid_request' });
    await expect(collect(p.stream({ ...req, model }))).rejects.toMatchObject({ kind: 'invalid_request' });
    expect(calls).toEqual([]);
  });

  it.each([
    ['google/gemini-2.5-pro', '/v1/mine/models/google/gemini-2.5-pro:generateContent'],
    ['x?key=1#y', '/v1/mine/models/x%3Fkey%3D1%23y:generateContent'],
    ['%2e%2e/%2e%2e/x', '/v1/mine/models/%252e%252e/%252e%252e/x:generateContent'],
    ['..\t/..\n/x', '/v1/mine/models/..%09/..%0A/x:generateContent'],
  ])('keeps the model name "%s" below the saved address', async (model, path) => {
    const { fetchImpl, calls } = fakeFetch(jsonResponse(response([{ text: 'Hi.' }])));
    const p = new GeminiProvider({ apiKey: 'k', model: 'm', baseUrl: 'https://gw.test/v1/mine', fetchImpl });
    await p.generate({ ...req, model });
    const url = new URL(calls[0].url);
    expect([url.host, url.pathname, url.search, url.hash]).toEqual(['gw.test', path, '', '']);
  });

  it('advertises tools as functionDeclarations', async () => {
    const { fetchImpl, calls } = fakeFetch(jsonResponse(response([{ text: 'ok' }])));
    const p = new GeminiProvider({ apiKey: 'k', model: 'm', fetchImpl });
    await p.generate({
      ...req,
      tools: [{ name: 'roll_dice', description: 'Roll dice', parameters: { type: 'object', properties: { sides: { type: 'number' } } } }],
    });
    const body = sentBody(calls[0].init) as { tools: unknown[] };
    expect(body.tools).toEqual([
      { functionDeclarations: [{ name: 'roll_dice', description: 'Roll dice', parametersJsonSchema: { type: 'object', properties: { sides: { type: 'number' } } } }] },
    ]);
  });

  it('maps an assistant tool call to a functionCall part and a tool result to a functionResponse part', async () => {
    const { fetchImpl, calls } = fakeFetch(jsonResponse(response([{ text: 'done' }])));
    const p = new GeminiProvider({ apiKey: 'k', model: 'm', fetchImpl });
    await p.generate({
      model: 'm',
      messages: [
        { role: 'user', content: 'roll' },
        { role: 'assistant', content: 'rolling', toolCalls: [{ id: 'call_0', name: 'roll_dice', arguments: { sides: 20 } }] },
        { role: 'tool', toolCallId: 'call_0', toolName: 'roll_dice', content: '{"total":17}' },
      ],
    });
    const body = sentBody(calls[0].init) as { contents: unknown[] };
    expect(body.contents).toEqual([
      { role: 'user', parts: [{ text: 'roll' }] },
      { role: 'model', parts: [{ text: 'rolling' }, { functionCall: { name: 'roll_dice', args: { sides: 20 } }, thoughtSignature }] },
      { role: 'user', parts: [{ functionResponse: { name: 'roll_dice', response: { total: 17 } } }] },
    ]);
  });

  it('emits only a functionCall part for a text-less tool-call turn and wraps a non-object tool result under `result`', async () => {
    const { fetchImpl, calls } = fakeFetch(jsonResponse(response([{ text: 'k' }])));
    const p = new GeminiProvider({ apiKey: 'k', model: 'm', fetchImpl });
    await p.generate({
      model: 'm',
      messages: [
        { role: 'assistant', toolCalls: [{ id: 'call_0', name: 'roll_dice', arguments: {} }] },
        { role: 'tool', toolCallId: 'call_0', toolName: 'roll_dice', content: '17' },
      ],
    });
    const body = sentBody(calls[0].init) as { contents: Array<{ role: string; parts: unknown[] }> };
    expect(body.contents[0]).toEqual({ role: 'model', parts: [{ functionCall: { name: 'roll_dice', args: {} }, thoughtSignature }] });
    expect(body.contents[1]).toEqual({ role: 'user', parts: [{ functionResponse: { name: 'roll_dice', response: { result: 17 } } }] });
  });

  it('gives an empty-content, no-tool-call assistant turn a single empty text part (model turns need a part)', async () => {
    const { fetchImpl, calls } = fakeFetch(jsonResponse(response([{ text: 'k' }])));
    const p = new GeminiProvider({ apiKey: 'k', model: 'm', fetchImpl });
    await p.generate({ model: 'm', messages: [{ role: 'assistant' }] });
    const body = sentBody(calls[0].init) as { contents: unknown[] };
    expect(body.contents).toEqual([{ role: 'model', parts: [{ text: '' }] }]);
  });

  it('honors toolChoice: omits tools for "none" and sets functionCallingConfig mode for auto/required', async () => {
    const tools = [{ name: 'roll_dice', description: 'Roll dice', parameters: { type: 'object', properties: {} } }];
    const mk = () => fakeFetch(jsonResponse(response([{ text: 'ok' }])));

    const none = mk();
    await new GeminiProvider({ apiKey: 'k', model: 'm', fetchImpl: none.fetchImpl }).generate({ ...req, tools, toolChoice: 'none' });
    const noneBody = sentBody(none.calls[0].init);
    expect(noneBody.tools).toBeUndefined();
    expect(noneBody.toolConfig).toBeUndefined();

    const required = mk();
    await new GeminiProvider({ apiKey: 'k', model: 'm', fetchImpl: required.fetchImpl }).generate({ ...req, tools, toolChoice: 'required' });
    expect(sentBody(required.calls[0].init).toolConfig).toEqual({ functionCallingConfig: { mode: 'ANY' } });

    const auto = mk();
    await new GeminiProvider({ apiKey: 'k', model: 'm', fetchImpl: auto.fetchImpl }).generate({ ...req, tools, toolChoice: 'auto' });
    expect(sentBody(auto.calls[0].init).toolConfig).toEqual({ functionCallingConfig: { mode: 'AUTO' } });
  });
});

describe('GeminiProvider — non-streaming parse (#1062)', () => {
  it('parses text-only with no tool calls', async () => {
    const { fetchImpl } = fakeFetch(jsonResponse(response([{ text: 'A door creaks.' }])));
    const p = new GeminiProvider({ apiKey: 'k', model: 'm', fetchImpl });
    const r = await p.generate(req);
    expect(r.text).toBe('A door creaks.');
    expect(r.toolCalls).toEqual([]);
    expect(r.finishReason).toBe('stop');
    expect(r.usage).toEqual({ promptTokens: 10, completionTokens: 4, totalTokens: 14 });
  });

  it('extracts functionCall parts and normalizes STOP → tool_calls', async () => {
    const { fetchImpl } = fakeFetch(
      jsonResponse(response([{ functionCall: { name: 'roll_dice', args: { sides: 20 } } }, { functionCall: { name: 'update_character_hp', args: { characterId: 3, delta: -5 } } }])),
    );
    const p = new GeminiProvider({ apiKey: 'k', model: 'm', fetchImpl });
    const r = await p.generate(req);
    expect(r.finishReason).toBe('tool_calls');
    expect(r.toolCalls).toEqual([
      { id: 'call_0', name: 'roll_dice', arguments: { sides: 20 } },
      { id: 'call_1', name: 'update_character_hp', arguments: { characterId: 3, delta: -5 } },
    ]);
  });

  it('handles a mixed text + functionCall response', async () => {
    const { fetchImpl } = fakeFetch(jsonResponse(response([{ text: 'You swing. ' }, { functionCall: { name: 'roll_dice', args: {} } }])));
    const p = new GeminiProvider({ apiKey: 'k', model: 'm', fetchImpl });
    const r = await p.generate(req);
    expect(r.text).toBe('You swing. ');
    expect(r.toolCalls).toEqual([{ id: 'call_0', name: 'roll_dice', arguments: {} }]);
    expect(r.finishReason).toBe('tool_calls');
  });
});

describe('GeminiProvider — streaming (#1062)', () => {
  it('streams text deltas and finishes with no tool calls', async () => {
    const { fetchImpl } = fakeFetch(
      streamResponse([
        frame({ candidates: [{ content: { parts: [{ text: 'Hel' }] } }] }),
        frame({ candidates: [{ content: { parts: [{ text: 'lo' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, totalTokenCount: 4 } }),
      ]),
    );
    const p = new GeminiProvider({ apiKey: 'k', model: 'm', fetchImpl });
    const events = await collect<AiStreamEvent>(p.stream(req));
    const texts = events.filter((e) => e.type === 'text').map((e) => (e as { delta: string }).delta);
    expect(texts).toEqual(['Hel', 'lo']);
    const done = events.find((e) => e.type === 'done') as { type: 'done'; result: { text: string; toolCalls: unknown[]; finishReason: string } };
    expect(done.result.text).toBe('Hello');
    expect(done.result.toolCalls).toEqual([]);
    expect(done.result.finishReason).toBe('stop');
  });

  it('emits a tool_call event and aggregates the call into the done result', async () => {
    const { fetchImpl } = fakeFetch(
      streamResponse([
        frame({ candidates: [{ content: { parts: [{ text: 'Rolling…' }] } }] }),
        frame({ candidates: [{ content: { parts: [{ functionCall: { name: 'roll_dice', args: { sides: 20 } } }] }, finishReason: 'STOP' }], usageMetadata: { totalTokenCount: 9 } }),
      ]),
    );
    const p = new GeminiProvider({ apiKey: 'k', model: 'm', fetchImpl });
    const events = await collect<AiStreamEvent>(p.stream(req));

    const toolEvent = events.find((e) => e.type === 'tool_call') as { type: 'tool_call'; index: number; name: string; argumentsDelta: string };
    expect(toolEvent).toMatchObject({ index: 0, name: 'roll_dice', argumentsDelta: JSON.stringify({ sides: 20 }) });

    const done = events.find((e) => e.type === 'done') as { type: 'done'; result: { toolCalls: unknown[]; finishReason: string } };
    expect(done.result.toolCalls).toEqual([{ id: 'call_0', name: 'roll_dice', arguments: { sides: 20 } }]);
    expect(done.result.finishReason).toBe('tool_calls');
  });

  it('keeps both the text and the tool call when one part carries both', async () => {
    const { fetchImpl } = fakeFetch(
      streamResponse([
        frame({ candidates: [{ content: { parts: [{ text: 'You swing. ', functionCall: { name: 'roll_dice', args: { sides: 20 } } }] }, finishReason: 'STOP' }] }),
      ]),
    );
    const p = new GeminiProvider({ apiKey: 'k', model: 'm', fetchImpl });
    const events = await collect<AiStreamEvent>(p.stream(req));
    expect(events.some((e) => e.type === 'text' && (e as { delta: string }).delta === 'You swing. ')).toBe(true);
    const done = events.find((e) => e.type === 'done') as { type: 'done'; result: { text: string; toolCalls: unknown[] } };
    expect(done.result.text).toBe('You swing. ');
    expect(done.result.toolCalls).toEqual([{ id: 'call_0', name: 'roll_dice', arguments: { sides: 20 } }]);
  });

  it('defaults finishReason to stop when Gemini omits it (no unknown leak)', async () => {
    const { fetchImpl } = fakeFetch(streamResponse([frame({ candidates: [{ content: { parts: [{ text: 'hi' }] } }] })]));
    const p = new GeminiProvider({ apiKey: 'k', model: 'm', fetchImpl });
    const events = await collect<AiStreamEvent>(p.stream(req));
    const done = events.find((e) => e.type === 'done') as { type: 'done'; result: { finishReason: string } };
    expect(done.result.finishReason).toBe('stop');
  });
});
