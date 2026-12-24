/**
 * Anthropic Messages API adapter (#309). Thin fetch-based client (no vendor SDK) covering
 * the `/v1/messages` shape: content-block messages, tool_use / tool_result, streaming SSE,
 * and real input/output token usage. The `fetch` impl is injectable so tests run against
 * recorded fixtures.
 *
 * All Anthropic wire types stay INSIDE this file: the class only accepts/returns the
 * vendor-neutral `AiProvider` types. Notable shape differences the adapter normalizes:
 *   - the system prompt is a TOP-LEVEL field, not a message;
 *   - messages carry an array of content BLOCKS (text / tool_use / tool_result);
 *   - a neutral `tool` message becomes a `user` message with a `tool_result` block;
 *   - usage is split input/output (no total) — we sum it;
 *   - a reply that asks for tools must be sent back exactly as it arrived, thinking blocks
 *     included, together with the tool results (#2231).
 */

import type {
  AiProvider,
  AiGenerateRequest,
  AiGenerateResult,
  AiGenerateOptions,
  AiStreamEvent,
  AiToolCall,
  AiFinishReason,
  AiMessage,
  AiToolSchema,
} from './ai-provider';
import { AiProviderError, isSafetyStop } from './errors';
import { AiProviderTurnState, toolInputSchema } from './turn-state';
import {
  type FetchLike,
  type RetryConfig,
  DEFAULT_RETRY,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  postJson,
  postAndReadJson,
  parseSse,
  replyFailure,
  notAReply,
} from './http';

export interface AnthropicProviderOptions {
  apiKey: string;
  /** Defaults to the public Anthropic endpoint; override for a proxy/gateway. */
  baseUrl?: string;
  model: string;
  temperature?: number;
  /** Anthropic REQUIRES max_tokens; falls back to this when the request omits it. */
  maxTokens?: number;
  /** Messages API version header. Defaults to a known-good stable value. */
  anthropicVersion?: string;
  timeoutMs?: number;
  retry?: RetryConfig;
  fetchImpl?: FetchLike;
  headers?: Record<string, string>;
  name?: string;
}

const DEFAULT_BASE_URL = 'https://api.anthropic.com';
const DEFAULT_VERSION = '2023-06-01';
const DEFAULT_MAX_TOKENS = 1024;

export class AnthropicProvider implements AiProvider {
  readonly providerType = 'anthropic' as const;
  readonly name: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly retry: RetryConfig;

  constructor(private readonly opts: AnthropicProviderOptions) {
    this.name = opts.name ?? 'anthropic';
    this.baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.fetchImpl = opts.fetchImpl ?? ((globalThis as { fetch?: FetchLike }).fetch as FetchLike);
    if (!this.fetchImpl) throw new AiProviderError('transport', 'anthropic: no fetch implementation available', { provider: this.name });
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.retry = opts.retry ?? DEFAULT_RETRY;
  }

  private url(): string {
    return `${this.baseUrl}/v1/messages`;
  }

  private authHeaders(): Record<string, string> {
    return {
      'content-type': 'application/json',
      'x-api-key': this.opts.apiKey,
      'anthropic-version': this.opts.anthropicVersion ?? DEFAULT_VERSION,
      ...this.opts.headers,
    };
  }

