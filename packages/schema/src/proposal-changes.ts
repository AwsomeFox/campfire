import { canonicalJson } from './canonical-json';

/**
 * What a suggested update changes (issue #2564). The page shows a DM these changes, and approving writes
 * them, and only them, onto the state of now. Both ask here, so that one cannot differ from the other.
 */
export interface ProposalChange {
  field: string;
  /** The name of the entry, in a list of a character sheet. */
  entry?: string;
  /** Undefined: the entry is not there, or nobody knows what the field was. */
  before: unknown;
  after: unknown;
}

type Fields = Record<string, unknown>;
type Named = [name: string, value: unknown];

/** The parts of a character sheet that an update replaces as a whole, but whose entries stand for themselves. */
export const SHEET_ENTRY_FIELDS = [
  'skills', 'saveRanks', 'saveProficiencies', 'weaponProficiencies', 'resistances', 'vulnerabilities', 'immunities',
  'conditions', 'actions', 'spellSlots',
] as const;

/** Two entries of such a list whose names are the same here are the same entry. */
export const plainEntryName = (name: unknown): string => String(name ?? '').normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();

/** Those that an update only adds to: an entry that it does not name stays. */
const ADDED_TO: readonly string[] = ['stats', 'resources'];

/** One of these says little without the others, so a change of one outdates a suggestion for another. */
const TOGETHER = [
  ['level', 'xp'],
  ['hpCurrent', 'hpMax', 'status', 'deathState', 'deathSaveSuccesses', 'deathSaveFailures'],
  ['spCurrent', 'spMax'],
  ['rpCurrent', 'rpMax'],
  ['mapX', 'mapY'],
];

const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const isObject = (value: unknown): value is Fields => typeof value === 'object' && value !== null;
/** The server keeps two resources apart whose names differ only in upper and lower case. */
const plain = (field: string, name: string) => (field === 'resources' ? name : plainEntryName(name));

/** The entries of a list by plain name. Several can have the same one, such as two attacks. */
function entriesOf(field: string, value: unknown): Map<string, Named[]> {
  const named: Named[] = Array.isArray(value)
    ? value.map((entry) => [String((isObject(entry) ? entry.name : entry) ?? ''), entry])
    : Object.entries(isObject(value) ? value : {});
  const out = new Map<string, Named[]>();
  for (const entry of named) out.set(plain(field, entry[0]), [...(out.get(plain(field, entry[0])) ?? []), entry]);
  return out;
}

/** `sent` with the whole value of each field that it only adds to. */
function wholeValues(base: Fields, sent: Fields): Fields {
  const out = { ...sent };
  for (const field of ADDED_TO) {
    if (!isObject(sent[field]) || !isObject(base[field])) continue;
    const whole = { ...base[field] };
    for (const [name, value] of Object.entries(sent[field])) {
      const known = Object.keys(whole).find((other) => plain(field, other) === plain(field, name)) ?? name;
      const before = whole[known];
      whole[known] = isObject(value) && isObject(before) ? { ...before, ...value } : value;
    }
    out[field] = whole;
  }
  return out;
}

/** The plain names of the entries that can differ, or null when the field is compared as a whole. */
function entryNames(field: string, base: Fields, whole: Fields, filed?: Fields): string[] | null {
  if (!ADDED_TO.includes(field) && !(SHEET_ENTRY_FIELDS as readonly string[]).includes(field)) return null;
  const [before, after] = [base[field], whole[field]];
  if (!isObject(before) || !isObject(after) || Array.isArray(before) !== Array.isArray(after)) return null;
  const [was, will] = [[...entriesOf(field, before).keys()], [...entriesOf(field, after).keys()]];
  const reordered = Array.isArray(before) && !same(was.filter((name) => will.includes(name)), will.filter((name) => was.includes(name)));
  return reordered ? null : [...new Set([...was, ...will, ...entriesOf(field, filed?.[field]).keys()])];
}

