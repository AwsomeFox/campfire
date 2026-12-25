import { expect, test } from '@playwright/test';
import { Dnd5eAdapter, type Character } from '@campfire/schema';
import { normalizeDraft } from '../../src/lib/formDraftStorage';
import {
  characterSheetDraftFrom,
  characterSheetDraftsEqual,
  normalizeRestoredDraft,
} from '../../src/features/characters/characterSheetFormState';

const sheet = (status: Character['status']) =>
  characterSheetDraftFrom({ name: 'Aria', species: '', className: 'Fighter', background: '', level: 1, ac: 16, speed: null, hpMax: 12, status, stats: {} } as unknown as Character, Dnd5eAdapter);
const restore = (stored: object) => normalizeRestoredDraft(normalizeDraft(stored, sheet('active')));

test('restored sheet text carries a status only when the person picked one (issue #2323)', () => {
  expect(restore({ ...sheet('draft'), name: 'Aria Vale' })).toMatchObject({ name: 'Aria Vale', chosenStatus: null });
  expect(restore({ ...sheet('draft'), chosenStatus: 'retired' }).chosenStatus).toBe('retired');
  // Text stored by an older version always had the sheet's status in it, touched or not.
  expect(restore({ ...sheet('draft'), status: 'draft' }).chosenStatus).toBeNull();
});

test('a status that changed on the server is not an unsaved edit', () => {
  expect(characterSheetDraftsEqual(sheet('draft'), sheet('active'))).toBe(true);
  expect(characterSheetDraftsEqual(sheet('active'), { ...sheet('active'), chosenStatus: 'draft' })).toBe(false);
});