  private buildBody(req: AiGenerateRequest, stream: boolean): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: req.model || this.opts.model,
      messages: toAnthropicMessages(req.messages, this),
      max_tokens: req.maxTokens ?? this.opts.maxTokens ?? DEFAULT_MAX_TOKENS,
      stream,
    };
    if (req.system) body.system = req.system;
    const temperature = req.temperature ?? this.opts.temperature;
    if (temperature !== undefined && acceptsTemperature(req.model || this.opts.model)) body.temperature = temperature;
    if (req.tools && req.tools.length > 0) {
      body.tools = req.tools.map(toAnthropicTool);
      if (req.toolChoice === 'required') body.tool_choice = { type: 'any' };
      else if (req.toolChoice === 'none') body.tool_choice = { type: 'none' };
      else body.tool_choice = { type: 'auto' };
    }
    return body;
  }

  async generate(req: AiGenerateRequest, opts?: AiGenerateOptions): Promise<AiGenerateResult> {
    const json = await postAndReadJson<AnthropicMessage>(this.fetchImpl, this.url(), this.authHeaders(), this.buildBody(req, false), {
      provider: this.name,
      timeoutMs: opts?.timeoutMs ?? this.timeoutMs,
      retry: this.retry,
      signal: opts?.signal,
    });
    return parseAnthropicMessage(json, req.model || this.opts.model, this);
  }

  async *stream(req: AiGenerateRequest, opts?: AiGenerateOptions): AsyncIterable<AiStreamEvent> {
    const res = await postJson(this.fetchImpl, this.url(), this.authHeaders(), this.buildBody(req, true), {
      provider: this.name,
      timeoutMs: opts?.timeoutMs ?? this.timeoutMs,
      retry: this.retry,
      signal: opts?.signal,
    });
    if (!res.body) throw new AiProviderError('transport', 'anthropic: streaming response had no body', { provider: this.name });

    const acc = new AnthropicStreamAccumulator(req.model || this.opts.model, this);
    // Idle/read timeout stays armed until the body completes or aborts (#1063).
    for await (const { event, data } of parseSse(res.body, {
      signal: opts?.signal,
      idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
      provider: this.name,
    })) {
      let payload: AnthropicStreamEvent;
      try {
        payload = JSON.parse(data) as AnthropicStreamEvent;
      } catch {
        continue;
      }
      for (const ev of acc.push(event, payload)) yield ev;
      const type = event ?? payload.type;
      if (type === 'error' && !acc.withheld) throw replyFailure(payload.error, this.name);
      if (type === 'message_stop' || type === 'error') break;
    }
    if (!acc.answered) throw notAReply(this.name);
    yield { type: 'done', result: acc.finish() };
  }
}

// ---------- request mapping (neutral → Anthropic wire) ----------

/**
 * Claude models from 4.7 on answer 400 to a non-default `temperature`. The models that DO take
 * one are a closed set of older generations, so name those: a Claude model released after this
 * was written is then left alone instead of breaking. Models that are not Claude (a gateway
 * that speaks this protocol) keep getting the configured value.
 */
function acceptsTemperature(model: string): boolean {
  if (!/claude/i.test(model)) return true;
  return /claude-(?:instant|[123](?!\d)|(?:opus|sonnet|haiku)-4(?:$|[-.][0-6](?!\d)|[-@]20\d{6}))/i.test(model);
}

function toAnthropicMessages(messages: AiMessage[], owner: object): AnthropicWireMessage[] {
  const out: AnthropicWireMessage[] = [];
  let pendingToolResults: AnthropicContentBlock[] = [];

  for (const m of messages) {
    if (m.role === 'tool') {
      // Accumulate tool results — they'll be flushed as one user message
      pendingToolResults.push({ type: 'tool_result', tool_use_id: m.toolCallId ?? '', content: m.content ?? '' });
      continue;
    }

    // Flush any pending tool results before processing a non-tool message
    if (pendingToolResults.length > 0) {
      out.push({ role: 'user', content: pendingToolResults });
      pendingToolResults = [];
    }

    if (m.role === 'assistant') {
      const received = AiProviderTurnState.open<AnthropicContentBlock[]>(m.providerState, owner);
      if (received) {
        out.push({ role: 'assistant', content: received });
        continue;
      }
      const blocks: AnthropicContentBlock[] = [];
      if (m.content) blocks.push({ type: 'text', text: m.content });
      for (const tc of m.toolCalls ?? []) blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.arguments ?? {} });
      out.push({ role: 'assistant', content: blocks });
      continue;
    }
    // user (and any stray system slipped into history) → user text block
    out.push({ role: 'user', content: [{ type: 'text', text: m.content ?? '' }] });
  }

  // Flush any trailing tool results
  if (pendingToolResults.length > 0) {
    out.push({ role: 'user', content: pendingToolResults });
  }

  return out;
}

