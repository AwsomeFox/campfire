/**
 * Human-readable summaries for pending AI tool confirmations (issue #1558).
 *
 * "Approve `update_character_hp`?" is not an informed decision. "Approve dealing 7 damage to
 * Thorne?" is. This module turns a queued tool call into a sentence a DM can rule on in the
 * two seconds they have while the table waits.
 *
 * TWO RULES GOVERN WHAT GOES ON SCREEN.
 *
 * 1. NAMES COME WITH THE CHANGE, FROM THE SERVER (#2371). Characters and combatants are numbered
 *    separately, so a number alone does not say who is meant, and the page may not have loaded the
 *    fight. The server knows both, and sends the list to DMs only. Whoever it does not name is
 *    called unknown here, with the number; never a guess.
 *
 * 2. THE SUMMARY IS LOSSY; THE RAW ARGUMENTS ARE ONE CLICK AWAY. A summary that quietly drops an
 *    argument would be worse than a JSON dump, because a DM would approve believing they had
 *    seen the whole call. {@link summariseToolConfirmation} therefore reports `omittedKeys` for
 *    everything it did not put in the sentence, and the panel discloses the full argument object
 *    on demand. Compact by default, complete on request, never silently partial.
 */

import i18n from 'i18next';
import type { AiDmToolConfirmation } from '@campfire/schema';

/** How much of a note or a private message fits in the sentence. */
const NOTE_EXCERPT = 160;

type Names = AiDmToolConfirmation['names'];

export interface ToolConfirmationSummary {
  /** One sentence a DM can rule on. Falls back to the tool name when the tool is unknown. */
  headline: string;
  /**
   * Argument keys NOT reflected in `headline`. Non-empty means the sentence is a summary rather
   * than the whole call, and the UI must say so.
   */
  omittedKeys: string[];
}

/** Who the argument `key` points to; null when it points to nobody. */
function whoIs(args: Record<string, unknown>, names: Names, key: 'characterId' | 'combatantId' | 'actorCombatantId'): string | null {
  const id = num(args[key]);
  return id === null ? null : called(id, names?.[key], key === 'characterId' ? 'unknownCharacter' : 'unknownCombatant');
}

function called(id: number, known: NonNullable<Names>[string] | undefined, unknown: 'unknownCharacter' | 'unknownCombatant'): string {
  if (!known) return say(unknown, { id });
  return known.hp ? say('sameName', { name: known.name, id, ...known.hp }) : known.name;
}

/** The server stops at the maximum, and sends today's when more is asked for. A waiting change can still raise it. */
function setHp(who: string, value: number, known: NonNullable<Names>[string] | undefined): string {
  return known?.hpMax === undefined
    ? say('detail.setHp', { who, value })
    : say('detail.setHpAboveMax', { who, value, max: known.hpMax });
}

