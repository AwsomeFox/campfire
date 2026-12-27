/**
 * Proactive DM service (#1044). Subscribes to campaign events and triggers
 * autonomous AI DM turns when game conditions are met (encounter ended, HP
 * critical, objective completed). Budget-metered and rate-limited.
 */

import { BadRequestException, ConflictException, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Subscription } from 'rxjs';
import { filter } from 'rxjs/operators';
import { CampaignEventsService } from '../events/campaign-events.service';
import { AiDriverService, isMidTurnFrozenState, waitsForDm, type RunTurnOptions } from './ai-driver.service';
import { AiDmService } from '../ai-dm/ai-dm.service';
import type { AiDmProactiveSettings, CampaignEvent } from '@campfire/schema';

// Proactive trigger types and their corresponding event patterns
const TRIGGER_EVENT_MAP: Record<string, string[]> = {
  encounterEnded: ['encounter.ended'],
  hpCritical: ['character.updated'],  // Filtered further by HP threshold
  objectiveCompleted: ['quest.objective_completed', 'quest.completed'],
  npcTurn: ['encounter.turn_changed'],
};

// Proactive prompt templates per trigger type
const PROACTIVE_PROMPTS: Record<string, string> = {
  encounterEnded: [
    'The encounter has just ended. As the DM, consider:',
    '- Suggesting a short rest if the party took significant damage',
    '- Highlighting interesting loot or environmental details',
    '- Advancing the narrative naturally to the next scene',
    '- Offering quest hooks or environmental observations',
    'Respond naturally in character as the DM. Keep it concise.',
  ].join('\n'),
  hpCritical: [
    'A party member\'s HP has dropped to a critical level (below 25%).',
    'As the DM, consider:',
    '- Acknowledging the danger in the narrative',
    '- Subtly reminding about healing options if appropriate',
    '- Adjusting the environmental tension',
    'Do NOT break immersion. Respond naturally.',
  ].join('\n'),
  objectiveCompleted: [
    'A quest objective has been completed.',
    'As the DM, consider:',
    '- Acknowledging the achievement',
    '- Revealing what comes next in the story',
    '- Offering new quest hooks or branching paths',
    'Respond naturally in character as the DM.',
  ].join('\n'),
  npcTurn: [
    'It is now an NPC or monster turn in the encounter.',
    'As the DM, take their combat turn:',
    '- Resolve their action, movement, or spell using tools',
    '- Narrate the action briefly and clearly',
    '- Advance to the next turn when finished using end_turn',
  ].join('\n'),
};

/** While the AI runs the game alone, each creature gets a turn of its own. */
const ONE_CREATURE_ONLY =
  "\nPlay only this creature's turn. If it has already acted, only end its turn. Then stop: you are asked again for the next creature, and players play their own characters and the creatures given to them.";

/** The step of the lair in the order. Only the DM moves it on. */
const LAIR_ACTION = [
  'It is now the lair action in the encounter. No creature has the turn, and no player can go on.',
  'As the DM, play it:',
  '- Choose one lair action from the statblock of the creature whose lair this is, and resolve it using tools',
  '- Narrate it briefly and clearly',
  '- End it with next_turn. end_turn does not work here',
  'Play only this lair action. If it has already happened, only end it. Then stop: you are asked again for the next creature, and players play their own characters.',
].join('\n');

/** For example when the monsters are down and the characters lie stable. */
const NOBODY_CAN_ACT = [
  'Nobody in the fight can act now, so the order stands still, and no player can move it on.',
  'As the DM, decide what happens:',
  '- If the fight is over, end it with end_encounter',
  '- If somebody can act again, go on with next_turn. end_turn does not work here',
  '- Narrate it briefly and clearly, then stop',
].join('\n');

/** The most creatures the AI plays before a person has to take part again. A large fight has fewer in a round. */
export const MOST_CREATURES_WITHOUT_A_PERSON = 100;

