/**
 * Ids of the quest form's fields, help texts and errors (issue #452). The texts are in `quests.json`.
 */

export const QUEST_NEW_FORM_PREFIX = 'quest-new';

export type QuestCreateField =
  | 'title'
  | 'body'
  | 'reward'
  | 'giver'
  | 'parent';

export function questFieldId(prefix: string, field: QuestCreateField): string {
  return `${prefix}-${field}`;
}

export function questFieldHelpId(prefix: string, field: QuestCreateField): string {
  return `${prefix}-${field}-help`;
}

export function questFieldErrorId(prefix: string, field: QuestCreateField): string {
  return `${prefix}-${field}-error`;
}
