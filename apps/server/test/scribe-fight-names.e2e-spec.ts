import { and, eq, inArray } from 'drizzle-orm';
import { ActionResolveRequest } from '@campfire/schema';
import type { RequestUser } from '../src/common/user.types';
import { DB, type DrizzleDb } from '../src/db/db.module';
import { diceRolls, encounterEvents, rulePacks } from '../src/db/schema';
import { CampaignsService } from '../src/modules/campaigns/campaigns.service';
import { CharactersService } from '../src/modules/characters/characters.service';
import { ActionResolverService } from '../src/modules/encounters/action-resolver.service';
import { EncountersService } from '../src/modules/encounters/encounters.service';
import { NpcsService } from '../src/modules/npcs/npcs.service';
import { ScribeService } from '../src/modules/scribe/scribe.service';
import { actorIsUser } from '../src/modules/scribe/scribe-consent';
import { closeTestApp, createTestApp, type TestAppContext } from './test-app';

/**
 * A recap is written from the fight's log, which names the creatures in the fight. The name of
 * the person at the keyboard is not part of the story and must not go into it (issue #1520).
 *
 * This runs a real fight and looks for that name in what the recap is written from. A new kind
 * of fight event belongs here as one more step.
 */
describe('a recap does not name the people who ran the fight', () => {
  const NAME = 'Dana At The Keyboard';
  const dana: RequestUser = { id: 'dev:dana', name: NAME, serverRole: 'user', devRole: 'dm' };
  const PLAYER_NAME = 'Pat From Next Door';
  const pat: RequestUser = { id: 'dev:pat', name: PLAYER_NAME, serverRole: 'user', devRole: 'player' };
  let ctx: TestAppContext;
  let campaignId: number;
  let encounterId: number;

  beforeAll(async () => {
    ctx = await createTestApp();
    const fights = ctx.app.get(EncountersService);
    const actions = ctx.app.get(ActionResolverService);
    campaignId = (await ctx.app.get(CampaignsService).create({ name: 'Names' }, dana)).id;
    await ctx.app
      .get(CharactersService)
      .create(campaignId, { name: 'Rook', status: 'active', hpCurrent: 20, hpMax: 20, resources: { ki: { max: 2, used: 0, name: 'Ki' } } }, dana, 'dm');

    await ctx.app.get(NpcsService).create(campaignId, { name: 'Innkeeper' }, dana, 'dm');
    const fight = await fights.create(campaignId, { name: 'Ambush', hidden: false }, dana, 'dm');
    encounterId = fight.id;
    const rook = fight.combatants[0].id;
    const goblin = (await fights.addCombatant(encounterId, { kind: 'monster', name: 'Goblin', hpMax: 30 }, dana, 'dm')).id;
    const wolf = (await fights.addCombatant(encounterId, { kind: 'monster', name: 'Wolf', hpMax: 10 }, dana, 'dm')).id;

    const plan = await fights.previewTokenBatch(encounterId, { placements: [{ combatantId: rook, x: 20, y: 20 }], mapAspect: 1 }, dana, 'dm');
    const placed = await fights.applyTokenBatch(encounterId, { previewToken: plan.previewToken, idempotencyKey: 'place' }, dana, 'dm');
    await fights.undoTokenBatch(encounterId, { undoToken: placed.undoToken, idempotencyKey: 'unplace' }, dana, 'dm');

    await fights.rollInitiative(encounterId, dana, 'dm');
    await fights.start(encounterId, dana, 'dm');
    await fights.quickRoll(encounterId, { combatantId: goblin, actionName: 'Bite', kind: 'to-hit', expr: '1d20+4', mode: 'flat' }, dana, 'dm');
    // Without a creature, a quick roll is written down under the name of whoever made it.
    await fights.quickRoll(encounterId, { actionName: 'Trap', kind: 'damage', expr: '1d6', mode: 'flat' }, dana, 'dm');
    await fights.quickRoll(encounterId, { actionName: 'Shove', kind: 'to-hit', expr: '2', mode: 'flat' }, pat, 'player');
    await fights.quickRoll(encounterId, { actionName: 'Kick', kind: 'damage', expr: '1d4', mode: 'flat' }, pat, 'player');
    await fights.logPhysicalRollForCampaign(campaignId, { total: 12, label: 'Luck', actor: PLAYER_NAME }, dana, 'dm');
    for (const actor of ['Rook', 'Goblin', 'Innkeeper']) await fights.logPhysicalRollForCampaign(campaignId, { total: 9, label: 'Climb', actor }, dana, 'dm');
    await fights.adjustCombatantResource(encounterId, rook, { key: 'ki', delta: 1 }, dana, 'dm');
    const cut = actions.resolve(
      encounterId,
      ActionResolveRequest.parse({
        actorCombatantId: rook,
        actionName: 'Cut',
        spec: {
          mode: 'save',
          save: { ability: 'DEX', dc: { kind: 'fixed', dc: 30 } },
          targets: { count: 1, allow: 'any' },
          outcomes: { failure: { damage: [{ flat: 3, type: 'slashing' }], conditions: [{ name: 'Prone' }] } },
        },
        targetIds: [goblin],
        commit: true,
      }),
      dana,
      'dm',
    );
    actions.undo(encounterId, cut.undoToken!, dana, 'dm');
    await fights.updateCombatant(encounterId, goblin, { hpDelta: -5, addConditions: ['Poisoned'] }, dana, 'dm');
    await fights.updateCombatant(encounterId, goblin, { hpDelta: 2 }, dana, 'dm');
    await fights.nextTurn(encounterId, {}, dana, 'dm');
    await fights.undoTurn(encounterId, dana, 'dm');
    await fights.updateCombatant(encounterId, rook, { hpSet: 0 }, dana, 'dm');
    await fights.rollDeathSave(encounterId, rook, 'death-save', dana, 'dm');
    await fights.removeCombatant(encounterId, wolf, dana, 'dm');
    await fights.end(encounterId, dana, 'dm');
  });
  afterAll(async () => {
    if (ctx) await closeTestApp(ctx);
  });

  it.each(['external', 'local'] as const)('in the fight log, for the %s model', async (egress) => {
    const { source } = await ctx.app.get(ScribeService).assembleSourceWithConsent(campaignId, undefined, egress);
    const events = source.encounters.flatMap((encounter) => encounter.events ?? []);

    // The fight itself is there, with the names of the creatures.
    expect(events.map((event) => event.type)).toEqual(
      expect.arrayContaining(['token_batch', 'roll', 'resource_changed', 'damage', 'heal', 'condition', 'correction', 'turn', 'note']),
    );
    expect(events.some((event) => event.actor === 'Rook')).toBe(true);
    for (const name of [NAME, PLAYER_NAME]) {
      expect(JSON.stringify(events)).not.toContain(name);
      // A model on the same server may be told who rolled the dice; one outside needs their consent.
      if (egress === 'external') expect(JSON.stringify(source)).not.toContain(name);
    }
    // What was rolled stays.
    expect(source.diceRolls?.some((roll) => roll.label?.endsWith('Shove (to-hit)'))).toBe(true);
    expect(source.diceRolls?.filter((roll) => roll.label === 'Climb').map((roll) => roll.actor).sort()).toEqual(['Goblin', 'Innkeeper', 'Rook']);
  });

  it('nor by an earlier name, when they have changed it since the roll', async () => {
    const db = ctx.app.get<DrizzleDb>(DB);
    db.update(diceRolls).set({ rollerName: 'New Name' }).where(eq(diceRolls.rollerUserId, pat.id)).run();
    const { source } = await ctx.app.get(ScribeService).assembleSourceWithConsent(campaignId, undefined, 'external');
    expect(JSON.stringify(source)).not.toContain(PLAYER_NAME);
    expect(JSON.stringify(source)).not.toContain('New Name');
  });

  it('nor when the escalation die moves, also because the last in the round is removed', async () => {
    const fights = ctx.app.get(EncountersService);
    await ctx.app.get<DrizzleDb>(DB).insert(rulePacks).values({ slug: 'archmage-srd', name: 'Archmage SRD', installedAt: new Date().toISOString() });
    const { id } = await ctx.app.get(CampaignsService).create({ name: 'Escalation', ruleSystem: 'archmage-srd' }, dana);
    const fight = await fights.create(id, { name: 'Duel', hidden: false }, dana, 'dm');
    const first = await fights.addCombatant(fight.id, { kind: 'monster', name: 'Ogre', hpMax: 30 }, dana, 'dm');
    const last = await fights.addCombatant(fight.id, { kind: 'monster', name: 'Imp', hpMax: 10 }, dana, 'dm');
    await fights.updateCombatant(fight.id, first.id, { initiative: 20 }, dana, 'dm');
    await fights.updateCombatant(fight.id, last.id, { initiative: 10 }, dana, 'dm');
    await fights.start(fight.id, dana, 'dm');
    await fights.nextTurn(fight.id, {}, dana, 'dm');
    await fights.removeCombatant(fight.id, last.id, dana, 'dm');
    expect(await fights.getRowOrThrow(fight.id)).toMatchObject({ round: 2, currentCombatantId: first.id });

    const { source } = await ctx.app.get(ScribeService).assembleSourceWithConsent(id, undefined, 'external');
    const events = source.encounters.flatMap((encounter) => encounter.events ?? []);
    expect(events).toContainEqual(expect.objectContaining({ type: 'override', round: 2, detail: 'escalation die round 2 default +1' }));
    expect(JSON.stringify(source)).not.toContain(NAME);
  });

  it('every stored event that does carry the name is one that the recap clears', () => {
    const named = ctx.app
      .get<DrizzleDb>(DB)
      .select()
      .from(encounterEvents)
      .where(and(eq(encounterEvents.encounterId, encounterId), inArray(encounterEvents.actor, [NAME, PLAYER_NAME])))
      .all();
    expect(new Set(named.map((event) => event.type))).toEqual(new Set(['token_batch', 'roll']));
    expect(named.filter((event) => !actorIsUser(event))).toEqual([]);
  });
});
