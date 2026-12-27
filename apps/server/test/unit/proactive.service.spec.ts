import { Test, TestingModule } from '@nestjs/testing';
import { ConflictException } from '@nestjs/common';
import { Subject } from 'rxjs';
import { MOST_CREATURES_WITHOUT_A_PERSON, ProactiveService } from '../../src/modules/ai-driver/proactive.service';
import { CampaignEventsService } from '../../src/modules/events/campaign-events.service';
import type { CampaignEvent } from '@campfire/schema';
import { AiDriverService } from '../../src/modules/ai-driver/ai-driver.service';
import { AiDmService } from '../../src/modules/ai-dm/ai-dm.service';

describe('ProactiveService', () => {
  let service: ProactiveService;
  let events: jest.Mocked<CampaignEventsService>;
  let driver: jest.Mocked<AiDriverService>;
  let aiDm: jest.Mocked<AiDmService>;
  let eventStream: Subject<CampaignEvent>;

  beforeEach(async () => {
    eventStream = new Subject<CampaignEvent>();
    events = {
      streamFor: jest.fn().mockReturnValue(eventStream),
    } as any;

    driver = {
      getSession: jest.fn().mockReturnValue({ status: 'idle' }),
      systemActor: jest.fn().mockReturnValue({ id: 'system:proactive' }),
      runTurn: jest.fn().mockResolvedValue({ tokensUsed: 100 }),
      onNothingWaits: jest.fn(),
      creatureToPlay: jest.fn().mockReturnValue(null),
      runsAlone: jest.fn().mockReturnValue(false),
      playerIsUp: jest.fn().mockReturnValue(false),
      startedItself: jest.fn().mockReturnValue(false),
      actsUnasked: jest.fn().mockReturnValue(false),
      tellItWaits: jest.fn(),
    } as any;

    aiDm = {
      registerProactiveSettingsCallback: jest.fn(),
      isExperimentalEnabled: jest.fn().mockResolvedValue(true),
    } as any;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProactiveService,
        { provide: CampaignEventsService, useValue: events },
        { provide: AiDriverService, useValue: driver },
        { provide: AiDmService, useValue: aiDm },
      ],
    }).compile();

    service = module.get<ProactiveService>(ProactiveService);
  });

  afterEach(() => {
    service.onModuleDestroy();
  });

  it('subscribes to events when startWatching is called with active triggers', () => {
    service.startWatching(1, {
      enabled: true,
      triggers: { encounterEnded: true, hpCritical: false, objectiveCompleted: false, npcTurn: false },
      cooldownSeconds: 300,
      maxProactiveTokensPerHour: 5000,
    });

    expect(events.streamFor).toHaveBeenCalledWith(1);
    expect(service.isWatching(1)).toBe(true);
  });

  it('does not subscribe if no triggers are enabled', () => {
    service.startWatching(1, {
      enabled: true,
      triggers: { encounterEnded: false, hpCritical: false, objectiveCompleted: false, npcTurn: false },
      cooldownSeconds: 300,
      maxProactiveTokensPerHour: 5000,
    });

    expect(events.streamFor).not.toHaveBeenCalled();
    expect(service.isWatching(1)).toBe(false);
  });

  it('triggers a proactive turn on matching event', async () => {
    service.startWatching(1, {
      enabled: true,
      triggers: { encounterEnded: true, hpCritical: false, objectiveCompleted: false, npcTurn: false },
      cooldownSeconds: 300,
      maxProactiveTokensPerHour: 5000,
    });

    eventStream.next({ type: 'encounter.ended' } as any);

    // wait for promises
    await new Promise(setImmediate);

    expect(driver.runTurn).toHaveBeenCalledWith(
      1,
      { id: 'system:proactive' },
      expect.stringContaining('encounter has just ended'),
      expect.objectContaining({ proactive: true })
    );
  });

  it('respects cooldown between triggers', async () => {
    service.startWatching(1, {
      enabled: true,
      triggers: { encounterEnded: true, hpCritical: false, objectiveCompleted: false, npcTurn: false },
      cooldownSeconds: 300,
      maxProactiveTokensPerHour: 5000,
    });

    eventStream.next({ type: 'encounter.ended' } as any);
    eventStream.next({ type: 'encounter.ended' } as any); // Should be ignored

    await new Promise(setImmediate);

    expect(driver.runTurn).toHaveBeenCalledTimes(1);
  });

  it('skips if session is busy', async () => {
    driver.getSession.mockReturnValue({ status: 'running', state: 'running' } as any);

    service.startWatching(1, {
      enabled: true,
      triggers: { encounterEnded: true, hpCritical: false, objectiveCompleted: false, npcTurn: false },
      cooldownSeconds: 300,
      maxProactiveTokensPerHour: 5000,
    });

    eventStream.next({ type: 'encounter.ended' } as any);

    await new Promise(setImmediate);

    expect(driver.runTurn).not.toHaveBeenCalled();
  });

  it('skips if session is frozen in human_control', async () => {
    driver.getSession.mockReturnValue({ status: 'idle', state: 'human_control' } as any);

    service.startWatching(1, {
      enabled: true,
      triggers: { encounterEnded: true, hpCritical: false, objectiveCompleted: false, npcTurn: false },
      cooldownSeconds: 300,
      maxProactiveTokensPerHour: 5000,
    });

    eventStream.next({ type: 'encounter.ended' } as any);

    await new Promise(setImmediate);

    expect(driver.runTurn).not.toHaveBeenCalled();
  });

  it('skips while a change of the AI waits for a DM, and that does not start the cooldown (#2452)', async () => {
    const session = { status: 'idle', state: 'collaborative', pendingToolConfirmations: { a: { everyChangeWaited: true } } };
    driver.getSession.mockReturnValue(session as any);

    service.startWatching(1, {
      enabled: true,
      triggers: { encounterEnded: true, hpCritical: false, objectiveCompleted: false, npcTurn: false },
      cooldownSeconds: 300,
      maxProactiveTokensPerHour: 5000,
    });

    eventStream.next({ type: 'encounter.ended' } as any);
    await new Promise(setImmediate);
    expect(driver.runTurn).not.toHaveBeenCalled();

    driver.getSession.mockReturnValue({ ...session, pendingToolConfirmations: {} } as any);
    eventStream.next({ type: 'encounter.ended' } as any);
    await new Promise(setImmediate);
    expect(driver.runTurn).toHaveBeenCalledTimes(1);
  });

  it('does not trigger hpCritical when HP data is missing', async () => {
    service.startWatching(1, {
      enabled: true,
      triggers: { encounterEnded: false, hpCritical: true, objectiveCompleted: false, npcTurn: false },
      cooldownSeconds: 300,
      maxProactiveTokensPerHour: 5000,
    });

    eventStream.next({ type: 'character.updated', data: { characterId: 1 } } as any);

    await new Promise(setImmediate);

    expect(driver.runTurn).not.toHaveBeenCalled();
  });

  it('rejects unknown manual trigger types without a custom prompt', async () => {
    await expect(service.manualTrigger(1, 'notARealTrigger')).rejects.toThrow('Unknown proactive trigger type');
  });

  it('respects hourly token budget', async () => {
    service.startWatching(1, {
      enabled: true,
      triggers: { encounterEnded: true, hpCritical: false, objectiveCompleted: false, npcTurn: false },
      cooldownSeconds: 0,
      maxProactiveTokensPerHour: 50, // budget is 50, turn takes 100
    });

    eventStream.next({ type: 'encounter.ended' } as any);
    await new Promise(setImmediate);
    expect(driver.runTurn).toHaveBeenCalledTimes(1); // First turn allowed (budget checked before turn)

    eventStream.next({ type: 'encounter.ended' } as any);
    await new Promise(setImmediate);
    expect(driver.runTurn).toHaveBeenCalledTimes(1); // Second turn blocked
  });

  it('triggers proactive turn on encounter.turn_changed for NPC combatant', async () => {
    service.startWatching(1, {
      enabled: true,
      triggers: { encounterEnded: false, hpCritical: false, objectiveCompleted: false, npcTurn: true },
      cooldownSeconds: 300,
      maxProactiveTokensPerHour: 5000,
    });

    eventStream.next({ type: 'encounter.turn_changed', combatantKind: 'npc' } as any);
    await new Promise(setImmediate);

    expect(driver.runTurn).toHaveBeenCalledWith(
      1,
      { id: 'system:proactive' },
      expect.stringContaining('NPC or monster turn'),
      expect.objectContaining({ proactive: true })
    );
  });

  it('does not trigger a proactive turn for an undone NPC turn', async () => {
    service.startWatching(1, {
      enabled: true,
      triggers: { encounterEnded: false, hpCritical: false, objectiveCompleted: false, npcTurn: true },
      cooldownSeconds: 300,
      maxProactiveTokensPerHour: 5000,
    });

    eventStream.next({ type: 'encounter.turn_changed', combatantKind: 'npc', turnReverted: true } as any);
    await new Promise(setImmediate);

    expect(driver.runTurn).not.toHaveBeenCalled();
  });

  it.each(['runsAlone', 'playerIsUp'] as const)('leaves the older npcTurn setting alone when %s', async (reason) => {
    const triggers = { encounterEnded: false, hpCritical: false, objectiveCompleted: false, npcTurn: true };
    service.startWatching(1, { enabled: true, triggers, cooldownSeconds: 0, maxProactiveTokensPerHour: 5000 });
    driver[reason].mockReturnValue(true);
    eventStream.next({ type: 'encounter.turn_changed', campaignId: 1, combatantKind: 'npc' } as any);
    await new Promise(setImmediate);
    expect(driver.runTurn).not.toHaveBeenCalled();
    driver[reason].mockReturnValue(false);
    eventStream.next({ type: 'encounter.turn_changed', campaignId: 1, combatantKind: 'npc' } as any);
    await new Promise(setImmediate);
    expect(driver.runTurn).toHaveBeenCalledTimes(1);
  });

  it('manualTrigger executes immediately', async () => {
    await service.manualTrigger(1, 'encounterEnded', 'custom prompt');

    expect(driver.runTurn).toHaveBeenCalledWith(
      1,
      { id: 'system:proactive' },
      'custom prompt',
      expect.objectContaining({ proactive: true })
    );
  });

  describe('the turns of monsters while the AI runs the game alone', () => {
    const turnOf = (combatantId: number | null, combatantKind: string | null, turnReverted = false) =>
      eventStream.next({ type: 'encounter.turn_changed', campaignId: 1, encounterId: 5, currentCombatantId: combatantId, combatantKind, turnReverted } as any);
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    let seatChanged: (campaignId: number, settings: null, seatEnabled: boolean) => void;

    beforeEach(() => {
      seatChanged = aiDm.registerProactiveSettingsCallback.mock.calls[0][0] as any;
      seatChanged(1, null, true);
      driver.creatureToPlay.mockReturnValue({ combatantId: 7, lair: false });
    });

    /** The AI, in a turn that nobody asked for, ends that turn; the next creature is up when it is done. */
    const aiPassesTo = async (combatantId: number) => {
      driver.startedItself.mockReturnValue(true);
      driver.actsUnasked.mockReturnValue(true);
      driver.creatureToPlay.mockReturnValue(null);
      turnOf(combatantId, 'monster');
      driver.actsUnasked.mockReturnValue(false);
      driver.creatureToPlay.mockReturnValue({ combatantId, lair: false });
      driver.onNothingWaits.mock.calls[0][0](1);
      await settle();
    };
    const personPassesTo = async (combatantId: number) => {
      driver.creatureToPlay.mockReturnValue({ combatantId, lair: false });
      turnOf(combatantId, 'monster');
      await settle();
    };

    it('starts one turn without any proactive setting, with the normal limits, and never as a queued message', async () => {
      await personPassesTo(7);
      expect(driver.runTurn).toHaveBeenCalledTimes(1);
      expect(driver.runTurn.mock.calls[0][3]).toEqual({ proactive: true, nowOrNever: true });
    });

    it('plays each creature once, then says one time that it waits, until a person takes part', async () => {
      await personPassesTo(7);
      await aiPassesTo(8);
      expect(driver.runTurn).toHaveBeenCalledTimes(2);
      expect(driver.tellItWaits).not.toHaveBeenCalled();
      await aiPassesTo(7);
      driver.onNothingWaits.mock.calls[0][0](1);
      await settle();
      expect(driver.runTurn).toHaveBeenCalledTimes(2);
      expect(driver.tellItWaits).toHaveBeenCalledTimes(1);
      // A message from a person: the AI is done with it, and the creature is still up.
      driver.startedItself.mockReturnValue(false);
      driver.onNothingWaits.mock.calls[0][0](1);
      await settle();
      expect(driver.runTurn).toHaveBeenCalledTimes(3);
      driver.startedItself.mockReturnValue(true);
      await personPassesTo(7);
      expect(driver.runTurn).toHaveBeenCalledTimes(4);
    });

    it('plays a round with 80 monsters, and stops at the limit in any case', async () => {
      await personPassesTo(1);
      for (let id = 2; id <= 80; id += 1) await aiPassesTo(id);
      expect(driver.runTurn).toHaveBeenCalledTimes(80);
      expect(driver.tellItWaits).not.toHaveBeenCalled();
      for (let id = 81; id <= MOST_CREATURES_WITHOUT_A_PERSON + 5; id += 1) await aiPassesTo(id);
      expect(driver.runTurn).toHaveBeenCalledTimes(MOST_CREATURES_WITHOUT_A_PERSON);
      expect(driver.tellItWaits).toHaveBeenCalled();
    });

    it('asks for a lair action once, and tells the AI which tool ends it', async () => {
      const lair = async (turnReverted = false) => {
        driver.creatureToPlay.mockReturnValue({ combatantId: null, lair: true });
        turnOf(null, null, turnReverted);
        await settle();
      };
      await lair();
      expect(driver.runTurn).toHaveBeenCalledTimes(1);
      expect(driver.runTurn.mock.calls[0][2]).toContain('End it with next_turn');
      driver.startedItself.mockReturnValue(true);
      driver.onNothingWaits.mock.calls[0][0](1);
      await settle();
      expect(driver.runTurn).toHaveBeenCalledTimes(1);
      expect(driver.tellItWaits).toHaveBeenCalledTimes(1);
      // Taken back: it is for the person to say what happens next.
      await lair(true);
      expect(driver.runTurn).toHaveBeenCalledTimes(1);
      expect(driver.tellItWaits).toHaveBeenCalledTimes(2);
      // The next round.
      await lair();
      expect(driver.runTurn).toHaveBeenCalledTimes(2);
    });

    it('says that it waits when the turn could not start', async () => {
      driver.runTurn.mockRejectedValueOnce(new Error('no budget'));
      await personPassesTo(7);
      expect(driver.tellItWaits).toHaveBeenCalledTimes(1);
    });

    it('says that once, not at every creature, until a turn could start again', async () => {
      driver.runTurn.mockRejectedValue(new Error('no budget'));
      for (const id of [7, 8, 7, 8]) await personPassesTo(id);
      expect(driver.tellItWaits).toHaveBeenCalledTimes(1);
      driver.runTurn.mockResolvedValue({ tokensUsed: 1 } as any);
      await personPassesTo(7);
      // It started, but the creature is still up.
      expect(driver.tellItWaits).toHaveBeenCalledTimes(2);
    });

    it('starts and says nothing while AI is off on the whole server', async () => {
      (aiDm.isExperimentalEnabled as jest.Mock).mockResolvedValue(false);
      await personPassesTo(7);
      turnOf(7, 'monster', true);
      await settle();
      expect(driver.runTurn).not.toHaveBeenCalled();
      expect(driver.tellItWaits).not.toHaveBeenCalled();
    });

    it('starts nothing for a turn taken back, or when the AI may not play', async () => {
      turnOf(7, 'monster', true);
      driver.creatureToPlay.mockReturnValue(null);
      turnOf(8, 'monster');
      await settle();
      expect(driver.runTurn).not.toHaveBeenCalled();
    });

    it('asks again after the turn that was in the way, and when a person lets the AI play on', async () => {
      driver.runTurn.mockRejectedValueOnce(new ConflictException('busy'));
      await personPassesTo(7);
      driver.startedItself.mockReturnValue(true);
      const nothingWaits = driver.onNothingWaits.mock.calls[0][0];
      nothingWaits(1);
      await settle();
      expect(driver.runTurn).toHaveBeenCalledTimes(2);
      nothingWaits(1);
      await settle();
      expect(driver.runTurn).toHaveBeenCalledTimes(2);
      nothingWaits(1, true);
      await settle();
      expect(driver.runTurn).toHaveBeenCalledTimes(3);
    });

    it('stops when the seat is switched off', async () => {
      seatChanged(1, null, false);
      turnOf(7, 'monster');
      await settle();
      expect(driver.runTurn).not.toHaveBeenCalled();
    });
  });
});
