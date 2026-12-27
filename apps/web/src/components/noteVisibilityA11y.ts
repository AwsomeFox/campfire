/**
 * Note visibility selector a11y vocabulary (issue #452).
 *
 * Exactly-one Private / DM / Party / Whisper choice with clear secret
 * implications for assistive tech.
 */

import type { TFunction } from 'i18next';
import type { Note } from '@campfire/schema';

export const NOTE_VISIBILITY_ORDER: ReadonlyArray<Note['visibility']> = [
  'private',
  'dm_shared',
  'party_shared',
  'whisper',
];

/** The option's name with its consequence; secrets are called out explicitly. */
export function noteVisibilityOptionLabel(t: TFunction, visibility: Note['visibility']): string {
  return t('notes.visibility.option', {
    name: t(`notes.visibility.name.${visibility}`),
    help: t(`notes.visibility.help.${visibility}`),
  });
}

export const NOTE_EDIT_BODY_LABEL = 'Note';
export const NOTE_EDIT_BODY_HELP = 'Edit the note body. Markdown is supported.';
export const NOTE_EDIT_ANCHOR_LABEL = 'Attach to';
export const NOTE_EDIT_AUDIENCE_LABEL = 'Who can see this';
