import { expect, test } from '@playwright/test';
import notesEn from '../../src/i18n/locales/en/notes.json';
import {
  NOTE_VISIBILITY_ORDER,
} from '../../src/components/noteVisibilityA11y';
import {
  QUEST_NEW_FORM_PREFIX,
  questFieldId,
} from '../../src/features/quests/questFormA11y';
import { enText } from '../lib/enText';

const visibility = notesEn.notes.visibility;
const optionLabel = (value: keyof typeof visibility.name) => `${visibility.name[value]} — ${visibility.help[value]}`;

/**
 * Issue #452 — quest authoring labels + note visibility vocabulary.
 */

test.describe('quest form a11y vocabulary (issue #452)', () => {
  test('create fields use persistent labels and stable ids', () => {
    expect(enText('quests.fieldTitle')).toBe('Title');
    expect(enText('quests.fieldBody')).toBe('Body');
    expect(enText('quests.reward')).toBe('Reward');
    expect(enText('quests.fieldGiver')).toBe('Giver');
    expect(enText('quests.fieldParent')).toBe('Parent quest');
    expect(questFieldId(QUEST_NEW_FORM_PREFIX, 'title')).toBe('quest-new-title');
    expect(enText('quests.titleHelp')).toMatch(/Required/i);
    expect(enText('quests.titleRequired')).toMatch(/title/i);
  });

  test('audience group explains DM-only default for prep', () => {
    expect(enText('secrecy.audience.label')).toBe('Audience');
    expect(enText('secrecy.audience.dmHelp')).toMatch(/Hidden from players|Default for prep/i);
  });
});

test.describe('note visibility a11y vocabulary (issue #452)', () => {
  test('exactly-one Private/DM/Party/Whisper options with secret help', () => {
    expect(NOTE_VISIBILITY_ORDER).toEqual(['private', 'dm_shared', 'party_shared', 'whisper']);
    expect(visibility.group).toBe('Note visibility');
    expect(notesEn.notes.rail.body).toBe('Note body');
    expect(visibility.help.private).toMatch(/Only you/i);
    expect(visibility.help.whisper).toMatch(/Secret|exactly one/i);
    expect(optionLabel('private')).toMatch(/^Private —/);
    expect(optionLabel('dm_shared')).not.toBe(optionLabel('party_shared'));
  });
});