function toAnthropicTool(t: AiToolSchema): AnthropicTool {
  return { name: t.name, description: t.description, input_schema: toolInputSchema(t.parameters) };
}

function parseAnthropicMessage(json: AnthropicMessage, requestedModel: string, owner: object): AiGenerateResult {
  let text = '';
  const toolCalls: AiToolCall[] = [];
  for (const block of json.content ?? []) {
    if (block.type === 'text' && typeof block.text === 'string') text += block.text;
    else if (block.type === 'tool_use') {
      toolCalls.push({
        id: block.id ?? `call_${toolCalls.length}`,
        name: block.name ?? '',
        arguments: (block.input as Record<string, unknown>) ?? {},
      });
    }
  }
  const input = json.usage?.input_tokens ?? 0;
  const output = json.usage?.output_tokens ?? 0;
  return {
    text,
    toolCalls,
    usage: { promptTokens: input, completionTokens: output, totalTokens: input + output },
    finishReason: mapStopReason(json.stop_reason),
    model: json.model ?? requestedModel,
    ...sealContent(json.content ?? [], toolCalls.length, owner),
  };
}

/**
 * Keep the reply's content blocks for the follow-up request. Only an empty text block is left
 * out: the API can end a stream with one but refuses it as input.
 */
function sealContent(
  content: AnthropicContentBlock[],
  toolCallCount: number,
  owner: object,
): Pick<AiGenerateResult, 'providerState'> {
  if (toolCallCount === 0) return {};
  return { providerState: new AiProviderTurnState(owner, content.filter((b) => b.type !== 'text' || b.text)) };
}

function mapStopReason(reason: string | null | undefined): AiFinishReason {
  switch (reason) {
    case 'end_turn':
    case 'stop_sequence':
      return 'stop';
    case 'max_tokens':
      return 'length';
    case 'tool_use':
      return 'tool_calls';
    // #598: `refusal` is the MODEL declining on safety grounds. It used to be folded into
    // `content_filter`; it is now its own terminal state so an incident record can say which
    // of the two actually fired. Both are withheld — see ai-driver/driver-safety.ts.
    case 'refusal':
      return 'refusal';
    default:
      return reason ? 'unknown' : 'stop';
  }
}

/**
 * Accumulates Anthropic SSE events into a coherent result. Anthropic streams a message
 * as: message_start (input usage) → per-block content_block_start / _delta / _stop →
 * message_delta (stop_reason + output usage) → message_stop. Text deltas emit live;
 * tool_use JSON arrives as `input_json_delta` fragments stitched per block index. Every
 * block is rebuilt as it was sent, thinking included, for the follow-up request (#2231).
 */
class AnthropicStreamAccumulator {
  private text = '';
  private readonly blocks = new Map<number, { block: AnthropicContentBlock; json: string }>();
  private usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  private finishReason: AiFinishReason = 'stop';
  private model: string;
  /** Something arrived that belongs to a reply, beyond "request received" (#2231). */
  answered = false;

  constructor(
    requestedModel: string,
    private readonly owner: object,
  ) {
    this.model = requestedModel;
  }

  /** The reply was already refused or filtered; a later fault does not change that (#598). */
  get withheld(): boolean {
    return this.finishReason === 'refusal' || this.finishReason === 'content_filter';
  }

