/**
 * Human-readable summaries for pending AI tool confirmations (issue #1558).
 *
 * "Approve `update_character_hp`?" is not an informed decision. "Approve dealing 7 damage to
 * Thorne?" is. This module turns a queued tool call into a sentence a DM can rule on in the
 * two seconds they have while the table waits.
 *
 * TWO RULES GOVERN WHAT GOES ON SCREEN.
 *
 * 1. NAMES ARE RESOLVED ONLY FROM DATA THE CLIENT ALREADY HOLDS. The lookup is a plain map the
 *    caller passes in, built from the party/character reads the AI Table already made under the
 *    viewer's own permissions. This module never fetches, and there is no code path that could:
 *    an id it cannot resolve renders as `#12`, not as a name. That is what makes it structurally
 *    impossible to surface a DM-hidden NPC's name here — the client was never given it, so the
 *    summary cannot print it, however the tool arguments are shaped.
 *
 * 2. THE SUMMARY IS LOSSY; THE RAW ARGUMENTS ARE ONE CLICK AWAY. A summary that quietly drops an
 *    argument would be worse than a JSON dump, because a DM would approve believing they had
 *    seen the whole call. {@link summariseToolConfirmation} therefore reports `omittedKeys` for
 *    everything it did not put in the sentence, and the panel discloses the full argument object
 *    on demand. Compact by default, complete on request, never silently partial.
 */

import i18n from 'i18next';

/** How much of a note or a private message fits in the sentence. */
const NOTE_EXCERPT = 160;

/** Character/combatant id → display name, from reads the viewer already made. */
export type ToolArgNameLookup = Readonly<Record<number, string>>;

export interface ToolConfirmationSummary {
  /** One sentence a DM can rule on. Falls back to the tool name when the tool is unknown. */
  headline: string;
  /**
   * Argument keys NOT reflected in `headline`. Non-empty means the sentence is a summary rather
   * than the whole call, and the UI must say so.
   */
  omittedKeys: string[];
}

function nameFor(lookup: ToolArgNameLookup | undefined, id: unknown, prefix = '#'): string | null {
  if (typeof id !== 'number' || !Number.isFinite(id)) return null;
  const resolved = lookup?.[id];
  // An unresolved id renders as an id. Never guess, never fetch, never invent a label.
  return resolved && resolved.trim() ? resolved : `${prefix}${id}`;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** A sentence from the card's catalogue; the keys are `table.confirmations.<key>`. */
function say(key: string, values: Record<string, string | number> = {}): string {
  return i18n.t(`table.confirmations.${key}`, { ...values, interpolation: { escapeValue: false } });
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
  lookup?: ToolArgNameLookup,
): ToolConfirmationSummary {
  const keys = Object.keys(args);
  const used = new Set<string>();
  // NOT named `use` — the React lint rule treats any `use*` call as a hook, and this is a plain
  // helper in a plain module. `take(key)` marks the key as reflected in the sentence.
  const take = (key: string): unknown => {
    used.add(key);
    return args[key];
  };
  const done = (headline: string): ToolConfirmationSummary => ({
    headline,
    omittedKeys: keys.filter((k) => !used.has(k)),
  });
  /** The plain name: no argument is in it, so all of them are reported as left out. */
  const plain = (): ToolConfirmationSummary => ({
    // Unknown or future tool: name it honestly and let the raw-argument disclosure carry the
    // detail. Inventing a sentence for a shape we do not model would be a summary a DM could
    // not trust, which is worse than no summary at all.
    headline: i18n.exists(`table.confirmations.action.${tool}`) ? say(`action.${tool}`) : tool,
    omittedKeys: keys,
  });

  switch (tool) {
    case 'update_character_hp': {
      const who = nameFor(lookup, args.characterId);
      const delta = num(args.delta) ?? num(args.hpDelta);
      const set = num(args.set) ?? num(args.hpSet);
      // Both or neither: the server refuses the call, so no sentence would be true.
      if (who === null || (set === null ? !delta : delta !== null)) return plain();
      take('characterId');
      if (set !== null) {
        take('set');
        take('hpSet');
        return done(say('detail.setHp', { who, value: set }));
      }
      take('delta');
      take('hpDelta');
      return done(say(Number(delta) < 0 ? 'detail.damage' : 'detail.heal', { who, amount: Math.abs(Number(delta)) }));
    }
    case 'set_character_conditions': {
      const who = nameFor(lookup, args.characterId);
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
    case 'apply_action':
    case 'resolve_action': {
      const action = str(args.actionName);
      const who = nameFor(lookup, args.actorCombatantId);
      // Without `commit` this call only works out what would happen.
      const preview = tool === 'resolve_action' && args.commit !== true;
      if (action === null || who === null) return plain();
      take('actionName');
      take('actorCombatantId');
      if (tool === 'resolve_action') take('commit');
      return done(say(preview ? 'detail.previewAction' : 'detail.action', { who, action }));
    }
    case 'remove_combatant': {
      const who = nameFor(lookup, args.combatantId);
      if (who === null) return plain();
      take('combatantId');
      return done(say('detail.removeCombatant', { who }));
    }
    case 'add_combatant': {
      const name = str(args.name);
      if (name === null) return plain();
      take('name');
      return done(say('detail.addCombatant', { name }));
    }
    case 'award_xp': {
      const amount = num(args.amount);
      if (amount === null) return plain();
      take('amount');
      const who = nameFor(lookup, args.characterId);
      if (who !== null) {
        take('characterId');
        return done(say('detail.xpTo', { who, amount }));
      }
      return done(say(Array.isArray(args.characterIds) ? 'detail.xpSome' : 'detail.xpParty', { amount }));
    }
    case 'level_up_character': {
      const who = nameFor(lookup, args.characterId);
      if (who === null) return plain();
      take('characterId');
      return done(say('detail.levelUp', { who }));
    }
    case 'add_inventory_item': {
      const name = str(args.name);
      if (name === null) return plain();
      take('name');
      return done(say('detail.addItem', { name }));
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

/**
 * Build the id → name map from whatever character-shaped rows the page already loaded.
 *
 * Accepts a loose shape on purpose: the AI Table holds party rows and encounter combatants, and
 * both carry an id and a name. Anything without both is skipped rather than guessed at.
 */
export function buildToolArgNameLookup(
  rows: ReadonlyArray<{ id?: unknown; name?: unknown } | null | undefined> | undefined,
): ToolArgNameLookup {
  const out: Record<number, string> = {};
  for (const row of rows ?? []) {
    const id = num(row?.id);
    const name = str(row?.name);
    if (id !== null && name !== null) out[id] = name;
  }
  return out;
}
