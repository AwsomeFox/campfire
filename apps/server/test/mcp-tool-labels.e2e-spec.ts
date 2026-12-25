import request from 'supertest';
import { createTestAppNoDevAuth, closeTestApp, type TestAppContext } from './test-app';
import type { RequestUser } from '../src/common/user.types';
import { DB_HOLDER, type DbHolder } from '../src/db/db.module';
import { McpToolsService, type DriverToolset } from '../src/modules/mcp/mcp-tools';

type Labels = { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };

/** #2326: every MCP tool says whether it reads, writes or deletes. */
describe('MCP tool labels', () => {
  let ctx: TestAppContext;
  /** A second server on the same database. It remembers nothing of the calls to the first, as after a restart. */
  let restarted: TestAppContext | undefined;
  let toolset: DriverToolset;
  let dm: RequestUser;
  let player: RequestUser;
  let players: DriverToolset;
  let labels: Map<string, Labels>;
  let campaignId: number;

  /** Call a tool the way an MCP client does, and stop the test when it answers an error. */
  async function call<T = { id: number }>(name: string, args: Record<string, unknown> = {}, as = toolset): Promise<T> {
    const { text, isError } = await as.call(name, args);
    if (isError) throw new Error(`${name} failed: ${text}`);
    return JSON.parse(text) as T;
  }

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    const agent = request.agent(ctx.app.getHttpServer());
    const setup = await agent.post('/api/v1/auth/setup').send({ username: 'label-dm', password: 'dm-password-1' }).expect(201);
    // The AI tools only start a job when this is on. No provider is set up, so nothing is sent.
    await agent.patch('/api/v1/settings').send({ experimentalAiDm: true }).expect(200);
    dm = { id: String(setup.body.user.id), name: 'label-dm', serverRole: 'admin' };
    toolset = ctx.app.get(McpToolsService).buildToolset(dm);
    const second = await agent
      .post('/api/v1/users')
      .send({ username: 'label-player', password: 'player-password-1', serverRole: 'user' })
      .expect(201);
    player = { id: String(second.body.id), name: 'label-player', serverRole: 'user' };
    players = ctx.app.get(McpToolsService).buildToolset(player);

    const listed = await agent
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .send({ jsonrpc: '2.0', method: 'tools/list', id: 1 })
      .expect(200);
    labels = new Map(listed.body.result.tools.map((t: { name: string; annotations: Labels }) => [t.name, t.annotations]));
    campaignId = (await call('create_campaign', { name: 'Labels' })).id;
  });

  afterAll(async () => {
    await restarted?.app.close();
    await closeTestApp(ctx);
  });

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

  it('never calls a writing tool read-only, and labels the ones that are easy to get wrong', () => {
    expect(toolset.tools.filter((t) => t.mutating && labels.get(t.name)?.readOnlyHint).map((t) => t.name)).toEqual([]);
    // With propose:true every call files one more proposal.
    expect(toolset.tools.filter((t) => t.proposalCapable && labels.get(t.name)?.idempotentHint).map((t) => t.name)).toEqual([]);

    const short = (name: string) => {
      const label = labels.get(name)!;
      return [
        label.readOnlyHint ? 'reads' : label.destructiveHint ? 'changes' : 'adds',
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
      list_notifications: 'changes repeatable',
      get_unread_notification_count: 'changes repeatable',
      roll_dice: 'adds',
      ping_map: 'adds',
      create_quest: 'adds',
      // Its key is remembered in memory only, so a repeat after a restart adds a second fight.
      commit_encounter: 'adds',
      post_comment: 'adds',
      draft_content: 'adds outside',
      import_ddb_character: 'adds outside',
      // Overwriting, ending and resetting count as destructive, as the MCP specification says.
      update_note: 'changes repeatable',
      update_campaign: 'changes repeatable',
      mark_notification_read: 'changes repeatable',
      end_encounter: 'changes',
      install_rule_pack: 'changes outside',
      // Also closes the inbox messages it has read.
      sweep_inbox: 'changes outside',
      // Can replace the map of a fight, or take a character from another member.
      generate_map: 'changes',
      add_member: 'changes',
      // Accepts a relative change, such as minus 5 hit points.
      update_character_hp: 'changes',
      // A repeat copies the map file again, or adds another line to the fight's log.
      update_encounter: 'changes',
      set_escalation_die: 'changes',
      // One more proposal per call when propose is true.
      update_quest: 'changes',
      delete_quest: 'changes',
      delete_campaign: 'changes repeatable',
      delete_comment: 'changes repeatable',
      rotate_calendar_feed: 'changes',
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

  it('changes nothing more when a tool that is safe to repeat is called again', async () => {
    restarted = await createTestAppNoDevAuth({ dataDir: ctx.dataDir });
    const afterRestart = new Map([
      [toolset, restarted.app.get(McpToolsService).buildToolset(dm)],
      [players, restarted.app.get(McpToolsService).buildToolset(player)],
    ]);
    const { raw } = ctx.app.get<DbHolder>(DB_HOLDER);
    // Everything stored, apart from what a repeat may add (audit lines, revisions, marks of the last change)
    // and what is worked off in the background (thumbnails and files to delete).
    const skipped = ['audit_log', 'entity_revisions', 'session_zero_charter_versions', 'attachment_derivatives', 'fs_deletion_queue'];
    const lastChange = ['updated_at', 'sheet_synced_updated_at', 'combatant_state_version'];
    const tables = (raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>)
      .map((t) => t.name)
      .filter((name) => !skipped.includes(name) && !name.includes('_fts'));
    const stored = async () => {
      await new Promise((resolve) => setTimeout(resolve, 5)); // some notifications are written just after the answer
      return new Map(
        tables.map((name) => [
          name,
          // Attendance is stored by writing the same people again, so only who was there counts.
          JSON.stringify(raw.prepare(`SELECT ${name === 'session_attendees' ? 'session_id, character_id' : '*'} FROM "${name}"`).all(), (key, value: unknown) => (lastChange.includes(key) ? undefined : value)),
        ]),
      );
    };
    const changed = (a: Map<string, string>, b: Map<string, string>) => tables.filter((name) => a.get(name) !== b.get(name));

    const problems: string[] = [];
    const tried = new Set<string>();
    /**
     * Call a tool twice with the same arguments, the second time on the restarted server.
     * The first call must do something, the second must not.
     */
    const twice = async (name: string, args: Record<string, unknown>, as = toolset): Promise<void> => {
      tried.add(name);
      const before = await stored();
      const first = await as.call(name, args);
      if (first.isError) {
        problems.push(`${name} needs working arguments in this test: ${first.text}`);
        return;
      }
      const after = await stored();
      if (changed(before, after).length === 0) problems.push(`${name} changed nothing here, so this test proves nothing`);
      await afterRestart.get(as)!.call(name, args); // may be refused, for example "not found" after a deletion
      const again = changed(after, await stored());
      if (again.length > 0) problems.push(`${name} is labelled safe to repeat, but a repeat changed: ${again.join(', ')}`);
    };

    const { id: campaignId } = await call('create_campaign', { name: 'Twice' });
    const member = await call('add_member', { campaignId, userId: Number(player.id), role: 'player' });
    const quest = await call('create_quest', { campaignId, title: 'Find the bell', hidden: false });
    const npc = await call('upsert_npc', { campaignId, name: 'Mira' });
    const location = await call('upsert_location', { campaignId, name: 'Harbour' });
    const hero = await call('upsert_character', { campaignId, name: 'Ana', ownerUserId: player.id });
    const session = await call('add_session_recap', { campaignId, title: 'One', recap: 'We met.' });
    const item = async () => (await call('add_inventory_item', { campaignId, name: 'Rope' })).id;

    // Quests, people and places
    const { id: objectiveId } = await call('add_objective', { questId: quest.id, text: 'Ask Mira' });
    const objective = { questId: quest.id, objectiveId };
    await twice('check_objective', { ...objective, done: true });
    await twice('update_objective', { ...objective, text: 'Ask Mira again', done: false });
    await twice('remove_objective', objective);
    await twice('set_npc_disposition', { npcId: npc.id, disposition: 'friendly' });
    await twice('set_location_discovery', { locationId: location.id, status: 'current' });
    await twice('delete_faction', { factionId: (await call('upsert_faction', { campaignId, name: 'The Guild' })).id });

    // Trash
    for (const [name, args] of [
      ['quest', { questId: quest.id }],
      ['npc', { npcId: npc.id }],
      ['location', { locationId: location.id }],
      ['session', { sessionId: session.id }],
      ['character', { characterId: hero.id }],
      ['campaign', { campaignId }],
    ] as const) {
      if (name === 'campaign') await twice('delete_campaign', args);
      else await call(`delete_${name}`, args);
      await twice(`restore_${name}`, args);
    }

    // Story
    const arc = await call('create_arc', { campaignId, title: 'Arc' });
    const beat = await call('create_beat', { arcId: arc.id, title: 'Beat' });
    const next = await call('create_beat', { arcId: arc.id, title: 'Next' });
    await twice('update_arc', { arcId: arc.id, title: 'The bell', summary: 'It rings.', sortOrder: 3 });
    await twice('set_arc_status', { arcId: arc.id, status: 'active' });
    await twice('update_beat', { beatId: beat.id, title: 'The tower', body: 'High up.', questId: quest.id });
    await twice('set_beat_status', { beatId: beat.id, status: 'done' });
    const branch = { beatId: beat.id, branchId: (await call('add_branch', { beatId: beat.id, label: 'They climb' })).id };
    await twice('update_branch', { ...branch, label: 'They fly', toBeatId: next.id });
    await twice('remove_branch', branch);
    await twice('delete_beat', { beatId: beat.id });
    await twice('delete_arc', { arcId: arc.id });
    const { id: eventId } = await call('create_timeline_event', { campaignId, title: 'The storm' });
    await twice('update_timeline_event', { eventId, title: 'The great storm', hidden: true });
    await twice('delete_timeline_event', { eventId });
    await twice('set_calendar', { campaignId, currentDate: 'Day 3', note: 'Cold' });
    await twice('update_session_zero', { campaignId, lines: ['Spiders'], houseRules: 'Be kind.' });
    await twice('delete_inventory_item', { itemId: await item() });

    // Sessions
    await twice('set_session_attendance', { sessionId: session.id, characterIds: [hero.id] });
    const share = async () => ({ sessionId: session.id, shareId: (await call<{ share: { id: number } }>('create_session_share', { sessionId: session.id, expiresAt: null })).share.id });
    const link = await share();
    await twice('update_session_share', { ...link, label: 'For Ben', expiresAt: '2099-01-01T00:00:00.000Z' });
    await twice('revoke_session_share', link);
    await share();
    await twice('revoke_all_session_shares', { campaignId });
    await share();
    await twice('set_recap_share_policy', { campaignId, enabled: false });
    await twice('set_recap_share_policy', { campaignId, enabled: true });
    const { id: scheduleId } = await call('schedule_session', { campaignId, scheduledAt: '2099-01-01T18:00:00.000Z' });
    await twice('update_scheduled_session', { scheduleId, scheduledAt: '2099-01-02T18:00:00.000Z', location: 'At Ana', notes: 'Bring dice' });
    await twice('set_rsvp', { scheduleId, status: 'yes', note: 'A bit late' }, players);
    await twice('cancel_scheduled_session', { scheduleId, reason: 'Snow' });
    await twice('restore_scheduled_session', { scheduleId });
    await call('rotate_calendar_feed', { campaignId });
    await twice('disable_calendar_feed', { campaignId });

    // Notes, comments and notifications
    const { id: noteId } = await call('add_note', { campaignId, body: 'Mira lies.' });
    await twice('update_note', { noteId, body: 'Mira lies often.', visibility: 'whisper', recipientUserId: player.id });
    await twice('delete_note', { noteId });
    await twice('restore_note', { noteId });
    const anchor = { campaignId, entityType: 'quest', entityId: quest.id };
    const { id: commentId } = await call('post_comment', { ...anchor, body: 'Which bell?' });
    await call('post_comment', { ...anchor, parentId: commentId, body: 'The old one.' }, players);
    await twice('update_comment', { commentId, body: 'Which bell exactly?' });
    await twice('delete_comment', { commentId });
    await twice('restore_comment', { commentId });
    const { items: [{ id: notificationId }] } = await call<{ items: Array<{ id: number }> }>('list_notifications', {}, players);
    await twice('mark_notification_read', { notificationId }, players);
    await twice('mark_notification_unread', { notificationId }, players);
    await twice('mark_notifications_read', { ids: [notificationId] }, players);
    await twice('mark_notifications_unread', { all: true }, players);
    await twice('mark_all_notifications_read', {}, players);
    // Looking also removes what the reader may no longer see, here the state of a hero in a hidden fight that is gone.
    const outdated = raw.prepare(
      `INSERT INTO notifications (user_id, campaign_id, type, title, hidden_status_context, created_at)
       VALUES (?, ?, 'character_status', 'Ana is down', '{}', '2026-01-01')`,
    );
    for (const name of ['list_notifications', 'get_unread_notification_count']) {
      outdated.run(Number(player.id), campaignId);
      await twice(name, {}, players);
    }
    await twice('set_notification_preferences', { campaignId, quietHours: { enabled: true, startMinute: 0, endMinute: 60, timezone: 'UTC' } });

    // Proposals
    const proposal = async () =>
      (await call<{ proposal: { id: number } }>('update_quest', { questId: quest.id, body: `Idea ${Math.random()}`, propose: true }, players)).proposal.id;
    const proposalId = await proposal();
    await twice('revise_proposal', { proposalId, payload: { body: 'A better idea' } }, players);
    await twice('approve_proposal', { proposalId });
    await twice('reject_proposal', { proposalId: await proposal() });
    await twice('withdraw_proposal', { proposalId: await proposal() }, players);
    await twice('batch_approve_proposals', { ids: [await proposal(), await proposal()] });
    await twice('batch_reject_proposals', { ids: [await proposal(), await proposal()] });

    // A fight
    await call('seed_sample_encounter', { campaignId });
    const [{ id: encounterId }] = await call<Array<{ id: number }>>('list_encounters', { campaignId });
    await call('roll_initiative', { encounterId });
    await call('begin_encounter', { encounterId });
    const { combatants } = await call<{ combatants: Array<{ id: number; kind: string; characterId: number | null }> }>('get_encounter', { encounterId });
    await twice('set_character_conditions', { characterId: combatants.find((c) => c.kind === 'character')!.characterId, add: ['poisoned'] });
    await call('declare_aoe_template', { operation: 'create', encounterId, templateId: 'fire', shape: 'circle', x: 10, y: 10, sizeFt: 20 });
    await twice('remove_aoe_template', { encounterId, templateId: 'fire' });
    const chest = { encounterId, objectId: 'chest' };
    await call('place_map_object', { encounterId, id: 'chest', iconSlug: 'chest', x: 10, y: 10 });
    await twice('update_map_object', { ...chest, x: 40, label: 'Old chest' });
    await twice('remove_map_object', chest);
    await twice('remove_combatant', { encounterId, combatantId: combatants.find((c) => c.kind === 'monster')!.id });
    await call('end_encounter', { encounterId });
    await twice('dismiss_encounter_aftermath', { encounterId });
    await twice('delete_encounter', { encounterId });

    // Library, files and rules
    const { id: libraryMonsterId } = await call('create_campaign_library_monster', { campaignId, name: 'Toad', statblock: { hp: 5, ac: 11 } });
    await twice('update_campaign_library_monster', { libraryMonsterId, name: 'Bog toad' });
    await twice('delete_campaign_library_monster', { libraryMonsterId });
    const tag = { campaignId, tagId: (await call('create_campaign_library_tag', { campaignId, name: 'Wet' })).id };
    await twice('update_campaign_library_tag', { ...tag, name: 'Damp' });
    await twice('delete_campaign_library_tag', tag);
    const collection = { campaignId, collectionId: (await call('create_campaign_library_collection', { campaignId, name: 'Swamp' })).id };
    await twice('update_campaign_library_collection', { ...collection, name: 'Bog' });
    await twice('delete_campaign_library_collection', collection);
    const template = await call('save_campaign_library_template', { campaignId, entityType: 'npc', entityId: npc.id, name: 'Sailor' });
    await twice('archive_campaign_library_template', { campaignId, templateId: template.id });
    await call('generate_map', { campaignId });
    const [{ id: attachmentId }] = await call<Array<{ id: number }>>('list_attachments', { campaignId });
    await call('reveal_attachment', { attachmentId });
    await twice('hide_attachment', { attachmentId });
    await twice('update_campaign', { campaignId, name: 'Twice told', mapAttachmentId: attachmentId, mapAlignment: 'reset' });
    await twice('delete_attachment', { attachmentId });
    const { lastInsertRowid: packId } = raw
      .prepare("INSERT INTO rule_packs (slug, name, version, license, installed_at) VALUES ('unused', 'Unused', '1', 'CC0', '2026-01-01')")
      .run();
    await twice('uninstall_rule_pack', { packId: Number(packId) });

    // Members and the campaign itself
    await twice('set_my_support_preference', { campaignId, supportText: 'Short breaks', visibility: 'table', aiUseConsent: false });
    await twice('delete_my_support_preference', { campaignId });
    await twice('set_invite_policy', { campaignId, enabled: true }); // the trip through the trash switched it off
    const invite = await call('create_invite', { campaignId });
    await twice('revoke_invite', { campaignId, inviteId: invite.id });
    await call('create_invite', { campaignId });
    await twice('revoke_all_invites', { campaignId });
    await twice('set_invite_policy', { campaignId, enabled: false });
    await twice('update_member', { campaignId, memberId: member.id, role: 'viewer', characterId: hero.id });
    await twice('remove_member', { campaignId, memberId: member.id });
    await twice('update_campaign_status', { campaignId, status: 'paused' });

    const covered = [...labels].filter(([, label]) => label.idempotentHint && !label.readOnlyHint).map(([name]) => name);
    // Not covered: a picture job exists in memory only, so the database says nothing about stopping it twice.
    expect([...tried, 'cancel_portrait_generation'].sort()).toEqual(covered.sort());
    expect(problems).toEqual([]);
  }, 120_000);
});
