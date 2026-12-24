/**
 * One note and the button that completes the action, in the app's normal dialog.
 *
 * These used to open inside the AI table's short strip of waiting things, where the button that
 * completes the action was cut off on small screens.
 */
import { useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Btn, Dialog, ErrorNote, TextArea } from '../../components/ui';

export function NoteModal({
  title,
  placeholder,
  submitLabel,
  busy,
  error,
  required = false,
  onCancel,
  onSubmit,
}: {
  title: string;
  placeholder: string;
  submitLabel: string;
  busy: boolean;
  error: string | null;
  /** Whether the note has to be filled in. If not, a phone keyboard stays away until asked for. */
  required?: boolean;
  onCancel: () => void;
  onSubmit: (text: string) => void;
}) {
  const { t } = useTranslation();
  const [text, setText] = useState('');
  const titleId = useId();
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const submitRef = useRef<HTMLButtonElement>(null);
  const empty = required && text.trim() === '';

  return (
    <Dialog
      title={title}
      titleId={titleId}
      titleAs="h2"
      onBackdropClick={busy ? undefined : onCancel}
      ariaBusy={busy}
      initialFocusRef={required ? noteRef : submitRef}
      dialogTestId="ai-note-modal"
      afterBody={
        <>
          <TextArea
            ref={noteRef}
            rows={3}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={placeholder}
            aria-label={placeholder}
            readOnly={busy}
          />
          {error && <ErrorNote message={error} />}
        </>
      }
      actions={
        <>
          <Btn ghost onClick={onCancel} disabled={busy}>{t('common.cancel', { defaultValue: 'Cancel' })}</Btn>
          {/* Not disabled while it works: that would drop the keyboard focus. */}
          <Btn
            ref={submitRef}
            disabled={empty}
            aria-disabled={busy || undefined}
            className={busy ? 'cf-gated-disabled' : ''}
            // Enter still held down from opening the dialog must not complete it.
            onKeyDown={(e) => { if (e.repeat && e.key === 'Enter') e.preventDefault(); }}
            onClick={() => { if (!busy) onSubmit(text.trim()); }}
          >
            {busy ? t('ladder.working') : submitLabel}
          </Btn>
        </>
      }
    />
  );
}
