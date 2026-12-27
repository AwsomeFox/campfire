import { useTranslation } from 'react-i18next';

/**
 * Creation-time Audience choice for prep entities (issue #754).
 * Defaults to DM-only so quick-create / AI / Preparing encounters never auto-reveal.
 * Choosing "Visible to players" shows a short consequence line before submit.
 */
export type AudienceValue = 'dm' | 'players';

export function audienceToHidden(audience: AudienceValue): boolean {
  return audience === 'dm';
}

export function AudienceField({
  value,
  onChange,
  entityLabel,
  name = 'audience',
}: {
  value: AudienceValue;
  onChange: (next: AudienceValue) => void;
  /** Short noun for copy — "NPC", "quest", "encounter", … Only the English text uses it. */
  entityLabel: string;
  name?: string;
}) {
  const { t } = useTranslation();
  return (
    <fieldset className="space-y-2" style={{ border: 0, padding: 0, margin: 0 }}>
      <legend className="text-xs font-bold text-slate-400 uppercase tracking-wide">{t('secrecy.audience.label')}</legend>
      <div className="flex flex-col gap-2">
        <label className="flex items-start gap-2 text-sm text-slate-300 cursor-pointer select-none">
          <input
            type="radio"
            name={name}
            value="dm"
            checked={value === 'dm'}
            onChange={() => onChange('dm')}
            className="mt-0.5"
          />
          <span>
            <strong className="text-slate-200">{t('common.dmOnly')}</strong>
            <span className="block text-xs text-slate-400">{t('secrecy.audience.dmHelp')}</span>
          </span>
        </label>
        <label className="flex items-start gap-2 text-sm text-slate-300 cursor-pointer select-none">
          <input
            type="radio"
            name={name}
            value="players"
            checked={value === 'players'}
            onChange={() => onChange('players')}
            className="mt-0.5"
          />
          <span>
            <strong className="text-slate-200">{t('secrecy.audience.players')}</strong>
            <span className="block text-xs text-slate-400">{t('secrecy.audience.playersHelp')}</span>
          </span>
        </label>
      </div>
      {value === 'players' && (
        <p
          role="note"
          data-testid="audience-public-warning"
          className="text-xs text-amber-400/90 border border-[var(--color-warning)]/30 bg-[var(--color-warning)]/10 rounded px-2.5 py-2"
        >
          {t('secrecy.audience.warning', { entity: entityLabel })}
        </p>
      )}
    </fieldset>
  );
}
