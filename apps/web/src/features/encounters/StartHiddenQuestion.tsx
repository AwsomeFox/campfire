import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Btn, Dialog } from '../../components/ui';

/** What the DM chose. `start` is the only offer once players can already see the fight. */
export type StartHiddenAnswer = 'show' | 'keepHidden' | 'start';

/** Longer than a double press, so its second half cannot answer a question nobody has read. */
const SETTLE_MS = 500;

/**
 * Asked once when a DM starts a fight that players cannot see.
 *
 * Another DM can show the fight while this is open. Give it a `key` of `hidden`: the new
 * question then opens afresh, with its own text, focus and pause before it takes an answer.
 */
export function StartHiddenQuestion({
  hidden,
  busy,
  onAnswer,
  onCancel,
}: {
  hidden: boolean;
  busy: boolean;
  onAnswer: (answer: StartHiddenAnswer) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(true), SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, []);
  const waiting = busy || !settled;
  const text = hidden ? 'startHiddenDialog' : 'startShownDialog';

  return (
    <Dialog
      title={t(`encounters.run.${text}.title`)}
      titleId="start-hidden-title"
      descId="start-hidden-body"
      bodyId="start-hidden-body"
      ariaBusy={busy}
      onBackdropClick={waiting ? undefined : onCancel}
      actions={
        <>
          <Btn ghost disabled={waiting} onClick={onCancel}>
            {t('encounters.run.startHiddenDialog.cancel')}
          </Btn>
          {hidden ? (
            <>
              <Btn ghost disabled={waiting} onClick={() => onAnswer('keepHidden')}>
                {t('encounters.run.startHiddenDialog.keepHidden')}
              </Btn>
              <Btn disabled={waiting} onClick={() => onAnswer('show')}>
                {t('encounters.run.startHiddenDialog.show')}
              </Btn>
            </>
          ) : (
            <Btn disabled={waiting} onClick={() => onAnswer('start')}>
              {t('encounters.run.start')}
            </Btn>
          )}
        </>
      }
    >
      {t(`encounters.run.${text}.body`)}
    </Dialog>
  );
}
