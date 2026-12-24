import { inspect } from 'node:util';
import { AnthropicProvider } from '../../src/modules/ai-dm/providers/anthropic-provider';
import { GeminiProvider } from '../../src/modules/ai-dm/providers/gemini-provider';
import { OpenAiProvider } from '../../src/modules/ai-dm/providers/openai-provider';
import type { AiGenerateResult, AiMessage, AiProvider } from '../../src/modules/ai-dm/providers/ai-provider';
import { AiProviderTurnState } from '../../src/modules/ai-dm/providers/turn-state';
import { collect, fakeFetch, jsonResponse, sentBody, streamResponse } from './ai-provider-fixtures';

/**
 * The whole action loop per vendor (#2231): the model asks for actions, Campfire returns the
 * results, the model answers. Each stand-in speaks the wire format the vendor documents — in
 * particular it names things the way the vendor does and hands out the data the vendor wants
 * back — so a request the real API would refuse fails here too.
 */

const TOOLS = [
  { name: 'roll_dice', description: 'Roll dice', parameters: { type: 'object', properties: { sides: { type: 'number' } } } },
  { name: 'update_hp', description: 'Change HP', parameters: { type: 'object', properties: { delta: { type: 'number' } } } },
];

const START: AiMessage[] = [{ role: 'user', content: 'I attack.' }];

const data = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
const typed = (o: { type: string }) => `event: ${o.type}\n${data(o)}`;

/** What the driver does with a reply that asks for actions. */
function withResults(history: AiMessage[], reply: AiGenerateResult): AiMessage[] {
  return [
    ...history,
    { role: 'assistant', content: reply.text || undefined, toolCalls: reply.toolCalls, providerState: reply.providerState },
    ...reply.toolCalls.map((c): AiMessage => ({ role: 'tool', toolCallId: c.id, toolName: c.name, content: '{"ok":true}' })),
  ];
}

async function streamed(p: AiProvider, messages: AiMessage[]): Promise<AiGenerateResult> {
  const done = (await collect(p.stream({ model: '', messages, tools: TOOLS }))).at(-1);
  if (done?.type !== 'done') throw new Error('no done event');
  return done.result;
}

/** Run one step, streamed or not, and return the reply plus the body of the follow-up request. */
async function loop(
  make: (fetchImpl: ReturnType<typeof fakeFetch>['fetchImpl']) => AiProvider,
  first: Parameters<typeof fakeFetch>[0],
  last: Parameters<typeof fakeFetch>[0],
  mode: 'stream' | 'generate' = 'stream',
) {
  let n = 0;
  const pick = (r: Parameters<typeof fakeFetch>[0], ...a: Parameters<Extract<typeof r, (...x: never[]) => unknown>>) =>
    typeof r === 'function' ? r(...a) : r;
  const { fetchImpl, calls } = fakeFetch((...a) => pick(n++ === 0 ? first : last, ...a));
  const p = make(fetchImpl);
  const run = (messages: AiMessage[]) =>
    mode === 'stream' ? streamed(p, messages) : p.generate({ model: '', messages, tools: TOOLS });
  const reply = await run(START);
  const final = await run(withResults(START, reply));
  return { p, reply, final, followUp: sentBody(calls[1].init) };
}

