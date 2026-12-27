import { expect, test } from '@playwright/test';
import {
  NOTE_BODY_LABEL,
  NOTE_VISIBILITY_GROUP_LABEL,
  NOTE_VISIBILITY_HELP,
  NOTE_VISIBILITY_ORDER,
  noteVisibilityOptionLabel,
} from '../../src/components/noteVisibilityA11y';
import {
  QUEST_NEW_FORM_PREFIX,
  questFieldId,
} from '../../src/features/quests/questFormA11y';
import { enText } from '../lib/enText';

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
    expect(NOTE_VISIBILITY_GROUP_LABEL).toBe('Note visibility');
    expect(NOTE_BODY_LABEL).toBe('Note body');
    expect(NOTE_VISIBILITY_HELP.private).toMatch(/Only you/i);
    expect(NOTE_VISIBILITY_HELP.whisper).toMatch(/Secret|exactly one/i);
    expect(noteVisibilityOptionLabel('private')).toMatch(/^Private —/);
    expect(noteVisibilityOptionLabel('dm_shared')).not.toBe(noteVisibilityOptionLabel('party_shared'));
  });
});
