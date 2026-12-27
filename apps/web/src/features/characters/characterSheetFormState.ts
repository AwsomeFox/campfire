/**
 * Character sheet editor draft helpers (issue #641).
 */
import { STARFINDER_ADAPTER_ID, type Character, type CharacterStatus, type RuleSystemAdapter } from '@campfire/schema';
import { abilityFieldsForCharacter, abilityScore } from '../../lib/characterStats';
import { recordsEqual } from '../../lib/protectedFormState';

export type CharacterSheetDraft = {
  name: string;
  species: string;
  className: string;
  background: string;
  level: string;
  /** Starfinder 1e: the kinetic armor class (KAC). */
  ac: string;
  /** Starfinder 1e only: the energy armor class. */
  eac: string;
  speed: string;
  hpMax: string;
  /**
   * The status the person picked; null while they left it alone. Not the sheet's own status:
   * restoring unsaved text would send that back after it changed on the server (issue #2323).
   */
  chosenStatus: CharacterStatus | null;
  stats: Record<string, string>;
};

/** Starfinder 1e has two armor classes, for energy and for kinetic attacks. */
export function hasTwoArmorClasses(adapter: RuleSystemAdapter): boolean {
  return adapter.id === STARFINDER_ADAPTER_ID;
}

export function characterSheetDraftFrom(character: Character, adapter: RuleSystemAdapter): CharacterSheetDraft {
  const stats: Record<string, string> = {};
  for (const { key } of abilityFieldsForCharacter(adapter, character)) {
    const score = abilityScore(character, key);
    stats[key] = score === null ? '' : String(score);
  }
  // Sheets from before the form knew both carry their KAC in `ac`.
  const ac = hasTwoArmorClasses(adapter) ? (character.kac ?? character.ac) : character.ac;
  return {
    name: character.name,
    species: character.species,
    className: character.className,
    background: character.background,
    level: String(character.level),
    ac: ac != null ? String(ac) : '',
    eac: character.eac != null ? String(character.eac) : '',
    speed: character.speed != null ? String(character.speed) : '',
    hpMax: String(character.hpMax),
    chosenStatus: null,
    stats,
  };
}

export function isCharacterSheetDirty(draft: CharacterSheetDraft, baseline: CharacterSheetDraft): boolean {
  return !characterSheetDraftsEqual(draft, baseline);
}

export function characterSheetDraftsEqual(a: CharacterSheetDraft, b: CharacterSheetDraft): boolean {
  return (
    a.name === b.name &&
    a.species === b.species &&
    a.className === b.className &&
    a.background === b.background &&
    a.level === b.level &&
    a.ac === b.ac &&
    a.eac === b.eac &&
    a.speed === b.speed &&
    a.hpMax === b.hpMax &&
    a.chosenStatus === b.chosenStatus &&
    recordsEqual(a.stats, b.stats)
  );
}

/**
 * Issue #1910 review (Devin, PR #1980): `readFormDraft` validates only the
 * envelope (`v: 1`) and that `data` exists — never the field set — so a draft
 * persisted before a field joined `CharacterSheetDraft` restores with that key
 * `undefined`. Feeding that straight into `setSpeed`/etc puts a non-string into
 * state typed `string`; `save()`'s later `field.trim()` then throws inside the
 * async handler (`void save()`, so the rejection is unhandled) — the Save
 * button silently does nothing. `speed` (added by #1910) is the one field with
 * a REAL exposure today: every other field here shipped in the very first
 * version of this draft shape (issue #641), so no version of the app has ever
 * persisted a draft missing them. Normalizing the whole shape in one place
 * (rather than one `?? fallback` per call site) closes the class defensively
 * against the next field this shape gains, not just the reported line.
 */
export function normalizeRestoredDraft(restored: Partial<CharacterSheetDraft>): CharacterSheetDraft {
  return {
    name: restored.name ?? '',
    species: restored.species ?? '',
    className: restored.className ?? '',
    background: restored.background ?? '',
    level: restored.level ?? '',
    ac: restored.ac ?? '',
    eac: restored.eac ?? '',
    speed: restored.speed ?? '',
    hpMax: restored.hpMax ?? '',
    chosenStatus: restored.chosenStatus ?? null,
    stats: { ...restored.stats },
  };
}

/** Unsaved text, kept with the sheet that it was typed over. An older version kept no `opened`. */
export type KeptSheetDraft = CharacterSheetDraft & { opened?: CharacterSheetDraft };

/**
 * Kept text on the sheet as it is now: only what the person had typed comes back. The rest of the
 * kept text is the sheet as it was then.
 */
export function restoreOnSheet(kept: KeptSheetDraft, now: CharacterSheetDraft): CharacterSheetDraft {
  const text = normalizeRestoredDraft(kept);
  const { opened } = kept;
  if (!opened) return text;
  const typed = <T extends object>(from: T, before: T) =>
    Object.fromEntries(Object.entries(from).filter(([key, value]) => value !== before[key as keyof T])) as Partial<T>;
  return { ...now, ...typed(text, opened), stats: { ...now.stats, ...typed(text.stats, opened.stats) } as Record<string, string> };
}

export function snapshotCharacterSheetDraft(input: {
  name: string;
  species: string;
  className: string;
  background: string;
  level: string;
  ac: string;
  eac: string;
  speed: string;
  hpMax: string;
  chosenStatus: CharacterStatus | null;
  stats: Record<string, string>;
}): CharacterSheetDraft {
  return {
    name: input.name,
    species: input.species,
    className: input.className,
    background: input.background,
    level: input.level,
    ac: input.ac,
    eac: input.eac,
    speed: input.speed,
    hpMax: input.hpMax,
    chosenStatus: input.chosenStatus,
    stats: { ...input.stats },
  };
}