describe('OpenAI Responses — action loop (#2231)', () => {
  const make = (fetchImpl: ReturnType<typeof fakeFetch>['fetchImpl']) => new OpenAiProvider({ apiKey: 'k', model: 'gpt-x', fetchImpl });
  const reasoning = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'ENC' };
  const message = {
    type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', phase: 'commentary',
    content: [{ type: 'output_text', text: 'Rolling. ', annotations: [] }],
  };
  const call = (n: number, name: string, args: string) => ({
    type: 'function_call', id: `fc_${n}`, call_id: `call_${n}`, name, arguments: args, status: 'completed',
  });
  const output = [reasoning, message, call(1, 'roll_dice', '{"sides":20}'), call(2, 'update_hp', '{"delta":-5}')];
  const final = () => streamResponse([
    data({ type: 'response.output_text.delta', item_id: 'msg_2', output_index: 0, delta: 'You hit.' }),
    data({ type: 'response.completed', response: { status: 'completed' } }),
  ]);
  const expectedCalls = [
    { id: 'call_1', name: 'roll_dice', arguments: { sides: 20 } },
    { id: 'call_2', name: 'update_hp', arguments: { delta: -5 } },
  ];

  /** The documented stream: pieces are named by `item_id`; `call_id` appears only inside `item`. */
  function documented({ deltas = true, dones = true } = {}): string[] {
    return [
      ...output.flatMap((item, output_index) => {
        if (item.type !== 'function_call') {
          return [
            data({ type: 'response.output_item.added', output_index, item }),
            ...(item === message ? [data({ type: 'response.output_text.delta', item_id: 'msg_1', output_index, delta: 'Rolling. ' })] : []),
            data({ type: 'response.output_item.done', output_index, item }),
          ];
        }
        const { id: item_id, arguments: args } = item as ReturnType<typeof call>;
        const cut = 5;
        return [
          data({ type: 'response.output_item.added', output_index, item: { ...item, arguments: '', status: 'in_progress' } }),
          ...(deltas ? [args.slice(0, cut), args.slice(cut)] : [args.slice(0, cut)]).map((delta) =>
            data({ type: 'response.function_call_arguments.delta', item_id, output_index, delta }),
          ),
          ...(dones
            ? [
                data({ type: 'response.function_call_arguments.done', item_id, output_index, arguments: args }),
                data({ type: 'response.output_item.done', output_index, item }),
              ]
            : []),
        ];
      }),
      data({ type: 'response.completed', response: { status: 'completed', output: dones ? output : [] } }),
    ];
  }

  it('keeps every argument and returns the reasoning and calls with the results', async () => {
    const r = await loop(make, streamResponse(documented()), final);
    expect(r.reply.toolCalls).toEqual(expectedCalls);
    expect(r.reply.text).toBe('Rolling. ');
    expect(r.final.text).toBe('You hit.');
    expect(r.followUp.input).toEqual([
      { type: 'message', role: 'user', content: 'I attack.' },
      ...output,
      { type: 'function_call_output', call_id: 'call_1', output: '{"ok":true}' },
      { type: 'function_call_output', call_id: 'call_2', output: '{"ok":true}' },
    ]);
  });

  it('does the same without streaming', async () => {
    const r = await loop(make, jsonResponse({ status: 'completed', output }), jsonResponse({ status: 'completed', output: [message] }), 'generate');
    expect(r.reply.toolCalls).toEqual(expectedCalls);
    expect((r.followUp.input as unknown[]).slice(1, 5)).toEqual(output);
  });

  it('prefers the complete arguments over the pieces', async () => {
    const r = await loop(make, streamResponse(documented({ deltas: false })), final);
    expect(r.reply.toolCalls).toEqual(expectedCalls);
  });

  it('works from the pieces alone when no closing events arrive, sending no made-up item id', async () => {
    const r = await loop(make, streamResponse(documented({ dones: false })), final);
    expect(r.reply.toolCalls).toEqual(expectedCalls);
    expect((r.followUp.input as unknown[]).slice(1, 4)).toEqual([
      { type: 'message', role: 'assistant', content: 'Rolling. ' },
      { type: 'function_call', call_id: 'call_1', name: 'roll_dice', arguments: '{"sides":20}' },
      { type: 'function_call', call_id: 'call_2', name: 'update_hp', arguments: '{"delta":-5}' },
    ]);
  });

  it('still understands a compatible server that sends only call_id, even at one fixed position', async () => {
    const frames = [
      ...['call_1', 'call_2'].map((call_id, i) =>
        data({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', call_id, name: TOOLS[i].name } }),
      ),
      data({ type: 'response.function_call_arguments.delta', output_index: 0, call_id: 'call_2', delta: '{"delta":' }),
      data({ type: 'response.function_call_arguments.delta', output_index: 0, call_id: 'call_1', delta: '{"sides":20}' }),
      data({ type: 'response.function_call_arguments.delta', output_index: 0, call_id: 'call_2', delta: '-5}' }),
      data({ type: 'response.completed', response: { status: 'completed' } }),
    ];
    const r = await loop(make, streamResponse(frames), final);
    expect(r.reply.toolCalls).toEqual(expectedCalls);
  });
});

describe('Gemini — action loop (#2231)', () => {
  const make = (fetchImpl: ReturnType<typeof fakeFetch>['fetchImpl']) => new GeminiProvider({ apiKey: 'k', model: 'gemini-x', fetchImpl });
  const frame = (parts: unknown[], finishReason?: string) => data({ candidates: [{ content: { role: 'model', parts }, finishReason }] });
  const parts = [
    { text: 'Rolling. ' },
    { functionCall: { id: 'g1', name: 'roll_dice', args: { sides: 20 } }, thoughtSignature: 'SIG' },
    { functionCall: { id: 'g2', name: 'update_hp', args: { delta: -5 } } },
    { text: '', thoughtSignature: 'TAIL' },
  ];
  const final = () => streamResponse([frame([{ text: 'You hit.' }], 'STOP')]);
  const results = {
    role: 'user',
    parts: [
      { functionResponse: { id: 'g1', name: 'roll_dice', response: { ok: true } } },
      { functionResponse: { id: 'g2', name: 'update_hp', response: { ok: true } } },
    ],
  };

  it('returns every part as received, signatures in place, with parallel results in one message', async () => {
    const r = await loop(make, streamResponse([frame(parts.slice(0, 2)), frame(parts.slice(2, 3)), frame(parts.slice(3), 'STOP')]), final);
    expect(r.reply.toolCalls).toEqual([
      { id: 'g1', name: 'roll_dice', arguments: { sides: 20 } },
      { id: 'g2', name: 'update_hp', arguments: { delta: -5 } },
    ]);
    expect(r.followUp.contents).toEqual([{ role: 'user', parts: [{ text: 'I attack.' }] }, { role: 'model', parts }, results]);
    expect(r.final.text).toBe('You hit.');
  });

  it('does the same without streaming', async () => {
    const reply = (p: unknown[]) => jsonResponse({ candidates: [{ content: { role: 'model', parts: p }, finishReason: 'STOP' }] });
    const r = await loop(make, reply(parts), reply([{ text: 'You hit.' }]), 'generate');
    expect((r.followUp.contents as unknown[]).slice(1)).toEqual([{ role: 'model', parts }, results]);
  });

  it('sends no response id to a model that gave none', async () => {
    const old = [{ functionCall: { name: 'roll_dice', args: { sides: 20 } } }];
    const r = await loop(make, streamResponse([frame(old, 'STOP')]), final);
    expect((r.followUp.contents as unknown[]).slice(1)).toEqual([
      { role: 'model', parts: old },
      { role: 'user', parts: [{ functionResponse: { name: 'roll_dice', response: { ok: true } } }] },
    ]);
  });
});

describe('Claude — action loop (#2231)', () => {
  const make = (fetchImpl: ReturnType<typeof fakeFetch>['fetchImpl']) => new AnthropicProvider({ apiKey: 'k', model: 'claude-opus-5-6', fetchImpl });
  const content = [
    { type: 'thinking', thinking: '', signature: 'SIG' },
    { type: 'redacted_thinking', data: 'SEALED' },
    { type: 'text', text: 'Rolling. ' },
    { type: 'tool_use', id: 'toolu_1', name: 'roll_dice', input: { sides: 20 } },
    { type: 'thinking', thinking: 'Then the damage.', signature: 'SIG2' },
    { type: 'tool_use', id: 'toolu_2', name: 'update_hp', input: { delta: -5 } },
  ];
  /** The documented block events: signatures and inputs arrive as deltas, redacted blocks whole. */
  const frames = [
    typed({ type: 'message_start', message: { model: 'claude-opus-5-6', usage: { input_tokens: 5 } } } as { type: string }),
    ...content.flatMap((block, index) => {
      const start = (content_block: unknown) => typed({ type: 'content_block_start', index, content_block } as { type: string });
      const delta = (d: unknown) => typed({ type: 'content_block_delta', index, delta: d } as { type: string });
      const stop = typed({ type: 'content_block_stop', index } as { type: string });
      if (block.type === 'thinking') {
        return [
          start({ type: 'thinking', thinking: '', signature: '' }),
          ...(block.thinking ? [delta({ type: 'thinking_delta', thinking: 'Then the ' }), delta({ type: 'thinking_delta', thinking: 'damage.' })] : []),
          delta({ type: 'signature_delta', signature: block.signature }),
          stop,
        ];
      }
      if (block.type === 'text') return [start({ type: 'text', text: '' }), delta({ type: 'text_delta', text: block.text }), stop];
      if (block.type === 'tool_use') {
        return [start({ ...block, input: {} }), delta({ type: 'input_json_delta', partial_json: JSON.stringify(block.input) }), stop];
      }
      return [start(block), stop];
    }),
    typed({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } } as { type: string }),
    typed({ type: 'message_stop' }),
  ];
  const final = streamResponse([
    typed({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } as { type: string }),
    typed({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'You hit.' } } as { type: string }),
    typed({ type: 'message_stop' }),
  ]);
  const expected = [
    { role: 'user', content: [{ type: 'text', text: 'I attack.' }] },
    { role: 'assistant', content },
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'toolu_1', content: '{"ok":true}' },
        { type: 'tool_result', tool_use_id: 'toolu_2', content: '{"ok":true}' },
      ],
    },
  ];

  it('returns every thinking block unmodified and in place, and never narrates it', async () => {
    const r = await loop(make, streamResponse(frames), final);
    expect(r.reply.text).toBe('Rolling. ');
    expect(r.reply.toolCalls.map((c) => c.arguments)).toEqual([{ sides: 20 }, { delta: -5 }]);
    expect(r.followUp.messages).toEqual(expected);
    expect(r.final.text).toBe('You hit.');
  });

  it('does the same without streaming', async () => {
    const r = await loop(
      make,
      jsonResponse({ content, stop_reason: 'tool_use' }),
      jsonResponse({ content: [{ type: 'text', text: 'You hit.' }], stop_reason: 'end_turn' }),
      'generate',
    );
    expect(r.followUp.messages).toEqual(expected);
  });

  it.each([
    ['claude-opus-5-6', false],
    ['claude-sonnet-5', false],
    ['claude-fable-5-2', false],
    ['claude-opus-4-7', false],
    ['anthropic/claude-opus-4.8', false],
    ['claude-some-future-model', false],
    ['claude-opus-4-6', true],
    ['claude-haiku-4-5-20251001', true],
    ['anthropic/claude-sonnet-4.5', true],
    ['claude-sonnet-4-20250514', true],
    ['claude-3-5-sonnet', true],
    ['some-gateway-model', true],
  ])('temperature for %s: sent=%s', async (model, sent) => {
    const { fetchImpl, calls } = fakeFetch(jsonResponse({ content: [] }));
    await new AnthropicProvider({ apiKey: 'k', model, temperature: 0.7, fetchImpl }).generate({ model: '', messages: START });
    expect('temperature' in sentBody(calls[0].init)).toBe(sent);
  });
});

