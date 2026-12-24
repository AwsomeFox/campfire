import request from 'supertest';
import type { AiDmTranscriptEvent } from '@campfire/schema';
import { createAiEvalHarness, dm, player, type AiEvalHarness } from './ai-eval-harness';
import { AiProviderError } from '../src/modules/ai-dm/providers/errors';
import { AiDriverService } from '../src/modules/ai-driver/ai-driver.service';
import { AiDmStreamService } from '../src/modules/ai-driver/ai-driver-stream.service';

/** Issue #2309: the stored story says what became of a waiting change, and keeps a reply that broke off. */
describe('ai-dm transcript tells the true state (#2309)', () => {
  let h: AiEvalHarness;
  let driver: AiDriverService;

  beforeAll(async () => {
    h = await createAiEvalHarness({ model: 'true-state-model' });
    await h.enableExperimental();
    driver = h.ctx.app.get(AiDriverService);
  });
  beforeEach(() => h.resetMock());
  afterAll(async () => h.close());

  const table = async (name: string) => {
    const campaignId = await h.createCampaign(name);
    await h.configureSeat(campaignId, { mode: 'driver', tokenBudget: 100_000 });
    driver.setCollaborative(campaignId, true);
    const mira = await request(h.server)
      .post(`/api/v1/campaigns/${campaignId}/characters`)
      .set(dm)
      .send({ name: 'Mira', hpCurrent: 20, hpMax: 20, ownerUserId: 'ai-eval-player' });
    return { campaignId, characterId: mira.body.id as number };
  };
  const story = async (campaignId: number, headers = dm): Promise<AiDmTranscriptEvent[]> =>
    (await request(h.server).get(`/api/v1/campaigns/${campaignId}/ai-dm/transcript`).set(headers)).body.items;
  const lines = async (campaignId: number, headers = dm) => (await story(campaignId, headers)).filter((e) => e.kind === 'tool');
  const ask = async (campaignId: number, characterId: number) => {
    h.script(
      { text: '', toolCalls: [{ id: 'hit', name: 'update_character_hp', arguments: { characterId, delta: -3 } }] },
      { text: 'A dart flies.' },
    );
    await h.sendMessage(campaignId, { input: 'I open the chest.' });
    const queue = await request(h.server).get(`/api/v1/campaigns/${campaignId}/ai-dm/tool-confirmations`).set(dm);
    return queue.body[0] as { id: string };
  };
  const decide = (campaignId: number, confirmationId: string, action: 'approve' | 'reject') =>
    request(h.server).post(`/api/v1/campaigns/${campaignId}/ai-dm/tool-confirmation`).set(dm).send({ action, confirmationId });

  it.each([['approve', 'applied'], ['reject', 'rejected']] as const)('%s: the same line says so, for everybody', async (action, outcome) => {
    const { campaignId, characterId } = await table(`Decide ${action}`);
    const waiting = await ask(campaignId, characterId);
    const [before] = await lines(campaignId);
    expect(before.payload).toEqual({ name: 'update_character_hp', isError: false, proposed: false, pendingConfirmation: true, outcome: 'waiting' });
    // The list for the DM does not show the link to the story.
    expect(waiting).not.toHaveProperty('transcriptEventIds');

    const sent = jest.spyOn(h.ctx.app.get(AiDmStreamService), 'emit');
    await decide(campaignId, waiting.id, action);
    const after = { ...before, payload: { ...before.payload, outcome } };
    expect(sent.mock.calls.map(([e]) => e).filter((e) => e.type === 'transcript')).toEqual([
      expect.objectContaining({ campaignId, event: after, visibility: 'all' }),
    ]);
    sent.mockRestore();
    expect(await lines(campaignId)).toEqual([after]);
    // A player reads that one word more, and nothing about what the change was.
    expect(await lines(campaignId, player)).toEqual([after]);
  });

  it('an approved change that cannot be made says "failed"', async () => {
    const { campaignId, characterId } = await table('Gone');
    const waiting = await ask(campaignId, characterId);
    await request(h.server).delete(`/api/v1/characters/${characterId}`).set(dm);
    await decide(campaignId, waiting.id, 'approve');
    expect((await lines(campaignId))[0].payload.outcome).toBe('failed');
  });

  it('a change dropped by a restart says "failed"', async () => {
    const { campaignId, characterId } = await table('Restart');
    await ask(campaignId, characterId);
    (driver as unknown as { sessions: Map<number, unknown> }).sessions.delete(campaignId);
    await h.getDriverSession(campaignId);
    expect((await lines(campaignId))[0].payload.outcome).toBe('failed');
  });

  it('a decision after the DM erased the story writes nothing back', async () => {
    const { campaignId, characterId } = await table('Erased');
    const waiting = await ask(campaignId, characterId);
    await request(h.server).delete(`/api/v1/campaigns/${campaignId}/ai-dm/transcript`).set(dm);
    expect((await decide(campaignId, waiting.id, 'approve')).status).toBe(201);
    expect(await lines(campaignId)).toEqual([]);
  });

  it('keeps the text of a reply that broke off, and does not feed it to the AI', async () => {
    const { campaignId } = await table('Broken off');
    h.script({
      text: 'The gate creaks open and',
      streamChunks: 2,
      throwAfterChunks: 1,
      throwError: new AiProviderError('auth', 'mock: gone', { provider: 'mock' }),
    });
    const res = await h.sendMessage(campaignId, { input: 'I push the gate.' });
    expect(res.body.stopReason).toBe('provider_error');
    const events = await story(campaignId, player);
    const ended = events.find((e) => e.kind === 'turn.ended');
    expect(ended?.payload.narration).toBe('The gate cre');
    expect(events.some((e) => e.kind === 'narration')).toBe(false);

    h.resetMock();
    h.script({ text: 'The gate opens.' });
    await h.sendMessage(campaignId, { input: 'Again.' });
    expect(JSON.stringify(h.mock.received[0].messages)).not.toContain('The gate cre');
    const last = (await story(campaignId)).filter((e) => e.kind === 'turn.ended').at(-1);
    expect(last?.payload).not.toHaveProperty('narration');
  });

  it('does not keep the text of a reply the provider stopped on safety grounds', async () => {
    const { campaignId } = await table('Refused');
    h.script({
      text: 'Refused words here',
      streamChunks: 2,
      throwAfterChunks: 1,
      throwError: new AiProviderError('content_filter', 'mock: refused', { provider: 'mock' }),
    });
    await h.sendMessage(campaignId, { input: 'Go on.' });
    const events = await story(campaignId);
    expect(events.find((e) => e.kind === 'turn.ended')?.payload).toMatchObject({ stopReason: 'provider_error', narration: '' });
    expect(JSON.stringify(events)).not.toContain('Refused wo');
  });
});
