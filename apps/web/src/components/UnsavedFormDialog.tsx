/**
 * Three-choice leave prompt for dirty long-form editors (issue #641).
 *
 * Replaces native `confirm()` for in-app navigation so the user can keep editing,
 * discard local work, or save before leaving.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Btn, Dialog } from './ui';

export function UnsavedFormDialog({
  busy = false,
  saveDisabled = false,
  onKeep,
  onDiscard,
  onSave,
}: {
  busy?: boolean;
  saveDisabled?: boolean;
  onKeep: () => void;
  onDiscard: () => void;
  onSave: () => void;
}) {
  const { t } = useTranslation();
  const keepRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const busySaveLabel = t('common.saving');

  useEffect(() => {
    keepRef.current?.focus();
  }, []);

  const [liveStatus, setLiveStatus] = useState('');
  const wasBusy = useRef(false);
  useEffect(() => {
    if (busy) setLiveStatus(busySaveLabel);
    else if (wasBusy.current) setLiveStatus('');
    wasBusy.current = busy;
  }, [busy, busySaveLabel]);

  return (
    <Dialog
      title={t('common.leaveUnsaved.title')}
      titleId={titleId}
      onBackdropClick={() => !busy && onKeep()}
      initialFocusRef={keepRef}
      ariaBusy={busy}
      actions={
        <>
          <Btn ghost ref={keepRef} onClick={onKeep} disabled={busy}>
            {t('common.leaveUnsaved.keep')}
          </Btn>
          <Btn ghost onClick={onDiscard} disabled={busy}>
            {t('common.leaveUnsaved.discard')}
          </Btn>
          <Btn onClick={onSave} busy={busy} disabled={busy || saveDisabled}>
            {busy ? busySaveLabel : t('common.save')}
          </Btn>
        </>
      }
    >
      {t('common.leaveUnsaved.body')}
      {liveStatus ? (
        <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
          {liveStatus}
        </span>
      ) : null}
    </Dialog>
  );
}