describe('a backup provider taking over mid-turn (#2231)', () => {
  const openAiReply = jsonResponse({
    status: 'completed',
    output: [
      { type: 'reasoning', id: 'rs_1', encrypted_content: 'PRIVATE' },
      { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'roll_dice', arguments: '{"sides":20}' },
    ],
  });
  const ask = (p: AiProvider) => p.generate({ model: '', messages: START, tools: TOOLS });

  it('gets the call and its result, and none of the first provider’s private data', async () => {
    const reply = await ask(new OpenAiProvider({ apiKey: 'k', model: 'm', fetchImpl: fakeFetch(openAiReply).fetchImpl }));
    const history = withResults(START, reply);

    const claude = fakeFetch(jsonResponse({ content: [] }));
    await new AnthropicProvider({ apiKey: 'k', model: 'claude-x', fetchImpl: claude.fetchImpl }).generate({ model: '', messages: history });
    expect((sentBody(claude.calls[0].init).messages as unknown[])[1]).toEqual({
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'call_1', name: 'roll_dice', input: { sides: 20 } }],
    });

    const gemini = fakeFetch(jsonResponse({ candidates: [{ content: { parts: [] } }] }));
    await new GeminiProvider({ apiKey: 'k', model: 'm', fetchImpl: gemini.fetchImpl }).generate({ model: '', messages: history });
    expect((sentBody(gemini.calls[0].init).contents as unknown[])[1]).toEqual({
      role: 'model',
      parts: [{ functionCall: { name: 'roll_dice', args: { sides: 20 } }, thoughtSignature: 'skip_thought_signature_validator' }],
    });

    // A second account with the SAME vendor cannot read the first one's reasoning either.
    const other = fakeFetch(jsonResponse({ output: [] }));
    await new OpenAiProvider({ apiKey: 'k2', model: 'm', fetchImpl: other.fetchImpl }).generate({ model: '', messages: history });
    for (const { calls } of [claude, gemini, other]) expect(calls[0].init.body).not.toMatch(/PRIVATE|rs_1|fc_1/);
  });

  it('keeps the private data out of anything that prints or stores the message', async () => {
    const reply = await ask(new OpenAiProvider({ apiKey: 'k', model: 'm', fetchImpl: fakeFetch(openAiReply).fetchImpl }));
    const [, assistant] = withResults(START, reply);
    expect(assistant.providerState).toBeInstanceOf(AiProviderTurnState);
    for (const shown of [JSON.stringify(assistant), JSON.stringify({ ...assistant }), inspect(assistant, { depth: 9, showHidden: true })]) {
      expect(shown).not.toContain('PRIVATE');
    }
  });
});

