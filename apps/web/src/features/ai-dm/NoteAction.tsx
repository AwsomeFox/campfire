/**
 * A button for an action that takes a note, and the dialog that completes it.
 *
 * The dialog is part of the button on purpose: render the button only while the action makes
 * sense, with a `key` for whom or what it is about. When that ends, the dialog goes with it and
 * cannot come back unasked, with the focus on the button that completes it.
 */
import { useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Btn, Dialog, ErrorNote, TextArea } from '../../components/ui';
import { translateApiError } from '../../lib/api';

interface NoteActionProps {
  label: string;
  placeholder: string;
  submitLabel: string;
  /** Whether the note has to be filled in. If not, a phone keyboard stays away until asked for. */
  required?: boolean;
  disabled?: boolean;
  /** Does it. A failure shows in the dialog, which then stays open. */
  onSubmit: (note: string) => Promise<void>;
}

export function NoteAction({ disabled, ...props }: NoteActionProps) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Btn onClick={() => setOpen(true)} disabled={disabled}>{props.label}</Btn>
      {open && <NoteModal {...props} onClose={() => setOpen(false)} />}
    </>
  );
}

function NoteModal({
  label,
  placeholder,
  submitLabel,
  required = false,
  onSubmit,
  onClose,
}: Omit<NoteActionProps, 'disabled'> & { onClose: () => void }) {
  const { t } = useTranslation();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const titleId = useId();
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const submitRef = useRef<HTMLButtonElement>(null);
  const empty = required && text.trim() === '';

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      await onSubmit(text.trim());
      onClose();
    } catch (err) {
      setError(translateApiError(err, t));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      title={label}
      titleId={titleId}
      titleAs="h2"
      onBackdropClick={busy ? undefined : onClose}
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
          <Btn ghost onClick={onClose} disabled={busy}>{t('common.cancel', { defaultValue: 'Cancel' })}</Btn>
          {/* Not disabled while it works: that would drop the keyboard focus. */}
          <Btn
            ref={submitRef}
            disabled={empty}
            aria-disabled={busy || undefined}
            className={busy ? 'cf-gated-disabled' : ''}
            // Enter still held down from opening the dialog must not complete it.
            onKeyDown={(e) => { if (e.repeat && e.key === 'Enter') e.preventDefault(); }}
            onClick={() => { if (!busy) void submit(); }}
          >
            {busy ? t('ladder.working') : submitLabel}
          </Btn>
        </>
      }
    />
  );
}
