import type { AiProviderTestResult } from '@campfire/schema';
import { AiProviderError, type AiGenerateResult, type AiMessage, type AiProvider, type AiToolSchema } from '../ai-dm/providers';

/**
 * Bound on one whole connection test. Below the 60 s after which common reverse proxies give up,
 * and long enough for a local server that has to load its model first.
 */
export const PROVIDER_TEST_TIMEOUT_MS = 45_000;
/** Small, but not so small that a model which thinks first never gets to the action. */
const MAX_TOKENS = 1024;

const CODE = 'campfire-7';
/** Exists only inside this check: nothing in Campfire runs when the model asks for it. */
const TOOL: AiToolSchema = {
  name: 'connection_check',
  description: 'Harmless connection check. Does nothing except confirm that the code arrived.',
  parameters: {
    type: 'object',
    properties: { code: { type: 'string', description: 'The code from the message.' } },
    required: ['code'],
    additionalProperties: false,
  },
};

type ActionCheck = Pick<AiProviderTestResult, 'actions' | 'error'>;

/**
 * Does this provider work, and can the AI DM act through it (#2231)?
 *
 * Talks to the provider the way the AI DM does: a streamed reply that asks for one action, then
 * the result sent back. Throws when the provider cannot be used at all, exactly as a plain
 * request would. Returns `failed` when it answers but the action is refused, arrives without its
 * details, or cannot be answered, and `not_tested` when it answers but the test could not tell.
 */
export async function checkProviderActions(
  provider: AiProvider,
  model: string,
  timeoutMs = PROVIDER_TEST_TIMEOUT_MS,
): Promise<ActionCheck> {
  const signal = AbortSignal.timeout(timeoutMs);
  let answered = false;
  const ask = async (messages: AiMessage[], tools?: AiToolSchema[]): Promise<AiGenerateResult> => {
    try {
      // `auto`, not `required`: the newest Claude models refuse a forced action.
      const req = { model, maxTokens: MAX_TOKENS, messages, ...(tools ? { tools, toolChoice: 'auto' as const } : {}) };
      for await (const event of provider.stream(req, { signal })) {
        answered = true;
        if (event.type === 'done') return event.result;
      }
    } catch (err) {
      if (!signal.aborted) throw err;
      throw new AiProviderError('timeout', `${provider.name}: the test took longer than ${timeoutMs / 1000} seconds`, {
        provider: provider.name,
        cause: err,
      });
    }
    throw new AiProviderError('invalid_response', `${provider.name}: the reply ended early`, { provider: provider.name });
  };

  // The mock provider has no model behind it, so there is nothing to learn from asking.
  if (provider.providerType === 'mock') {
    await ask([{ role: 'user', content: 'ping' }]);
    return { actions: 'not_tested', error: null };
  }

  try {
    return await runActionCheck(ask);
  } catch (err) {
    // Slow, but it did answer: the connection works.
    if (signal.aborted && answered) return { actions: 'not_tested', error: null };
    throw err;
  }
}

async function runActionCheck(
  ask: (messages: AiMessage[], tools?: AiToolSchema[]) => Promise<AiGenerateResult>,
): Promise<ActionCheck> {
  const messages: AiMessage[] = [
    { role: 'user', content: `This is a connection test. Call the ${TOOL.name} tool once, with code set to "${CODE}".` },
  ];
  let reply: AiGenerateResult;
  try {
    reply = await ask(messages, [TOOL]);
  } catch (err) {
    if (!isRefusedRequest(err)) throw err;
    // The request was refused. If a plain one is accepted, actions are what it objected to.
    await ask([{ role: 'user', content: 'ping' }]);
    return { actions: 'failed', error: err.message };
  }

  const call = reply.toolCalls[0];
  if (!call) {
    // Stopped before it could act (out of room, or withheld): that says nothing either way.
    const inconclusive = ['length', 'refusal', 'content_filter'].includes(reply.finishReason);
    return { actions: inconclusive ? 'not_tested' : 'failed', error: null };
  }
  if (call.name !== TOOL.name || call.arguments.code !== CODE) return { actions: 'failed', error: null };

  messages.push(
    { role: 'assistant', content: reply.text || undefined, toolCalls: reply.toolCalls, providerState: reply.providerState },
    ...reply.toolCalls.map((c): AiMessage => ({ role: 'tool', toolCallId: c.id, toolName: c.name, content: '{"received":true}' })),
  );
  try {
    await ask(messages, [TOOL]);
  } catch (err) {
    if (!isRefusedRequest(err)) throw err;
    return { actions: 'failed', error: err.message };
  }
  return { actions: 'ok', error: null };
}

/**
 * The provider objected to the request itself. An error with a recognised `reason` (no credits,
 * unknown model…) is about the account and stays an ordinary connection failure. 404 is how some
 * gateways say that no model behind them can use tools.
 */
function isRefusedRequest(err: unknown): err is AiProviderError {
  return err instanceof AiProviderError && !err.reason && (err.kind === 'invalid_request' || err.status === 404);
}