describe('action descriptions every vendor accepts (#2231)', () => {
  const parameters = {
    type: 'object',
    properties: { operation: { anyOf: [{ const: 'create' }, { const: 'update' }] } },
    additionalProperties: false,
    allOf: [{ if: {}, then: { required: ['shape'] } }],
  };
  const { allOf: _allOf, ...plain } = parameters;
  const tools = [{ name: 'declare_aoe_template', description: 'd', parameters }];

  it('drops only the top-level combination rules, which Claude and OpenAI refuse', async () => {
    const mk = () => fakeFetch(jsonResponse({ candidates: [{ content: { parts: [] } }] }));
    const [responses, chat, claude, gemini] = [mk(), mk(), mk(), mk()];
    const req = { model: 'm', messages: START, tools };
    await new OpenAiProvider({ apiKey: 'k', model: 'm', fetchImpl: responses.fetchImpl }).generate(req);
    await new OpenAiProvider({ apiKey: 'k', model: 'm', endpointMode: 'chat_completions', fetchImpl: chat.fetchImpl }).generate(req);
    await new AnthropicProvider({ apiKey: 'k', model: 'm', fetchImpl: claude.fetchImpl }).generate(req);
    await new GeminiProvider({ apiKey: 'k', model: 'm', fetchImpl: gemini.fetchImpl }).generate(req);
    expect(sentBody(responses.calls[0].init).tools).toMatchObject([{ parameters: plain }]);
    expect(sentBody(chat.calls[0].init).tools).toMatchObject([{ function: { parameters: plain } }]);
    expect(sentBody(claude.calls[0].init).tools).toMatchObject([{ input_schema: plain }]);
    expect(sentBody(gemini.calls[0].init).tools).toMatchObject([{ functionDeclarations: [{ parametersJsonSchema: plain }] }]);
    for (const { calls } of [responses, chat, claude, gemini]) expect(calls[0].init.body).not.toContain('allOf');
  });
});
