import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

/** `until`: the AI answers only then. */
export type AiStep = ({ calls: Array<[name: string, args: Record<string, unknown>]> } | { say: string }) & { until?: Promise<unknown> };

const read = async (req: IncomingMessage): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
};

/** Plays the AI provider on a loopback port, so that the rest is the real server and the real UI. */
export async function fakeAiProvider() {
  /** What the AI does next, one step per request to the provider. */
  const steps: AiStep[] = [];
  let callNo = 0;
  const provider = createServer((req, res) => {
    void read(req).then(async () => {
      const step: AiStep = steps.shift() ?? { say: 'The story goes on.' };
      await step.until;
      const frames: unknown[] = [];
      if ('say' in step) {
        frames.push({ type: 'response.output_text.delta', delta: step.say });
      } else {
        step.calls.forEach(([name, args], output_index) => {
          const item = { type: 'function_call', call_id: `call_${(callNo += 1)}`, name, arguments: JSON.stringify(args) };
          frames.push(
            { type: 'response.output_item.added', output_index, item: { ...item, arguments: '' } },
            { type: 'response.output_item.done', output_index, item },
          );
        });
      }
      frames.push({ type: 'response.completed', response: { status: 'completed', output: [], usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10 } } });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(''));
    });
  });
  await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
  return {
    steps,
    baseUrl: `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`,
    close: () => new Promise((resolve) => provider.close(resolve)),
  };
}
