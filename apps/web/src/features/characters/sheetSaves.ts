/**
 * Saving parts of a character sheet that the server keeps as one whole: skills, saving throws,
 * weapon training, damage defenses, actions, spell slots, and the long texts.
 */
import { useMemo, useRef, useState } from 'react';
import type { Character } from '@campfire/schema';
import { api, API, ApiError, isStaleWrite } from '../../lib/api';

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

/**
 * Saves changes to one character, one after another. Each change is made on the newest sheet. When
 * someone else saved in between, the server refuses it, and it is made again on what they left.
 */
export function createSheetSaver(characterId: number, show: (sheet: Character) => void) {
  const url = `${API}/characters/${characterId}`;
  let newest: Character | null = null;
  let queue: Promise<void> = Promise.resolve();

  /** Takes over a sheet from the server, unless a newer one is already here. */
  function take(sheet: Character) {
    if (newest && sheet.updatedAt < newest.updatedAt) return;
    newest = sheet;
    show(sheet);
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
        if (!isStaleWrite(err) || tries === MAX_TRIES) throw err;
        take(await api.get<Character>(url));
      }
    }
  }

  const save: SaveSheet = (change) => {
    const saved = queue.then(() => send(change));
    queue = saved.catch(() => {});
    return saved;
  };
  return { take, save };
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
