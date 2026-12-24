import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeAiProviderCall {
  url: string;
  authorization: string | undefined;
  body: Record<string, unknown>;
}

/**
 * How the fake treats an offered action (#2231): do it properly, answer without using it, ask for
 * it with the arguments missing, refuse any request that offers one, or refuse the result.
 */
export type FakeActions = 'ok' | 'ignored' | 'no-arguments' | 'refused' | 'result-refused';

export interface FakeAiProvider {
  baseUrl: string;
  calls: FakeAiProviderCall[];
  actions: FakeActions;
  failNext(status: number, body: string, count?: number): void;
  close(): Promise<void>;
}

/**
 * Tiny in-process OpenAI-compatible provider for config integration tests. It
 * records the actual target/model/auth header while keeping every test offline.
 * `replyText` is the text of every successful reply. A streamed request that offers a tool gets
 * the documented Responses events for calling it, and the result has to come back the documented
 * way: with the reasoning item, and the call under both of its ids.
 */
export async function startFakeAiProvider(replyText = 'pong'): Promise<FakeAiProvider> {
  const calls: FakeAiProviderCall[] = [];
  let nextFailure: { status: number; body: string } | null = null;
  let remainingFailures = 0;

  const fake: FakeAiProvider = {
    baseUrl: '',
    calls,
    actions: 'ok',
    failNext(status, body, count = 1) {
      nextFailure = { status, body };
      remainingFailures = count;
    },
    close: () => new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    }),
  };

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(text) as Record<string, unknown>;
      } catch {
        // The real adapter always sends JSON; retaining {} makes a malformed call
        // visible to assertions without crashing the fake server.
      }
      calls.push({
        url: req.url ?? '',
        authorization: req.headers.authorization,
        body,
      });

      if (nextFailure && remainingFailures > 0) {
        const failure = nextFailure;
        remainingFailures -= 1;
        if (remainingFailures <= 0) {
          nextFailure = null;
        }
        res.writeHead(failure.status, { 'content-type': 'application/json' });
        res.end(failure.body);
        return;
      }

      if (req.url?.endsWith('/responses') && body.stream === true) {
        const reply = streamedReply(body, fake.actions, replyText);
        res.writeHead(reply ? 200 : 400, { 'content-type': reply ? 'text/event-stream' : 'application/json' });
        res.end(reply ? reply.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') : '{"error":{"message":"bad request internal-detail"}}');
        return;
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url?.endsWith('/responses')) {
        res.end(
          JSON.stringify({
            model: body.model ?? 'fake-model',
            status: 'completed',
            output: [{ type: 'message', content: [{ type: 'output_text', text: replyText }] }],
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          }),
        );
      } else {
        res.end(
          JSON.stringify({
            model: body.model ?? 'fake-model',
            choices: [{ message: { role: 'assistant', content: replyText }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
        );
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const { port } = server.address() as AddressInfo;

  fake.baseUrl = `http://127.0.0.1:${port}/v1`;
  return fake;
}

/** The events of one streamed reply, or null when the request is one OpenAI would refuse. */
function streamedReply(body: Record<string, unknown>, actions: FakeActions, replyText: string): unknown[] | null {
  const completed = { type: 'response.completed', response: { model: body.model, status: 'completed', usage: { input_tokens: 1, output_tokens: 1 } } };
  const text = [{ type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, delta: replyText }, completed];
  const input = (body.input ?? []) as Record<string, unknown>[];
  const tool = ((body.tools ?? []) as { name: string }[])[0];
  if (!tool) return text;
  if (actions === 'refused') return null;

  const result = input.find((i) => i.type === 'function_call_output');
  if (result) {
    const reasoning = input.some((i) => i.type === 'reasoning' && i.id === 'rs_1' && i.encrypted_content === 'sealed-reasoning');
    const call = input.some((i) => i.type === 'function_call' && i.id === 'fc_1' && i.call_id === 'call_1');
    return actions !== 'result-refused' && reasoning && call && result.call_id === 'call_1' ? text : null;
  }
  if (actions === 'ignored') return text;

  const code = /"([^"]+)"/.exec(String(input[0]?.content))?.[1];
  const args = actions === 'no-arguments' ? '{}' : JSON.stringify({ code });
  const reasoning = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'sealed-reasoning' };
  const call = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: tool.name, arguments: args };
  return [
    { type: 'response.output_item.added', output_index: 0, item: reasoning },
    { type: 'response.output_item.done', output_index: 0, item: reasoning },
    { type: 'response.output_item.added', output_index: 1, item: { ...call, arguments: '' } },
    { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 1, delta: args.slice(0, 4) },
    { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 1, delta: args.slice(4) },
    { type: 'response.function_call_arguments.done', item_id: 'fc_1', output_index: 1, arguments: args },
    { type: 'response.output_item.done', output_index: 1, item: call },
    completed,
  ];
}
