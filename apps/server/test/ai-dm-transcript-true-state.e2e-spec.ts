import request from 'supertest';
import type { AiDmTranscriptEvent, CampaignEvent } from '@campfire/schema';
import { createAiEvalHarness, dm, player, type AiEvalHarness } from './ai-eval-harness';
import { AiProviderError } from '../src/modules/ai-dm/providers/errors';
import { AiDriverService } from '../src/modules/ai-driver/ai-driver.service';
import { AiDmStreamService } from '../src/modules/ai-driver/ai-driver-stream.service';
import { AiDmTranscriptService } from '../src/modules/ai-driver/ai-driver-transcript.service';
import { ActionResolverService } from '../src/modules/encounters/action-resolver.service';
import { TableSafetyService } from '../src/modules/safety/table-safety.service';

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

  const table = async (name: string, approveChanges = true) => {
    const campaignId = await h.createCampaign(name);
    await h.configureSeat(campaignId, { mode: 'driver', approveChanges, tokenBudget: 100_000 });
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

  it.each([['approve', 'applied'], ['reject', 'rejected']] as const)('%s: the same line says so, for the DMs', async (action, outcome) => {
    const { campaignId, characterId } = await table(`Decide ${action}`);
    const waiting = await ask(campaignId, characterId);
    const [before] = await lines(campaignId);
    expect(before.payload).toEqual({ name: 'update_character_hp', isError: false, proposed: false, pendingConfirmation: true, outcome: 'waiting' });
    // The list for the DM does not show the link to the story.
    expect(waiting).not.toHaveProperty('transcriptEventIds');

    const sent = jest.spyOn(h.ctx.app.get(AiDmStreamService), 'emit');
    await decide(campaignId, waiting.id, action);
    const after = { ...before, payload: { ...before.payload, outcome } };
    expect(sent.mock.calls.flatMap(([e]) => (e.type === 'transcript' && e.event.kind === 'tool' ? [e] : []))).toEqual([
      // The server notes more on it than it shows to anyone.
      expect.objectContaining({
        campaignId, event: { ...after, payload: expect.objectContaining(after.payload) }, visibility: 'dm',
      }),
    ]);
    sent.mockRestore();
    expect(await lines(campaignId)).toEqual([after]);
    // Players do not hear of it (#2452).
    expect(await lines(campaignId, player)).toEqual([]);
  });

  it('an approved change that cannot be made says "failed"', async () => {
    const { campaignId, characterId } = await table('Gone');
    const waiting = await ask(campaignId, characterId);
    await request(h.server).delete(`/api/v1/characters/${characterId}`).set(dm);
    await decide(campaignId, waiting.id, 'approve');
    expect((await lines(campaignId))[0].payload.outcome).toBe('failed');
  });

  it('a change still waits after a restart, and the answer changes the same line', async () => {
    const { campaignId, characterId } = await table('Restart');
    const waiting = await ask(campaignId, characterId);
    (driver as unknown as { sessions: Map<number, unknown> }).sessions.delete(campaignId);
    await h.getDriverSession(campaignId);
    const [before] = await lines(campaignId);
    expect(before.payload.outcome).toBe('waiting');
    await decide(campaignId, waiting.id, 'approve');
    expect(await lines(campaignId)).toEqual([{ ...before, payload: { ...before.payload, outcome: 'applied' } }]);
  });

  it('a change that the game refuses after all waits again, and the table is never told "unknown"', async () => {
    const { campaignId, characterId } = await table('Refused after all');
    const waiting = await ask(campaignId, characterId);
    // Only a stored roll is put back; this stands in for one.
    const session = (driver as unknown as { sessions: Map<number, { pendingToolConfirmations: Record<string, object> }> }).sessions.get(campaignId)!;
    Object.assign(session.pendingToolConfirmations[waiting.id], { tool: 'resolve_action', storedResult: { encounterId: 999_999, chainId: 'gone' } });
    jest.spyOn(h.ctx.app.get(ActionResolverService), 'whyResultNoLongerFits').mockReturnValueOnce(null);
    const written = jest.spyOn(h.ctx.app.get(AiDmTranscriptService), 'setChangeOutcome');
    const sent = jest.spyOn(h.ctx.app.get(AiDmStreamService), 'emit');
    expect((await decide(campaignId, waiting.id, 'approve')).status).toBe(409);
    expect(written.mock.calls.map(([, , outcome]) => outcome)).toEqual(['unknown', 'waiting']);
    expect(sent.mock.calls.flatMap(([e]) => (e.type === 'transcript' ? [e.event.payload.outcome] : []))).toEqual(['waiting']);
    written.mockRestore();
    sent.mockRestore();
    expect((await lines(campaignId))[0].payload.outcome).toBe('waiting');
  });

  it('a waiting change says "failed" when switching the AI off is the first thing after a restart', async () => {
    const { campaignId, characterId } = await table('Restart and off');
    await ask(campaignId, characterId);
    (driver as unknown as { sessions: Map<number, unknown> }).sessions.delete(campaignId);
    await h.configureSeat(campaignId, { mode: 'off' });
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
    const { campaignId } = await table('Broken off', false);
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

  const dmUser = { id: 'dev:ai-eval-dm', name: 'ai-eval-dm', serverRole: 'user' as const, devRole: 'dm' as const };
  it.each<[string, string, (campaignId: number) => unknown]>([
    ['pausing the AI', 'frozen', (id) => driver.setPaused(id, true)],
    ['pausing the table', 'frozen', (id) => h.ctx.app.get(TableSafetyService).activate(id, null)],
    ['taking over', 'frozen', (id) => driver.grantTakeover(id, dmUser)],
    ['the server-wide switch', 'cancelled', () => driver.cancelAllGenerations()],
    ['switching the AI off', 'aborted', (id) => driver.teardownSession(id)],
  ])('a reply stopped by %s keeps what the table had seen', async (how, stopReason, stop) => {
    const { campaignId } = await table(`Stopped by ${how}`, false);
    const events: CampaignEvent[] = [];
    const sub = h.ctx.app.get(AiDmStreamService).streamFor(campaignId, { userId: 'dm', role: 'dm' }).subscribe((e) => {
      events.push(e);
      if (e.type === 'narration.delta' && events.filter((x) => x.type === e.type).length === 1) void stop(campaignId);
    });
    // The server has received more of the reply than it has sent on when the stop comes.
    h.script({ text: 'Rain falls. '.repeat(12) + 'UNSEEN '.repeat(60), streamChunks: 3, stallAfterChunks: 2 });
    const res = await h.sendMessage(campaignId, { input: 'I listen.' });
    sub.unsubscribe();

    expect(res.body.stopReason).toBe(stopReason);
    const seen = events.map((e) => (e.type === 'narration.delta' ? e.text : '')).join('');
    expect(seen).toMatch(/^Rain falls\./);
    const stored = await story(campaignId, player);
    const texts = (kind: string) => stored.filter((e) => e.kind === kind).map((e) => e.payload.narration);
    expect(texts('turn.ended')).toEqual([seen]);
    const cancelled = stopReason === 'aborted' ? [] : [seen];
    expect(texts('turn.cancelled')).toEqual(cancelled);
    expect(events.flatMap((e) => (e.type === 'turn.cancelled' ? [e.narration] : []))).toEqual(cancelled);

    const session = await request(h.server).get(`/api/v1/campaigns/${campaignId}/ai-dm/session`).set(player);
    expect(session.status).toBe(200);
    expect(JSON.stringify([events, stored, res.body, session.body])).not.toContain('UNSEEN');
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
