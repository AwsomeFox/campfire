import request from 'supertest';
import { sql } from 'drizzle-orm';
import { createAiEvalHarness, dm, player, type AiEvalHarness } from './ai-eval-harness';
import { DB, type DrizzleDb } from '../src/db/db.module';
import { campaignMembers, encounters, users } from '../src/db/schema';
import { DRIVER_LIVE_PLAY_TOOL_NAMES, isDriverToolAllowed } from '../src/modules/ai-driver/ai-driver.service';
import { aloneVerdict, DRIVER_ALONE_TOOLS, DRIVER_CO_DM_SAFE_TOOLS, resolveDriverToolPolicy } from '../src/modules/ai-driver/driver-tool-policy';
import { McpToolsService } from '../src/modules/mcp/mcp-tools';

/**
 * Issue #1051 — collaborative handoff: the AI narrates, a human decides the mechanics.
 *
 * The runtime half of this already existed. #474's confirm policy queues a tool call for DM
 * review, tells the model `pending_dm_confirmation`, and lets the turn CARRY ON — which is
 * precisely "narrates but defers mechanics". What was missing was a way to say "apply that to
 * this whole class of tools", so these tests are about the policy selection and the state that
 * carries it, not about re-proving the queue.
 */
describe('ai-dm driver — collaborative handoff (#1051)', () => {
  let h: AiEvalHarness;

  beforeAll(async () => {
    h = await createAiEvalHarness({ model: 'collab-model' });
    await h.enableExperimental();
  });

  beforeEach(() => {
    h.resetMock();
  });

  afterAll(async () => {
    await h.close();
  });

  const armed = async (name: string): Promise<number> => {
    const campaignId = await h.createCampaign(name);
    await h.configureSeat(campaignId, { mode: 'driver', approveChanges: false, tokenBudget: 100_000 });
    return campaignId;
  };
  const setCollab = (campaignId: number, enabled: boolean, headers = dm) =>
    request(h.server).post(`/api/v1/campaigns/${campaignId}/ai-dm/collaborative`).set(headers).send({ enabled });
  const session = async (campaignId: number) => (await h.getDriverSession(campaignId)).body;
  const pending = async (campaignId: number) =>
    (await request(h.server).get(`/api/v1/campaigns/${campaignId}/ai-dm/tool-confirmations`).set(dm)).body;

  it('is on when a DM first lets the AI run the game, whatever the seat was before', async () => {
    for (const before of [undefined, 'off', 'co_dm'] as const) {
      const campaignId = await h.createCampaign(`First Choice ${before}`);
      if (before) await h.configureSeat(campaignId, { mode: before });
      expect((await h.configureSeat(campaignId, { mode: 'driver', tokenBudget: 100_000 })).body).toMatchObject({ approveChanges: true });
      expect(await session(campaignId)).toMatchObject({ collaborative: true, state: 'collaborative' });
    }
  });

  it('is saved with the mode in one request, and an AI that may act alone keeps that while it is off', async () => {
    const campaignId = await h.createCampaign('One Request');
    const alone = await h.configureSeat(campaignId, { mode: 'driver', approveChanges: false, tokenBudget: 100_000 });
    expect(alone.body).toMatchObject({ mode: 'driver', approveChanges: false });
    expect(await session(campaignId)).toMatchObject({ collaborative: false, state: 'running' });
    await h.configureSeat(campaignId, { mode: 'off' });
    await h.configureSeat(campaignId, { mode: 'driver' });
    expect(await session(campaignId)).toMatchObject({ collaborative: false, state: 'running' });

    // Both ways to change it change the same setting, and the AI that is running hears of it.
    expect((await h.configureSeat(campaignId, { approveChanges: true })).body).toMatchObject({ mode: 'driver', approveChanges: true });
    expect(await session(campaignId)).toMatchObject({ collaborative: true, state: 'collaborative' });
    expect((await setCollab(campaignId, false)).body).toMatchObject({ collaborative: false, state: 'running' });
    expect((await request(h.server).get(`/api/v1/campaigns/${campaignId}/ai-dm`).set(dm)).body).toMatchObject({ mode: 'driver', approveChanges: false });
  });

  it('is DM-only', async () => {
    const campaignId = await armed('Collab Gate');
    expect((await session(campaignId)).state).toBe('running');
    expect((await setCollab(campaignId, true, player)).status).toBe(403);

    const res = await setCollab(campaignId, true);
    expect(res.status).toBe(200);
    expect(res.body.state).toBe('collaborative');
    expect((await session(campaignId)).levers).toContain('end_collaborative');
  });

  it('defers a mechanical commit to the DM instead of executing it', async () => {
    const campaignId = await armed('Defer Damage');
    await setCollab(campaignId, true);

    h.script({
      text: 'She swings for the gap in its armour.',
      toolCalls: [{ id: 'c1', name: 'roll_dice', arguments: { campaignId, expr: '1d20' } }],
      usage: { promptTokens: 6, completionTokens: 4, totalTokens: 10 },
    });
    h.script({ text: 'The blade finds its mark.', usage: { promptTokens: 4, completionTokens: 4, totalTokens: 8 } });

    const res = await h.sendMessage(campaignId, { input: 'I attack the goblin' });
    expect(res.status).toBe(201);

    // The roll ran: it produces a number, and nothing changes until something applies it.
    const rolled = (res.body.toolCalls as Array<{ name: string; pendingConfirmation?: boolean }>)
      .find((c) => c.name === 'roll_dice');
    expect(rolled).toBeDefined();
    expect(rolled?.pendingConfirmation).toBeFalsy();
  });

  it('queues update_character_hp for confirmation, and the turn still finishes', async () => {
    const campaignId = await armed('Defer HP');
    await setCollab(campaignId, true);

    h.script({
      text: 'The goblin reels.',
      toolCalls: [{ id: 'c1', name: 'update_character_hp', arguments: { characterId: 1, delta: -7 } }],
      usage: { promptTokens: 6, completionTokens: 4, totalTokens: 10 },
    });
    h.script({ text: 'It staggers back a step.', usage: { promptTokens: 4, completionTokens: 4, totalTokens: 8 } });

    const res = await h.sendMessage(campaignId, { input: 'I hit it' });
    expect(res.status).toBe(201);

    // THE SHAPE OF THE WHOLE FEATURE. The turn is NOT blocked — the model is told the call is
    // pending and keeps narrating. That is what makes "AI narrates, human decides mechanics"
    // work as one continuous scene rather than a stall at every swing.
    const hp = (res.body.toolCalls as Array<{ name: string; pendingConfirmation?: boolean }>)
      .find((c) => c.name === 'update_character_hp');
    expect(hp?.pendingConfirmation).toBe(true);
    expect(res.body.stopReason).toBe('complete');

    const queue = await pending(campaignId);
    expect(queue).toHaveLength(1);
    expect(queue[0].tool).toBe('update_character_hp');
    // The DM needs to see WHAT they are approving, not just that something is waiting.
    expect(queue[0].args).toMatchObject({ delta: -7 });
  });

  it('executes the same tool automatically when the mode is off', async () => {
    const campaignId = await armed('Solo Executes');
    h.script({
      text: 'The goblin reels.',
      toolCalls: [{ id: 'c1', name: 'update_character_hp', arguments: { characterId: 1, delta: -7 } }],
      usage: { promptTokens: 6, completionTokens: 4, totalTokens: 10 },
    });
    h.script({ text: 'Done.', usage: { promptTokens: 4, completionTokens: 3, totalTokens: 7 } });

    const res = await h.sendMessage(campaignId, { input: 'I hit it' });
    const hp = (res.body.toolCalls as Array<{ name: string; pendingConfirmation?: boolean }>)
      .find((c) => c.name === 'update_character_hp');
    expect(hp?.pendingConfirmation).toBeFalsy();
    expect(await pending(campaignId)).toHaveLength(0);
  });

  it('tells the model that its changes wait, and that players read its reply only once they are approved', async () => {
    const campaignId = await armed('Honesty Clause');
    await setCollab(campaignId, true);
    h.script({ text: 'She swings.', usage: { promptTokens: 4, completionTokens: 3, totalTokens: 7 } });
    await h.sendMessage(campaignId, { input: 'attack' });

    // That players do not read it before, the server sees to (#2452). It is not asked of the model.
    const received = h.mock.received;
    const system = String(received[received.length - 1]?.system ?? '');
    expect(system).toContain('Collaborative handoff (ACTIVE)');
    expect(system).toContain('The players read your reply only once the DM has approved every change in it.');
  });

  it('survives a pause: resuming does not silently restore full autonomy', async () => {
    const campaignId = await armed('Pause Keeps Mode');
    await setCollab(campaignId, true);

    await request(h.server).post(`/api/v1/campaigns/${campaignId}/ai-dm/pause`).set(dm).send({ paused: true });
    expect((await session(campaignId)).state).toBe('paused');

    await request(h.server).post(`/api/v1/campaigns/${campaignId}/ai-dm/resume`).set(dm);
    // A DM who paused for five minutes must not come back to a seat quietly applying damage on
    // its own again. Pause says nothing about autonomy, so it must not change it.
    expect((await session(campaignId)).state).toBe('collaborative');
  });

  it('survives a change of the AI mode: coming back does not silently restore full autonomy', async () => {
    const campaignId = await armed('Mode Change Keeps Approval');
    await setCollab(campaignId, true);
    for (const mode of ['off', 'co_dm'] as const) {
      expect((await h.configureSeat(campaignId, { mode })).status).toBe(200);
      expect((await h.configureSeat(campaignId, { mode: 'driver' })).status).toBe(200);
      expect(await session(campaignId)).toMatchObject({ collaborative: true, state: 'collaborative' });
    }
    h.script(
      { text: '', toolCalls: [{ id: 'c1', name: 'update_character_hp', arguments: { characterId: 1, delta: -7 } }] },
      { text: 'It staggers.' },
    );
    expect((await h.sendMessage(campaignId, { input: 'I hit it' })).status).toBe(201);
    expect(await pending(campaignId)).toHaveLength(1);
  });

  it('keeps deferring while the seat is stuck, even though the ladder slot shows the stuck state', async () => {
    const campaignId = await armed('Stuck Keeps Mode');
    await setCollab(campaignId, true);

    h.script({ throwError: new Error('provider exploded'), text: '' });
    await h.sendMessage(campaignId, { input: 'attack' });
    const stuck = await session(campaignId);
    expect(stuck.state).toBe('awaiting_players'); // the urgent condition owns the display slot

    // ...but the MODE is still on underneath, so a recovery turn still defers its mechanics.
    h.script({
      text: 'The goblin reels.',
      toolCalls: [{ id: 'c1', name: 'update_character_hp', arguments: { characterId: 1, delta: -7 } }],
      usage: { promptTokens: 6, completionTokens: 4, totalTokens: 10 },
    });
    h.script({ text: 'Recovered.', usage: { promptTokens: 4, completionTokens: 3, totalTokens: 7 } });
    const retried = await h.lever(campaignId, 'nudge');
    expect(retried.status).toBe(201);
    const applied = (retried.body.toolCalls as Array<{ name: string; pendingConfirmation?: boolean }>)
      .find((c) => c.name === 'update_character_hp');
    expect(applied?.pendingConfirmation).toBe(true);
  });

  it('turning the mode off returns the seat to running and to automatic execution', async () => {
    const campaignId = await armed('Mode Off');
    await setCollab(campaignId, true);
    const off = await setCollab(campaignId, false);
    expect(off.status).toBe(200);
    expect(off.body.state).toBe('running');

    // Idempotent both ways.
    expect((await setCollab(campaignId, false)).status).toBe(200);
    expect((await session(campaignId)).state).toBe('running');
  });

  it('records the autonomy change in the durable table log', async () => {
    const campaignId = await armed('Collab Transcript');
    await setCollab(campaignId, true);
    const page = await request(h.server).get(`/api/v1/campaigns/${campaignId}/ai-dm/transcript`).set(dm);
    const controls = (page.body.items as Array<{ kind: string; payload: Record<string, unknown> }>)
      .filter((e) => e.kind === 'control')
      .map((e) => e.payload.control);
    // A player who joins late must be able to SEE that the AI stopped deciding mechanics, not
    // infer it from the fact that damage stopped landing.
    expect(controls).toContain('collaborative');
  });

  describe('every change waits', () => {
    // One port for the hundreds of requests below, instead of a new one for each.
    beforeAll(async () => {
      await h.ctx.app.listen(0, '127.0.0.1');
    });

    const db = () => h.ctx.app.get<DrizzleDb>(DB);
    const api = (method: 'get' | 'post' | 'patch', path: string, body?: object, headers = dm) => {
      const req = request(h.server)[method](`/api/v1/${path}`).set(headers);
      return body ? req.send(body) : req;
    };
    const made = async (path: string, body: object = {}) => {
      const res = await api('post', path, body);
      if (res.status >= 300) throw new Error(`${path}: ${res.status} ${res.text}`);
      return res.body;
    };
    const ask = async (campaignId: number, name: string, args: Record<string, unknown>) => {
      h.script({ text: '', toolCalls: [{ id: 'call_0', name, arguments: args }] }, { text: `The table waits (${name}).` });
      const res = await h.sendMessage(campaignId, { input: `now ${name}` });
      expect(res.status).toBe(201);
      return res.body.toolCalls[0] as { name: string; isError: boolean; proposed: boolean; pendingConfirmation?: boolean };
    };
    const approve = async (campaignId: number, confirmationId: string) =>
      (await api('post', `campaigns/${campaignId}/ai-dm/tool-confirmation`, { action: 'approve', confirmationId })).body;

    /**
     * Bookkeeping that may change while something waits. Everything else is the game. A waiting
     * apply_action marks its preview as kept, and the derivatives are image sizes made in the background.
     */
    const NOT_THE_GAME =
      /^(ai_|audit_log$|notification|sqlite_|server_meta$|settings$|users$|action_pending_resolutions$|attachment_derivatives$|fs_deletion_queue$)/;
    const game = (): Record<string, string> => {
      const tables = db().all<{ name: string }>(sql`select name from sqlite_master where type = 'table' order by name`);
      return Object.fromEntries(
        tables
          .filter(({ name }) => !NOT_THE_GAME.test(name))
          .map(({ name }) => [name, JSON.stringify(db().all(sql.raw(`select * from "${name}"`)))]),
      );
    };
    const changedSince = (before: Record<string, string>): string[] =>
      Object.entries(game()).flatMap(([name, rows]) => (rows === before[name] ? [] : [name]));

    /** Everything the server offers, that writes. */
    const writingTools = () => {
      const seat = { id: 'ai-dm-seat:1', name: 'AI', serverRole: 'user' as const, devRole: 'dm' as const };
      return h.ctx.app.get(McpToolsService).buildToolset(seat).tools.filter((t) => t.mutating);
    };

    it('covers every tool the AI can call, in every situation', () => {
      const tools = writingTools().filter((t) => isDriverToolAllowed(t));
      expect(tools.length).toBeGreaterThan(DRIVER_LIVE_PLAY_TOOL_NAMES.length);
      const runs = new Set<string>();
      for (const profile of ['prep', 'live', 'aftermath', 'downtime'] as const) {
        for (const tool of tools) {
          const ctx = { profile, tool, onLivePlayAllowList: DRIVER_LIVE_PLAY_TOOL_NAMES.includes(tool.name), collaborative: true };
          const { policy } = resolveDriverToolPolicy(ctx);
          if (policy === 'auto') runs.add(tool.name);
          else if (policy === 'deny') expect(['end_encounter', 'remove_combatant']).toContain(tool.name);
          else expect([tool.name, policy]).toEqual([tool.name, tool.proposalCapable ? 'propose' : 'confirm']);
        }
      }
      expect([...runs].sort()).toEqual([...DRIVER_CO_DM_SAFE_TOOLS].sort());
    });

    it('has a verdict for every one of them when the AI runs the game alone', () => {
      const tools = writingTools();
      const names = tools.map((t) => t.name);
      // Nobody decided what becomes of these: add them to DRIVER_ALONE_TOOLS.
      expect(tools.filter((t) => isDriverToolAllowed(t) && !aloneVerdict(t.name)).map((t) => t.name)).toEqual([]);
      // Nothing in the table is misspelt or gone, and the rest is refused.
      expect(Object.values(DRIVER_ALONE_TOOLS).flat().filter((name) => !names.includes(name))).toEqual([]);
      for (const tool of tools.filter((t) => !aloneVerdict(t.name))) {
        expect(isDriverToolAllowed(tool, true)).toBe(false);
        expect([tool.name, resolveDriverToolPolicy({ profile: 'live', tool, onLivePlayAllowList: true }).policy]).toEqual([tool.name, 'deny']);
      }
    });

    it('leaves the game unchanged until a DM approves, then does exactly what was asked', async () => {
      const campaignId = await h.createCampaign('Every Change');
      await h.configureSeat(campaignId, { mode: 'driver', approveChanges: false, tokenBudget: 10_000_000 });
      const ts = '2026-07-27T00:00:00.000Z';
      const [user] = await db()
        .insert(users)
        .values({ username: 'co-dm-player', passwordHash: 'x', serverRole: 'user', createdAt: ts, updatedAt: ts })
        .returning({ id: users.id });
      await db().insert(campaignMembers).values({ campaignId, userId: user.id, role: 'player', createdAt: ts, updatedAt: ts });
      const strike = {
        name: 'Practice Strike',
        kind: 'melee',
        spec: {
          mode: 'save',
          save: { ability: 'DEX', dc: { kind: 'fixed', dc: 1 } },
          cost: { slot: 'action', count: 1 },
          targets: { count: 1, allow: 'any' },
          outcomes: { failure: { damage: [{ flat: 2, type: 'bludgeoning' }] }, success: { halfDamage: true } },
        },
      };
      const mira = await made(`campaigns/${campaignId}/characters`, {
        name: 'Mira',
        stats: { DEX: 10 },
        hpCurrent: 20,
        hpMax: 30,
        spellSlots: { '1': { max: 4, used: 1 } },
        actions: [strike],
        ownerUserId: String(user.id),
      });
      const quest = await made(`campaigns/${campaignId}/quests`, { title: 'Find the bell' });
      const objective = await made(`quests/${quest.id}/objectives`, { text: 'Ask the monk' });
      await made(`quests/${quest.id}/objectives`, { text: 'Ring it' });
      const npc = await made(`campaigns/${campaignId}/npcs`, { name: 'Brother Ode' });
      const faction = await made(`campaigns/${campaignId}/factions`, { name: 'Bell Guild' });
      const place = await made(`campaigns/${campaignId}/locations`, { name: 'Belfry' });
      const rope = await made(`campaigns/${campaignId}/inventory`, { name: 'Rope', qty: 1 });
      await made(`campaigns/${campaignId}/arcs`, { title: 'The bells' });
      await api('get', `campaigns/${campaignId}/treasury`); // The first read creates the empty row.
      expect((await setCollab(campaignId, true)).status).toBe(200);

      const problems: string[] = [];
      const seen = new Set<string>();
      let result: Record<string, any> = {};
      const change = async (name: string, args: Record<string, unknown>): Promise<void> => {
        seen.add(name);
        const before = game();
        const called = await ask(campaignId, name, args);
        const queue = await pending(campaignId);
        if (!called.pendingConfirmation || queue.length !== 1) {
          problems.push(`${name} did not wait: ${JSON.stringify([called, queue.length, h.mock.received.at(-1)?.messages.at(-1)])}`);
          return;
        }
        const early = changedSince(before);
        if (early.length > 0) problems.push(`${name} changed ${early.join(', ')} before it was approved`);
        expect(queue[0]).toMatchObject({ tool: name, args });
        const told = JSON.stringify(h.mock.received.at(-1)?.messages.at(-1));
        if (!told.includes('has NOT happened yet')) problems.push(`${name}: the AI was not told that it waits: ${told}`);
        const answer = await approve(campaignId, queue[0].id);
        if (answer.result?.isError !== false) problems.push(`${name} failed after approval: ${JSON.stringify(answer)}`);
        else {
          if (changedSince(before).length === 0) problems.push(`${name} changed nothing after approval`);
          result = JSON.parse(answer.result.text);
        }
      };

      // Between fights.
      const characterId = mira.id as number;
      await change('check_objective', { questId: quest.id, objectiveId: objective.id, done: true });
      await change('set_npc_disposition', { npcId: npc.id, disposition: 'friendly' });
      await change('set_faction_reputation', { factionId: faction.id, delta: 5 });
      await change('set_location_discovery', { locationId: place.id, status: 'explored' });
      await change('whisper_to_player', { campaignId, recipientUserId: String(user.id), body: 'Only you hear the bell.' });
      await change('add_note', { campaignId, body: 'The bell is cracked.', visibility: 'party_shared' });
      await change('request_check', { campaignId, characterIds: [characterId], checkId: 'save:DEX' });
      const checks = (await api('get', `campaigns/${campaignId}/check-requests`)).body;
      await change('resolve_check_request', { requestId: (checks.items ?? checks)[0].id });
      await change('update_character_hp', { characterId, delta: -5 });
      await change('set_character_conditions', { characterId, add: ['poisoned'] });
      await change('adjust_spell_slots', { characterId, level: 1, delta: 1 });
      await change('short_rest', { campaignId, characterIds: [characterId] });
      await change('long_rest', { campaignId, characterIds: [characterId] });
      await change('award_xp', { campaignId, characterId, amount: 50 });
      await change('level_up_character', { characterId });
      await change('adjust_treasury', { campaignId, delta: { gp: 5 } });
      await change('add_inventory_item', { campaignId, name: 'Lantern', qty: 2 });
      await change('update_inventory_item', { itemId: rope.id, qtyDelta: 1, idempotencyKey: 'rope-1' });
      await change('create_encounter', { campaignId, name: 'Ambush' });
      const encounterId = result.id as number;
      await change('generate_map', { campaignId, kind: 'cave', size: 'small' });
      // The AI may only rename its own encounter and link its own map, so both must be remembered.
      await change('update_encounter', { encounterId, name: 'Ambush at dawn', mapAttachmentId: result.attachmentId });

      // The fight.
      await change('add_combatant', { encounterId, kind: 'monster', name: 'Goblin', hpMax: 7 });
      const fight = async () => (await api('get', `encounters/${encounterId}`)).body;
      const who = async (name: string): Promise<number> =>
        (await fight()).combatants.find((c: { name: string }) => c.name === name).id;
      const goblin = await who('Goblin');
      const hero = await who('Mira');
      await change('reveal_map_region', { encounterId, x: 0, y: 0, w: 50, h: 50 });
      await change('declare_aoe_template', { operation: 'create', encounterId, templateId: 'fire', shape: 'circle', x: 10, y: 10, sizeFt: 20 });
      await change('remove_aoe_template', { encounterId, templateId: 'fire' });
      await change('roll_combatant_initiative', { encounterId, combatantId: goblin, idempotencyKey: 'init-1' });
      await change('roll_initiative', { encounterId });
      await change('begin_encounter', { encounterId });
      await change('set_turn_state', { encounterId, combatantId: goblin, readied: 'Shoots when the door opens' });
      await change('adjust_combatant_resource', { encounterId, combatantId: hero, spellLevel: 1, delta: 1, idempotencyKey: 'slot-1' });
      await change('next_turn', { encounterId });
      await change('undo_turn', { encounterId });
      await change('end_turn', { encounterId });
      await change('update_combatant', { encounterId, combatantId: goblin, hpDelta: -1 });
      await change('resolve_action', { encounterId, actorCombatantId: hero, actionName: strike.name, targetIds: [goblin], commit: true });
      expect((await session(campaignId)).lastUndoableCommit?.chainId).toBe(result.undoToken?.chainId);
      await change('undo_action', { encounterId, actorCombatantId: hero, chainId: result.undoToken?.chainId });
      expect((await session(campaignId)).lastUndoableCommit ?? null).toBeNull();
      const preview = await made(`encounters/${encounterId}/actions/resolve`, { actorCombatantId: hero, actionName: strike.name, targetIds: [goblin] });
      await change('apply_action', { encounterId, chainId: preview.chainId });
      await api('patch', `encounters/${encounterId}/combatants/${hero}`, { hpSet: 0 });
      await change('roll_death_save', { encounterId, combatantId: hero, idempotencyKey: 'death-1' });
      await change('remove_combatant', { encounterId, combatantId: goblin });
      await change('undo_remove_combatant', { encounterId, undoToken: result.undoToken });
      await change('end_encounter', { encounterId });

      // Right after it, when these used to run by themselves.
      await change('apply_encounter_aftermath_xp', { encounterId, amount: 25, characterIds: [characterId] });
      await change('transfer_encounter_aftermath_loot', { encounterId, transferCoins: { gp: 3 } });
      await change('update_encounter_aftermath_quest', { encounterId, questId: quest.id, objectiveIndex: 1, objectiveCompleted: true });
      await change('update_encounter_aftermath_beat', { encounterId, title: 'The ambush failed' });
      await change('add_encounter_aftermath_timeline_event', { encounterId, title: 'Ambush at dawn' });
      await change('award_xp', { campaignId, characterId, amount: 10 });
      await change('adjust_treasury', { campaignId, delta: { gp: 1 } });
      await change('add_inventory_item', { campaignId, name: 'Goblin bow' });

      expect(problems).toEqual([]);
      // Not run here: one needs a rule pack, the other another rule system.
      const elsewhere = ['commit_encounter', 'set_escalation_die', 'add_session_recap', ...DRIVER_CO_DM_SAFE_TOOLS];
      expect([...seen].sort()).toEqual(DRIVER_LIVE_PLAY_TOOL_NAMES.filter((n) => !elsewhere.includes(n)).sort());
    }, 120_000);

    it('tells the AI the ids of an approved encounter and map, so it can use them for the next message', async () => {
      const campaignId = await armed('Approved Ids');
      await setCollab(campaignId, true);
      const script = (name: string, args: Record<string, unknown>) => ({ text: '', toolCalls: [{ id: name, name, arguments: args }] });
      h.script(script('create_encounter', { campaignId, name: 'Ambush' }), script('generate_map', { campaignId, kind: 'cave', size: 'small' }), {
        text: 'Waiting.',
      });
      await h.sendMessage(campaignId, { input: 'Prepare an ambush with a map.' });
      for (const { id } of await pending(campaignId)) expect((await approve(campaignId, id)).result.isError).toBe(false);

      h.mock.clearReceived();
      h.script({ text: 'Both are ready.' });
      await h.sendMessage(campaignId, { input: 'Is it ready?' });
      // Only what the model was sent may be used here.
      const notes = h.mock.received[0].messages.map((m) => m.content ?? '').find((c) => c.includes('What became of the changes')) ?? '';
      expect(notes).not.toContain('stopped early');
      const idIn = (tool: string, key: string): number =>
        Number(new RegExp(`- ${tool}: approved by the DM, and done[^]*?\\W${key}\\W+(\\d+)`).exec(notes)?.[1]);
      const encounterId = idIn('create_encounter', 'encounterId');
      const mapAttachmentId = idIn('generate_map', 'attachmentId');
      expect(await ask(campaignId, 'update_encounter', { encounterId, mapAttachmentId })).toMatchObject({ pendingConfirmation: true });
      expect((await approve(campaignId, (await pending(campaignId))[0].id)).result.isError).toBe(false);
      expect((await api('get', `encounters/${encounterId}`)).body).toMatchObject({ name: 'Ambush', mapAttachmentId });
    });

    it('files a session recap as a proposal instead of saving it', async () => {
      const campaignId = await armed('Recap');
      await setCollab(campaignId, true);
      const called = await ask(campaignId, 'add_session_recap', { campaignId, recap: 'They rang the bell.', propose: false });
      expect(called).toMatchObject({ isError: false, proposed: true });
      expect((await api('get', `campaigns/${campaignId}/sessions`)).body).toHaveLength(0);
      const [filed] = (await api('get', `campaigns/${campaignId}/proposals`)).body;
      expect(JSON.stringify(filed)).toContain('They rang the bell.');
      // The AI waits for the answer.
      expect((await api('post', `proposals/${filed.id}/reject`)).status).toBe(201);

      await setCollab(campaignId, false);
      expect(await ask(campaignId, 'add_session_recap', { campaignId, recap: 'They rang it twice.' })).toMatchObject({ proposed: false });
      expect((await api('get', `campaigns/${campaignId}/sessions`)).body).toHaveLength(1);
    });

    it('shows the AI\'s own rolls to the DM only', async () => {
      const campaignId = await armed('Quiet Dice');
      const labels = async (headers = dm): Promise<string[]> =>
        (await api('get', `campaigns/${campaignId}/rolls`, undefined, headers)).body.map((r: { label: string }) => r.label);
      await ask(campaignId, 'roll_dice', { campaignId, expr: '1d20', label: 'open' });
      await setCollab(campaignId, true);
      await ask(campaignId, 'roll_dice', { campaignId, expr: '1d20', label: 'quiet', visibility: 'party_shared' });
      expect(await labels(player)).toEqual(['open']);
      expect(await labels()).toEqual(['quiet', 'open']);
    });

    it('gives a call with wrong arguments back to the AI instead of asking the DM', async () => {
      const campaignId = await armed('Wrong Arguments');
      await setCollab(campaignId, true);
      expect(await ask(campaignId, 'update_character_hp', { characterId: 1, hpDelta: -7 })).toMatchObject({ isError: true });
      expect(JSON.stringify(h.mock.received.at(-1)?.messages)).toContain('Fix them and try again');
      expect(await pending(campaignId)).toHaveLength(0);
    });

    const fight = async (campaignId: number): Promise<void> => {
      const { id } = await made(`campaigns/${campaignId}/encounters`, { name: 'Short fight' });
      await made(`encounters/${id}/combatants`, { kind: 'monster', name: 'Rat', hpMax: 1 });
      await made(`encounters/${id}/roll-initiative`);
      await made(`encounters/${id}/start`);
      await made(`encounters/${id}/end`);
    };

    it('still runs loot that was approved after the 30 minutes', async () => {
      const campaignId = await armed('Late Loot');
      await setCollab(campaignId, true);
      await fight(campaignId);
      expect(await ask(campaignId, 'adjust_treasury', { campaignId, delta: { gp: 7 } })).toMatchObject({ pendingConfirmation: true });
      await db().update(encounters).set({ endedAt: new Date(Date.now() - 31 * 60_000).toISOString() });
      const answer = await approve(campaignId, (await pending(campaignId))[0].id);
      expect(answer.result).toMatchObject({ isError: false });
      expect((await api('get', `campaigns/${campaignId}/treasury`)).body.gp).toBe(7);
    });

    it('still runs what waited because of the mode when it is off again and another fight has ended (#2303)', async () => {
      const campaignId = await armed('Loot After Switching Off');
      await setCollab(campaignId, true);
      await fight(campaignId);
      expect(await ask(campaignId, 'adjust_treasury', { campaignId, delta: { gp: 7 } })).toMatchObject({ pendingConfirmation: true });
      await setCollab(campaignId, false);
      await fight(campaignId);
      const answer = await approve(campaignId, (await pending(campaignId))[0].id);
      expect(answer.result).toMatchObject({ isError: false });
      expect((await api('get', `campaigns/${campaignId}/treasury`)).body.gp).toBe(7);
    });

    it('still refuses what waited without the mode once another fight has ended, also when the mode is on by then', async () => {
      const campaignId = await armed('Window Rule');
      const place = await made(`campaigns/${campaignId}/locations`, { name: 'The crypt' });
      await fight(campaignId);
      expect(await ask(campaignId, 'set_location_discovery', { locationId: place.id, status: 'explored' })).toMatchObject({ pendingConfirmation: true });
      await setCollab(campaignId, true);
      await fight(campaignId);
      const answer = await approve(campaignId, (await pending(campaignId))[0].id);
      expect(answer.result).toMatchObject({ isError: true, text: expect.stringContaining('no longer active') });
      expect((await api('get', `locations/${place.id}`)).body.status).toBe('unexplored');
    });
  });
});