/** The turns of monsters and NPCs while the AI runs the game alone. */
interface CreatureTurns {
  subscription: Subscription;
  /**
   * The creatures the AI was asked to play since a person last took part, and null for a step without
   * a creature, such as a lair action. Each is asked for once, so
   * that a turn that the AI did not end does not start again and again, and that the AI does not play
   * round after round alone.
   */
  asked: Set<number | null>;
  /** The story says that the AI waits for the players. */
  saidSo: boolean;
  /** The last turn could not start, for example without token budget. The story says that once, not at every creature. */
  cannotStart: boolean;
}

interface ProactiveCampaignState {
  subscription: Subscription;
  lastTriggerAt: number;
  tokensUsedThisHour: number;
  hourWindowStart: number;
}

@Injectable()
export class ProactiveService implements OnModuleDestroy {
  private readonly logger = new Logger(ProactiveService.name);
  private readonly campaigns = new Map<number, ProactiveCampaignState>();
  private readonly creatureTurns = new Map<number, CreatureTurns>();

  constructor(
    private readonly events: CampaignEventsService,
    private readonly driver: AiDriverService,
    private readonly aiDm: AiDmService,
  ) {
    if (typeof this.aiDm.registerProactiveSettingsCallback !== 'function') {
      this.logger.error(
        'AiDmService.registerProactiveSettingsCallback is unavailable; proactive watching will not start',
      );
      return;
    }
    this.driver.onNothingWaits((campaignId, again) => {
      const turns = this.creatureTurns.get(campaignId);
      if (turns && (again || !this.driver.startedItself(campaignId))) {
        turns.asked.clear();
        turns.saidSo = false;
      }
      void this.playCreature(campaignId);
    });
    this.aiDm.registerProactiveSettingsCallback((campaignId, settings, seatEnabled) => {
      if (seatEnabled === false) this.stopCreatureTurns(campaignId);
      else this.watchCreatureTurns(campaignId);
      if (settings) {
        if (settings.enabled && seatEnabled !== false) {
          this.startWatching(campaignId, settings);
        } else {
          this.stopWatching(campaignId);
        }
      } else if (seatEnabled === false) {
        this.stopWatching(campaignId);
      }
    });
  }

  onModuleDestroy(): void {
    for (const [, state] of this.campaigns) {
      state.subscription.unsubscribe();
    }
    this.campaigns.clear();
    for (const campaignId of [...this.creatureTurns.keys()]) this.stopCreatureTurns(campaignId);
  }

  /**
   * When the turn in a fight goes to a monster or NPC, let the AI play it. This is a part of running
   * the game alone and needs none of the settings below; whether the AI does so is asked at each turn.
   */
  private watchCreatureTurns(campaignId: number): void {
    if (this.creatureTurns.has(campaignId)) return;
    const turns = { asked: new Set<number | null>(), saidSo: false, cannotStart: false };
    const subscription = this.events.streamFor(campaignId).subscribe((event) => {
      if (event.type !== 'encounter.turn_changed') return;
      if (!turns.cannotStart) turns.saidSo = false;
      // A person ended the turn, also while the AI still tells the last one, or wrote the message for which the AI ended it.
      if (!this.driver.actsUnasked(campaignId)) turns.asked.clear();
      // Somebody took a turn back, so what happens next is for them to say. The story says that the AI waits.
      if (event.turnReverted) turns.asked.add(event.currentCombatantId ?? null);
      void this.playCreature(campaignId);
    });
    this.creatureTurns.set(campaignId, Object.assign(turns, { subscription }));
  }

  private stopCreatureTurns(campaignId: number): void {
    this.creatureTurns.get(campaignId)?.subscription.unsubscribe();
    this.creatureTurns.delete(campaignId);
  }