/** Everybody in `characterIds`, once each; empty when that is not a list of characters. */
function everyone(args: Record<string, unknown>, names: Names): string[] {
  const ids = Array.isArray(args.characterIds) ? args.characterIds.map(num) : [];
  if (ids.includes(null)) return [];
  return [...new Set(ids.map((id, i) => called(Number(id), names?.[`characterIds.${i}`], 'unknownCharacter')))];
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** "3 × Goblin"; the name alone when there is one, or no number. */
function times(count: number | null, name: string): string {
  return count === null || count === 1 ? name : `${count} × ${name}`;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** A sentence from the card's catalogue; the keys are `table.confirmations.<key>`. */
function say(key: string, values: Record<string, string | number> = {}): string {
  return i18n.t(`table.confirmations.${key}`, { ...values, interpolation: { escapeValue: false } });
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

/**
 * Build the sentence for one queued call, in the language of the page.
 *
 * Every change the AI can ask for has a plain name (`table.confirmations.action.<tool>`). Where the
 * arguments say something a DM needs, a more exact sentence (`table.confirmations.detail`) replaces it.
 */
export function summariseToolConfirmation(
  tool: string,
  args: Record<string, unknown>,
  names?: Names,
  /** The fight on the screen; any other is named. */
  fightOnScreen?: number,
): ToolConfirmationSummary {
  const keys = Object.keys(args);
  const used = new Set<string>();
  // NOT named `use` — the React lint rule treats any `use*` call as a hook, and this is a plain
  // helper in a plain module. `take(key)` marks the key as reflected in the sentence.
  const take = (key: string): unknown => {
    used.add(key);
    return args[key];
  };
  // A creature here can have the same name as one in the fight the DM is looking at (#2371).
  const fight = args.encounterId === fightOnScreen ? undefined : names?.encounterId?.name;
  if (fight) take('encounterId');
  const done = (headline: string): ToolConfirmationSummary => ({
    headline: fight ? say('inFight', { what: headline, fight }) : headline,
    omittedKeys: keys.filter((k) => !used.has(k)),
  });
  /** The plain name: no argument but the fight is in it, so the others are reported as left out. */
  const plain = (): ToolConfirmationSummary => done(
    // Unknown or future tool: name it honestly and let the raw-argument disclosure carry the
    // detail. Inventing a sentence for a shape we do not model would be a summary a DM could
    // not trust, which is worse than no summary at all.
    i18n.exists(`table.confirmations.action.${tool}`) ? say(`action.${tool}`) : tool,
  );

  switch (tool) {
    case 'update_character_hp': {
      const who = whoIs(args, names, 'characterId');
      const delta = num(args.delta) ?? num(args.hpDelta);
      const set = num(args.set) ?? num(args.hpSet);
      // Both or neither: the server refuses the call, so no sentence would be true.
      if (who === null || (set === null ? !delta : delta !== null)) return plain();
      take('characterId');
      if (set !== null) {
        take('set');
        take('hpSet');
        return done(setHp(who, set, names?.characterId));
      }
      take('delta');
      take('hpDelta');
      return done(say(Number(delta) < 0 ? 'detail.damage' : 'detail.heal', { who, amount: Math.abs(Number(delta)) }));
    }
    case 'set_character_conditions': {
      const who = whoIs(args, names, 'characterId');
      const add = strings(args.add);
      const remove = strings(args.remove);
      if (who === null || (add.length === 0 && remove.length === 0)) return plain();
      take('characterId');
      const parts: string[] = [];
      if (add.length > 0) {
        take('add');
        parts.push(say('detail.addConditions', { who, list: add.join(', ') }));
      }
      if (remove.length > 0) {
        take('remove');
        parts.push(say('detail.removeConditions', { who, list: remove.join(', ') }));
      }
      return done(parts.join(' · '));
    }
    case 'update_combatant': {
      const who = whoIs(args, names, 'combatantId');
      if (who === null) return plain();
      take('combatantId');
      const parts: string[] = [];
      // First, as on the server: damage in the same call comes off these.
      if (num(args.hpTemp) !== null) parts.push(say('detail.setTempHp', { who, value: Number(take('hpTemp')) }));
      const delta = num(args.hpDelta);
      if (num(args.hpSet) !== null && args.hpDelta !== undefined) {
        // They exclude each other, and what comes of both depends on the rules: say neither.
      } else if (num(args.hpSet) !== null) {
        const newMax = num(args.hpMax);
        const set = Number(take('hpSet'));
        // A new maximum in the same change comes first, on the server too.
        parts.push(setHp(who, newMax === null ? set : Math.min(set, newMax), names?.combatantId));
      } else if (delta !== null && delta > 0) {
        take('hpDelta');
        parts.push(say('detail.heal', { who, amount: delta }));
      } else if (delta) {
        take('hpDelta');
        let amount = -delta;
        if (args.isCrit === true && num(args.damageDice) !== null) {
          take('isCrit');
          amount += Number(take('damageDice'));
        }
        let damage = say('detail.damage', { who, amount });
        if (args.saveOutcome === 'half') {
          take('saveOutcome');
          damage = say('detail.halved', { what: damage });
        }
        if (str(args.damageType)) damage = say('detail.damageType', { what: damage, type: String(take('damageType')) });
        parts.push(damage);
      }
      if (Array.isArray(args.conditionInstances)) {
        // Replaces all of them, whatever else the call says about conditions.
        const all = args.conditionInstances.map((condition) => str(record(condition).name));
        if (all.length === 0) {
          take('conditionInstances');
          parts.push(say('detail.clearConditions', { who }));
        } else if (!all.includes(null)) {
          parts.push(say('detail.setConditions', { who, list: all.join(', ') }));
        }
      } else {
        const add = strings(args.addConditions);
        if (add.length > 0) take('addConditions');
        const added = record(args.addConditionInstance);
        // The creature has a condition with this id: the new one takes its place.
        const replaced = str(added.name) ? names?.['addConditionInstance.id'] : undefined;
        const restarted = replaced?.name.trim().toLowerCase() === str(added.name)?.toLowerCase();
        if (replaced && restarted) parts.push(say('detail.changeCondition', { who, what: replaced.name }));
        else if (str(added.name)) {
          add.push(String(added.name));
          // How long it lasts and the like is not in the sentence.
          if (Object.keys(added).every((key) => key === 'id' || key === 'name')) take('addConditionInstance');
        }
        if (add.length > 0) parts.push(say('detail.addConditions', { who, list: add.join(', ') }));
        const remove = strings(args.removeConditions);
        if (remove.length > 0) take('removeConditions');
        if (replaced && !restarted) remove.push(replaced.name);
        const removed = str(args.removeConditionInstanceId) ? names?.removeConditionInstanceId : undefined;
        if (removed) {
          take('removeConditionInstanceId');
          remove.push(removed.name);
        }
        if (remove.length > 0) parts.push(say('detail.removeConditions', { who, list: remove.join(', ') }));
        const changed = str(record(args.updateConditionInstance).id) ? names?.['updateConditionInstance.id'] : undefined;
        if (changed) parts.push(say('detail.changeCondition', { who, what: changed.name }));
      }
      if (args.initiative === null) {
        take('initiative');
        parts.push(say('detail.clearInitiative', { who }));
      } else if (num(args.initiative) !== null) {
        parts.push(say('detail.setInitiative', { who, value: Number(take('initiative')) }));
      }
      // Where to is a pair of numbers that says nothing to a DM, so it counts as left out.
      if (num(args.tokenX) !== null || num(args.tokenY) !== null) parts.push(say('detail.move', { who }));
      return done(parts.length > 0 ? parts.join(' · ') : say('detail.changeCombatant', { who }));
    }
    case 'adjust_combatant_resource':
    case 'adjust_spell_slots': {
      const slots = tool === 'adjust_spell_slots';
      const who = whoIs(args, names, slots ? 'characterId' : 'combatantId');
      const level = num(slots ? args.level : args.spellLevel);
      const resource = slots ? null : str(args.key);
      const delta = !slots && args.delta === undefined ? 1 : num(args.delta);
      // One of the two: the server refuses both and neither.
      if (who === null || !delta || (level === null) === (resource === null)) return plain();
      for (const key of [slots ? 'characterId' : 'combatantId', slots ? 'level' : 'spellLevel', 'key', 'delta']) take(key);
      const what = level === null ? `"${resource}"` : say('detail.spellSlots', { level });
      return done(say(delta > 0 ? 'detail.useResource' : 'detail.restoreResource', { who, what, amount: Math.abs(delta) }));
    }
    case 'roll_combatant_initiative':
    case 'roll_death_save':
    case 'set_turn_state': {
      const who = whoIs(args, names, 'combatantId');
      if (who === null) return plain();
      take('combatantId');
      return done(say(`detail.${{ roll_combatant_initiative: 'rollInitiative', roll_death_save: 'deathSave', set_turn_state: 'turnState' }[tool]}`, { who }));
    }
    case 'long_rest':
    case 'short_rest': {
      const who = everyone(args, names).join(', ');
      if (!who) return plain();
      take('characterIds');
      return done(say(tool === 'long_rest' ? 'detail.longRest' : 'detail.shortRest', { who }));
    }
    case 'apply_action':
    case 'resolve_action': {
      const action = str(args.actionName);
      const who = whoIs(args, names, 'actorCombatantId');
      // Without `commit` this call only works out what would happen.
      const preview = tool === 'resolve_action' && args.commit !== true;
      if (action === null || who === null) return plain();
      take('actionName');
      take('actorCombatantId');
      if (tool === 'resolve_action') take('commit');
      return done(say(preview ? 'detail.previewAction' : 'detail.action', { who, action }));
    }
    case 'remove_combatant': {
      const who = whoIs(args, names, 'combatantId');
      if (who === null) return plain();
      take('combatantId');
      return done(say('detail.removeCombatant', { who }));
    }
    case 'add_combatant': {
      let name = str(args.name);
      if (name) take('name');
      else if (args.kind === 'character') {
        name = whoIs(args, names, 'characterId');
        take('characterId');
      } else if (args.kind === 'monster' && names?.ruleEntryId) {
        name = names.ruleEntryId.name;
        take('ruleEntryId');
      }
      if (!name) return plain();
      const count = args.kind === 'monster' && args.characterId === undefined && args.npcId === undefined ? num(args.count) : null;
      if (count !== null) take('count');
      return done(say('detail.addCombatant', { name: times(count, name) }));
    }
    case 'award_xp':
    case 'apply_encounter_aftermath_xp': {
      const afterFight = tool !== 'award_xp';
      const amount = num(args.amount);
      // After a fight the amount can be left to the server.
      if (amount === null || (afterFight && args.characterId !== undefined)) return plain();
      if (args.characterId === undefined && args.characterIds === undefined) {
        take('amount');
        return done(say(afterFight ? 'detail.xpFighters' : 'detail.xpParty', { amount }));
      }
      const one = whoIs(args, names, 'characterId');
      const who = args.characterIds === undefined ? (one === null ? [] : [one]) : everyone(args, names);
      // One or a list: the server refuses both.
      if (who.length === 0 || (one !== null && args.characterIds !== undefined)) return plain();
      for (const key of ['amount', 'characterId', 'characterIds']) take(key);
      return done(say(who.length > 1 ? 'detail.xpEach' : 'detail.xpTo', { who: who.join(', '), amount }));
    }
    case 'transfer_encounter_aftermath_loot': {
      const parts: string[] = [];
      // Which item and how many coins only the fight knows, so both count as left out.
      if (str(args.itemId)) {
        const toCharacter = args.ownerType === 'character';
        const who = toCharacter ? whoIs(args, names, 'characterId') : null;
        if (toCharacter && who === null) return plain();
        take('ownerType');
        if (who !== null) take('characterId');
        parts.push(who === null ? say('detail.lootParty') : say('detail.lootTo', { who }));
      }
      if (typeof args.transferCoins === 'object' && args.transferCoins !== null) parts.push(say('detail.lootCoins'));
      return parts.length > 0 ? done(parts.join(' · ')) : plain();
    }
    case 'adjust_treasury': {
      const coins = Object.entries(record(args.delta)).filter(([, amount]) => amount !== undefined);
      if (coins.length === 0 || args.set !== undefined || coins.some(([, amount]) => (num(amount) ?? 0) <= 0)) return plain();
      take('delta');
      // The invisible marks keep each number with its coin in a right-to-left sentence.
      return done(say('detail.coins', { list: coins.map(([coin, amount]) => `\u2068${amount} ${coin}\u2069`).join(', ') }));
    }
    case 'level_up_character': {
      const who = whoIs(args, names, 'characterId');
      if (who === null) return plain();
      take('characterId');
      return done(say('detail.levelUp', { who }));
    }
    case 'add_inventory_item': {
      const name = str(args.name);
      if (name === null) return plain();
      take('name');
      const qty = num(args.qty);
      if (qty !== null) take('qty');
      const toParty = args.ownerType === undefined || args.ownerType === 'party';
      if (toParty) take('ownerType');
      return done(say(toParty ? 'detail.addPartyItem' : 'detail.addItem', { name: times(qty, name) }));
    }
    case 'update_inventory_item': {
      const name = names?.itemId?.name;
      if (!name) return plain();
      take('itemId');
      const more = num(args.qtyDelta) ?? 0;
      if (more <= 0) return done(say('detail.changeItem', { name }));
      take('qtyDelta');
      return done(say('detail.moreItems', { name, amount: more }));
    }
    case 'add_note':
    case 'whisper_to_player': {
      const text = str(args.body);
      if (text === null) return plain();
      // A long text is cut in the sentence, so it still counts as left out.
      const short = text.length > NOTE_EXCERPT ? `${text.slice(0, NOTE_EXCERPT)}…` : text;
      if (short === text) take('body');
      return done(say(tool === 'add_note' ? 'detail.note' : 'detail.whisper', { text: short }));
    }
    default:
      return plain();
  }
}
