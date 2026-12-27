/**
 * The parts of a character sheet that an update replaces as a whole. Over REST that is what the
 * sheet page wants. An AI that means one skill sends one skill, and the others would be gone.
 */
export const SHEET_ENTRY_FIELDS = [
  'skills', 'saveRanks', 'saveProficiencies', 'weaponProficiencies', 'resistances', 'vulnerabilities', 'immunities',
  'conditions', 'actions', 'spellSlots',
] as const;

export type SheetEntry = { field: (typeof SHEET_ENTRY_FIELDS)[number]; name: string };

const plain = (name: unknown) => String(name ?? '').trim().toLowerCase();
const nameOf = (entry: unknown) => plain((entry as { name?: unknown } | null)?.name ?? entry);

/**
 * `sent` with the entries of `stored` that it does not name. An entry that it names takes the place of
 * the stored one, and only what is in `remove` goes. A value that names every entry is taken as it is.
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