  /** Asked when a turn begins, when a person lets the AI play on, and when the AI is done with a turn. */
  private async playCreature(campaignId: number): Promise<void> {
    const turns = this.creatureTurns.get(campaignId);
    // While AI is off on the whole server, nobody waits for it.
    if (!turns || !this.driver.creatureToPlay(campaignId) || !(await this.aiDm.isExperimentalEnabled())) return;
    // Asked again, because a turn may have started meanwhile.
    const creature = this.driver.creatureToPlay(campaignId);
    if (!creature) return;
    const { combatantId, lair } = creature;
    if (turns.asked.has(combatantId) || turns.asked.size >= MOST_CREATURES_WITHOUT_A_PERSON) return this.sayItWaits(campaignId, turns);
    turns.asked.add(combatantId);
    const prompt = combatantId !== null ? PROACTIVE_PROMPTS.npcTurn + ONE_CREATURE_ONLY : lair ? LAIR_ACTION : NOBODY_CAN_ACT;
    const result = await this.executeProactiveTurn(campaignId, 'npcTurn', prompt, { nowOrNever: true });
    // A message came first. This is asked again after it.
    if (result === 'busy') return void turns.asked.delete(combatantId);
    const couldNotStart = turns.cannotStart;
    turns.cannotStart = result === 'failed';
    // It can start again, so what the story said before no longer counts.
    if (couldNotStart && !turns.cannotStart) turns.saidSo = false;
    // For example no token budget is left, or the first turn after that did not end the creature's turn.
    if ((couldNotStart || turns.cannotStart) && this.driver.creatureToPlay(campaignId)?.combatantId === combatantId) this.sayItWaits(campaignId, turns);
  }

  private sayItWaits(campaignId: number, turns: CreatureTurns): void {
    if (!turns.saidSo) this.driver.tellItWaits(campaignId);
    turns.saidSo = true;
  }

  /**
   * Start watching a campaign for proactive trigger events.
   * Called when a seat is configured with proactiveSettings.enabled = true.
   */
  startWatching(campaignId: number, settings: AiDmProactiveSettings): void {
    this.stopWatching(campaignId);

    const relevantEvents = new Set<string>();
    for (const [trigger, events] of Object.entries(TRIGGER_EVENT_MAP)) {
      if (settings.triggers[trigger as keyof typeof settings.triggers]) {
        for (const e of events) relevantEvents.add(e);
      }
    }

    if (relevantEvents.size === 0) {
      this.logger.debug(`Campaign ${campaignId}: no proactive triggers enabled, skipping`);
      return;
    }

    const subscription = this.events.streamFor(campaignId).pipe(
      filter((event: CampaignEvent) => relevantEvents.has(event.type)),
    ).subscribe({
      next: (event) => void this.handleEvent(campaignId, event, settings).catch(
        (err) => this.logger.error(`Proactive trigger failed for campaign ${campaignId}: ${err.message}`, err.stack),
      ),
    });

    this.campaigns.set(campaignId, {
      subscription,
      lastTriggerAt: 0,
      tokensUsedThisHour: 0,
      hourWindowStart: Date.now(),
    });

    this.logger.log(`Campaign ${campaignId}: proactive watching started (${[...relevantEvents].join(', ')})`);
  }

  /** Stop watching a campaign. */
  stopWatching(campaignId: number): void {
    const state = this.campaigns.get(campaignId);
    if (state) {
      state.subscription.unsubscribe();
      this.campaigns.delete(campaignId);
      this.logger.log(`Campaign ${campaignId}: proactive watching stopped`);
    }
  }

  /** Check if a campaign is being watched. */
  isWatching(campaignId: number): boolean {
    return this.campaigns.has(campaignId);
  }

  /**
   * Manually trigger a proactive turn (POST /ai-dm/trigger).
   */
  async manualTrigger(campaignId: number, triggerType: string, customPrompt?: string): Promise<void> {
    if (!customPrompt && !(triggerType in TRIGGER_EVENT_MAP)) {
      throw new BadRequestException(`Unknown proactive trigger type: ${triggerType}`);
    }
    const prompt = customPrompt ?? PROACTIVE_PROMPTS[triggerType];
    await this.executeProactiveTurn(campaignId, triggerType, prompt);
  }

