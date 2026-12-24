/**
 * The offer to restore unsaved text and the question asked when leaving a form with
 * unsaved text appear in the chosen language. Mounted through `useProtectedForm`, the one
 * place that recaps, the character sheet and the session zero charter get both from.
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, test } from 'vitest';
import i18n from '../../src/i18n';
import { buildFormDraftEnvelope, formDraftStorageKey, writeFormDraft } from '../../src/lib/formDraftStorage';
import { useProtectedForm } from '../../src/lib/useProtectedForm';

const BASELINE = { text: 'Saved.' };
const TYPED = { text: 'Typed.' };

const LANGUAGES = [
  {
    language: 'en',
    region: 'Draft restore',
    offer: /^You have an unsaved local draft from .*\d.*\.$/,
    stale: /^You have a local draft from .*\d.*, but the server copy changed since then\. Restoring may overwrite newer work\.$/,
    restore: 'Restore draft',
    discardDraft: 'Discard draft',
    question: 'Save your changes?',
    body: 'You have unsaved work on this page. Keep editing, discard your changes, or save before leaving.',
    choices: ['Keep editing', 'Discard changes', 'Save'],
    saving: 'Saving…',
  },
  {
    language: 'ar',
    region: 'المسودة غير المحفوظة',
    offer: /^لديك مسودة محلية غير محفوظة بتاريخ .+\.$/,
    stale: /^لديك مسودة محلية بتاريخ .+، لكن النسخة الموجودة على الخادم تغيّرت منذ ذلك الحين\. قد تؤدي الاستعادة إلى استبدال عمل أحدث\.$/,
    restore: 'استعادة المسودة',
    discardDraft: 'حذف المسودة',
    question: 'هل تريد حفظ تغييراتك؟',
    body: 'لديك عمل غير محفوظ في هذه الصفحة. تابع التعديل، أو تجاهل تغييراتك، أو احفظ قبل المغادرة.',
    choices: ['متابعة التعديل', 'تجاهل التغييرات', 'حفظ'],
    saving: 'جارٍ الحفظ…',
  },
];

function Form({ dirty }: { dirty: boolean }) {
  const form = useProtectedForm({
    formId: 'test',
    userId: 1,
    campaignId: 1,
    active: true,
    dirty,
    draft: dirty ? TYPED : BASELINE,
    baseline: BASELINE,
    serverUpdatedAt: '2026-01-02T00:00:00.000Z',
    onRestoreDraft: () => {},
    onSave: () => new Promise<boolean>(() => {}),
  });
  return (
    <>
      {form.restorePrompt}
      {form.leavePrompt}
    </>
  );
}

function mountForm(dirty: boolean) {
  const router = createMemoryRouter([
    { path: '/', element: <Form dirty={dirty} /> },
    { path: '/elsewhere', element: <p>Elsewhere</p> },
  ]);
  render(<RouterProvider router={router} />);
  return router;
}

afterEach(async () => {
  cleanup();
  localStorage.clear();
  await i18n.changeLanguage('en');
});

describe.each(LANGUAGES)('unsaved text ($language)', (expected) => {
  test.each([
    { copy: 'an unchanged', baselineUpdatedAt: '2026-01-02T00:00:00.000Z', text: expected.offer },
    { copy: 'a newer', baselineUpdatedAt: '2026-01-01T00:00:00.000Z', text: expected.stale },
  ])('is offered over $copy server copy', async ({ baselineUpdatedAt, text }) => {
    await i18n.changeLanguage(expected.language);
    writeFormDraft(formDraftStorageKey(1, 1, 'test'), buildFormDraftEnvelope(TYPED, baselineUpdatedAt));
    mountForm(false);

    const offer = within(screen.getByRole('region', { name: expected.region }));
    expect(offer.getByText(text)).toBeTruthy();
    expect(offer.getAllByRole('button').map((button) => button.textContent)).toEqual([expected.restore, expected.discardDraft]);
  });

  test('is asked about when leaving the form', async () => {
    await i18n.changeLanguage(expected.language);
    const router = mountForm(true);
    await act(() => router.navigate('/elsewhere'));

    const question = within(screen.getByRole('dialog', { name: expected.question }));
    expect(question.getByText(expected.body)).toBeTruthy();
    const buttons = question.getAllByRole('button');
    expect(buttons.map((button) => button.textContent)).toEqual(expected.choices);

    fireEvent.click(buttons[2]);
    expect(buttons[2].textContent).toBe(expected.saving);
    expect(question.getByRole('status').textContent).toBe(expected.saving);
  });
});
