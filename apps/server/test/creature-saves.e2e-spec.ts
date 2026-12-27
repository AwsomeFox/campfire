import crypto from 'node:crypto';
import request from 'supertest';
import { and, eq } from 'drizzle-orm';
import type { ActionResolveResult, Combatant, EncounterEvent, ResolvedTarget, RollCheckDefinition } from '@campfire/schema';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import open5e from './fixtures/open5e-srd-5.2-creatures.json';
import { DB, type DrizzleDb } from '../src/db/db.module';
import { actionPendingResolutions, auditLog, campaigns, combatants as combatantRows, ruleEntries, rulePacks } from '../src/db/schema';
import { mapCreature } from '../src/modules/rules/open5e-importer';
import { closeTestApp, createTestAppNoDevAuth, type TestAppContext } from './test-app';

type Role = 'dm' | 'player';
const PASSWORD = 'saves-password-1';
const FACE = 10;

const saveAction = (ability: string, mode = 'save') => ({
  name: `${ability} ${mode}`,
  kind: 'spell',
  spec: {
    mode,
    save: { ability, dc: { kind: 'fixed', dc: 30 } },
    cost: { slot: '' },
    targets: { count: 1, allow: 'any' },
    outcomes: { failure: { damage: [{ flat: 1, type: 'fire' }] } },
  },
});

