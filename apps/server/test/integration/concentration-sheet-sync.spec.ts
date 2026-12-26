import fs from 'node:fs';
import { eq } from 'drizzle-orm';
import { ActionResolveRequest } from '@campfire/schema';
import type { RequestUser } from '../../src/common/user.types';
import { openDatabase } from '../../src/db/db.module';
import { campaigns, characters, combatants, encounters } from '../../src/db/schema';
import { AttachmentDerivativesService } from '../../src/modules/attachments/attachment-derivatives.service';
import { AttachmentsService } from '../../src/modules/attachments/attachments.service';
import { FsDeletionService } from '../../src/modules/attachments/fs-deletion.service';
import { AuditService } from '../../src/modules/audit/audit.service';
import { CampaignLibraryService } from '../../src/modules/campaign-library/campaign-library.service';
import { ActionResolverService } from '../../src/modules/encounters/action-resolver.service';
import { EncountersService } from '../../src/modules/encounters/encounters.service';
import { CampaignEventsService } from '../../src/modules/events/campaign-events.service';
import { ModerationService } from '../../src/modules/moderation/moderation.service';
import type { NotificationsService } from '../../src/modules/notifications/notifications.service';
import { RevisionsService } from '../../src/modules/revisions/revisions.service';
import { RollsService } from '../../src/modules/rolls/rolls.service';
import { makeTempDataDir } from './fixtures';

/**
 * Two promises a fight makes to the character sheets linked to it (issue #1902). Losing
 * concentration is the hard case for both, because it changes the sheets of combatants who were
 * neither the attacker nor the target.
 *
 *  1. Every sheet write moves that sheet's own `updatedAt` forward, and the combatant remembers
 *     exactly that value. Otherwise a stale save is accepted, or HP is not written back later.
 *  2. `encounter.updated` says `sheetMirrored: true` when a sheet changed, and only then. Open
 *     pages reload the sheets because of it.
 */