  *push(event: string | null, payload: AnthropicStreamEvent): Generator<AiStreamEvent> {
    const type = event ?? payload.type;
    if (/^(content_block_|message_(?!start$))/.test(type)) this.answered = true;
    switch (type) {
      case 'message_start': {
        if (payload.message?.model) this.model = payload.message.model;
        const input = payload.message?.usage?.input_tokens ?? 0;
        this.usage = { promptTokens: input, completionTokens: 0, totalTokens: input };
        break;
      }
      case 'content_block_start': {
        const idx = payload.index ?? 0;
        const block = payload.content_block;
        if (!block) break;
        this.blocks.set(idx, { block: { ...block }, json: '' });
        if (block.type === 'tool_use') yield { type: 'tool_call', index: idx, id: block.id, name: block.name };
        else if (block.type === 'thinking' || block.type === 'redacted_thinking') yield { type: 'thinking' };
        break;
      }
      case 'content_block_delta': {
        const idx = payload.index ?? 0;
        const entry = this.blocks.get(idx) ?? { block: { type: 'text' }, json: '' };
        const delta = payload.delta;
        if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
          entry.block.text = (entry.block.text ?? '') + delta.text;
          this.text += delta.text;
          this.blocks.set(idx, entry);
          yield { type: 'text', delta: delta.text };
        } else if (delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
          entry.json += delta.partial_json;
          this.blocks.set(idx, entry);
          yield { type: 'tool_call', index: idx, argumentsDelta: delta.partial_json };
        } else if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') {
          entry.block.thinking = (entry.block.thinking ?? '') + delta.thinking;
          yield { type: 'thinking' };
        } else if (delta?.type === 'signature_delta' && typeof delta.signature === 'string') {
          entry.block.signature = delta.signature;
        }
        break;
      }
      case 'message_delta': {
        if (payload.delta?.stop_reason) this.finishReason = mapStopReason(payload.delta.stop_reason);
        if (payload.usage?.output_tokens !== undefined) {
          this.usage = {
            promptTokens: this.usage.promptTokens,
            completionTokens: payload.usage.output_tokens,
            totalTokens: this.usage.promptTokens + payload.usage.output_tokens,
          };
          yield { type: 'usage', usage: this.usage };
        }
        break;
      }
      // "Output blocked by content filtering policy" arrives as an ordinary bad request.
      case 'error': {
        if (this.withheld || !isSafetyStop(payload.error)) break;
        this.answered = true;
        this.finishReason = 'content_filter';
        break;
      }
      default:
        break;
    }
  }

  finish(): AiGenerateResult {
    const content = [...this.blocks.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([idx, { block, json }]) =>
        block.type === 'tool_use' ? { ...block, id: block.id || `call_${idx}`, input: parseJson(json) } : block,
      );
    const toolCalls: AiToolCall[] = content
      .filter((b) => b.type === 'tool_use')
      .map((b) => ({ id: b.id ?? '', name: b.name ?? '', arguments: (b.input ?? {}) as Record<string, unknown> }));
    return {
      text: this.text,
      toolCalls,
      usage: this.usage,
      finishReason: this.finishReason,
      model: this.model,
      ...sealContent(content, toolCalls.length, this.owner),
    };
  }
}

function parseJson(raw: string): Record<string, unknown> {
  if (!raw) return {};
  try {
    const p = JSON.parse(raw);
    return p && typeof p === 'object' ? (p as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

// ---------- Anthropic wire types (private to this adapter) ----------

interface AnthropicContentBlock {
  type: 'text' | 'tool_use' | 'tool_result' | 'thinking' | 'redacted_thinking';
  text?: string;
  thinking?: string;
  signature?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: string;
}
interface AnthropicWireMessage {
  role: 'user' | 'assistant';
  content: AnthropicContentBlock[];
}
interface AnthropicTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}
interface AnthropicUsage {
  input_tokens?: number;
  output_tokens?: number;
}
interface AnthropicMessage {
  model?: string;
  stop_reason?: string | null;
  usage?: AnthropicUsage;
  content?: AnthropicContentBlock[];
}
interface AnthropicStreamEvent {
  type: string;
  index?: number;
  message?: { model?: string; usage?: AnthropicUsage };
  content_block?: AnthropicContentBlock;
  delta?: { type?: string; text?: string; thinking?: string; signature?: string; partial_json?: string; stop_reason?: string | null };
  /** On an `error` event: a failure after the stream began (#2231). */
  error?: unknown;
  usage?: AnthropicUsage;
}
