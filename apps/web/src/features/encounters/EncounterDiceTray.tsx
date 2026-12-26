import { useTranslation } from 'react-i18next';
import { SharedDiceLog } from '../dice/SharedDiceLog';

/** The floating roll button and the tray it opens. */
export function EncounterDiceTray({ campaignId, open, onToggle }: { campaignId: number; open: boolean; onToggle: () => void }) {
  const { t } = useTranslation();
  return (
    <>
      {/* Hidden, never unmounted: SharedDiceLog owns the app's only live roll-event
          subscriber, so tearing it down with the tray would mean another player's roll
          produced no live feedback here — and reopening replays nothing, because the
          tray's initial load deliberately establishes a silent baseline. */}
      <button
        type="button"
        className="cf-vtt-fab"
        data-testid="encounter-vtt-roll"
        aria-expanded={open}
        aria-controls="encounter-vtt-dice-tray"
        title={t('encounters.vtt.roll')}
        onClick={onToggle}
      >
        <span aria-hidden style={{ fontSize: 17, lineHeight: 1 }}>🎲</span>
        {t('dice.roll', 'Roll')}
      </button>
      {/* After its toggle, not before. Both are absolutely positioned so the order
          here costs nothing visually, but a keyboard user who opens the tray keeps
          focus on the button — and from a tray that PRECEDED it, Tab went on to the
          panel controls and skipped every dice control, reachable only by tabbing
          backwards through the whole tray. */}
      <div
        className="cf-vtt-tray"
        id="encounter-vtt-dice-tray"
        data-testid="encounter-vtt-dice-tray"
        hidden={!open}
      >
        <SharedDiceLog campaignId={campaignId} compact />
      </div>
    </>
  );
}