describe('sheets of linked characters during a fight', () => {
  const dm: RequestUser = { id: 'dm-1', name: 'DM', serverRole: 'user', devRole: 'dm' };
  let dataDir: string;

  beforeEach(() => {
    dataDir = makeTempDataDir();
  });
  afterEach(() => {
    jest.useRealTimers();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  /** Two heroes, a goblin, and a witch who concentrates on a spell that holds nobody yet. */
  function seed() {
    const { orm } = openDatabase(dataDir);
    const audit = new AuditService(orm);
    const events = new CampaignEventsService();
    const notifications: Pick<NotificationsService, 'notifyCampaign' | 'notifyUser'> = {
      notifyCampaign: jest.fn().mockResolvedValue(undefined),
      notifyUser: jest.fn().mockResolvedValue(undefined),
    };
    const tracker = new EncountersService(
      orm,
      audit,
      events,
      new RollsService(orm),
      new RevisionsService(orm, new ModerationService(orm, audit)),
      new AttachmentsService(orm, audit, new FsDeletionService(orm, audit), new AttachmentDerivativesService(orm)),
      new CampaignLibraryService(orm, audit, events),
      notifications as unknown as NotificationsService,
    );
    const actions = new ActionResolverService(orm, events, audit);

    const ts = new Date().toISOString();
    const campaign = orm.insert(campaigns).values({ name: 'Coven', createdAt: ts, updatedAt: ts }).returning().get();
    const encounter = orm
      .insert(encounters)
      .values({ campaignId: campaign.id, name: 'Fight', status: 'running', round: 1, turnIndex: 0, createdAt: ts, updatedAt: ts })
      .returning()
      .get();
    const hero = (name: string) => {
      const sheet = orm
        .insert(characters)
        .values({
          campaignId: campaign.id,
          name,
          hpCurrent: 30,
          hpMax: 30,
          spellSlots: JSON.stringify({ '1': { max: 2, used: 0 } }),
          createdAt: ts,
          updatedAt: ts,
        })
        .returning()
        .get();
      const combatant = orm
        .insert(combatants)
        .values({ encounterId: encounter.id, kind: 'character', characterId: sheet.id, name, hpCurrent: 30, hpMax: 30 })
        .returning()
        .get();
      return { sheet: sheet.id, combatant: combatant.id };
    };
    const monster = (name: string) =>
      orm.insert(combatants).values({ encounterId: encounter.id, kind: 'monster', name, hpCurrent: 30, hpMax: 30 }).returning().get().id;
    const ana = hero('Ana');
    const ben = hero('Ben');
    const witch = monster('Witch');
    const goblin = monster('Goblin');
    orm.update(combatants).set({ turnState: JSON.stringify({ concentration: 'Hold' }) }).where(eq(combatants.id, witch)).run();
    orm.update(encounters).set({ currentCombatantId: witch }).where(eq(encounters.id, encounter.id)).run();

    /** The witch's spell holds this hero. */
    const hold = (target: { sheet: number; combatant: number }) => {
      const held = {
        conditions: JSON.stringify(['Held']),
        conditionInstances: JSON.stringify([{ id: 'held', name: 'Held', isConcentration: true, sourceCombatantId: witch }]),
      };
      orm.update(combatants).set(held).where(eq(combatants.id, target.combatant)).run();
      orm.update(characters).set(held).where(eq(characters.id, target.sheet)).run();
    };
    /** One action that always lands. `damage` 0 leaves the target's HP alone. */
    const act = (actorId: number, targetId: number, damage: number, uses: Record<string, unknown> = {}) =>
      actions.resolve(
        encounter.id,
        ActionResolveRequest.parse({
          actorCombatantId: actorId,
          actionName: 'Curse',
          spec: {
            mode: 'save',
            save: { ability: 'WIS', dc: { kind: 'fixed', dc: 30 } },
            uses,
            targets: { count: 1, allow: 'any' },
            outcomes: { failure: { damage: damage > 0 ? [{ flat: damage, type: 'untyped' }] : [] } },
          },
          targetIds: [targetId],
          commit: true,
        }),
        dm,
        'dm',
      );
    const sheetOf = (who: { sheet: number }) => orm.select().from(characters).where(eq(characters.id, who.sheet)).get()!;
    const combatantOf = (who: { combatant: number }) =>
      orm.select().from(combatants).where(eq(combatants.id, who.combatant)).get()!;
    /** What the last `encounter.updated` during `run` said about the sheets. */
    const saysSheetChanged = async (run: () => unknown): Promise<boolean | undefined> => {
      const seen: Array<{ type: string; sheetMirrored?: boolean }> = [];
      const subscription = events.streamFor(campaign.id).subscribe((event) => seen.push(event));
      try {
        await run();
      } finally {
        subscription.unsubscribe();
      }
      const updates = seen.filter((event) => event.type === 'encounter.updated');
      expect(updates.length).toBeGreaterThan(0);
      return updates[updates.length - 1].sheetMirrored;
    };
    return { orm, tracker, actions, encounterId: encounter.id, ana, ben, witch, goblin, hold, act, sheetOf, combatantOf, saysSheetChanged };
  }
  type Fight = ReturnType<typeof seed>;

  const waysToLoseConcentration: Array<[string, (fight: Fight) => unknown]> = [
    ['the DM sets the witch to 0 HP', (f) => f.tracker.updateCombatant(f.encounterId, f.witch, { hpDelta: -30 }, dm, 'dm')],
    ['an action drops the witch', (f) => f.act(f.goblin, f.witch, 30)],
    ['the witch starts another spell', (f) => f.act(f.witch, f.goblin, 0, { concentration: true })],
  ];

  describe.each(waysToLoseConcentration)('%s', (_way, loseConcentration) => {
    it('moves every freed hero’s sheet forward from its own last change', async () => {
      const fight = seed();
      fight.hold(fight.ana);
      fight.hold(fight.ben);
      // One sheet was saved in this very millisecond, the other already stands a little ahead of the clock.
      const now = new Date('2026-01-01T00:00:00.000Z');
      const ahead = new Date(now.getTime() + 5).toISOString();
      jest.useFakeTimers({ now, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
      fight.orm.update(characters).set({ updatedAt: now.toISOString() }).where(eq(characters.id, fight.ana.sheet)).run();
      fight.orm.update(characters).set({ updatedAt: ahead }).where(eq(characters.id, fight.ben.sheet)).run();

      await loseConcentration(fight);

      for (const [who, before] of [
        [fight.ana, now.toISOString()],
        [fight.ben, ahead],
      ] as const) {
        const sheet = fight.sheetOf(who);
        expect(JSON.parse(sheet.conditions)).toEqual([]);
        expect(sheet.updatedAt > before).toBe(true);
        expect(fight.combatantOf(who).sheetSyncedUpdatedAt).toBe(sheet.updatedAt);
      }
    });

    it('says a sheet changed only when a hero was held', async () => {
      const held = seed();
      held.hold(held.ana);
      expect(await held.saysSheetChanged(() => loseConcentration(held))).toBe(true);

      fs.rmSync(dataDir, { recursive: true, force: true });
      dataDir = makeTempDataDir();
      const free = seed();
      expect(await free.saysSheetChanged(() => loseConcentration(free))).toBe(false);
    });
  });

  it.each<[string, boolean, (fight: Fight) => ReturnType<Fight['act']>]>([
    ['an action that hurt a hero', true, (f) => f.act(f.goblin, f.ana.combatant, 5)],
    ['an action that cost a hero a spell slot', true, (f) => f.act(f.ana.combatant, f.goblin, 5, { spellLevel: 1 })],
    ['an action between monsters', false, (f) => f.act(f.witch, f.goblin, 5)],
  ])('applying and undoing %s says whether a sheet changed', async (_what, changesSheet, run) => {
    const fight = seed();
    let applied!: ReturnType<Fight['act']>;
    expect(await fight.saysSheetChanged(() => (applied = run(fight)))).toBe(changesSheet);
    expect(await fight.saysSheetChanged(() => fight.actions.undo(fight.encounterId, applied.undoToken!, dm, 'dm'))).toBe(changesSheet);
    expect(fight.sheetOf(fight.ana)).toMatchObject({ hpCurrent: 30, spellSlots: JSON.stringify({ '1': { max: 2, used: 0 } }) });
  });
});