  private async handleEvent(
    campaignId: number,
    event: CampaignEvent,
    settings: AiDmProactiveSettings,
  ): Promise<void> {
    const state = this.campaigns.get(campaignId);
    if (!state) return;

    // Determine trigger type from event
    const triggerType = this.classifyEvent(event, settings);
    if (!triggerType) return;

    // Cooldown check
    const now = Date.now();
    const cooldownMs = settings.cooldownSeconds * 1000;
    if (now - state.lastTriggerAt < cooldownMs) {
      this.logger.debug(`Campaign ${campaignId}: proactive trigger '${triggerType}' skipped (cooldown)`);
      return;
    }

    // Hourly token budget check
    if (now - state.hourWindowStart > 3_600_000) {
      state.tokensUsedThisHour = 0;
      state.hourWindowStart = now;
    }
    if (state.tokensUsedThisHour >= settings.maxProactiveTokensPerHour) {
      this.logger.debug(`Campaign ${campaignId}: proactive trigger '${triggerType}' skipped (hourly token budget)`);
      return;
    }

    // Check driver session isn't busy or frozen (paused / human_control)
    const session = this.driver.getSession(campaignId);
    if (session.status === 'running' || isMidTurnFrozenState(session.state) || waitsForDm(session)) {
      this.logger.debug(`Campaign ${campaignId}: proactive trigger '${triggerType}' skipped (turn in progress, frozen or waiting for a DM)`);
      return;
    }

    state.lastTriggerAt = now;
    const prompt = PROACTIVE_PROMPTS[triggerType];
    if (!prompt) return;

    await this.executeProactiveTurn(campaignId, triggerType, prompt);
  }

  private classifyEvent(event: CampaignEvent, settings: AiDmProactiveSettings): string | null {
    if ((event.type as string) === 'encounter.ended' && settings.triggers.encounterEnded) {
      return 'encounterEnded';
    }
    if (event.type === 'character.updated' && settings.triggers.hpCritical) {
      // HP critical is checked by examining the event payload — only trigger if
      // the character's HP dropped below 25% of max
      // The event data may include characterId; actual HP check happens in executeProactiveTurn
      const char = (event as any).data;
      if (char && char.hp !== undefined && char.maxHp !== undefined) {
          if (char.hp < (char.maxHp * 0.25)) {
              return 'hpCritical';
          }
      } else {
        return null;
      }
    }
    if (((event.type as string) === 'quest.objective_completed' || (event.type as string) === 'quest.completed') &&
        settings.triggers.objectiveCompleted) {
      return 'objectiveCompleted';
    }
    if (event.type === 'encounter.turn_changed' && settings.triggers.npcTurn) {
      // While the AI runs the game alone, the watch above plays each creature. What a DM gave to a player is theirs.
      if (event.turnReverted || this.driver.runsAlone(event.campaignId) || this.driver.playerIsUp(event.campaignId)) return null;
      const kind = event.combatantKind;
      if (kind && kind !== 'character') {
        return 'npcTurn';
      }
    }
    return null;
  }

  private async executeProactiveTurn(
    campaignId: number,
    triggerType: string,
    prompt: string,
    opts: RunTurnOptions = { maxSteps: 3, maxTokens: 512 }, // Proactive turns should be brief
  ): Promise<'done' | 'busy' | 'failed'> {
    this.logger.log(`Campaign ${campaignId}: executing proactive turn (trigger: ${triggerType})`);

    try {
      const result = await this.driver.runTurn(campaignId, this.driver.systemActor(), prompt, {
        proactive: true,
        ...opts,
      });

      // Meter proactive token usage
      const state = this.campaigns.get(campaignId);
      if (state && result?.tokensUsed) {
        state.tokensUsedThisHour += result.tokensUsed;
      }

      this.logger.log(`Campaign ${campaignId}: proactive turn completed (${result?.tokensUsed ?? 0} tokens)`);
      return 'done';
    } catch (err: unknown) {
      // ConflictException (409) means a turn is already running — that's fine, skip
      if (err instanceof ConflictException) {
        this.logger.debug(`Campaign ${campaignId}: proactive turn skipped (conflict)`);
        return 'busy';
      }
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Campaign ${campaignId}: proactive turn failed (${triggerType}): ${message}`);
      return 'failed';
    }
  }
}
