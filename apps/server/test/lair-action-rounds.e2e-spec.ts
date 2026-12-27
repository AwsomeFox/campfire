import request from 'supertest';
import { eq } from 'drizzle-orm';
import type { Combatant, Encounter, EncounterEvent, EncounterWithCombatants, TurnWorkspace } from '@campfire/schema';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { DB, type DrizzleDb } from '../src/db/db.module';
import { encounterEvents, encounters, ruleEntries, rulePacks } from '../src/db/schema';
import { CampaignEventsService } from '../src/modules/events/campaign-events.service';
import { ActionResolverService } from '../src/modules/encounters/action-resolver.service';
import { closeTestApp, createTestAppNoDevAuth, type TestAppContext } from './test-app';

const PASSWORD = 'lair-password-1';
type Fight = { id: number; ids: Record<string, number> };
/** [name, initiative]; the creature called Dragon has lair actions. */
type Roster = Array<[string, number]>;

/** A lair action comes on initiative count 20 of every round and loses ties (#2544). */
describe('lair actions in every round (e2e, REST + MCP)', () => {
  let ctx: TestAppContext;
  let db: DrizzleDb;
  let campaignId: number;
  let dragonEntryId: number;
  let mcp: Client;
  const tokens = { dm: '', player: '' };

  const rest = async <T>(method: 'get' | 'post' | 'patch' | 'delete', path: string, body?: object, who: 'dm' | 'player' = 'dm'): Promise<T> => {
    const res = await request(ctx.app.getHttpServer())[method](`/api/v1${path}`).set('Authorization', `Bearer ${tokens[who]}`).send(body);
    if (res.status >= 300) throw new Error(`${res.status} ${JSON.stringify(res.body)}`);
    return res.body as T;
  };
  const tool = async <T>(name: string, args: Record<string, unknown>): Promise<T> => {
    const res = (await mcp.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
    if (res.isError) throw new Error(res.content[0].text);
    return JSON.parse(res.content[0].text) as T;
  };

  /** "1 Lair", "2 Wolf": the round and who has the turn. */
  const where = (e: EncounterWithCombatants): string =>
    `${e.round} ${e.turnPhase === 'lair' ? 'Lair' : (e.combatants.find((c) => c.id === e.currentCombatantId)?.name ?? '-')}`;
  const read = (f: Fight) => rest<EncounterWithCombatants>('get', `/encounters/${f.id}`);
  const now = async (f: Fight) => where(await read(f));
  const next = async (f: Fight) => where(await rest<EncounterWithCombatants>('post', `/encounters/${f.id}/next-turn`));
  const undo = async (f: Fight) => where(await rest<EncounterWithCombatants>('post', `/encounters/${f.id}/undo-turn`));
  const advance = async (f: Fight, times: number): Promise<string[]> => {
    const seen: string[] = [];
    for (let i = 0; i < times; i++) seen.push(await next(f));
    return seen;
  };
  const patch = (f: Fight, name: string, body: object) => rest('patch', `/encounters/${f.id}/combatants/${f.ids[name]}`, body);
  const kill = (f: Fight, name: string) => patch(f, name, { hpDelta: -20 });
  const turnOf = (f: Fight, who: 'dm' | 'player' = 'dm') => rest<TurnWorkspace>('get', `/encounters/${f.id}/turn`, undefined, who);
  const join = async (f: Fight, name: string, initiative: number): Promise<void> => {
    const c = await rest<Combatant>('post', `/encounters/${f.id}/combatants`, {
      kind: 'monster', name, hpMax: 20, ...(name === 'Dragon' ? { ruleEntryId: dragonEntryId } : {}),
    });
    f.ids[name] = c.id;
    await patch(f, name, { initiative });
  };
  let live: Fight | null = null;
  const start = async (roster: Roster, before?: (f: Fight) => Promise<unknown>): Promise<Fight> => {
    const { id } = await rest<{ id: number }>('post', `/campaigns/${campaignId}/encounters`, { name: 'Lair fight', hidden: false });
    const f: Fight = { id, ids: {} };
    for (const [name, initiative] of roster) await join(f, name, initiative);
    await before?.(f);
    await rest('post', `/encounters/${id}/start`);
    live = f;
    return f;
  };

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    await ctx.app.listen(0);
    const server = ctx.app.getHttpServer();
    const dm = request.agent(server);
    await dm.post('/api/v1/auth/setup').send({ username: 'lair-dm', password: PASSWORD });
    tokens.dm = (await dm.post('/api/v1/tokens').send({ name: 'dm', scope: 'dm', writeScope: 'direct' })).body.token;
    const playerId = (await dm.post('/api/v1/users').send({ username: 'lair-player', password: PASSWORD, serverRole: 'user' })).body.id;
    const player = request.agent(server);
    await player.post('/api/v1/auth/login').send({ username: 'lair-player', password: PASSWORD });
    tokens.player = (await player.post('/api/v1/tokens').send({ name: 'player', scope: 'player', writeScope: 'direct' })).body.token;
    mcp = new Client({ name: 'lair-dm', version: '0.0.1' });
    await mcp.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${tokens.dm}` } },
      }),
    );
    db = ctx.app.get<DrizzleDb>(DB);
    const ts = new Date().toISOString();
    const [pack] = await db.insert(rulePacks).values({ slug: 'open5e-srd', name: 'Open5e', installedAt: ts }).returning();
    const [entry] = await db
      .insert(ruleEntries)
      .values({
        packId: pack.id, slug: 'lair-dragon', type: 'monster', name: 'Lair Dragon', createdAt: ts, updatedAt: ts,
        dataJson: JSON.stringify({ lairActions: [{ name: 'Tremor', desc: 'The ground shakes.' }], legendaryActions: [{ name: 'Detect', desc: 'Looks.' }] }),
      })
      .returning();
    dragonEntryId = entry.id;
    campaignId = (await rest<{ id: number }>('post', '/campaigns', { name: 'Lair', ruleSystem: 'open5e-srd' })).id;
    await rest('post', `/campaigns/${campaignId}/members`, { userId: playerId, role: 'player' });
  });
  afterEach(async () => {
    if (live) await rest('post', `/encounters/${live.id}/end`);
    live = null;
  });
  afterAll(async () => {
    await mcp.close();
    await closeTestApp(ctx);
  });

  it.each<[string, Roster, string, string[]]>([
    ['leads each round when nobody has 20', [['Dragon', 15], ['Wolf', 10]], '1 Lair', ['1 Dragon', '1 Wolf', '2 Lair', '2 Dragon', '2 Wolf', '3 Lair', '3 Dragon']],
    ['comes between, after a tie at 20', [['Wolf', 25], ['Elf', 20], ['Dragon', 15]], '1 Wolf', ['1 Elf', '1 Lair', '1 Dragon', '2 Wolf', '2 Elf', '2 Lair', '2 Dragon', '3 Wolf']],
    ['ends each round when everybody has 20', [['Dragon', 25], ['Wolf', 20]], '1 Dragon', ['1 Wolf', '1 Lair', '2 Dragon', '2 Wolf', '2 Lair', '3 Dragon']],
  ])('%s', async (_what, roster, first, order) => {
    const f = await start(roster);
    expect(await now(f)).toBe(first);
    expect(await advance(f, order.length)).toEqual(order);
    const back = [first, ...order].reverse().slice(1);
    const seen: string[] = [];
    for (let i = 0; i < back.length; i++) seen.push(await undo(f));
    expect(seen).toEqual(back);
    await expect(undo(f)).rejects.toThrow('There is no saved turn to go back to');
  });

  it('comes when the last creature at 20 or higher is dead', async () => {
    const f = await start([['Elf', 25], ['Wolf', 21], ['Dragon', 15]]);
    await kill(f, 'Wolf');
    expect(await advance(f, 5)).toEqual(['1 Lair', '1 Dragon', '2 Elf', '2 Lair', '2 Dragon']);
    await kill(f, 'Elf');
    expect(await advance(f, 3)).toEqual(['3 Lair', '3 Dragon', '4 Lair']);
    const log = await rest<EncounterEvent[]>('get', `/encounters/${f.id}/events`);
    const skipped = log.filter((e) => e.detail === 'skipped (down)').map((e) => `${e.round} ${e.actor}`);
    expect(skipped.sort()).toEqual(['1 Wolf', '2 Wolf', '3 Elf', '3 Wolf', '4 Elf', '4 Wolf']);
    expect(log.filter((e) => e.type === 'turn' && e.actor === 'Lair').map((e) => e.round).sort()).toEqual([1, 2, 3, 4]);
  });

  it('stops with the last creature that has lair actions', async () => {
    const f = await start([['Elf', 25], ['Dragon', 22], ['Wolf', 15]]);
    await kill(f, 'Dragon');
    expect(await advance(f, 3)).toEqual(['1 Wolf', '2 Elf', '2 Wolf']);
    await patch(f, 'Dragon', { hpDelta: 20 });
    expect(await advance(f, 4)).toEqual(['3 Elf', '3 Dragon', '3 Lair', '3 Wolf']);
  });

  it('comes once when creatures move past count 20 during the round, and undo goes back the same way', async () => {
    const f = await start([['Elf', 25], ['Wolf', 22], ['Dragon', 15], ['Rat', 5]]);
    // Delayed by the DM before it acted.
    await rest('post', `/encounters/${f.id}/combatants/${f.ids.Wolf}/reorder`, { afterCombatantId: f.ids.Dragon });
    expect(await advance(f, 5)).toEqual(['1 Lair', '1 Dragon', '1 Wolf', '1 Rat', '2 Elf']);
    // The creature on turn is moved below 20 before the lair action.
    await patch(f, 'Elf', { initiative: 1 });
    expect(await advance(f, 2)).toEqual(['2 Lair', '2 Dragon']);
    // And one is moved above 20 after it.
    await patch(f, 'Dragon', { initiative: 23 });
    expect(await advance(f, 5)).toEqual(['2 Wolf', '2 Rat', '2 Elf', '3 Dragon', '3 Lair']);
    expect([await undo(f), await undo(f), await undo(f), await undo(f)]).toEqual(['3 Dragon', '2 Elf', '2 Rat', '2 Wolf']);
    expect([await undo(f), await undo(f), await undo(f)]).toEqual(['2 Dragon', '2 Lair', '2 Elf']);
    expect(await next(f)).toBe('2 Lair');
  });

  it('goes back to a creature that died on its own turn, with nothing counted twice', async () => {
    const f = await start([['Elf', 25], ['Wolf', 21], ['Dragon', 15], ['Rat', 5]]);
    const hexed = { id: 'c1', name: 'Hexed', timing: 'end-of-turn', durationRounds: 9, roundsRemaining: 9, stacks: 1, custom: true };
    for (const name of ['Elf', 'Wolf']) await patch(f, name, { conditionInstances: [hexed] });
    const rounds = async () => (await read(f)).combatants.slice(0, 2).map((c) => c.conditionInstances[0].roundsRemaining);
    expect(await next(f)).toBe('1 Wolf');
    await kill(f, 'Wolf');
    expect(await next(f)).toBe('1 Lair');
    expect(await rounds()).toEqual([8, 8]);
    expect(await undo(f)).toBe('1 Wolf');
    expect(await rounds()).toEqual([8, 9]);
    expect(await next(f)).toBe('1 Lair');
    expect(await rounds()).toEqual([8, 8]);
    // The first creature of the fight is dead too: there is still a way back to its turn.
    await kill(f, 'Elf');
    expect([await undo(f), await undo(f)]).toEqual(['1 Wolf', '1 Elf']);
    expect(await rounds()).toEqual([9, 9]);
    expect((await turnOf(f)).canUndoTurn).toBe(false);
  });

  /** One timer that ticks at the start of each turn and one that ticks at its end. */
  const startWithTimers = (roster: Roster): Promise<Fight> =>
    start(roster, async (f) => {
      const conditionInstances = ['start-of-turn', 'end-of-turn'].map((timing) => ({
        id: timing, name: timing, timing, durationRounds: 9, roundsRemaining: 9, stacks: 1, custom: true,
      }));
      for (const [name] of roster) await patch(f, name, { conditionInstances });
    });
  /** Who has the turn, and how often the timers of each creature ticked: "1 Rat | Elf 1/1, Rat 1/0" is start/end. */
  const ticks = async (f: Fight): Promise<string> => {
    const e = await read(f);
    const ticked = (c: Combatant, timing: string) => 9 - c.conditionInstances.find((i) => i.id === timing)!.roundsRemaining!;
    return `${where(e)} | ${e.combatants.map((c) => `${c.name} ${ticked(c, 'start-of-turn')}/${ticked(c, 'end-of-turn')}`).join(', ')}`;
  };
  /** Goes on, and gives the state before each step, the latest first: what undo has to show again. */
  const recordWhile = async (f: Fight, steps: Array<() => Promise<unknown>>): Promise<string[]> => {
    const seen: string[] = [];
    for (const step of steps) {
      seen.unshift(await ticks(f));
      await step();
    }
    return seen;
  };
  const undoAll = async (f: Fight, times: number): Promise<string[]> => {
    const seen: string[] = [];
    for (let i = 0; i < times; i++) {
      await undo(f);
      seen.push(await ticks(f));
    }
    return seen;
  };

  it.each<[string, Roster, string, number]>([
    ['on its own turn above 20', [['Elf', 25], ['Dragon', 22], ['Rat', 5]], 'Dragon', 1],
    ['on its own turn below 20', [['Elf', 25], ['Dragon', 15], ['Rat', 5]], 'Dragon', 2],
    ['on the turn of another creature', [['Elf', 25], ['Dragon', 15], ['Rat', 5]], 'Rat', 3],
  ])('undoes the turns of a fight in which the only creature with lair actions died %s', async (_what, roster, onTurn, turns) => {
    const f = await startWithTimers(roster);
    const before = await recordWhile(f, Array.from({ length: turns }, () => () => next(f)));
    expect(await now(f)).toBe(`1 ${onTurn}`);
    await kill(f, 'Dragon');
    // Into the next round, in which another creature dies on its own turn.
    const after = await recordWhile(f, [() => next(f), ...(onTurn === 'Rat' ? [] : [() => next(f)]), async () => { await kill(f, 'Elf'); await next(f); }]);
    const end = await ticks(f);
    expect(end).toContain('2 Rat');
    const back = [...after, ...before];
    expect(await undoAll(f, back.length)).toEqual(back);
    expect((await turnOf(f)).canUndoTurn).toBe(false);
    await expect(undo(f)).rejects.toThrow('There is no saved turn to go back to');
  });

  it('counts each turn once when it goes on after undoing the death of the only creature with lair actions', async () => {
    const f = await startWithTimers([['Elf', 25], ['Dragon', 22], ['Rat', 5]]);
    await next(f);
    await kill(f, 'Dragon');
    await next(f);
    expect(await ticks(f)).toBe('1 Rat | Elf 1/1, Dragon 1/1, Rat 1/0');
    await undoAll(f, 2);
    expect(await advance(f, 2)).toEqual(['1 Rat', '2 Elf']);
    expect(await ticks(f)).toBe('2 Elf | Elf 2/1, Dragon 0/0, Rat 1/1');
  });

  it.each<[string, string[], string[]]>([
    ['one that acted right after the lair action', ['Rat'], ['1 Lair | Elf 1/1, Wolf 1/1, Dragon 0/0', '1 Wolf | Elf 1/1, Wolf 1/0, Dragon 0/0', '1 Elf | Elf 1/0, Wolf 0/0, Dragon 0/0']],
    ['one that acted before it', ['Wolf'], ['1 Rat | Elf 1/1, Rat 1/0, Dragon 0/0', '1 Lair | Elf 1/1, Rat 0/0, Dragon 0/0', '1 Elf | Elf 1/0, Rat 0/0, Dragon 0/0']],
    ['those on both sides of it', ['Rat', 'Wolf'], ['1 Lair | Elf 1/1, Dragon 0/0', '1 Elf | Elf 1/0, Dragon 0/0']],
  ])('undoes past the turn of a creature that was removed since: %s', async (_what, gone, back) => {
    const f = await startWithTimers([['Elf', 25], ['Wolf', 21], ['Rat', 19], ['Dragon', 15]]);
    await advance(f, 4);
    for (const name of gone) await rest('delete', `/encounters/${f.id}/combatants/${f.ids[name]}`);
    const end = await ticks(f);
    expect(await undoAll(f, back.length)).toEqual(back);
    expect((await turnOf(f)).canUndoTurn).toBe(false);
    await advance(f, back.length);
    expect(await ticks(f)).toBe(end);
  });

  it('undoes past a creature that was removed on its own turn', async () => {
    const f = await startWithTimers([['Elf', 25], ['Wolf', 21], ['Rat', 19], ['Dragon', 15]]);
    await advance(f, 3);
    await rest('delete', `/encounters/${f.id}/combatants/${f.ids.Rat}`);
    expect(await now(f)).toBe('1 Dragon');
    expect((await undoAll(f, 3)).map((t) => t.replace(/, Dragon.*/, ''))).toEqual(['1 Lair | Elf 1/1, Wolf 1/1', '1 Wolf | Elf 1/1, Wolf 1/0', '1 Elf | Elf 1/0, Wolf 0/0']);
  });

  // No creature here has lair actions: undo works the same way in every fight.
  it('goes back to a creature that died on its own turn in a fight without lair actions', async () => {
    const f = await startWithTimers([['Elf', 25], ['Wolf', 21], ['Rat', 5]]);
    const back = await recordWhile(f, [
      () => next(f),
      async () => { await kill(f, 'Wolf'); await next(f); },
      () => next(f),
      async () => { await kill(f, 'Elf'); await next(f); },
    ]);
    const end = await ticks(f);
    expect(end).toBe('2 Rat | Elf 2/2, Wolf 1/1, Rat 2/1');
    const undone = await tool<EncounterWithCombatants>('undo_turn', { encounterId: f.id });
    expect([where(undone), await ticks(f)]).toEqual(['2 Elf', back[0]]);
    expect(await undoAll(f, 3)).toEqual(back.slice(1));
    expect((await turnOf(f)).canUndoTurn).toBe(false);
    await expect(undo(f)).rejects.toThrow('There is no saved turn to go back to');
    await advance(f, 2);
    expect(await ticks(f)).toBe('2 Rat | Elf 1/1, Wolf 0/0, Rat 2/1');
  });

  it('goes back the way the fight came after the creature with lair actions was removed', async () => {
    const f = await startWithTimers([['Elf', 25], ['Dragon', 22], ['Rat', 5]]);
    await rest('delete', `/encounters/${f.id}/combatants/${f.ids.Dragon}`);
    const back = await recordWhile(f, [() => next(f), () => next(f), async () => { await kill(f, 'Elf'); await next(f); }]);
    expect(await undoAll(f, 3)).toEqual(back);
    expect((await turnOf(f)).canUndoTurn).toBe(false);
  });

  it('goes back in the order of play when creatures were moved since', async () => {
    const f = await startWithTimers([['Elf', 25], ['Wolf', 21], ['Rat', 5]]);
    const back = await recordWhile(f, [() => next(f), () => next(f)]);
    await patch(f, 'Elf', { initiative: 1 });
    expect((await undoAll(f, 2)).map((t) => t.slice(0, 6))).toEqual(back.map((t) => t.slice(0, 6)));
    expect((await turnOf(f)).canUndoTurn).toBe(false);
  });

  it.each<[string, Roster, string]>([
    ['with', [['Elf', 25], ['Wolf', 21], ['Dragon', 15]], '2 Elf'],
    ['without', [['Elf', 25], ['Wolf', 21], ['Rat', 5]], '2 Elf'],
  ])('gives back the timers of the turn that began when a creature was removed on its own, in a fight %s lair actions', async (_what, roster, after) => {
    const f = await startWithTimers(roster);
    const last = roster[2][0];
    while ((await now(f)) !== `1 ${last}`) await next(f);
    const before = (await ticks(f)).replace(/, (Rat|Dragon) .*/, '');
    const { undoToken } = await rest<{ undoToken: string }>('delete', `/encounters/${f.id}/combatants/${f.ids[last]}`);
    expect(await ticks(f)).toBe(`${after} | Elf 2/1, Wolf 1/1`);
    // The log says whose turn it is now, and no longer when the creature is put back.
    const turns = async () => (await rest<EncounterEvent[]>('get', `/encounters/${f.id}/events`)).filter((e) => e.type === 'turn').map((e) => `${e.round} ${e.actor}`);
    expect((await turns()).pop()).toBe('2 Elf');
    await rest('post', `/encounters/${f.id}/combatants/undo-remove`, { undoToken });
    expect((await ticks(f)).replace(/, (Rat|Dragon) .*/, '')).toBe(before);
    expect((await turns()).pop()).toBe(`1 ${last}`);
    await rest('delete', `/encounters/${f.id}/combatants/${f.ids[last]}`);
    // Past the turn of the one that has left.
    expect(await undoAll(f, 1)).toEqual([last === 'Rat' ? '1 Wolf | Elf 1/1, Wolf 1/0' : '1 Lair | Elf 1/1, Wolf 1/1']);
  });

  it.each(['next turn', 'removal'])('gives back the used legendary actions when a new round is undone: %s', async (how) => {
    const f = await start([['Elf', 25], ['Dragon', 22], ['Rat', 5]]);
    const legendary = async () => (await read(f)).combatants.find((c) => c.name === 'Dragon')!.legendaryActions!.used;
    const spend = () => rest('post', `/encounters/${f.id}/combatants/${f.ids.Dragon}/turn-state`, { useSlot: 'legendary' });
    await advance(f, 3);
    expect(await now(f)).toBe('1 Rat');
    await spend();
    if (how === 'removal') await rest('delete', `/encounters/${f.id}/combatants/${f.ids.Rat}`);
    else await next(f);
    expect([await now(f), await legendary()]).toEqual(['2 Elf', 0]);
    // One more in the new round stays used, like everything else that was done in the turn.
    await spend();
    expect([await undo(f), await legendary()]).toEqual([how === 'removal' ? '1 Lair' : '1 Rat', 2]);
    expect([await next(f), await legendary()]).toEqual(['2 Elf', 0]);
    expect([await undo(f), await legendary()]).toEqual([how === 'removal' ? '1 Lair' : '1 Rat', 2]);
  });

  it('goes back past a fight that was ended and opened again', async () => {
    const f = await start([['Dragon', 15], ['Wolf', 10]]);
    await advance(f, 3);
    expect(await now(f)).toBe('2 Lair');
    await rest('post', `/encounters/${f.id}/end`);
    await rest('post', `/encounters/${f.id}/reopen`);
    expect(await now(f)).toBe('2 Dragon');
    expect([await undo(f), await undo(f)]).toEqual(['2 Lair', '1 Wolf']);
  });

  /** Rewrites the stored turns to the form of version 0.19: where each advance led to, not where it came from. */
  const storeAsOldVersion = async (f: Fight, to: string[], resume: string | null = null): Promise<void> => {
    const rows = (await db.select().from(encounterEvents).where(eq(encounterEvents.encounterId, f.id)).orderBy(encounterEvents.id))
      .filter((r) => r.metadataJson?.includes('turnTickSnapshot'));
    expect(rows).toHaveLength(to.length);
    for (const [i, row] of rows.entries()) {
      const metadata = JSON.parse(row.metadataJson!) as { turnTickSnapshot: Record<string, unknown> };
      const [round, name] = to[i].split(' ');
      const snapshot = { ...metadata.turnTickSnapshot };
      delete snapshot.from;
      Object.assign(snapshot, {
        toRound: Number(round), toPhase: name === 'Lair' ? 'lair' : 'combatant',
        toCurrentCombatantId: f.ids[name] ?? null, toLairResumeCombatantId: name === 'Lair' && resume ? f.ids[resume] : null,
      });
      await db.update(encounterEvents).set({ metadataJson: JSON.stringify({ ...metadata, turnTickSnapshot: snapshot }) }).where(eq(encounterEvents.id, row.id));
    }
  };

  it('undoes turns that were stored before the update', async () => {
    const f = await startWithTimers([['Elf', 25], ['Wolf', 21], ['Rat', 5], ['Dragon', 3]]);
    const back = await recordWhile(f, Array.from({ length: 7 }, () => () => next(f)));
    expect(back[0]).toMatch(/^2 Wolf/);
    await storeAsOldVersion(f, [...back].reverse().map((t) => t.split(' | ')[0]).slice(1).concat(await now(f)), 'Rat');
    expect(await undoAll(f, 7)).toEqual(back);
    expect((await turnOf(f)).canUndoTurn).toBe(false);
  });

  it('finds the right round in turns stored before the update when the creature that opened it was removed', async () => {
    const f = await start([['Elf', 25], ['Wolf', 21], ['Rat', 5]]);
    await storeAsOldVersion(f, await advance(f, 4));
    expect(await now(f)).toBe('2 Wolf');
    await rest('delete', `/encounters/${f.id}/combatants/${f.ids.Elf}`);
    expect(await undo(f)).toBe('1 Rat');
    expect(await next(f)).toBe('2 Wolf');
    // The Rat did not open a round, so its removal changes none.
    await undo(f);
    await rest('delete', `/encounters/${f.id}/combatants/${f.ids.Rat}`);
    expect(await now(f)).toBe('2 Wolf');
    expect(await undo(f)).toBe('1 Wolf');
  });

  it('goes back to nobody, not to a lair action, in turns stored before the update', async () => {
    const f = await start([['Elf', 25], ['Wolf', 21]]);
    const seen = await advance(f, 1);
    for (const name of ['Elf', 'Wolf']) await kill(f, name);
    seen.push(await next(f));
    await patch(f, 'Wolf', { hpDelta: 20 });
    seen.push(await next(f));
    expect(seen).toEqual(['1 Wolf', '2 -', '2 Wolf']);
    await storeAsOldVersion(f, seen);
    expect([await undo(f), await undo(f), await undo(f)]).toEqual(['2 -', '1 Wolf', '1 Elf']);
  });

  it('goes back to the lair action during which everybody died', async () => {
    const f = await startWithTimers([['Elf', 25], ['Dragon', 15]]);
    const back = await recordWhile(f, [() => next(f), async () => { await kill(f, 'Elf'); await kill(f, 'Dragon'); await next(f); }]);
    expect(await undoAll(f, 2)).toEqual(back);
  });

  it('names who acts after the lair action, also when that changes during it', async () => {
    const f = await start([['Elf', 25], ['Wolf', 15], ['Dragon', 10]]);
    expect(await next(f)).toBe('1 Lair');
    const named = async () => {
      const [listed] = await rest<Encounter[]>('get', `/campaigns/${campaignId}/encounters?status=running`);
      const ids = [listed, await read(f), await tool<EncounterWithCombatants>('get_encounter', { encounterId: f.id })].map((e) => e.lairResumeCombatantId);
      return [...new Set(ids)];
    };
    expect(await named()).toEqual([f.ids.Wolf]);
    await kill(f, 'Wolf');
    expect(await named()).toEqual([f.ids.Dragon]);
    await join(f, 'Bat', 18);
    expect(await named()).toEqual([f.ids.Bat]);
    expect(await next(f)).toBe('1 Bat');
    expect(await named()).toEqual([null]);
  });

  it('comes once when creatures join or leave during the round', async () => {
    const f = await start([['Elf', 25], ['Dragon', 15]]);
    await join(f, 'Wolf', 21);
    expect(await advance(f, 2)).toEqual(['1 Wolf', '1 Lair']);
    // Between the lair action and the dragon that was to act next.
    await join(f, 'Rat', 18);
    expect((await turnOf(f)).next?.name).toBe('Rat');
    expect(await advance(f, 3)).toEqual(['1 Rat', '1 Dragon', '2 Elf']);
    // Each creature is removed on its own turn, or is the one after the lair action.
    const remove = (name: string) => rest<{ undoToken: string }>('delete', `/encounters/${f.id}/combatants/${f.ids[name]}`);
    expect(await next(f)).toBe('2 Wolf');
    const { undoToken } = await remove('Wolf');
    expect(await now(f)).toBe('2 Lair');
    await rest('post', `/encounters/${f.id}/combatants/undo-remove`, { undoToken });
    expect(await now(f)).toBe('2 Wolf');
    expect(await next(f)).toBe('2 Lair');
    await remove('Rat');
    expect(await now(f)).toBe('2 Lair');
    expect(await advance(f, 3)).toEqual(['2 Dragon', '3 Elf', '3 Wolf']);
    await remove('Dragon');
    expect(await advance(f, 2)).toEqual(['4 Elf', '4 Wolf']);
    // Count 20 has passed when this one arrives, so its first lair action is in the next round.
    await join(f, 'Rat', 10);
    expect(await next(f)).toBe('4 Rat');
    await join(f, 'Dragon', 3);
    expect(await advance(f, 4)).toEqual(['4 Dragon', '5 Elf', '5 Wolf', '5 Lair']);
  });

  it('keeps timed effects, legendary actions, the live event, the log and the audit log in step', async () => {
    const f = await start([['Dragon', 15], ['Wolf', 10]]);
    const live: Array<{ round?: number; currentCombatantId?: number | null }> = [];
    const sub = ctx.app.get(CampaignEventsService).streamFor(campaignId).subscribe((e) => {
      if (e.type === 'encounter.turn_changed') live.push({ round: e.round, currentCombatantId: e.currentCombatantId });
    });
    const legendary = async () => (await read(f)).combatants.find((c) => c.name === 'Dragon')!.legendaryActions!.used;
    const rounds = async () => (await read(f)).combatants.find((c) => c.name === 'Dragon')!.conditionInstances[0]?.roundsRemaining ?? 0;
    await patch(f, 'Dragon', {
      conditionInstances: [{ id: 'c1', name: 'Hexed', timing: 'start-of-turn', durationRounds: 3, roundsRemaining: 3, stacks: 1, custom: true }],
    });
    expect(await next(f)).toBe('1 Dragon');
    expect(await rounds()).toBe(2);
    expect(await undo(f)).toBe('1 Lair');
    expect(await rounds()).toBe(3);
    expect(await advance(f, 2)).toEqual(['1 Dragon', '1 Wolf']);
    await rest('post', `/encounters/${f.id}/combatants/${f.ids.Dragon}/turn-state`, { useSlot: 'legendary' });
    expect(await legendary()).toBe(1);
    live.length = 0;
    const before = (await read(f)).turnStartedAt;
    expect(where(await tool<EncounterWithCombatants>('next_turn', { encounterId: f.id }))).toBe('2 Lair');
    expect((await read(f)).turnStartedAt).not.toBe(before);
    expect(await legendary()).toBe(0);
    expect(await rounds()).toBe(2);
    expect(await next(f)).toBe('2 Dragon');
    expect(await rounds()).toBe(1);
    expect(live).toEqual([{ round: 2, currentCombatantId: null }, { round: 2, currentCombatantId: f.ids.Dragon }]);
    sub.unsubscribe();
    const audit = await rest<Array<{ action: string; entityId: number; detail: string }>>('get', `/campaigns/${campaignId}/audit`);
    expect(audit.filter((a) => a.action === 'encounter.next_turn' && a.entityId === f.id).slice(0, 3).map((a) => a.detail)).toEqual(['round 2', 'round 2', 'round 1']);
  });

  it('says who is next, and whether there is a turn to undo', async () => {
    const f = await start([['Elf', 25], ['Wolf', 21], ['Dragon', 15]]);
    await kill(f, 'Wolf');
    expect(await turnOf(f)).toMatchObject({ next: null, nextIsLair: true, canUndoTurn: false });
    expect(await tool('get_turn', { encounterId: f.id })).toMatchObject({ next: null, nextIsLair: true });
    // Not told ahead: the stat block may not be revealed yet.
    expect(await turnOf(f, 'player')).toMatchObject({ next: { name: 'Dragon' }, nextIsLair: false, canUndoTurn: false });
    await next(f);
    expect(await turnOf(f)).toMatchObject({ current: null, next: { name: 'Dragon' }, nextIsLair: false, canUndoTurn: true });
    await next(f);
    expect(await turnOf(f)).toMatchObject({ next: { name: 'Elf' }, nextIsLair: false });
  });

  it('allows undo from the first creature back to the lair action that opened the fight', async () => {
    const f = await start([['Dragon', 15]]);
    expect((await turnOf(f)).canUndoTurn).toBe(false);
    await next(f);
    expect((await turnOf(f)).canUndoTurn).toBe(true);
    expect(await undo(f)).toBe('1 Lair');
  });

  it('does not repeat the lair action of a round in which the fight was ended and opened again', async () => {
    const f = await start([['Dragon', 15], ['Wolf', 10]]);
    expect(await now(f)).toBe('1 Lair');
    await rest('post', `/encounters/${f.id}/end`);
    await rest('post', `/encounters/${f.id}/reopen`);
    expect(await now(f)).toBe('1 Dragon');
    expect(await advance(f, 3)).toEqual(['1 Wolf', '2 Lair', '2 Dragon']);
  });

  it('knows the round of the next turn of a creature during a lair action that ends the round', async () => {
    const f = await start([['Dragon', 25], ['Wolf', 20]]);
    await advance(f, 2);
    expect(await now(f)).toBe('1 Lair');
    const resolver = ctx.app.get(ActionResolverService) as unknown as { nextTurnRound(e: object, id: number): number | null };
    const [row] = await db.select().from(encounters).where(eq(encounters.id, f.id));
    expect(resolver.nextTurnRound(row, f.ids.Wolf)).toBe(2);
  });

  it('goes on with a fight that was running before the update', async () => {
    const f = await start([['Dragon', 25], ['Wolf', 20]]);
    // The earlier version did not store the round of the lair action, and counted one at the end of round 1 as round 2.
    await db.update(encounters)
      .set({ turnPhase: 'lair', currentCombatantId: null, lairResumeCombatantId: f.ids.Dragon, round: 2, lairRound: null })
      .where(eq(encounters.id, f.id));
    expect(await advance(f, 4)).toEqual(['2 Dragon', '2 Wolf', '2 Lair', '3 Dragon']);
    await patch(f, 'Dragon', { initiative: 15 });
    await patch(f, 'Wolf', { initiative: 10 });
    await db.update(encounters).set({ round: 4, currentCombatantId: f.ids.Wolf, lairRound: null }).where(eq(encounters.id, f.id));
    expect(await advance(f, 2)).toEqual(['5 Lair', '5 Dragon']);
  });
});
