import { DICE_MAX_COUNT, isRollableDamageExpression } from './dice-bounds';

/**
 * The one reader of printed damage ("1d6 + 4 Piercing + 5d6 Poison"), shared by the action
 * resolver, the quick-roll endpoint and the quick-roll button's label so they cannot disagree
 * (issue #2245).
 */
export interface DamageListPart {
  /** Dice only, without spaces: "1d6", "20d6+6d6". Empty for a fixed amount. */
  formula: string;
  /** The fixed bonus, or the whole amount when there are no dice. */
  flat: number;
  /** The damage type as printed; empty when none is named. */
  type: string;
}

// These expect single spaces: on long runs of spaces \s* would take quadratic time.
const TERM = /^ ?([+-]?) ?(\d*d\d+|\d+)(?![\w.])/i;
const TYPE =
  /^ (?:(bludgeoning|piercing|slashing|acid|cold|electricity|fire|force|lightning|mental|necrotic|poison|precision|psychic|radiant|sonic|spirit|thunder|vitality|void|[bps])(?: damage)?|damage)\b/i;
const NEXT_PART = /^ ?,? ?(?:\+|(?:plus|and)\b)/i;

const singleSpaced = (text: string): string => text.replace(/\s+/g, ' ').trim();

/**
 * Every part of a damage list, or null unless the whole text is dice, numbers and known types:
 * a condition, a choice or an unknown word means that adding the parts up could be wrong. Dice the
 * roller refuses ("1d7") are not readable either.
 *
 * Dice after " + " are a part of their own, so "1d8+3 + 1d6 fire" is 1d8+3 untyped and 1d6 fire.
 * They continue the part before only in "1d8+1d6", or after 20 dice of the same size, which is how
 * more dice than the roller takes at once are written ("20d6 + 6d6"). A fixed number stays with its
 * dice, but a second one after " + " is a part of its own: "1d8+3 + 2 fire" has 2 fire.
 */
export function readDamageList(text: string): DamageListPart[] | null {
  const parts: DamageListPart[] = [];
  let rest = singleSpaced(text);
  for (;;) {
    let part: DamageListPart = { formula: '', flat: 0, type: '' };
    let terms = 0;
    let lastDice = '';
    let fixed = false;
    for (let m = rest.match(TERM); m; m = rest.match(TERM)) {
      const [all, sign, term] = m;
      const isDice = /d/i.test(term);
      if ((terms > 0 && !sign) || (isDice ? !isRollableDamageExpression(term) : term.length > 3)) return null;
      const continues = sign === '-' || (lastDice && (!all.startsWith(' + ') || lastDice === `${DICE_MAX_COUNT}${term.replace(/^\d*/, '')}`));
      if (isDice ? terms > 0 && !continues : fixed && part.formula && all.startsWith(' + ')) {
        if (!part.formula && terms > 1) return null;
        parts.push(part);
        part = { formula: '', flat: 0, type: '' };
        terms = 0;
        fixed = false;
      }
      lastDice = isDice ? term : '';
      fixed ||= !isDice;
      if (isDice) part.formula += (sign === '-' ? '-' : part.formula && '+') + term;
      else part.flat += Number(sign + term);
      terms += 1;
      rest = rest.slice(all.length);
    }
    // "3-5" is a range, not a sum.
    if (terms === 0 || (!part.formula && terms > 1)) return null;
    const type = rest.match(TYPE);
    if (type) {
      part.type = type[1] ?? '';
      rest = rest.slice(type[0].length);
    }
    parts.push(part);
    if (!rest) return parts;
    const next = rest.match(NEXT_PART);
    if (!next) return null;
    rest = rest.slice(next[0].length);
  }
}

/** The whole text as one amount, for a list that keeps the type of all of it elsewhere. Null if it can't be read. */
export function readDamageAmount(text: string): DamageListPart | null {
  const parts = readDamageList(text);
  if (!parts || parts.some((part) => part.type)) return null;
  const formula = parts.map((part) => part.formula).filter(Boolean).join('+').replaceAll('+-', '-');
  return { formula, flat: parts.reduce((sum, part) => sum + part.flat, 0), type: '' };
}

/**
 * What the one-tap damage button rolls: the whole list, or for text that is not readable in full
 * ("3d6 fire (half on save)") its leading roll, with the remaining words as the type. Empty when
 * the text does not start with a roll.
 */
export function quickDamageParts(text: string): DamageListPart[] {
  const whole = readDamageList(text);
  if (whole) return whole;
  const m = singleSpaced(text).match(/^(\d+d\d+)(?: ?([+-] ?\d+))? ?(.*)$/i);
  return m ? [{ formula: m[1], flat: Number((m[2] ?? '0').replace(' ', '')), type: m[3] }] : [];
}

/** The amount of one part without its type: "1d6+4", "5". */
export function damagePartAmount({ formula, flat }: DamageListPart): string {
  if (!formula) return String(flat);
  return flat ? `${formula}${flat > 0 ? '+' : ''}${flat}` : formula;
}