/** An action asks a creature for a saving throw: the creature's own numbers must count. */
describe('creature saving throws (e2e, REST + MCP)', () => {
  let ctx: TestAppContext;
  let db: DrizzleDb;
  let packId: number;
  let playerUserId: number;
  const tokens = {} as Record<Role, string>;
  const clients = {} as Record<Role, Client>;
  const ts = new Date().toISOString();

  const rest = async (role: Role, method: 'get' | 'post' | 'patch' | 'delete', path: string, body?: object): Promise<unknown> => {
    const res = await request(ctx.app.getHttpServer())[method](`/api/v1${path}`).set('Authorization', `Bearer ${tokens[role]}`).send(body);
    if (res.status >= 300) throw new Error(JSON.stringify(res.body));
    return res.body;
  };
  const patch = (path: string, body: object): Promise<unknown> => rest('dm', 'patch', path, body);
  const mcp = async (role: Role, name: string, args: Record<string, unknown>): Promise<unknown> => {
    const res = (await clients[role].callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
    if (res.isError) throw new Error(res.content[0].text);
    return JSON.parse(res.content[0].text);
  };
  const surfaces: Array<[string, (role: Role, encounterId: number, body: object) => Promise<ActionResolveResult>]> = [
    ['REST', async (role, encounterId, body) => (await rest(role, 'post', `/encounters/${encounterId}/actions/resolve`, body)) as ActionResolveResult],
    ['MCP', async (role, encounterId, body) => (await mcp(role, 'resolve_action', { encounterId, ...body })) as ActionResolveResult],
  ];

  const id = async (reply: Promise<unknown>): Promise<number> => ((await reply) as { id: number }).id;
  const entry = async (name: string, data: object | string): Promise<number> => {
    const [row] = await db
      .insert(ruleEntries)
      .values({ packId, slug: name.toLowerCase(), type: 'monster', name, dataJson: typeof data === 'string' ? data : JSON.stringify(data), createdAt: ts, updatedAt: ts })
      .returning();
    return row.id;
  };
  const homebrew = (campaignId: number, name: string, data: object): Promise<number> =>
    id(rest('dm', 'post', `/campaigns/${campaignId}/homebrew`, { name, slug: name.toLowerCase().replace(/ /g, '-'), type: 'monster', data }));
  const fight = async (ruleSystem: string): Promise<{ campaignId: number; encounterId: number; casterId: number }> => {
    const campaignId = await id(rest('dm', 'post', '/campaigns', { name: ruleSystem }));
    await db.update(campaigns).set({ ruleSystem }).where(eq(campaigns.id, campaignId));
    const encounterId = await id(rest('dm', 'post', `/campaigns/${campaignId}/encounters`, { name: 'Fight', hidden: false }));
    return { campaignId, encounterId, casterId: await add(encounterId, { name: 'Caster' }) };
  };
  const add = (encounterId: number, body: object): Promise<number> =>
    id(rest('dm', 'post', `/encounters/${encounterId}/combatants`, { kind: 'monster', name: 'Creature', hpMax: 40, ...body }));

  beforeAll(async () => {
    ctx = await createTestAppNoDevAuth();
    db = ctx.app.get<DrizzleDb>(DB);
    await ctx.app.listen(0);
    const server = ctx.app.getHttpServer();
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const [pack] = await db.insert(rulePacks).values({ slug: 'open5e-srd', name: 'Open5e', installedAt: ts }).returning();
    packId = pack.id;

    const dm = request.agent(server);
    await dm.post('/api/v1/auth/setup').send({ username: 'saves-dm', password: PASSWORD });
    tokens.dm = (await dm.post('/api/v1/tokens').send({ name: 'dm', scope: 'dm', writeScope: 'direct' })).body.token;
    playerUserId = (await dm.post('/api/v1/users').send({ username: 'saves-player', password: PASSWORD, serverRole: 'user' })).body.id;
    const player = request.agent(server);
    await player.post('/api/v1/auth/login').send({ username: 'saves-player', password: PASSWORD });
    tokens.player = (await player.post('/api/v1/tokens').send({ name: 'player', scope: 'player', writeScope: 'direct' })).body.token;
    for (const role of ['dm', 'player'] as const) {
      clients[role] = new Client({ name: `saves-${role}`, version: '0.0.1' });
      await clients[role].connect(
        new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${tokens[role]}` } } }),
      );
    }
  });
  beforeEach(() => {
    (jest.spyOn(crypto, 'randomInt') as unknown as jest.Mock).mockImplementation(() => FACE);
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    for (const client of Object.values(clients)) await client.close();
    await closeTestApp(ctx);
  });

  /** The bonus each surface adds to the save. */
  async function bonuses(at: { encounterId: number; casterId: number }, targetId: number, ability: string, mode?: string): Promise<number[]> {
    const out: number[] = [];
    for (const [, resolve] of surfaces) {
      const { spec } = saveAction(ability, mode);
      const { resolution } = await resolve('dm', at.encounterId, { actorCombatantId: at.casterId, spec, targetIds: [targetId] });
      out.push(resolution.targets[0].saveTotal! - FACE);
    }
    return out;
  }

  /** The save rolls each surface offers the DM under "Creature mechanics". */
  async function listedSaves(encounterId: number, combatantId: number): Promise<Array<Record<string, number>>> {
    const lists = [
      await rest('dm', 'get', `/encounters/${encounterId}/combatants/${combatantId}/checks`),
      await mcp('dm', 'list_creature_checks', { encounterId, combatantId }),
    ] as RollCheckDefinition[][];
    return lists.map((checks) => Object.fromEntries(checks.filter((c) => c.category === 'save').map((c) => [c.id.slice('save:'.length), c.modifier])));
  }
  const scoresOf = async (encounterId: number, combatantId: number): Promise<Record<string, number> | undefined> =>
    ((await rest('dm', 'get', `/encounters/${encounterId}`)) as { combatants: Combatant[] }).combatants.find((c) => c.id === combatantId)!.statblock?.abilityScores;
  const TENS = { STR: 10, DEX: 10, CON: 10, INT: 10, WIS: 10, CHA: 10 };

  describe('D&D 5e', () => {
    let at: Awaited<ReturnType<typeof fight>>;
    /** Every creature of the real Open5e sample, through the real importer. All of them print six saves. */
    const samples: Array<{ name: string; id: number; saves: Record<string, number> }> = [];
    const sample = (name: string): number => samples.find((s) => s.name === name)!.id;
    let assassin: number;
    beforeAll(async () => {
      at = await fight('open5e-srd');
      for (const row of open5e.results as Array<Record<string, unknown>>) {
        const { name, dataJson } = mapCreature(row);
        samples.push({ name, id: await entry(name, dataJson!), saves: row.saving_throws as Record<string, number> });
      }
      assassin = sample('Assassin');
    });

    it('keeps every printed save of a real import until an ability changes', async () => {
      for (const { id: ruleEntryId, saves } of samples) {
        expect(Object.keys(saves)).toHaveLength(6);
        const target = await add(at.encounterId, { ruleEntryId });
        for (const edit of [false, true]) {
          if (edit) await patch(`/encounters/${at.encounterId}/combatants/${target}`, { statblock: { ac: 5 } });
          for (const [ability, printed] of Object.entries(saves)) expect(await bonuses(at, target, ability)).toEqual([printed, printed]);
          expect(await listedSaves(at.encounterId, target)).toEqual([saves, saves]);
        }
      }
    });

    it('moves a printed save with the edited ability, and keeps proficiency in it', async () => {
      const goblin = await add(at.encounterId, { ruleEntryId: sample('Goblin Warrior') });
      await patch(`/encounters/${at.encounterId}/combatants/${goblin}`, { statblock: { abilityScores: { DEX: 30, CON: 3 } } });
      expect(await bonuses(at, goblin, 'DEX')).toEqual([10, 10]); // DEX 15 to 30, no proficiency
      expect(await bonuses(at, goblin, 'CON')).toEqual([-4, -4]);
      expect(await bonuses(at, goblin, 'WIS')).toEqual([-1, -1]);
      const listed = expect.objectContaining({ dexterity: 10, constitution: -4, wisdom: -1 });
      expect(await listedSaves(at.encounterId, goblin)).toEqual([listed, listed]);

      const dragon = await add(at.encounterId, { ruleEntryId: sample('Adult Black Dragon') });
      await mcp('dm', 'update_combatant', { encounterId: at.encounterId, combatantId: dragon, statblock: { abilityScores: { DEX: 20 } } });
      expect(await bonuses(at, dragon, 'DEX')).toEqual([10, 10]); // printed +7 with DEX 14, so +5 proficiency
      expect(await bonuses(at, dragon, 'DEX', 'check')).toEqual([5, 5]);
      expect(await bonuses(at, dragon, 'WIS')).toEqual([6, 6]);
      await patch(`/encounters/${at.encounterId}/combatants/${dragon}`, { statblock: null });
      expect(await bonuses(at, dragon, 'DEX')).toEqual([7, 7]);
    });

    it('takes the scores from the entry when a statblock is added without them', async () => {
      const ruleEntryId = await entry('Short names', { abilityScores: { dex: 18, con: 16 } });
      const body = { kind: 'monster', name: 'Creature', hpMax: 40, ruleEntryId, statblock: { ac: 15 } };
      const targets = [
        await add(at.encounterId, body),
        await id(mcp('dm', 'add_combatant', { encounterId: at.encounterId, ...body })),
      ];
      for (const target of targets) {
        expect(await scoresOf(at.encounterId, target)).toEqual({ DEX: 18, CON: 16 });
        expect(await bonuses(at, target, 'DEX')).toEqual([4, 4]);
      }
      // Without an entry the defaults stay.
      expect(await scoresOf(at.encounterId, await add(at.encounterId, { statblock: { ac: 15 } }))).toEqual(TENS);
      // Scores that are sent are used, also when some of them are 10.
      const sent = await add(at.encounterId, { ruleEntryId, statblock: { abilityScores: { DEX: 10, CON: 16 } } });
      expect(await bonuses(at, sent, 'DEX')).toEqual([0, 0]);
    });

    it('reads the filled-in 10s of an older row as not given', async () => {
      const dragon = await add(at.encounterId, { ruleEntryId: sample('Adult Black Dragon') });
      await db.update(combatantRows).set({ statblockJson: JSON.stringify({ ac: 15, abilityScores: TENS }) }).where(eq(combatantRows.id, dragon));
      expect(await bonuses(at, dragon, 'STR')).toEqual([6, 6]);
      expect(await bonuses(at, dragon, 'STR', 'check')).toEqual([6, 6]);
      expect(await rest('dm', 'get', `/encounters/${at.encounterId}/combatants/${dragon}/checks`)).toContainEqual(
        expect.objectContaining({ id: 'ability:STR', modifier: 6 }),
      );
      // Editing one ability later does not turn the other 10s into real scores.
      await patch(`/encounters/${at.encounterId}/combatants/${dragon}`, { statblock: { abilityScores: { DEX: 20 } } });
      expect(await scoresOf(at.encounterId, dragon)).toMatchObject({ STR: 23, DEX: 20 });
      expect(await bonuses(at, dragon, 'STR')).toEqual([6, 6]);
      expect(await bonuses(at, dragon, 'DEX')).toEqual([10, 10]);
    });

    it('keeps the filled-in 10s of an older row "not given" when the whole list is sent back', async () => {
      const path = `/encounters/${at.encounterId}/combatants`;
      type Statblock = NonNullable<Combatant['statblock']>;
      const older = async (abilityScores: Record<string, number> = TENS): Promise<{ target: number; shown: Statblock }> => {
        const target = await add(at.encounterId, { ruleEntryId: sample('Adult Black Dragon') });
        await db.update(combatantRows).set({ statblockJson: JSON.stringify({ ac: 15, abilityScores }) }).where(eq(combatantRows.id, target));
        const { combatants } = (await rest('dm', 'get', `/encounters/${at.encounterId}`)) as { combatants: Combatant[] };
        return { target, shown: combatants.find((c) => c.id === target)!.statblock! };
      };
      const entryScores = { STR: 23, DEX: 14, CON: 21, INT: 14, WIS: 13, CHA: 19 };
      const edited = { ...TENS, DEX: 20 };
      // The fight page sends the complete statblock it shows; other callers may send all six scores.
      const edits: Array<(target: number, shown: Statblock) => Promise<unknown>> = [
        (target, shown) => patch(`${path}/${target}`, { statblock: { ...shown, abilityScores: edited }, expectedStatblock: shown }),
        (target, shown) => mcp('dm', 'update_combatant', { encounterId: at.encounterId, combatantId: target, statblock: { ...shown, abilityScores: edited } }),
        (target) => patch(`${path}/${target}`, { statblock: { abilityScores: edited } }),
      ];
      for (const edit of edits) {
        const { target, shown } = await older();
        expect(shown.abilityScores).toEqual(TENS);
        await edit(target, shown);
        expect(await scoresOf(at.encounterId, target)).toEqual({ ...entryScores, DEX: 20 });
        expect(await bonuses(at, target, 'STR')).toEqual([6, 6]);
        expect(await bonuses(at, target, 'DEX')).toEqual([10, 10]);
        const listed = expect.objectContaining({ strength: 6, dexterity: 10, constitution: 5, intelligence: 2, wisdom: 6, charisma: 4 });
        expect(await listedSaves(at.encounterId, target)).toEqual([listed, listed]);
        // From here on every score is real, so a 10 the DM sets counts.
        await patch(`${path}/${target}`, { statblock: { abilityScores: { ...entryScores, STR: 10 } } });
        expect(await bonuses(at, target, 'STR')).toEqual([0, 0]);
      }

      // Clearing an ability on the fight page still removes it, and a single 10 sent alone counts.
      const cleared = await older();
      const { CHA: _cha, ...withoutCha } = TENS;
      await patch(`${path}/${cleared.target}`, { statblock: { ...cleared.shown, abilityScores: withoutCha } });
      const { CHA: _entryCha, ...entryWithoutCha } = entryScores;
      expect(await scoresOf(at.encounterId, cleared.target)).toEqual(entryWithoutCha);
      const named = await older();
      await patch(`${path}/${named.target}`, { statblock: { abilityScores: { STR: 10 } } });
      expect(await scoresOf(at.encounterId, named.target)).toEqual({ ...entryScores, STR: 10 });

      // Scores a DM really set stay as they are, 10s included.
      const chosen = await older({ ...TENS, STR: 12 });
      await patch(`${path}/${chosen.target}`, { statblock: { ...chosen.shown, abilityScores: { ...TENS, STR: 12, DEX: 20 } } });
      expect(await scoresOf(at.encounterId, chosen.target)).toEqual({ ...TENS, STR: 12, DEX: 20 });
    });

    it('uses the ability scores of a hand-made creature', async () => {
      const target = await add(at.encounterId, { statblock: { abilityScores: { DEX: 18, WIS: 6 } } });
      expect(await bonuses(at, target, 'DEX')).toEqual([4, 4]);
      expect(await bonuses(at, target, 'wisdom')).toEqual([-2, -2]);
      // Not stated: no bonus is made up.
      expect(await bonuses(at, target, 'CON')).toEqual([0, 0]);
    });

    it('uses the save bonus printed for an imported monster before its ability', async () => {
      const target = await add(at.encounterId, { ruleEntryId: assassin });
      expect(await bonuses(at, target, 'DEX')).toEqual([7, 7]); // DEX 18 is only +4
      expect(await bonuses(at, target, 'STR')).toEqual([0, 0]);
      // An ability check does not use a save bonus.
      expect(await bonuses(at, target, 'DEX', 'check')).toEqual([4, 4]);
    });

    it('uses the ability of an imported monster that prints no save', async () => {
      const target = await add(at.encounterId, { ruleEntryId: await entry('Plain', { abilityScores: { strength: 16, dexterity: 14 } }) });
      expect(await bonuses(at, target, 'DEX')).toEqual([2, 2]);
    });

    it('uses the edited ability when no save is printed, and the printed save when its entry states no ability', async () => {
      const plain = await entry('Edited', { abilityScores: { strength: 16, dexterity: 14 }, saves: { wisdom: 5 } });
      const target = await add(at.encounterId, { ruleEntryId: plain, statblock: { abilityScores: { DEX: 20, WIS: 10 } } });
      expect(await bonuses(at, target, 'DEX')).toEqual([5, 5]);
      expect(await bonuses(at, target, 'WIS')).toEqual([5, 5]);
    });

    it('still rolls +0 for a creature without a statblock', async () => {
      expect(await bonuses(at, await add(at.encounterId, {}), 'DEX')).toEqual([0, 0]);
    });

    it('lists the same ability check for the hand-made creature on the fight page', async () => {
      const target = await add(at.encounterId, { statblock: { abilityScores: { DEX: 18 } } });
      const dex = expect.objectContaining({ id: 'ability:DEX', modifier: 4 });
      expect(await rest('dm', 'get', `/encounters/${at.encounterId}/combatants/${target}/checks`)).toContainEqual(dex);
      expect(await mcp('dm', 'list_creature_checks', { encounterId: at.encounterId, combatantId: target })).toContainEqual(dex);
    });
  });

  it('Pathfinder 2e: reads Reflex, Fortitude and Will, and modifiers as modifiers', async () => {
    const at = await fight('pf2e');
    const imported = await add(at.encounterId, {
      ruleEntryId: await entry('Pathfinder', { abilityMods: { strength: 3, dexterity: 4, wisdom: 1 }, saves: { fortitude: 8, reflex: 10 }, perception: 6 }),
    });
    expect(await bonuses(at, imported, 'DEX')).toEqual([10, 10]);
    expect(await bonuses(at, imported, 'Reflex')).toEqual([10, 10]);
    expect(await bonuses(at, imported, 'CON')).toEqual([8, 8]);
    expect(await bonuses(at, imported, 'Will')).toEqual([1, 1]);
    expect(await bonuses(at, imported, 'perception', 'check')).toEqual([6, 6]);
    await patch(`/encounters/${at.encounterId}/combatants/${imported}`, { statblock: { abilityScores: { DEX: 10 } } });
    expect(await bonuses(at, imported, 'Reflex')).toEqual([6, 6]); // printed +10 with DEX +4
    expect(await bonuses(at, imported, 'CON')).toEqual([8, 8]);
    const own = await add(at.encounterId, { statblock: { abilityScores: { DEX: 18 } } });
    expect(await bonuses(at, own, 'Reflex')).toEqual([4, 4]);
  });

  describe('player characters', () => {
    /** A character of this campaign in a new fight, next to a caster. */
    const hero = async (ruleSystem: string, sheet: object): Promise<{ encounterId: number; casterId: number; heroId: number }> => {
      const { campaignId } = await fight(ruleSystem);
      await rest('dm', 'post', `/campaigns/${campaignId}/characters`, { name: 'Hero', hpCurrent: 40, hpMax: 40, level: 5, ...sheet });
      const encounterId = await id(rest('dm', 'post', `/campaigns/${campaignId}/encounters`, { name: 'With hero', hidden: false }));
      const { combatants } = (await rest('dm', 'get', `/encounters/${encounterId}`)) as { combatants: Combatant[] };
      return { encounterId, casterId: await add(encounterId, { name: 'Caster' }), heroId: combatants[0].id };
    };
    const sheet = { stats: { STR: 8, DEX: 18, CON: 14, INT: 10, WIS: 7, CHA: 12 }, saveProficiencies: ['DEX', 'WIS'] };

    // Issue #2538: the rank of the save counts, and it is the same number everywhere.
    it.each(['pf2e', 'sf2e'])('%s: a save has its rank in a fight, on the list of checks and in the saving throw tool', async (system) => {
      const at = await hero(system, { ...sheet, saveProficiencies: ['DEX'], saveRanks: { DEX: 'expert', WIS: 'legendary' } });
      const { combatants } = (await rest('dm', 'get', `/encounters/${at.encounterId}`)) as { combatants: Combatant[] };
      const characterId = combatants.find((c) => c.id === at.heroId)!.characterId!;
      const listed = [
        (await rest('dm', 'get', `/characters/${characterId}/checks`)) as RollCheckDefinition[],
        (await mcp('dm', 'list_checks', { characterId })) as RollCheckDefinition[],
      ];
      // Level 5: DEX +4 expert, CON +2 trained (nothing typed), WIS -2 legendary.
      for (const [ability, name, bonus, rank] of [['DEX', 'Reflex', 13, 'expert'], ['CON', 'Fortitude', 9, 'trained'], ['WIS', 'Will', 11, 'legendary']] as const) {
        expect([name, await bonuses(at, at.heroId, name)]).toEqual([name, [bonus, bonus]]);
        for (const checks of listed) {
          expect(checks.find((c) => c.id === `save:${ability}`)).toMatchObject({ label: `${name} save`, modifier: bonus, proficiency: rank });
        }
        expect(await mcp('dm', 'saving_throw', { characterId, ability, dc: 10 })).toMatchObject({ bonus, rank, proficient: true });
      }
      const sheetNow = await mcp('dm', 'upsert_character', { campaignId: (await rest('dm', 'get', `/characters/${characterId}`) as { campaignId: number }).campaignId, characterId, saveRanks: { CON: 'master' } });
      expect(sheetNow).toMatchObject({ saveRanks: { CON: 'master' }, saveProficiencies: ['DEX'] });
      expect(await bonuses(at, at.heroId, 'Fortitude')).toEqual([13, 13]);
    });

    // Trained in Pathfinder 2e is level + 2; 5e adds +3 at level 5.
    it.each([
      ['pf2e', { DEX: 11, CON: 9, WIS: 5 }],
      ['open5e-srd', { DEX: 7, CON: 2, WIS: 1 }],
    ])('%s: Reflex, Fortitude and Will use the ability and its proficiency', async (system, expected) => {
      const at = await hero(system, sheet);
      for (const [name, ability] of [['Reflex', 'DEX'], ['reflex', 'DEX'], ['Fortitude', 'CON'], ['Will', 'WIS'], ['Dexterity', 'DEX']] as const) {
        const total = expected[ability];
        expect([name, await bonuses(at, at.heroId, name)]).toEqual([name, [total, total]]);
        expect(await bonuses(at, at.heroId, ability)).toEqual([total, total]);
      }
      expect(await bonuses(at, at.heroId, 'Death')).toEqual([0, 0]);
    });

    it.each(['open5e-srd', 'pf2e', 'sf2e'])('%s: an ability check uses only the ability, also when that save is proficient', async (system) => {
      const at = await hero(system, sheet);
      for (const [names, modifier] of [[['DEX', 'dex', ' Dexterity ', 'Reflex'], 4], [['WIS', 'wisdom', 'Will'], -2], [['CON'], 2]] as const) {
        for (const name of names) expect([name, await bonuses(at, at.heroId, name, 'check')]).toEqual([name, [modifier, modifier]]);
      }
    });

    it('an ability check is called a check, and applying it keeps the number of the preview', async () => {
      const actions = [saveAction('DEX', 'check'), saveAction('DEX')].map((a) => ({ ...a, spec: { ...a.spec, targets: { count: 1, allow: 'self' } } }));
      const at = await hero('open5e-srd', { ...sheet, actions });
      for (const [mode, total] of [['check', FACE + 4], ['save', FACE + 7]] as const) {
        for (const [surface, resolve] of surfaces) {
          const { resolution, chainId } = await resolve('dm', at.encounterId, { actorCombatantId: at.heroId, actionName: `DEX ${mode}`, targetIds: [at.heroId] });
          expect(resolution.playerSummary).toContain(`: DEX ${mode} fails`);
          expect(resolution.dmSummary).toContain(`: DEX ${mode} ${total} (d20 ${FACE} +${total - FACE}) vs DC 30`);
          if (surface === 'REST') await rest('dm', 'post', `/encounters/${at.encounterId}/actions/apply`, { chainId });
          else await mcp('dm', 'apply_action', { encounterId: at.encounterId, chainId });
          const events = (await rest('dm', 'get', `/encounters/${at.encounterId}/events`)) as EncounterEvent[];
          expect(events.filter((e) => e.chainId === chainId && e.metadata.saveTotal != null).map((e) => e.metadata.saveTotal)).toEqual([total]);
        }
      }
    });

    it('Open Legend: Will is an attribute of its own', async () => {
      const at = await hero('open-legend-srd', { stats: { WILL: 3, WIS: 18 } });
      expect(await bonuses(at, at.heroId, 'Will')).toEqual([3, 3]);
    });

    // Two systems use the number on the sheet itself as the bonus, so a score of 10 would be +10 there.
    describe.each([
      ['open-legend-srd', 'AGILITY', 'MIGHT', 'LOGIC'],
      ['ironsworn-starforged', 'EDGE', 'IRON', 'WITS'],
      ['open5e-srd', 'DEX', 'STR', 'INT'],
    ])('%s: an ability that is not on the sheet adds nothing', (system, known, zero, missing) => {
      const classic = system === 'open5e-srd';
      const stats = { [known]: classic ? 16 : 3, [zero]: 0 };
      const expected = [[known, 3], [zero, classic ? -5 : 0], [missing, 0]] as const;

      it('saves and checks', async () => {
        const at = await hero(system, { stats });
        for (const mode of ['save', 'check']) {
          for (const [ability, bonus] of expected) expect([mode, ability, await bonuses(at, at.heroId, ability, mode)]).toEqual([mode, ability, [bonus, bonus]]);
          expect(await bonuses(at, at.heroId, 'Athletics', mode)).toEqual([0, 0]);
        }
      });

      it('the attack bonus and the DC of its own actions, shown and used', async () => {
        const at = await hero(system, { stats });
        const targetId = await add(at.encounterId, { statblock: { ac: 12 } });
        const base = { cost: { slot: '' }, targets: { count: 1, allow: 'any' }, outcomes: {} };
        for (const [ability, bonus] of expected) {
          for (const [, resolve] of surfaces) {
            const use = async (spec: object): Promise<ActionResolveResult['resolution']> =>
              (await resolve('dm', at.encounterId, { actorCombatantId: at.heroId, spec: { ...base, ...spec }, targetIds: [targetId] })).resolution;
            const attack = await use({ mode: 'attack', attack: { ability, proficient: false } });
            expect(attack.dmSummary).toContain(`${ability} ${bonus < 0 ? '' : '+'}${bonus}`);
            if (system !== 'open-legend-srd') expect(attack.targets[0].attackTotal).toBe(FACE + bonus);
            const save = await use({ mode: 'save', save: { ability: known, dc: { kind: 'ability', ability, base: 8, proficient: false } } });
            expect(save.targets[0].saveDc).toBe(8 + bonus);
          }
        }
      });
    });

    // The score is shown next to the bonus it gives: 10 is +0 in D&D, 0 is +0 in the other two.
    describe.each([['open-legend-srd', 0], ['ironsworn-starforged', 0], ['open5e-srd', 10]])('%s: a missing CON adds nothing', (system, score) => {
      const resting = async (): Promise<{ campaignId: number; characterId: number }> => {
        const at = await hero(system, { stats: {}, hpCurrent: 5, resources: { hitDice: { max: 2, used: 0 } } });
        const { campaignId, combatants } = (await rest('dm', 'get', `/encounters/${at.encounterId}`)) as { campaignId: number; combatants: Combatant[] };
        return { campaignId, characterId: combatants.find((c) => c.id === at.heroId)!.characterId! };
      };

      it('to the saving_throw tool', async () => {
        const { characterId } = await resting();
        expect(await mcp('dm', 'saving_throw', { characterId, ability: 'CON', dc: 15 })).toMatchObject({ score, abilityMod: 0, bonus: 0, total: FACE, success: false });
      });

      it('to a hit die spent on a short rest', async () => {
        const { campaignId, characterId } = await resting();
        await mcp('dm', 'short_rest', { campaignId, characterIds: [characterId], hitDice: [{ characterId, dice: 1, hitDie: 10 }] });
        expect(await rest('dm', 'get', `/characters/${characterId}`)).toMatchObject({ hpCurrent: 5 + FACE });
      });
    });
  });

  describe('the attack bonus and the DC of its own actions', () => {
    const base = { cost: { slot: '' }, targets: { count: 1, allow: 'any' }, outcomes: {} };
    const attackWith = (ability: string, proficient = false) => ({ ...base, mode: 'attack', attack: { ability, proficient } });
    const dcFrom = (ability: string, proficient = false) => ({ ...base, mode: 'save', save: { ability: 'STR', dc: { kind: 'ability', ability, base: 8, proficient } } });
    type At = { encounterId: number; casterId: number };

    /** What an ability adds: the DC and the attack total of each surface, and the number shown to the DM. */
    async function adds(at: At, actorCombatantId: number, ability: string): Promise<number> {
      const targetIds = [await add(at.encounterId, { statblock: { ac: 12 } })];
      const seen: number[] = [];
      for (const [, resolve] of surfaces) {
        const attack = (await resolve('dm', at.encounterId, { actorCombatantId, spec: attackWith(ability), targetIds })).resolution;
        seen.push(Number(new RegExp(`${ability.toUpperCase()} ([+-]\\d+)`).exec(attack.dmSummary)![1]));
        // Open Legend rolls a pool of dice instead of adding the number to a d20.
        if (attack.targets[0].naturalRoll !== null) seen.push(attack.targets[0].attackTotal! - FACE);
        const save = (await resolve('dm', at.encounterId, { actorCombatantId, spec: dcFrom(ability), targetIds })).resolution;
        seen.push(save.targets[0].saveDc! - 8);
      }
      expect(seen).toEqual(seen.map(() => seen[0]));
      return seen[0];
    }
    const expectAdds = async (at: At, actorId: number, expected: Record<string, number>): Promise<void> => {
      for (const [ability, bonus] of Object.entries(expected)) expect([ability, await adds(at, actorId, ability)]).toEqual([ability, bonus]);
    };

    it('D&D 5e: every creature of the real Open5e sample uses its scores, also after an edit', async () => {
      const at = await fight('open5e-srd');
      for (const row of open5e.results as Array<Record<string, unknown>>) {
        const { name, dataJson } = mapCreature(row);
        const scores = row.ability_scores as Record<string, number>;
        const actor = await add(at.encounterId, { ruleEntryId: await entry(`${name} acting`, dataJson!) });
        const expected = Object.fromEntries(Object.entries(scores).map(([ability, score]) => [ability.slice(0, 3).toUpperCase(), Math.floor((score - 10) / 2)]));
        await expectAdds(at, actor, expected);
        await patch(`/encounters/${at.encounterId}/combatants/${actor}`, { statblock: { abilityScores: { DEX: 30 } } });
        await expectAdds(at, actor, { ...expected, DEX: 10, dexterity: 10 });
        // The filled-in 10s of an older row are not the creature's scores.
        await db.update(combatantRows).set({ statblockJson: JSON.stringify({ ac: 15, abilityScores: TENS }) }).where(eq(combatantRows.id, actor));
        await expectAdds(at, actor, expected);
      }
    });

    it.each(['pf2e', 'sf2e'])('%s: a modifier in the entry is used as it is', async (system) => {
      const at = await fight(system);
      const actor = await add(at.encounterId, {
        ruleEntryId: await entry(`Modifiers ${system}`, { abilityMods: { strength: -1, dexterity: 4, wisdom: 1 }, saves: { reflex: 10 }, perception: 6 }),
      });
      // Not the printed Reflex save; an ability that is not stated adds nothing.
      await expectAdds(at, actor, { DEX: 4, dexterity: 4, STR: -1, WIS: 1, CHA: 0, perception: 6 });
      const [targetIds, actorCombatantId] = [[at.casterId], actor];
      for (const [, resolve] of surfaces) {
        const dcOf = async (spec: object) => (await resolve('dm', at.encounterId, { actorCombatantId, spec, targetIds })).resolution.targets[0].saveDc;
        expect(await dcOf(dcFrom('DEX', true))).toBe(8 + 4 + 3); // trained at level 1
        expect(await dcOf({ ...base, mode: 'save', save: { ability: 'STR', dc: { kind: 'fixed', dc: 21 } } })).toBe(21);
      }
      // The edited copy holds scores, which give the same modifiers.
      await patch(`/encounters/${at.encounterId}/combatants/${actor}`, { statblock: { abilityScores: { DEX: 20 } } });
      await expectAdds(at, actor, { DEX: 5, STR: -1, WIS: 1, CHA: 0, perception: 6 });
    });

    it.each([
      ['pf2e', 'abilityScores', { strength: 8, dexterity: 18, wisdom: 14 }],
      ['sf2e', 'abilityScores', { strength: 8, dexterity: 18, wisdom: 14 }],
      // The homebrew form saves them under this key.
      ['pf2e', 'abilities', { STR: 8, DEX: 18, WIS: 14 }],
      ['sf2e', 'abilities', { STR: 8, DEX: 18, WIS: 14 }],
    ])('%s: d20 scores in the entry under "%s" are used as scores', async (system, key, scores) => {
      const at = await fight(system);
      const ruleEntryId = await homebrew(at.campaignId, `Scores ${key}`, { [key]: scores, saves: { reflex: 10 }, perception: 6 });
      const actor = await add(at.encounterId, { ruleEntryId });
      const expected = { DEX: 4, dexterity: 4, STR: -1, WIS: 2, CHA: 0, perception: 6 };
      await expectAdds(at, actor, expected);
      expect(await bonuses(at, actor, 'WIS')).toEqual([2, 2]);
      expect(await bonuses(at, actor, 'DEX', 'check')).toEqual([4, 4]);
      const wisdom = expect.objectContaining({ id: 'ability:WIS', modifier: 2 });
      expect(await rest('dm', 'get', `/encounters/${at.encounterId}/combatants/${actor}/checks`)).toContainEqual(wisdom);
      expect(await mcp('dm', 'list_creature_checks', { encounterId: at.encounterId, combatantId: actor })).toContainEqual(wisdom);
      // The edited copy keeps the scores, and the printed Reflex save moves with Dexterity.
      await patch(`/encounters/${at.encounterId}/combatants/${actor}`, { statblock: { abilityScores: { DEX: 20 } } });
      expect(await scoresOf(at.encounterId, actor)).toEqual({ STR: 8, DEX: 20, WIS: 14 });
      await expectAdds(at, actor, { ...expected, DEX: 5, dexterity: 5 });
      expect(await bonuses(at, actor, 'Reflex')).toEqual([11, 11]);
      // A copy saved while the scores were still read as modifiers keeps its printed save.
      await db.update(combatantRows).set({ statblockJson: JSON.stringify({ ac: 16, abilityScores: { STR: 26, DEX: 46, WIS: 38 } }) }).where(eq(combatantRows.id, actor));
      expect(await bonuses(at, actor, 'Reflex')).toEqual([10, 10]);
      expect(await rest('dm', 'get', `/encounters/${at.encounterId}/combatants/${actor}/checks`)).toContainEqual(expect.objectContaining({ id: 'save:reflex', modifier: 10 }));
    });

    it('Pathfinder 1e and Starfinder: long and short ability names', async () => {
      for (const system of ['pathfinder-1e', 'starfinder-1e']) {
        const at = await fight(system);
        for (const abilityScores of [{ strength: 9, dexterity: 18 }, { str: 9, dex: 18 }]) {
          const actor = await add(at.encounterId, { ruleEntryId: await entry(`${system} ${Object.keys(abilityScores)[0]}`, { abilityScores }) });
          await expectAdds(at, actor, { DEX: 4, dexterity: 4, STR: -1, CON: 0 });
        }
      }
    });

    it('a hand-made creature keeps its scores, also one under a name of its own', async () => {
      const at = await fight('open5e-srd');
      const actor = await add(at.encounterId, { statblock: { abilityScores: { dex: 14, DEX: 18, STR: 7, HON: 16 } } });
      await expectAdds(at, actor, { DEX: 4, STR: -2, HON: 3, CON: 0, dexterity: 4 });
      expect(await bonuses(at, actor, 'HON', 'check')).toEqual([3, 3]);
      // A character uses its sheet, or a statblock put on its row in the fight.
      const characterId = await id(rest('dm', 'post', `/campaigns/${at.campaignId}/characters`, { name: 'Hero', hpCurrent: 40, hpMax: 40, stats: { DEX: 16 } }));
      const hero = await add(at.encounterId, { kind: 'character', characterId });
      await expectAdds(at, hero, { DEX: 3, STR: 0 });
      await patch(`/encounters/${at.encounterId}/combatants/${hero}`, { statblock: { abilityScores: { DEX: 20 } } });
      await expectAdds(at, hero, { DEX: 5, STR: 0 });
    });

    it('a hand-made creature keeps an ability of its own that is named like a save', async () => {
      const at = await fight('open5e-srd');
      const named = { WILL: 16, WIL: 14, REFLEX: 18, REF: 20, FORTITUDE: 6, FORT: 12 };
      const actor = await add(at.encounterId, { statblock: { abilityScores: { ...TENS, ...named } } });
      await expectAdds(at, actor, { WILL: 3, Will: 3, WIL: 2, REFLEX: 4, REF: 5, FORTITUDE: -2, FORT: 1, WIS: 0 });
      // A saving throw with that name still belongs to Wisdom, Dexterity or Constitution.
      for (const save of Object.keys(named)) expect([save, await bonuses(at, actor, save)]).toEqual([save, [0, 0]]);
      // Without an ability of that name, it means the ability behind the save.
      const plain = await add(at.encounterId, { statblock: { abilityScores: { DEX: 18, CON: 14, WIS: 8 } } });
      await expectAdds(at, plain, { WILL: -1, REFLEX: 4, FORT: 2 });
    });

    it.each([
      ['open-legend-srd', 'AGILITY'],
      ['ironsworn-starforged', 'EDGE'],
    ])('%s: the filled-in d20 scores of a hand-made creature add nothing', async (system, native) => {
      const at = await fight(system);
      const actor = await add(at.encounterId, {});
      expect(await scoresOf(at.encounterId, actor)).toEqual(TENS);
      await expectAdds(at, actor, { DEX: 0, STR: 0, [native]: 0 });
      await patch(`/encounters/${at.encounterId}/combatants/${actor}`, { statblock: { abilityScores: { [native]: 5 } } });
      await expectAdds(at, actor, { DEX: 0, [native]: 5 });
    });

    it('its listed action keeps the previewed number when it is applied, and a printed bonus stays', async () => {
      const at = await fight('pf2e');
      const outcomes = { failure: { damage: [{ flat: 1 }] }, success: { damage: [{ flat: 1 }] }, critFailure: { damage: [{ flat: 1 }] } };
      const actions = [
        { name: 'Breath', kind: 'action', spec: { ...dcFrom('DEX'), outcomes } },
        { name: 'Claw', kind: 'action', spec: { ...base, mode: 'attack', attack: { bonus: '+9', ability: 'DEX' } } },
      ];
      const ruleEntryId = await entry('Breather', { abilityMods: { dexterity: 4 } });
      const actorCombatantId = await add(at.encounterId, { ruleEntryId, statblock: { ac: 20, actions } });
      // A row that was saved without its own scores.
      await db.update(combatantRows).set({ statblockJson: JSON.stringify({ ac: 20, actions }) }).where(eq(combatantRows.id, actorCombatantId));
      const targetIds = [await add(at.encounterId, { statblock: { ac: 12 } })];
      for (const [surface, resolve] of surfaces) {
        const claw = (await resolve('dm', at.encounterId, { actorCombatantId, actionName: 'Claw', targetIds })).resolution;
        expect(claw.targets[0].attackTotal).toBe(FACE + 9);
        const { resolution, chainId } = await resolve('dm', at.encounterId, { actorCombatantId, actionName: 'Breath', targetIds });
        expect(resolution.targets[0].saveDc).toBe(12);
        expect(resolution.dmSummary).toContain('vs DC 12');
        if (surface === 'REST') await rest('dm', 'post', `/encounters/${at.encounterId}/actions/apply`, { chainId });
        else await mcp('dm', 'apply_action', { encounterId: at.encounterId, chainId });
        const events = (await rest('dm', 'get', `/encounters/${at.encounterId}/events`)) as EncounterEvent[];
        expect(events.filter((e) => e.chainId === chainId).map((e) => e.metadata.saveDc)).toContain(12);
      }
    });
  });

  it('Open Legend: uses its own attributes and ignores d20 ability scores', async () => {
    const at = await fight('open-legend-srd');
    const imported = await add(at.encounterId, { ruleEntryId: await entry('Legend', { attributes: { agility: 5, will: 3 } }) });
    expect(await bonuses(at, imported, 'AGILITY')).toEqual([5, 5]);
    expect(await bonuses(at, imported, 'WILL')).toEqual([3, 3]);
    // An entry with d20 scores has no Open Legend attribute under those names either.
    for (const data of [{ abilityScores: { DEX: 18 } }, { attributes: { dexterity: 18, agility: 4 } }]) {
      const foreign = await add(at.encounterId, { ruleEntryId: await entry(`Foreign ${Object.keys(data)[0]}`, data) });
      for (const ability of ['DEX', 'dexterity']) expect(await bonuses(at, foreign, ability)).toEqual([0, 0]);
    }
    // The default scores of a hand-made creature are all 10, which is no Open Legend bonus.
    const own = await add(at.encounterId, { statblock: { actions: [] } });
    expect(await bonuses(at, own, 'DEX')).toEqual([0, 0]);
  });

  it.each(['ose', 'old-school-essentials', 'basic-fantasy'])('%s: a save target number is not a bonus', async (system) => {
    const at = await fight(system);
    const ruleEntryId = await entry(`Ogre ${system}`, { abilityScores: { dexterity: 16, wisdom: 10 }, saves: { dex: 14, wis: 15, death: 12 }, constitution_save: 13 });
    const target = await add(at.encounterId, { ruleEntryId });
    expect(await bonuses(at, target, 'DEX')).toEqual([2, 2]); // only the ability
    for (const save of ['WIS', 'CON', 'Death']) expect(await bonuses(at, target, save)).toEqual([0, 0]);
    expect(await listedSaves(at.encounterId, target)).toEqual([{}, {}]);
  });

  describe('custom rule profiles', () => {
    const profile = {
      slug: 'my-d20',
      label: 'My rules',
      abilityTable: 'adnd-linear',
      abilityCap: 5,
      saves: ['Body', 'Mind'],
      acMode: 'ascending',
      acAnchor: 10,
      initiativeMode: 'individual',
      initiativeDie: 20,
      initiativeUsesDexMod: true,
      tiebreak: 'dex-then-order',
    };
    const customFight = async (changes: object) => {
      const at = await fight(profile.slug);
      await db.update(campaigns).set({ customMechanicsProfile: JSON.stringify({ ...profile, ...changes }) }).where(eq(campaigns.id, at.campaignId));
      return at;
    };

    it('modern d20 rules: printed saves are bonuses', async () => {
      const at = await customFight({});
      const ruleEntryId = await entry('Custom brute', { abilityScores: { dexterity: 14, wisdom: 10 }, saves: { dexterity: 7, wisdom: 2 } });
      const target = await add(at.encounterId, { ruleEntryId });
      expect(await listedSaves(at.encounterId, target)).toEqual([{ dexterity: 7, wisdom: 2 }, { dexterity: 7, wisdom: 2 }]);
      expect(await bonuses(at, target, 'DEX')).toEqual([7, 7]);
      await patch(`/encounters/${at.encounterId}/combatants/${target}`, { statblock: { abilityScores: { DEX: 20 } } });
      expect(await bonuses(at, target, 'DEX')).toEqual([10, 10]);
    });

    it.each([
      ['OSRIC with ascending armor class', { initiativeDie: 6 }],
      ['banded modifiers', { abilityTable: 'bx-banded' }],
      ['descending armor class', { acMode: 'descending' }],
    ])('%s: a save target number is not a bonus', async (name, changes) => {
      const at = await customFight(changes);
      const target = await add(at.encounterId, { ruleEntryId: await entry(name, { abilityScores: { dexterity: 16 }, saves: { dex: 14, wis: 15 } }) });
      expect(await listedSaves(at.encounterId, target)).toEqual([{}, {}]);
      const [dex] = await bonuses(at, target, 'DEX');
      expect(dex).toBeLessThanOrEqual(3); // only the ability
      expect(await bonuses(at, target, 'WIS')).toEqual([0, 0]);
    });
  });

  it('a player sees whether the creature saved, never its save total', async () => {
    const at = await fight('open5e-srd');
    await rest('dm', 'post', `/campaigns/${at.campaignId}/members`, { userId: playerUserId, role: 'player' });
    await rest('dm', 'post', `/campaigns/${at.campaignId}/characters`, {
      name: 'Hero',
      hpCurrent: 40,
      hpMax: 40,
      stats: { DEX: 14 },
      ownerUserId: String(playerUserId),
      actions: [{ ...saveAction('DEX'), name: 'Flame' }],
    });
    await rest('dm', 'post', `/campaigns/${at.campaignId}/characters`, { name: 'Friend', hpCurrent: 40, hpMax: 40, stats: { DEX: 14 } });
    const encounterId = await id(rest('dm', 'post', `/campaigns/${at.campaignId}/encounters`, { name: 'Secrets', hidden: false }));
    const { combatants } = (await rest('dm', 'get', `/encounters/${encounterId}`)) as { combatants: Array<{ id: number; name: string }> };
    const heroId = combatants.find((c) => c.name === 'Hero')!.id;
    const friendId = combatants.find((c) => c.name === 'Friend')!.id;
    const npcId = await id(rest('dm', 'post', `/campaigns/${at.campaignId}/npcs`, { name: 'Vexara', hidden: true }));
    const statblock = { abilityScores: { DEX: 18 } };
    const creatures = [await add(encounterId, { statblock }), await add(encounterId, { kind: 'npc', npcId, statblock })];

    await patch(`/encounters/${encounterId}/combatants/${heroId}`, { initiative: 20 });
    for (const other of [friendId, ...creatures]) await patch(`/encounters/${encounterId}/combatants/${other}`, { initiative: 5 });
    await rest('dm', 'post', `/encounters/${encounterId}/start`, {});

    const seen: Array<Partial<ResolvedTarget>> = [];
    for (const [, resolve] of surfaces) {
      for (const targetId of creatures) {
        const { resolution } = await resolve('player', encounterId, { actorCombatantId: heroId, actionName: 'Flame', targetIds: [targetId], commit: true });
        seen.push(resolution.targets[0]);
      }
    }
    for (const target of seen) expect(target).toMatchObject({ outcome: 'failure', naturalRoll: FACE, saveTotal: null, dmText: '' });
    // The party's own total stays readable.
    const [friend] = (await surfaces[0][1]('player', encounterId, { actorCombatantId: heroId, actionName: 'Flame', targetIds: [friendId], commit: true })).resolution.targets;
    expect(friend.saveTotal).toBe(FACE + 2);

    const logs = async (role: Role): Promise<EncounterEvent[][]> => [
      (await rest(role, 'get', `/encounters/${encounterId}/events`)) as EncounterEvent[],
      (await mcp(role, 'list_encounter_events', { encounterId })) as EncounterEvent[],
    ];
    const totals = (events: EncounterEvent[]) => events.filter((e) => e.metadata.saveTotal != null).map((e) => [e.targetId, e.metadata.saveTotal]);
    for (const events of await logs('player')) expect(totals(events)).toEqual([[friendId, FACE + 2]]);
    for (const events of await logs('dm')) expect(totals(events)).toContainEqual([creatures[1], FACE + 4]);
    // Nothing links a removed creature to its kind any more, so its total stays hidden.
    await rest('dm', 'delete', `/encounters/${encounterId}/combatants/${creatures[1]}`);
    for (const events of await logs('player')) expect(totals(events)).toEqual([[friendId, FACE + 2]]);
  });

  /** A running fight on the player's turn. */
  async function heroTurn(actions: object[], settings: object = {}) {
    const at = await fight('open5e-srd');
    await rest('dm', 'post', `/campaigns/${at.campaignId}/members`, { userId: playerUserId, role: 'player' });
    await patch(`/campaigns/${at.campaignId}`, settings);
    await rest('dm', 'post', `/campaigns/${at.campaignId}/characters`, {
      name: 'Hero',
      hpCurrent: 40,
      hpMax: 40,
      stats: { DEX: 14 },
      ownerUserId: String(playerUserId),
      actions,
    });
    const encounterId = await id(rest('dm', 'post', `/campaigns/${at.campaignId}/encounters`, { name: 'Looks', hidden: false }));
    const { combatants } = (await rest('dm', 'get', `/encounters/${encounterId}`)) as { combatants: Array<{ id: number }> };
    const heroId = combatants[0].id;
    const creature = await add(encounterId, { statblock: { ac: 12, abilityScores: { DEX: 18 } } });
    const other = await add(encounterId, { statblock: { ac: 12, abilityScores: { DEX: 10 } } });
    await patch(`/encounters/${encounterId}/combatants/${heroId}`, { initiative: 20 });
    for (const c of [creature, other]) await patch(`/encounters/${encounterId}/combatants/${c}`, { initiative: 5 });
    await rest('dm', 'post', `/encounters/${encounterId}/start`, {});
    return { campaignId: at.campaignId, encounterId, heroId, creature, other };
  }
  /** What the server rolled, which only the DM may read. */
  const storedTargets = (chainId: string): ResolvedTarget[] =>
    (JSON.parse(db.select().from(actionPendingResolutions).where(eq(actionPendingResolutions.id, chainId)).get()!.resolutionJson) as { targets: ResolvedTarget[] }).targets;

  it('a player who looks at the same action again sees the same roll, and not the die of the creature', async () => {
    const { encounterId, heroId, creature } = await heroTurn([{ ...saveAction('DEX'), name: 'Flame' }, { ...saveAction('WIS'), name: 'Whisper' }]);
    const face = (value: number) => (jest.spyOn(crypto, 'randomInt') as unknown as jest.Mock).mockImplementation(() => value);
    const rolled = (chainId: string): number => storedTargets(chainId)[0].naturalRoll!;
    const flame = { actorCombatantId: heroId, actionName: 'Flame', targetIds: [creature] };

    for (const [, resolve] of surfaces) {
      face(3);
      const first = await resolve('player', encounterId, flame);
      expect(first.resolution.targets[0]).toMatchObject({ outcome: 'failure', naturalRoll: null, saveTotal: null });
      expect(rolled(first.chainId)).toBe(3);
      face(17);
      for (const [, again] of surfaces) {
        const same = await again('player', encounterId, flame);
        expect(same.chainId).toBe(first.chainId);
        expect(rolled(same.chainId)).toBe(3);
      }
      // A save with another ability has its own die.
      expect(rolled((await resolve('player', encounterId, { ...flame, actionName: 'Whisper' })).chainId)).toBe(17);
      // The numbers are still worked out anew: the DM just corrected the creature.
      await patch(`/encounters/${encounterId}/combatants/${creature}`, { statblock: { abilityScores: { DEX: 64 } } });
      const corrected = await resolve('player', encounterId, flame);
      expect(corrected.resolution.targets[0].outcome).toBe('success');
      expect(rolled(corrected.chainId)).toBe(3);
      await patch(`/encounters/${encounterId}/combatants/${creature}`, { statblock: { abilityScores: { DEX: 18 } } });
      // Using the action counts as the look, and only then is there a new roll.
      const used = await resolve('player', encounterId, { ...flame, commit: true });
      expect(used).toMatchObject({ applied: true, chainId: corrected.chainId, resolution: { targets: [{ naturalRoll: 3 }] } });
      const next = await resolve('player', encounterId, flame);
      expect(next.chainId).not.toBe(corrected.chainId);
      expect(rolled(next.chainId)).toBe(17);
      await rest('player', 'post', `/encounters/${encounterId}/actions/apply`, { chainId: next.chainId });

      // A DM may roll as often as they like.
      const [a, b] = [await resolve('dm', encounterId, flame), await resolve('dm', encounterId, flame)];
      expect(a.chainId).not.toBe(b.chainId);
      expect(a.resolution.targets[0].naturalRoll).toBe(17);
      db.delete(actionPendingResolutions).run();
    }
  });

  it('a player who looks at an action in another way still sees the same die of each creature', async () => {
    const burst = { ...saveAction('DEX'), name: 'Burst' };
    burst.spec.targets.count = 0;
    burst.spec.outcomes.failure.damage = [{ formula: '1d6', type: 'fire' } as never];
    const { encounterId, heroId, creature, other } = await heroTurn([burst, { ...saveAction('WIS'), name: 'Whisper' }]);
    const dice = (...faces: number[]) => {
      (jest.spyOn(crypto, 'randomInt') as unknown as jest.Mock).mockImplementation(() => faces.shift() ?? 20);
    };
    const look = { actorCombatantId: heroId, actionName: 'Burst' };
    for (const [, resolve] of surfaces) {
      // The creature rolls 3, the damage is 5, its save against Whisper is 14, and the other creature rolls 8.
      dice(3, 5, 14, 8);
      const first = await resolve('player', encounterId, { ...look, targetIds: [creature] });
      let last = first;
      const variants = [{ targetIds: [creature, other] }, { targetIds: [other, creature] }, { targetIds: [other] }, { targetIds: [creature], rollMode: 'crit' }];
      for (const variant of variants) {
        // Neither does a look at another action in between change that.
        await resolve('player', encounterId, { ...look, actionName: 'Whisper', targetIds: [creature] });
        last = await resolve('player', encounterId, { ...look, ...variant });
        expect(last.chainId).not.toBe(first.chainId);
        const seen = storedTargets(last.chainId).map((t) => [t.combatantId, t.naturalRoll, t.totalDamage]);
        expect(seen).toEqual(variant.targetIds.map((t) => (t === creature ? [creature, 3, 5] : [other, 8, 5])));
      }
      // These dice are good for one use: the last look took the place of the ones before.
      await expect(rest('player', 'post', `/encounters/${encounterId}/actions/apply`, { chainId: first.chainId })).rejects.toThrow('unknown');
      await rest('player', 'post', `/encounters/${encounterId}/actions/apply`, { chainId: last.chainId });

      await expect(resolve('player', encounterId, { ...look, targetIds: [creature, creature] })).rejects.toThrow('only once');
      // A player picks every number of an inline spec, so it cannot be looked at first.
      const inline = { actorCombatantId: heroId, spec: burst.spec, targetIds: [creature] };
      await expect(resolve('player', encounterId, inline)).rejects.toThrow('commit: true');
      expect(await resolve('player', encounterId, { ...inline, commit: true })).toMatchObject({ applied: true });
      expect(await resolve('dm', encounterId, { ...inline, targetIds: [creature, creature] })).toMatchObject({ applied: false });
    }
  });

  it('a player who copies or changes an action on their sheet still sees the same dice', async () => {
    const attack = (name: string, changes: object = {}, formula = '1d8') => ({
      name,
      kind: 'melee',
      spec: { mode: 'attack', attack: { bonus: '+5' }, cost: { slot: '' }, targets: { count: 1, allow: 'any' }, outcomes: { hit: { damage: [{ formula, type: 'slashing' }] } }, ...changes },
    });
    const save = (name: string, ability: string, dc = 30) => ({ ...saveAction(ability), name, spec: { ...saveAction(ability).spec, save: { ability, dc: { kind: 'fixed', dc } } } });
    const copies = [attack('Sword 2', { targets: { count: 2, allow: 'any' } }), attack('Sword 3', { attack: { bonus: '+6' } }), attack('Sword 4', {}, '1d8+0')];
    const saves = [save('Flame', 'DEX'), save('Flame 2', 'DEX', 1), save('Flame 3', 'Reflex')];
    const { encounterId, heroId, creature } = await heroTurn([attack('Sword'), ...copies, ...saves, save('Odd', 'Luck'), save('Odd 2', 'Fate')]);
    let faces: number[] = [];
    (jest.spyOn(crypto, 'randomInt') as unknown as jest.Mock).mockImplementation(() => faces.shift() ?? 20);
    for (const [, resolve] of surfaces) {
      const look = (actionName: string, more: object = {}) => resolve('player', encounterId, { actorCombatantId: heroId, actionName, targetIds: [creature], ...more });
      const seen = async (actionName: string, more: object = {}) => {
        const { chainId } = await look(actionName, more);
        const [{ naturalRoll, totalDamage }] = storedTargets(chainId);
        return [naturalRoll, totalDamage];
      };
      // The attack rolls 9 and 4 damage. Everything after that would be a 20.
      faces = [9, 4];
      expect(await seen('Sword')).toEqual([9, 4]);
      for (const { name } of copies) expect(await seen(name)).toEqual([9, 4]);
      // The second die of these is the only new one.
      faces = [15];
      expect(await seen('Sword', { rollMode: 'disadvantage' })).toEqual([9, 4]);
      expect(await seen('Sword', { rollMode: 'advantage' })).toEqual([15, 4]);
      // A save has a die of its own, which the attack does not give away.
      faces = [7];
      for (const { name } of saves) expect((await seen(name))[0]).toBe(7);
      faces = [6];
      for (const name of ['Odd', 'Odd 2']) expect((await seen(name))[0]).toBe(6);
      // Using an action without a look, also one that is on no sheet, takes the dice that were seen.
      const inline = await resolve('player', encounterId, { actorCombatantId: heroId, spec: attack('Sword').spec, targetIds: [creature], commit: true });
      expect(inline).toMatchObject({ applied: true, resolution: { targets: [{ naturalRoll: 9, totalDamage: 4 }] } });
      faces = [11, 2];
      expect(await seen('Sword')).toEqual([11, 2]);
      db.delete(actionPendingResolutions).run();
    }
  });

  it('a player who declares the same attack twice for the DM gets two rolls, and both count', async () => {
    const sword = {
      name: 'Sword',
      kind: 'melee',
      spec: { mode: 'attack', attack: { bonus: '+5' }, cost: { slot: '' }, targets: { count: 1, allow: 'any' }, outcomes: { hit: { damage: [{ flat: 3, type: 'slashing' }] } } },
    };
    const { campaignId, encounterId, heroId, creature } = await heroTurn([sword], { requireDmTurnConfirmation: true });
    const face = (value: number) => (jest.spyOn(crypto, 'randomInt') as unknown as jest.Mock).mockImplementation(() => value);
    const hp = async () => ((await rest('dm', 'get', `/encounters/${encounterId}`)) as { combatants: Combatant[] }).combatants.find((c) => c.id === creature)!.hpCurrent!;
    const chains: string[] = [];
    for (const [, resolve] of surfaces) {
      const before = await hp();
      const declared: ActionResolveResult[] = [];
      for (const value of [11, 12]) {
        face(value);
        declared.push(await resolve('player', encounterId, { actorCombatantId: heroId, actionName: 'Sword', targetIds: [creature] }));
      }
      expect(declared.map((d) => [d.canApply, d.resolution.targets[0].naturalRoll])).toEqual([[false, 11], [false, 12]]);
      for (const { chainId } of declared) await rest('dm', 'post', `/encounters/${encounterId}/actions/apply`, { chainId });
      expect(await hp()).toBe(before - 6);
      chains.push(...declared.map((d) => d.chainId));
    }
    // The DM can see every declaration.
    const log = db.select().from(auditLog).where(and(eq(auditLog.campaignId, campaignId), eq(auditLog.action, 'encounter.action.declared'))).all();
    expect(log.map((row) => (JSON.parse(row.detail!) as { chainId: string }).chainId).sort()).toEqual(chains.sort());
  });
});
