import JSZip from 'jszip';
import request from 'supertest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createAiEvalHarness, type AiEvalHarness } from './ai-eval-harness';
import { connectApp } from './connect-app';

/**
 * Who may steer the AI DM. Answering its waiting changes, choosing its mode and switching
 * approval on or off belong to a person signed in to Campfire, never to a token. Beyond that,
 * a token that may not write directly may not do so by way of the AI DM either.
 *
 * Connected apps are covered in mcp-oauth.e2e-spec.ts, except for copied campaigns. While a DM
 * approves every change, a token can only send suggestions: token-approve-every-change.e2e-spec.ts.
 */
type WriteScope = 'direct' | 'propose' | 'none';

const PERSON_ONLY = /person signed in to Campfire/;
const NO_DIRECT_WRITE = /only submit proposals|read-only/;
const ONLY_SUGGESTIONS = /can only send suggestions/;

describe('ai-dm — what a personal token may do (e2e)', () => {
  let h: AiEvalHarness;
  let person: ReturnType<typeof request.agent>;
  let campaignId: number;
  let characterId: number;
  let port: number;
  const tokens = {} as Record<WriteScope, { Authorization: string }>;
  const mcpClients: Client[] = [];

  const at = (path = '') => `/api/v1/campaigns/${campaignId}/ai-dm${path}`;
  const post = (scope: WriteScope, path: string, body: object = {}) =>
    request(h.server).post(at(path)).set(tokens[scope]).send(body);
  const message = (res: request.Response) => String(res.body.error?.message ?? res.body.message);
  const session = async () => (await person.get(at('/session')).expect(200)).body;
  const seat = async () => (await person.get(at()).expect(200)).body;
  const waiting = async () => (await person.get(at('/tool-confirmations')).expect(200)).body as Array<{ id: string }>;
  const hp = async () => (await person.get(`/api/v1/characters/${characterId}`).expect(200)).body.hpCurrent as number;

  /** Let the AI ask for damage, which waits because approval is on. Returns the waiting entry's id. */
  async function askForDamage(): Promise<string> {
    h.script(
      { text: 'The goblin strikes.', toolCalls: [{ id: 'hit', name: 'update_character_hp', arguments: { characterId, delta: -7 } }] },
      { text: 'She staggers.' },
    );
    await person.post(at('/message')).send({ input: 'I hold my ground' }).expect(201);
    const queue = await waiting();
    expect(queue).toHaveLength(1);
    return queue[0].id;
  }

  async function callTool(scope: WriteScope, name: string, args: Record<string, unknown>) {
    const client = new Client({ name: 'campfire-ai-token-e2e', version: '0.0.1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: tokens[scope] } }),
    );
    mcpClients.push(client);
    const res = await client.callTool({ name, arguments: args });
    return { isError: Boolean(res.isError), body: JSON.parse((res.content as Array<{ text: string }>)[0].text) };
  }

  beforeAll(async () => {
    h = await createAiEvalHarness({ model: 'token-limits-model' });
    await h.ctx.app.listen(0);
    port = (h.server.address() as { port: number }).port;
    await h.enableExperimental();
    person = request.agent(h.server);
    await person.post('/api/v1/auth/setup').send({ username: 'ai-limits-dm', password: 'dm-password-1' }).expect(201);
    for (const writeScope of ['direct', 'propose', 'none'] as const) {
      const minted = await person.post('/api/v1/tokens').send({ name: `limits-${writeScope}`, scope: 'dm', writeScope }).expect(201);
      tokens[writeScope] = { Authorization: `Bearer ${minted.body.token}` };
    }
  });

  beforeEach(async () => {
    h.resetMock();
    campaignId = (await person.post('/api/v1/campaigns').send({ name: 'Token Limits' }).expect(201)).body.id;
    characterId = (
      await person.post(`/api/v1/campaigns/${campaignId}/characters`).send({ name: 'Mira', hpMax: 20, hpCurrent: 20 }).expect(201)
    ).body.id;
    await person.put(`/api/v1/campaigns/${campaignId}/ai-provider`).send({ providerType: 'mock', model: 'mock-1', apiKey: 'not-a-key' }).expect(200);
    await person.put(at()).send({ mode: 'driver', tokenBudget: 100_000 }).expect(200);
  });

  afterAll(async () => {
    for (const client of mcpClients) await client.close().catch(() => undefined);
    await h.close();
  });

  it.each([
    ['direct', true, ONLY_SUGGESTIONS],
    ['direct', false, PERSON_ONLY],
    ['propose', true, NO_DIRECT_WRITE],
    ['none', true, NO_DIRECT_WRITE],
  ] as const)('a %s token can read a waiting change but not answer it (approval still on: %s)', async (scope, approval, reason) => {
    const confirmationId = await askForDamage();
    if (!approval) await person.post(at('/collaborative')).send({ enabled: false }).expect(200);

    const read = await request(h.server).get(at('/tool-confirmations')).set(tokens[scope]);
    expect([read.status, read.body.length]).toEqual([200, 1]);
    for (const action of ['approve', 'reject']) {
      for (const res of [
        await post(scope, '/tool-confirmation', { action, confirmationId }),
        await post(scope, '/tool-confirmations', { action, confirmationIds: [confirmationId] }),
      ]) {
        expect(await hp()).toBe(20);
        expect([action, res.status]).toEqual([action, 403]);
        expect(message(res)).toMatch(reason);
      }
    }

    expect(await waiting()).toHaveLength(1);
  });

  it.each(['direct', 'propose', 'none'] as const)('a %s token cannot switch approval off or on', async (scope) => {
    const off = await post(scope, '/collaborative', { enabled: false });
    expect(off.status).toBe(403);
    expect(message(off)).toMatch(scope === 'direct' ? ONLY_SUGGESTIONS : NO_DIRECT_WRITE);
    expect((await session()).collaborative).toBe(true);

    await person.post(at('/collaborative')).send({ enabled: false }).expect(200);
    for (const res of [
      await post(scope, '/collaborative', { enabled: true }),
      await request(h.server).put(at()).set(tokens[scope]).send({ approveChanges: true }),
    ]) {
      expect(res.status).toBe(403);
      expect(message(res)).toMatch(scope === 'direct' ? PERSON_ONLY : NO_DIRECT_WRITE);
    }
    expect((await session()).collaborative).toBe(false);
  });

  it.each([
    ['direct', true, ONLY_SUGGESTIONS],
    ['direct', false, PERSON_ONLY],
    ['propose', true, NO_DIRECT_WRITE],
    ['none', true, NO_DIRECT_WRITE],
  ] as const)('a %s token cannot change the AI mode (approval on: %s)', async (scope, approval, reason) => {
    if (!approval) await person.post(at('/collaborative')).send({ enabled: false }).expect(200);
    for (const body of [{ mode: 'co_dm' }, { mode: 'off' }, { enabled: false }, { approveChanges: !approval }, { mode: 'driver', instructions: 'smuggled' }]) {
      const res = await request(h.server).put(at()).set(tokens[scope]).send(body);
      expect([body, res.status]).toEqual([body, 403]);
      expect(message(res)).toMatch(reason);
    }
    expect(await seat()).toMatchObject({ mode: 'driver', enabled: true, instructions: '' });
    expect((await session()).collaborative).toBe(approval);
  });

  it('a direct token still sets the rest of the AI settings and still plays where the AI acts alone', async () => {
    await person.post(at('/collaborative')).send({ enabled: false }).expect(200);
    await request(h.server).put(at()).set(tokens.direct).send({ instructions: 'Be brief.', tokenBudget: 50_000 }).expect(200);
    expect(await seat()).toMatchObject({ mode: 'driver', enabled: true, instructions: 'Be brief.', tokenBudget: 50_000 });
    h.script({ text: 'The door creaks open.' });
    expect((await post('direct', '/message', { input: 'I open the door' })).status).toBe(201);
    expect((await post('direct', '/pause', { paused: true })).status).toBe(201);
  });

  it.each(['propose', 'none'] as const)('a %s token cannot use the AI DM to write what it may not write itself', async (scope) => {
    // Approval off, so a turn would change HP at once.
    await person.post(at('/collaborative')).send({ enabled: false }).expect(200);
    h.script(
      { text: 'She falls.', toolCalls: [{ id: 'hit', name: 'update_character_hp', arguments: { characterId, delta: -7 } }] },
      { text: 'Silence.' },
    );
    const writes: Array<[string, object]> = [
      ['/message', { input: 'Take 7 damage from Mira' }],
      ['/start-session', {}],
      ['/wrap-up', {}],
      ['/trigger', { type: 'encounterEnded' }],
      ['/nudge', {}],
      ['/flag', { objection: 'unfair' }],
      ['/vote', { action: 'open', kind: 'pause' }],
      ['/pause', { paused: true }],
      ['/resume', {}],
      ['/undo', {}],
      ['/request-takeover', {}],
      ['/continue-without-ai', {}],
      ['/grant-takeover', {}],
      ['/handback', {}],
      ['/secret-approval', { action: 'grant', tool: 'get_npc', entityId: 1 }],
      ['/grounding/correct', { claimId: 1, correction: 'no' }],
    ];
    for (const [path, body] of writes) {
      const res = await post(scope, path, body);
      expect(await hp()).toBe(20);
      expect([path, res.status]).toEqual([path, 403]);
      expect(message(res)).toMatch(NO_DIRECT_WRITE);
    }
    expect((await request(h.server).delete(at('/transcript')).set(tokens[scope])).status).toBe(403);
    expect(h.mock.received).toHaveLength(0);
    expect((await session()).state).toBe('running');

    // Reading stays open, and so does the rules lookup, which only reads.
    for (const path of ['', '/session', '/transcript', '/grounding', '/secret-approvals', '/tool-confirmations']) {
      expect([path, (await request(h.server).get(at(path)).set(tokens[scope])).status]).toEqual([path, 200]);
    }
    expect((await post(scope, '/rules-lookup', { query: 'grappled' })).status).toBe(201);
  });

  it('a propose-only token cannot approve its own suggestion or run the AI DM over MCP; a direct one can where the AI acts alone', async () => {
    const filed = await callTool('propose', 'create_quest', { campaignId, title: 'Suggested', body: 'x' });
    const proposalId = filed.body.proposal.id as number;
    expect((await request(h.server).post(`/api/v1/proposals/${proposalId}/approve`).set(tokens.propose).send({})).status).toBe(403);
    for (const [name, args] of [
      ['approve_proposal', { proposalId }],
      ['batch_approve_proposals', { ids: [proposalId] }],
      ['ai_dm_narrate', { campaignId, prompt: 'go' }],
    ] as const) {
      expect([name, (await callTool('propose', name, args)).body.error?.status]).toEqual([name, 403]);
    }
    expect((await callTool('direct', 'approve_proposal', { proposalId })).body.error?.message).toMatch(ONLY_SUGGESTIONS);
    await person.post(at('/collaborative')).send({ enabled: false }).expect(200);
    expect((await callTool('direct', 'approve_proposal', { proposalId })).isError).toBe(false);
  });

  describe.each(['direct token', 'connected app', 'signed-in person'] as const)('a campaign copied by a %s', (who) => {
    const byPerson = who === 'signed-in person';
    let headers: Record<string, string>;

    beforeAll(async () => {
      headers = who === 'direct token' ? tokens.direct : who === 'connected app' ? { Authorization: `Bearer ${await connectApp(h.server, person)}` } : {};
    });

    beforeEach(async () => {
      await person.put(at()).send({ instructions: 'Be brief.', model: 'mock-1' }).expect(200);
    });

    const send = (path: string) => (byPerson ? person.post(path) : request(h.server).post(path).set(headers));

    /** The source runs in Driver mode; only a person's copy may too, and only it may stop asking. The other settings always come along. */
    async function expectSeat(copyId: number) {
      expect(copyId).not.toBe(campaignId);
      const copy = (await person.get(`/api/v1/campaigns/${copyId}/ai-dm`).expect(200)).body;
      expect(copy).toMatchObject({
        mode: byPerson ? 'driver' : 'off',
        enabled: byPerson,
        instructions: 'Be brief.',
        model: 'mock-1',
        tokenBudget: 100_000,
      });
    }

    const approval = async (id: number) =>
      (await person.get(`/api/v1/campaigns/${id}/ai-dm/session`).expect(200)).body.collaborative as boolean;

    it.each(['full', 'template'])('by a %s clone', async (mode) => {
      const copy = await send(`/api/v1/campaigns/${campaignId}/clone`).send({ mode }).expect(201);
      await expectSeat(copy.body.id);
      // The source asks a person before every change, and so does the clone.
      expect((await person.get(`/api/v1/campaigns/${copy.body.id}/ai-dm/session`).expect(200)).body).toMatchObject({
        collaborative: true,
        state: 'collaborative',
      });

      await person.post(at('/collaborative')).send({ enabled: false }).expect(200);
      const without = await send(`/api/v1/campaigns/${campaignId}/clone`).send({ mode }).expect(201);
      expect(await approval(without.body.id)).toBe(!byPerson);
    });

    it('by an import', async () => {
      const doc = (await person.get(`/api/v1/campaigns/${campaignId}/export?format=json`).expect(200)).body;
      expect(doc.aiSeat).toMatchObject({ mode: 'driver', enabled: true });
      const importDoc = async (aiSeat: object) =>
        (await send('/api/v1/campaigns/import').send({ ...doc, aiSeat }).expect(201)).body.id as number;
      const copyId = await importDoc(doc.aiSeat);
      await expectSeat(copyId);
      expect(await approval(copyId)).toBe(true);

      await person.post(at('/collaborative')).send({ enabled: false }).expect(200);
      const without = (await person.get(`/api/v1/campaigns/${campaignId}/export?format=json`).expect(200)).body;
      expect(await approval(await importDoc(without.aiSeat))).toBe(!byPerson);

      // Exports from v0.17.0 and before do not say, so the AI asks.
      const { approveChanges, ...older } = doc.aiSeat;
      expect(approveChanges).toBe(true);
      expect(await approval(await importDoc(older))).toBe(true);
      expect(await approval(await importDoc({ ...older, approveChanges: 'no' }))).toBe(true);
      expect(await approval(await importDoc({ ...older, mode: 'co_dm' }))).toBe(true);
      expect(await approval(await importDoc({ ...older, enabled: false }))).toBe(true);
      // For a short time after that they called it `collaborative`, and wrote false for every
      // campaign that had never switched it on. That counts only where the AI ran the game.
      expect(await approval(await importDoc({ ...older, collaborative: true }))).toBe(true);
      expect(await approval(await importDoc({ ...older, collaborative: false }))).toBe(!byPerson);
      expect(await approval(await importDoc({ ...older, collaborative: false, mode: 'co_dm' }))).toBe(true);
    });

    it('by an archive import', async () => {
      const zip = await person
        .get(`/api/v1/campaigns/${campaignId}/export?format=mdzip`)
        .buffer(true)
        .parse((res, done) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => done(null, Buffer.concat(chunks)));
        })
        .expect(200);
      const readme = await (await JSZip.loadAsync(zip.body as Buffer)).file('ai.md')?.async('string');
      expect(readme).toContain('- A DM approves every change: yes');
      const copy = await send('/api/v1/campaigns/import/archive')
        .attach('file', zip.body as Buffer, { filename: 'export.zip', contentType: 'application/zip' })
        .expect(201);
      await expectSeat(copy.body.id);
      expect(await approval(copy.body.id)).toBe(true);
    });
  });

  it('a signed-in DM keeps every control', async () => {
    const confirmationId = await askForDamage();
    await person.post(at('/tool-confirmation')).send({ action: 'approve', confirmationId }).expect(201);
    expect(await hp()).toBe(13);
    await person.post(at('/collaborative')).send({ enabled: false }).expect(200);
    await person.put(at()).send({ mode: 'co_dm' }).expect(200);
    expect(await seat()).toMatchObject({ mode: 'co_dm', enabled: true });
  });
});
