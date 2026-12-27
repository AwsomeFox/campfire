/**
 * Saving parts of a character sheet that the server keeps as one whole: skills, saving throws,
 * weapon training, damage defenses, actions, spell slots, and the long texts.
 */
import { useMemo, useRef, useState } from 'react';
import type { Character } from '@campfire/schema';
import { isAmbiguousOutcome } from '../../lib/ambiguousMutation';
import { api, API, ApiError, isStaleWrite } from '../../lib/api';
import { trackInFlightPromise } from '../../lib/reloadGuard';

/** What one change makes of the sheet: only the fields to send, or null when nothing is left to do. */
export type SheetChange = (sheet: Character) => Partial<Character> | null;
export type SaveSheet = (change: SheetChange) => Promise<void>;

/** Someone else changed the very entry or text that this change is about. */
export class ChangedElsewhereError extends Error {
  constructor(readonly sheet: Character) {
    super('Changed elsewhere');
  }
}

const MAX_TRIES = 5;

/** The same content. The order of the names in a record or a list does not matter. */
function sameContent(a: unknown, b: unknown): boolean {
  const text = (value: unknown) => JSON.stringify(value, (_key, v) =>
    Array.isArray(v) ? [...v].sort() : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).sort()) : v);
  return text(a) === text(b);
}

/** The sheet already has these. */
function hasFields(sheet: Character, fields: Partial<Character> | null): boolean {
  return Object.entries(fields ?? {}).every(([field, value]) => sameContent(value, sheet[field as keyof Character]));
}

type SheetSaver = ReturnType<typeof createSheetSaver>;

/** Savers with changes that still wait. They go on after one leaves the sheet. */
const busySavers = new Map<number, SheetSaver>();

/** Coming back to a sheet that is still being saved goes on in the same row of changes. */
export function sheetSaverFor(characterId: number): SheetSaver {
  return busySavers.get(characterId) ?? createSheetSaver(characterId);
}

/**
 * Saves changes to one character, one after another. Each change is made on the newest sheet. When
 * someone else saved in between, the server refuses it, and it is made again on what they left.
 */
function createSheetSaver(characterId: number) {
  const url = `${API}/characters/${characterId}`;
  let newest: Character | null = null;
  let show: ((sheet: Character) => void) | null = null;
  let queue: Promise<void> = Promise.resolve();

  /** The page that shows the sheet. Returns how to end that. */
  function watch(page: (sheet: Character) => void) {
    show = page;
    return () => {
      if (show === page) show = null;
    };
  }

  /** Takes over a sheet from the server. Of an older one, only what the newest leaves out. */
  function take(sheet: Character) {
    newest = newest && sheet.updatedAt < newest.updatedAt ? { ...sheet, ...newest } : sheet;
    show?.(newest);
  }

  async function send(change: SheetChange) {
    for (let tries = 1; ; tries++) {
      newest ??= await api.get<Character>(url);
      const fields = change(newest);
      if (!fields) return;
      try {
        take(await api.patch<Character>(url, { ...fields, expectedUpdatedAt: newest.updatedAt }));
        return;
      } catch (err) {
        if (isAmbiguousOutcome(err)) {
          // The server may have saved it all the same: look at what it has now.
          const sheet = await api.get<Character>(url).catch(() => null);
          if (sheet) take(sheet);
          // First what was sent: a change that adds one would add another to what it finds now.
          if (sheet && (hasFields(sheet, fields) || hasFields(sheet, change(sheet)))) return;
        }
        if (!isStaleWrite(err) || tries === MAX_TRIES) throw err;
        take(await api.get<Character>(url));
      }
    }
  }

  // The sheet already shows changes that still wait here, so the browser asks before it closes the page.
  let waiting = 0;
  const askBeforeClosing = (event: BeforeUnloadEvent) => {
    event.preventDefault();
    event.returnValue = '';
  };

  const save: SaveSheet = (change) => {
    if (waiting++ === 0) {
      busySavers.set(characterId, saver);
      window.addEventListener('beforeunload', askBeforeClosing);
    }
    const saved = trackInFlightPromise(queue.then(() => send(change)));
    queue = saved.catch(() => {}).then(() => {
      if (--waiting > 0) return;
      busySavers.delete(characterId);
      window.removeEventListener('beforeunload', askBeforeClosing);
    });
    return saved;
  };
  const saver = { watch, take, save };
  return saver;
}

/**
 * For buttons that one presses several times in a row. The sheet shows each press at once and the
 * buttons stay on; of several presses on one entry that still wait, only the last is sent.
 */
export function useSheetPresses(character: Character, save: SaveSheet, onError: (msg: string | null) => void) {
  const [waiting, setWaiting] = useState<Record<string, SheetChange>>({});
  const last = useRef(waiting);
  const shown = useMemo(
    () => Object.values(waiting).reduce<Character>((sheet, change) => ({ ...sheet, ...change(sheet) }), character),
    [character, waiting],
  );

  async function press(entry: string, change: SheetChange, failed: string, onSaved?: () => void) {
    const isLast = () => last.current[entry] === change;
    const wait = (next: Record<string, SheetChange>) => {
      last.current = next;
      setWaiting(next);
    };
    wait({ ...last.current, [entry]: change });
    onError(null);
    try {
      await save((sheet) => (isLast() ? change(sheet) : null));
      if (isLast()) onSaved?.();
    } catch (err) {
      if (isLast()) onError(err instanceof ApiError ? err.message : failed);
    } finally {
      if (isLast()) {
        const { [entry]: _done, ...rest } = last.current;
        wait(rest);
      }
    }
  }

  return { shown, press };
}
