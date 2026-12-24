import request from 'supertest';
import { createTestAppNoDevAuth, closeTestApp, type TestAppContext } from './test-app';
import type { RequestUser } from '../src/common/user.types';
import { DB_HOLDER, type DbHolder } from '../src/db/db.module';
import { WRITE_VERBS } from '../src/modules/mcp/mcp-tool-labels';
import { McpToolsService, type DriverToolset } from '../src/modules/mcp/mcp-tools';

type Labels = { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };

/** #2326: every MCP tool says whether it reads, writes or deletes. */
describe('MCP tool labels', () => {
  let ctx: TestAppContext;
  let toolset: DriverToolset;
  let labels: Map<string, Labels>;
  let campaignId: number;

  /** Call a tool the way an MCP client does, and stop the test when it answers an error. */
  async function call<T = { id: number }>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const { text, isError } = await toolset.call(name, args);
    if (isError) throw new Error(`${name} failed: ${text}`);
    return JSON.parse(text) as T;
  }

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    const agent = request.agent(ctx.app.getHttpServer());
    await agent.post('/api/v1/auth/setup').send({ username: 'label-dm', password: 'dm-password-1' }).expect(201);
    // The AI tools only start a job when this is on. No provider is set up, so nothing is sent.
    await agent.patch('/api/v1/settings').send({ experimentalAiDm: true }).expect(200);
    const me = await agent.get('/api/v1/me').expect(200);
    const user: RequestUser = { id: String(me.body.id), name: 'label-dm', serverRole: 'admin' };
    toolset = ctx.app.get(McpToolsService).buildToolset(user);

    const listed = await agent
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .send({ jsonrpc: '2.0', method: 'tools/list', id: 1 })
      .expect(200);
    labels = new Map(listed.body.result.tools.map((t: { name: string; annotations: Labels }) => [t.name, t.annotations]));
    campaignId = (await call('create_campaign', { name: 'Labels' })).id;
  });

  afterAll(() => closeTestApp(ctx));

  it('gives every tool all four labels', () => {
    expect(labels.size).toBe(toolset.tools.length);
    for (const [name, label] of labels) {
      expect({ name, ...label }).toEqual({
        name,
        readOnlyHint: expect.any(Boolean),
        destructiveHint: expect.any(Boolean),
        idempotentHint: expect.any(Boolean),
        openWorldHint: expect.any(Boolean),
      });
      if (label.readOnlyHint) expect({ name, destructive: label.destructiveHint }).toEqual({ name, destructive: false });
    }
  });

  it('knows the first word of every writing tool (add a new word to WRITE_VERBS)', () => {
    const unknown = toolset.tools.filter((t) => t.mutating && !WRITE_VERBS.has(t.name.split('_')[0])).map((t) => t.name);
    expect(unknown).toEqual([]);
  });

  it('never calls a writing tool read-only, and labels the ones that are easy to get wrong', () => {
    expect(toolset.tools.filter((t) => t.mutating && labels.get(t.name)?.readOnlyHint).map((t) => t.name)).toEqual([]);

    const short = (name: string) => {
      const label = labels.get(name)!;
      return [
        label.readOnlyHint ? 'reads' : label.destructiveHint ? 'deletes' : 'writes',
        ...(label.idempotentHint ? ['repeatable'] : []),
        ...(label.openWorldHint ? ['outside'] : []),
      ].join(' ');
    };
    const expected: Record<string, string> = {
      get_quest: 'reads repeatable',
      export_campaign: 'reads repeatable',
      preview_encounter: 'reads repeatable',
      generate_encounter: 'reads repeatable',
      draft_session_recap: 'reads repeatable',
      // Looking here also removes notifications the reader may no longer see.
      list_notifications: 'writes repeatable',
      get_unread_notification_count: 'writes repeatable',
      mark_notification_read: 'writes repeatable',
      roll_dice: 'writes',
      ping_map: 'writes',
      generate_map: 'writes',
      update_note: 'writes repeatable',
      // One more proposal per call when propose is true.
      update_quest: 'writes',
      update_character_hp: 'writes',
      delete_campaign: 'deletes repeatable',
      delete_quest: 'deletes',
      remove_member: 'deletes repeatable',
      approve_proposal: 'deletes repeatable',
      rotate_calendar_feed: 'deletes',
      set_recap_share_policy: 'deletes repeatable',
      update_member: 'deletes repeatable',
      draft_content: 'writes outside',
      sweep_inbox: 'writes outside',
      import_ddb_character: 'writes outside',
    };
    expect(Object.fromEntries(Object.keys(expected).map((name) => [name, short(name)]))).toEqual(expected);
  });

  it('changes nothing in the database when a read-only tool is called', async () => {
    const quest = await call('create_quest', { campaignId, title: 'Find the bell' });
    const npc = await call('upsert_npc', { campaignId, name: 'Mira' });
    const faction = await call('upsert_faction', { campaignId, name: 'The Guild' });
    const location = await call('upsert_location', { campaignId, name: 'Harbour' });
    const session = await call('add_session_recap', { campaignId, title: 'One', recap: 'We met.' });
    const arc = await call('create_arc', { campaignId, title: 'Arc' });
    const beat = await call('create_beat', { arcId: arc.id, title: 'Beat' });
    const event = await call('create_timeline_event', { campaignId, title: 'The storm' });
    const item = await call('add_inventory_item', { campaignId, name: 'Rope' });
    const comment = await call('post_comment', { campaignId, entityType: 'quest', entityId: quest.id, body: 'Which bell?' });
    const homebrew = await call('create_campaign_homebrew', {
      campaignId,
      entry: { slug: 'bog-toad', name: 'Bog Toad', type: 'monster', data: { hit_points: 5, armor_class: 11, cr: 1 } },
    });
    const invite = await call<{ code: string }>('create_invite', { campaignId });
    await call('seed_sample_encounter', { campaignId });
    const [encounter] = await call<Array<{ id: number }>>('list_encounters', { campaignId });
    const { combatants } = await call<{ combatants: Array<{ id: number; kind: string; characterId: number | null }> }>(
      'get_encounter',
      { encounterId: encounter.id },
    );
    const hero = combatants.find((c) => c.kind === 'character')!;
    const monster = combatants.find((c) => c.kind === 'monster')!;
    const [attachment] = await call<Array<{ id: number }>>('list_attachments', { campaignId });
    // A new encounter brings the party along.
    const ended = await call('create_encounter', { campaignId, name: 'Over' });
    for (const { id } of [ended, encounter]) {
      await call('roll_initiative', { encounterId: id });
      await call('begin_encounter', { encounterId: id });
      if (id === ended.id) await call('end_encounter', { encounterId: id });
    }
    const sweep = await call<{ job: { id: number } }>('sweep_inbox', { campaignId });
    const mapJob = await call<{ id: string }>('generate_ai_map', { campaignId, prompt: 'A harbour at night' });
    const portraitJob = await call<{ id: string }>('generate_ai_portrait', { campaignId, prompt: 'A tired sailor' });

    // Everything else gets just the campaign, as far as the tool asks for one.
    const args: Record<string, Record<string, unknown>> = {
      get_quest: { questId: quest.id },
      get_npc: { npcId: npc.id },
      get_faction: { factionId: faction.id },
      get_location: { locationId: location.id },
      get_character: { characterId: hero.characterId },
      list_checks: { characterId: hero.characterId },
      list_character_resources: { characterId: hero.characterId },
      get_session: { sessionId: session.id },
      get_session_attendance: { sessionId: session.id },
      list_session_shares: { sessionId: session.id },
      get_arc: { arcId: arc.id },
      get_beat: { beatId: beat.id },
      get_timeline_event: { eventId: event.id },
      get_inventory_item: { itemId: item.id },
      get_comment: { commentId: comment.id },
      list_comments: { campaignId, entityType: 'quest', entityId: quest.id },
      list_revisions: { entityType: 'quest', entityId: quest.id },
      list_entity_revisions: { entityType: 'quest', entityId: quest.id },
      get_attachment: { attachmentId: attachment.id },
      lookup_rule: { query: 'toad', campaignId },
      get_rule_entry: { entryId: homebrew.id, campaignId },
      get_campaign_homebrew: { campaignId, entryId: homebrew.id },
      list_campaign_homebrew_revisions: { campaignId, entryId: homebrew.id },
      preview_campaign_homebrew_import: {
        campaignId,
        input: { entries: [{ slug: 'bog-toad', name: 'Bog Toad', type: 'monster' }] },
      },
      preview_invite: { code: invite.code },
      get_encounter: { encounterId: encounter.id },
      get_encounter_difficulty: { encounterId: encounter.id },
      list_encounter_events: { encounterId: encounter.id },
      get_turn: { encounterId: encounter.id },
      list_usable_actions: { encounterId: encounter.id, combatantId: hero.id },
      list_creature_checks: { encounterId: encounter.id, combatantId: monster.id },
      get_encounter_aftermath: { encounterId: ended.id },
      generate_encounter: { campaignId, difficulty: 'easy' },
      preview_encounter: { campaignId, difficulty: 'easy' },
      get_inbox_sweep_result: { campaignId, jobId: sweep.job.id },
      get_map_generation: { campaignId, jobId: mapJob.id },
      get_portrait_generation: { campaignId, jobId: portraitJob.id },
      get_portrait_readiness: { campaignId, prompt: 'A tired sailor' },
    };

    const { raw } = ctx.app.get<DbHolder>(DB_HOLDER);
    const rowsWritten = () => (raw.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
    const problems: string[] = [];
    for (const tool of toolset.tools.filter((t) => labels.get(t.name)?.readOnlyHint)) {
      const before = rowsWritten();
      const result = await tool.invoke(args[tool.name] ?? ('campaignId' in (tool.inputSchema.properties as object) ? { campaignId } : {}));
      if (result.isError) problems.push(`${tool.name} needs working arguments in this test: ${result.text}`);
      if (rowsWritten() !== before) problems.push(`${tool.name} is labelled read-only but writes to the database`);
    }
    expect(problems).toEqual([]);
  });
});
