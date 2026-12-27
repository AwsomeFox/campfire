import type { SpellSlotLevel } from '@campfire/schema';

/**
 * The parts of a character sheet that an update replaces as a whole. Over REST that is what the
 * sheet page wants. An AI that means one skill sends one skill, and the others would be gone.
 */
export const SHEET_ENTRY_FIELDS = [
  'skills', 'saveRanks', 'saveProficiencies', 'weaponProficiencies', 'resistances', 'vulnerabilities', 'immunities',
  'conditions', 'actions', 'spellSlots',
] as const;

export type SheetEntry = { field: (typeof SHEET_ENTRY_FIELDS)[number]; name: string };

const plain = (name: unknown) => String(name ?? '').normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
const nameOf = (entry: unknown) => plain((entry as { name?: unknown } | null)?.name ?? entry);

/** The names of the entries in one of these lists, as they are written there. */
const namesIn = (list: unknown): string[] =>
  Array.isArray(list) ? list.map((entry) => String((entry as { name?: unknown } | null)?.name ?? entry)) : Object.keys(list ?? {});

/** What of `remove` is not on the sheet, so that nothing is taken off for it. */
export function notOnSheet(sheet: Record<string, unknown>, remove: readonly SheetEntry[] = []): SheetEntry[] {
  return remove.filter(({ field, name }) => !namesIn(sheet[field]).some((other) => plain(other) === plain(name)));
}

/** The entries of `stored` that `whole` no longer has, in the lists that it holds. */
export function entriesLeftOut(stored: Record<string, unknown>, whole: Record<string, unknown>): SheetEntry[] {
  return SHEET_ENTRY_FIELDS.filter((field) => whole[field] !== undefined).flatMap((field) =>
    notOnSheet(whole, namesIn(stored[field]).map((name) => ({ field, name }))),
  );
}

/**
 * `sent` with the entries of `stored` that it does not name. An entry that it names takes the place of
 * the stored one, and only what is in `remove` goes. A value that names every entry is taken as it is.
 * A spell slot level that does not say how many are `used` keeps the spent ones.
 */
export function keepUnnamedEntries<T extends Record<string, unknown>>(
  stored: Record<string, unknown>,
  sent: T,
  remove: readonly SheetEntry[] = [],
): T {
  const out: Record<string, unknown> = { ...sent };
  for (const field of SHEET_ENTRY_FIELDS) {
    const gone = remove.filter((entry) => entry?.field === field).map((entry) => plain(entry.name));
    const before = stored[field];
    if ((sent[field] === undefined && gone.length === 0) || typeof before !== 'object' || before === null) continue;
    if (Array.isArray(before)) {
      const left: unknown[] = Array.isArray(sent[field]) ? [...(sent[field] as unknown[])] : [];
      const kept = before
        .filter((entry) => !gone.includes(nameOf(entry)))
        // Each sent entry counts once: two attacks may have the same name.
        .map((entry) => {
          const at = left.findIndex((other) => nameOf(other) === nameOf(entry));
          return at < 0 ? { entry, named: false } : { entry: left.splice(at, 1)[0], named: true };
        });
      if (sent[field] === undefined || kept.some(({ named }) => !named)) out[field] = [...kept.map(({ entry }) => entry), ...left];
    } else {
      const left = { ...(sent[field] as Record<string, unknown> | undefined) };
      if (field === 'spellSlots') {
        for (const [level, slot] of Object.entries(left as Record<string, Partial<SpellSlotLevel> | null>)) {
          const spent = (before as Record<string, SpellSlotLevel>)[level]?.used ?? 0;
          if (slot?.max !== undefined && slot.used === undefined) left[level] = { ...slot, used: Math.min(spent, slot.max) };
        }
      }
      const kept: Record<string, unknown> = {};
      for (const [name, value] of Object.entries(before)) {
        if (gone.includes(plain(name))) continue;
        const same = Object.keys(left).find((other) => plain(other) === plain(name));
        kept[name] = same === undefined ? value : left[same];
        if (same !== undefined) delete left[same];
      }
      out[field] = { ...kept, ...left };
    }
  }
  return out as T;
}
