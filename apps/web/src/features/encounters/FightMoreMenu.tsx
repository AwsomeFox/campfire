import { useTranslation } from 'react-i18next';
import { PrintControl } from '../../components/PrintControl';
import { useDisclosure } from '../../components/useDisclosure';
import { Btn } from '../../components/ui';
import { TurnTimerControl } from './DmLifecycleHeader';

/**
 * What a DM rarely needs during a fight, behind one button in the header. It opens as a row of
 * the header, not over it: a floating box would lie on Next turn and End.
 */
export function FightMoreMenu({ timerShown, timerDisabled, turnTimerSeconds, onSetTurnTimerSeconds, onRefresh }: {
  timerShown: boolean;
  timerDisabled: boolean;
  turnTimerSeconds: number;
  onSetTurnTimerSeconds: (seconds: number) => void;
  onRefresh: () => void;
}) {
  const { t } = useTranslation();
  const { open, setOpen, buttonProps, regionProps, triggerRef } = useDisclosure({
    focusManagement: false,
    regionLabel: t('encounters.moreMenu.label'),
  });

  /** The pressed button goes away with the row, so the focus needs a new place. */
  const close = () => {
    triggerRef.current?.focus({ preventScroll: true });
    setOpen(false);
  };

  return (
    <>
      <Btn type="button" ghost className="text-xs" aria-label={t('encounters.moreMenu.label')} {...buttonProps}>
        {t('encounters.moreMenu.button')}
      </Btn>
      {open && (
        <div
          {...regionProps}
          className="cf-fight-more-menu"
          data-testid="fight-more-menu"
          onKeyDown={(event) => { if (event.key === 'Escape') close(); }}
        >
          {timerShown && (
            <TurnTimerControl
              turnTimerSeconds={turnTimerSeconds}
              onSetTurnTimerSeconds={onSetTurnTimerSeconds}
              disabled={timerDisabled}
            />
          )}
          <div className="flex gap-2 flex-wrap">
            <Btn type="button" ghost density="compact" className="text-xs" onClick={() => { onRefresh(); close(); }}>
              ↻ {t('encounters.moreMenu.refresh')}
            </Btn>
            <PrintControl />
          </div>
        </div>
      )}
    </>
  );
}
