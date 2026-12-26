import request from 'supertest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createAiEvalHarness, dm, player, type AiEvalHarness } from './ai-eval-harness';
import { startFakeAiProvider, type FakeAiProvider } from './fake-ai-provider';

/**
 * The lines-and-veils check sends text to the campaign's AI provider, so it may only ever
 * see the in-app AI's own writing. The fake provider here says EVERY text crosses a line:
 * if a person's writing reached it, the save would be refused as well as counted.
 */
describe('safety check covers only the AI driver\'s writing (e2e)', () => {
  let h: AiEvalHarness;
  let fake: FakeAiProvider;
  let campaignId: number;
  let mcp: Client;

  beforeAll(async () => {
    fake = await startFakeAiProvider('{"violates": true, "reason": "crosses a line"}');
    h = await createAiEvalHarness();
    await h.ctx.app.listen(0, '127.0.0.1');

    campaignId = await h.createCampaign('Lines Campaign');
    const charter = await request(h.server)
      .put(`/api/v1/campaigns/${campaignId}/session-zero`)
      .set(dm)
      .send({ lines: ['Spiders'], veils: ['Torture'] });
    expect(charter.status).toBe(200);
    await useFakeProvider();

    // MCP refuses dev-auth headers, so its caller is a real account with a token.
    const agent = request.agent(h.server);
    const setup = await agent.post('/api/v1/auth/setup').send({ username: 'mcp-dm', password: 'dm-password-1' });
    expect(setup.status).toBe(201);
    const member = await request(h.server)
      .post(`/api/v1/campaigns/${campaignId}/members`)
      .set(dm)
      .send({ userId: Number(setup.body.user.id), role: 'dm' });
    expect(member.status).toBe(201);
    const token = await agent.post('/api/v1/tokens').send({ name: 'safety', scope: 'dm', writeScope: 'direct' });
    expect(token.status).toBe(201);
    const { port } = h.server.address() as { port: number };
    mcp = new Client({ name: 'safety-e2e', version: '0.0.1' });
    await mcp.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${token.body.token}` } },
      }),
    );
  });

  beforeEach(() => {
    fake.calls.length = 0;
  });

  afterAll(async () => {
    await mcp?.close();
    await h.close();
    await fake.close();
  });

  async function useFakeProvider(): Promise<void> {
    const res = await request(h.server)
      .put(`/api/v1/campaigns/${campaignId}/ai-provider`)
      .set(dm)
      .send({ providerType: 'openai', model: 'safety-model', apiKey: 'sk-test-key-1234', baseUrl: fake.baseUrl });
    expect(res.status).toBe(200);
  }

  describe.each([
    ['off', false],
    ['on', true],
  ])('with AI %s server-wide', (_label, experimentalAiDm) => {
    beforeAll(async () => {
      const res = await request(h.server).patch('/api/v1/settings').set(dm).send({ experimentalAiDm });
      expect(res.status).toBe(200);
    });

    it('saves a private note, a comment and an entity edit without calling the provider', async () => {
      const note = await request(h.server)
        .post(`/api/v1/campaigns/${campaignId}/notes`)
        .set(player)
        .send({ body: 'Spiders in the cellar', visibility: 'private' });
      expect(note.status).toBe(201);
      expect(note.body.body).toBe('Spiders in the cellar');

      const quest = await request(h.server)
        .post(`/api/v1/campaigns/${campaignId}/quests`)
        .set(dm)
        .send({ title: 'The cellar', body: 'Spiders below' });
      expect(quest.status).toBe(201);

      const comment = await request(h.server)
        .post(`/api/v1/campaigns/${campaignId}/comments`)
        .set(dm)
        .send({ entityType: 'quest', entityId: quest.body.id, body: 'More spiders' });
      expect(comment.status).toBe(201);

      const edit = await request(h.server)
        .patch(`/api/v1/quests/${quest.body.id}`)
        .set(dm)
        .send({ body: 'Even more spiders' });
      expect(edit.status).toBe(200);
      expect(edit.body.body).toBe('Even more spiders');

      expect(fake.calls).toHaveLength(0);
    });

    it('runs a mutating MCP tool without calling the provider', async () => {
      const res = await mcp.callTool({
        name: 'add_note',
        arguments: { campaignId, body: 'Spiders over MCP', visibility: 'private' },
      });
      expect((res as { isError?: boolean }).isError).toBeFalsy();
      expect(fake.calls).toHaveLength(0);
    });
  });

  it('still refuses an AI driver tool call that crosses a line', async () => {
    await h.enableExperimental();
    expect((await h.configureSeat(campaignId, { mode: 'driver', approveChanges: false })).status).toBe(200);
    // configureSeat installs its own mock provider config; put the recording one back.
    await useFakeProvider();
    h.resetMock();
    h.script(
      {
        text: 'Noting that.',
        toolCalls: [
          { id: 'n1', name: 'add_note', arguments: { campaignId, body: 'Driver spiders', visibility: 'party_shared' } },
        ],
      },
      { text: 'Moving on.' },
    );

    const res = await h.sendMessage(campaignId, { input: 'What is down there?' });
    expect(res.status).toBe(201);
    expect(res.body.toolCalls).toEqual([expect.objectContaining({ name: 'add_note', isError: true })]);

    // One check, of the AI's text and not the player's message.
    expect(fake.calls).toHaveLength(1);
    const checked = JSON.stringify(fake.calls[0].body);
    expect(checked).toContain('Driver spiders');
    expect(checked).not.toContain('What is down there?');

    const notes = await request(h.server).get(`/api/v1/campaigns/${campaignId}/notes`).set(dm);
    expect(notes.status).toBe(200);
    expect(JSON.stringify(notes.body)).not.toContain('Driver spiders');
  });
});