/** `key`: the plain name of the entry. `edit`: what was suggested, and what a DM made of it. */
function changesOf(base: Fields, whole: Fields, edit?: { filed: Fields; sent: Fields }): Array<ProposalChange & { key?: string }> {
  const out: Array<ProposalChange & { key?: string }> = [];
  for (const field of Object.keys(whole)) {
    if (whole[field] === undefined) continue;
    const names = entryNames(field, base, whole, edit?.filed);
    if (names === null) {
      const typed = edit !== undefined && !same(edit.sent[field], edit.filed[field]);
      if (!(field in base) || typed || !same(base[field], whole[field])) out.push({ field, before: base[field], after: whole[field] });
      continue;
    }
    const [was, will, filed, sent] = [base, whole, edit?.filed ?? {}, edit?.sent ?? {}].map((state) => entriesOf(field, state[field]));
    for (const key of names) {
      const [before, after] = [was.get(key), will.get(key)];
      // Taking an entry out of a field that an update only adds to leaves that entry alone.
      const typed = !same(sent.get(key), filed.get(key)) && (sent.has(key) || !ADDED_TO.includes(field));
      if (same(before, after) && !typed) continue;
      const shown = (entries?: Named[]) => (entries && entries.length === 1 ? entries[0][1] : entries?.map(([, value]) => value));
      out.push({ field, entry: (before ?? after ?? filed.get(key))![0][0], key, before: shown(before), after: shown(after) });
    }
  }
  return out;
}

/**
 * Somebody did already what is suggested. For words that is all there is to it. But two changes of a number
 * can both count, such as two hits, and an attack or a skill that is gone can be there under a new name.
 */
function mayStillCount({ field, key }: { field: string; key?: string }, was: unknown, will: unknown): boolean {
  if (key === undefined) return typeof will === 'number';
  if (['stats', 'resources', 'spellSlots'].includes(field)) return true;
  const [before, after] = [was, will].map((entries) => (entries ?? []) as Named[]);
  return after.length < before.length && before.some(([name, value]) => name !== value);
}

/** What a suggested update `sent` changes in `base`, the state that it was written for. */
export function proposalChanges(base: Record<string, unknown>, sent: Record<string, unknown>): ProposalChange[] {
  return changesOf(base, wholeValues(base, sent)).map(({ key: _key, ...change }) => change);
}

/**
 * The update that makes the changes of `sent` and leaves everything else as it is `now`. `outdated` names
 * what somebody changed since `base`, so that it cannot be made. What is already as suggested does not count,
 * unless it may be another change.
 * `filed`: what was suggested, when a DM edited it into `sent`. What the DM typed counts as a change, also
 * where that is how it was before.
 */
export function proposalOnto(
  base: Record<string, unknown>,
  sent: Record<string, unknown>,
  now: Record<string, unknown>,
  filed?: Record<string, unknown>,
): { update: Record<string, unknown>; outdated: string[] } {
  const whole = wholeValues(base, sent);
  const update: Fields = {};
  const outdated = new Set<string>();
  const written = new Set<string>();
  const at = (state: Fields, { field, key }: { field: string; key?: string }) => (key === undefined ? state[field] : entriesOf(field, state[field]).get(key));
  // A condition has more to it than its name, such as the level of exhaustion.
  const more = (state: Fields, { field, key }: { field: string; key?: string }) => {
    if (field !== 'conditions') return undefined;
    return key === undefined ? state.conditionInstances : entriesOf(field, state.conditionInstances).get(key);
  };
  for (const change of changesOf(base, whole, filed && { filed, sent })) {
    const { field, entry, key } = change;
    const [was, is, will] = [base, now, whole].map((state) => at(state, change));
    if (same(is, will) && (same(is, was) || !mayStillCount(change, was, will))) continue;
    if (!(field in base) || !same(is, was) || !same(more(now, change), more(base, change))) {
      outdated.add(entry === undefined ? field : `${field}: ${entry}`);
      continue;
    }
    written.add(field);
    if (key === undefined) {
      update[field] = sent[field];
    } else {
      const adds = ADDED_TO.includes(field);
      const entries = entriesOf(field, field in update ? update[field] : adds ? {} : now[field]);
      if (will === undefined) entries.delete(key);
      else entries.set(key, will as Named[]);
      const left = [...entries.values()].flat();
      update[field] = Array.isArray(now[field]) ? left.map(([, value]) => value) : Object.fromEntries(left);
    }
  }
  const moved = (field: string) => !same(now[field], base[field]) && !(field in whole && same(now[field], whole[field]));
  for (const fields of TOGETHER) {
    if (fields.some((field) => written.has(field))) fields.filter(moved).forEach((field) => outdated.add(field));
  }
  // It was suggested for something that players could see, or for the sheet of somebody else.
  if (moved('ownerUserId')) outdated.add('ownerUserId');
  if (moved('hidden') && now.hidden === true) outdated.add('hidden');
  if (moved('status') && now.status === 'unexplored') outdated.add('status');
  return { update, outdated: [...outdated] };
}
