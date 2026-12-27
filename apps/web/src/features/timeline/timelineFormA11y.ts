/**
 * Field ids and draft validation of the timeline event form (issue #453). The create and edit
 * forms share the same field suffixes under distinct id prefixes. The texts are in `timeline.json`.
 */
import type { TFunction } from 'i18next';

export const TIMELINE_NEW_FORM_PREFIX = 'timeline-event-new';
export const TIMELINE_EDIT_FORM_PREFIX = 'timeline-event-edit';

export type TimelineEventField =
  | 'title'
  | 'inWorldDate'
  | 'era'
  | 'order'
  | 'body'
  | 'dmSecret'
  | 'hidden';

export function timelineFieldId(prefix: string, field: TimelineEventField): string {
  return `${prefix}-${field}`;
}

export function timelineFieldHelpId(prefix: string, field: TimelineEventField): string {
  return `${prefix}-${field}-help`;
}

export function timelineFieldErrorId(prefix: string, field: TimelineEventField): string {
  return `${prefix}-${field}-error`;
}

export type TimelineEventDraftFields = {
  title: string;
  sortIndex: string;
};

export type TimelineEventFieldErrors = Partial<Record<'title' | 'order', string>>;

/** Client-side field validation before create/save. */
export function validateTimelineEventDraft(draft: TimelineEventDraftFields, t: TFunction): TimelineEventFieldErrors {
  const errors: TimelineEventFieldErrors = {};
  if (!draft.title.trim()) {
    errors.title = t('timeline.titleRequired');
  }
  const trimmedOrder = draft.sortIndex.trim();
  if (trimmedOrder === '' || !/^-?\d+$/.test(trimmedOrder)) {
    errors.order = t('timeline.orderInteger');
  }
  return errors;
}

/** First invalid field id for logical focus after validation failure. */
export function firstTimelineFieldErrorId(
  prefix: string,
  errors: TimelineEventFieldErrors,
): string | null {
  if (errors.title) return timelineFieldId(prefix, 'title');
  if (errors.order) return timelineFieldId(prefix, 'order');
  return null;
}
