import { expect, test } from '@playwright/test';
import {
  TIMELINE_EDIT_FORM_PREFIX,
  TIMELINE_NEW_FORM_PREFIX,
  firstTimelineFieldErrorId,
  timelineFieldErrorId,
  timelineFieldHelpId,
  timelineFieldId,
  validateTimelineEventDraft,
} from '../../src/features/timeline/timelineFormA11y';
import type { TFunction } from 'i18next';
import timelineEn from '../../src/i18n/locales/en/timeline.json';

const text = timelineEn.timeline;
/** Answers the name of a text. */
const t = ((key: string) => key) as unknown as TFunction;

/**
 * Issue #453 — Timeline create/edit field labels, help, and validation copy.
 */

test.describe('timeline form a11y vocabulary (issue #453)', () => {
  test('uses stable create/edit id prefixes and field suffixes', () => {
    expect(TIMELINE_NEW_FORM_PREFIX).toBe('timeline-event-new');
    expect(TIMELINE_EDIT_FORM_PREFIX).toBe('timeline-event-edit');
    expect(timelineFieldId(TIMELINE_NEW_FORM_PREFIX, 'order')).toBe('timeline-event-new-order');
    expect(timelineFieldId(TIMELINE_EDIT_FORM_PREFIX, 'body')).toBe('timeline-event-edit-body');
    expect(timelineFieldId(TIMELINE_NEW_FORM_PREFIX, 'dmSecret')).toBe('timeline-event-new-dmSecret');
    expect(timelineFieldHelpId(TIMELINE_NEW_FORM_PREFIX, 'order')).toBe('timeline-event-new-order-help');
    expect(timelineFieldErrorId(TIMELINE_EDIT_FORM_PREFIX, 'title')).toBe('timeline-event-edit-title-error');
  });

  test('names Order / Description / DM secret and explains format, order, and secrecy', () => {
    expect(text.fields.order).toBe('Order');
    expect(text.fields.orderHelp.toLowerCase()).toMatch(/sequence|order/);
    expect(text.fields.orderHelp.toLowerCase()).toMatch(/fantasy|sortable|date/);
    expect(text.fields.dateHelp.toLowerCase()).toMatch(/free-text|calendar|format/);
    expect(text.fields.body).toBe('Description');
    expect(text.fields.bodyHelp.toLowerCase()).toMatch(/markdown/);
    expect(text.fields.dmSecret).toBe('DM secret');
    expect(text.fields.secretHelp.toLowerCase()).toMatch(/players never|stripped|non-dm/);
    expect(text.fields.secretHelp.toLowerCase()).toMatch(/hidden/);
  });
});

test.describe('timeline event draft validation (issue #453)', () => {
  test('requires a title and a whole-number order', () => {
    expect(validateTimelineEventDraft({ title: '', sortIndex: '10' }, t)).toEqual({
      title: 'timeline.titleRequired',
    });
    expect(validateTimelineEventDraft({ title: 'The Sundering', sortIndex: '' }, t)).toEqual({
      order: 'timeline.orderInteger',
    });
    expect(validateTimelineEventDraft({ title: 'The Sundering', sortIndex: '1.5' }, t)).toEqual({
      order: 'timeline.orderInteger',
    });
    expect(validateTimelineEventDraft({ title: 'The Sundering', sortIndex: 'abc' }, t)).toEqual({
      order: 'timeline.orderInteger',
    });
    expect(validateTimelineEventDraft({ title: 'The Sundering', sortIndex: '-3' }, t)).toEqual({});
    expect(validateTimelineEventDraft({ title: '  Keep  ', sortIndex: '0' }, t)).toEqual({});
  });

  test('focuses title before order when both fields are invalid', () => {
    expect(
      firstTimelineFieldErrorId(TIMELINE_NEW_FORM_PREFIX, {
        title: 'timeline.titleRequired',
        order: 'timeline.orderInteger',
      }),
    ).toBe('timeline-event-new-title');
    expect(
      firstTimelineFieldErrorId(TIMELINE_EDIT_FORM_PREFIX, {
        order: 'timeline.orderInteger',
      }),
    ).toBe('timeline-event-edit-order');
    expect(firstTimelineFieldErrorId(TIMELINE_NEW_FORM_PREFIX, {})).toBeNull();
  });
});
