/**
 * Quick manual statblock editor (issue #425) — AC, abilities, actions with inline help.
 * Used in the add-combatant manual tab and inline on existing manual monsters.
 */
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { CharacterAction, CombatantStatblock } from '@campfire/schema';
import {
  defaultCombatantStatblock,
  isResolvableSpec,
  ruleSystemAdapter,
  statblockPresentation,
  STANDARD_D20_ABILITY_FIELDS,
  type CustomMechanicsProfile,
} from '@campfire/schema';
import { Btn } from '../../components/ui';
import { parseLocalizedInteger } from '../../lib/i18nNumbers';

function emptyAction(targetAc = 'AC'): CharacterAction {
  return { name: '', kind: 'melee', toHit: '', damage: '', targetAc, notes: '' };
}

export function CombatantStatblockEditor({
  value,
  onChange,
  disabled = false,
  showTemplateHp = true,
  ruleSystem,
  customMechanicsProfile,
}: {
  value: CombatantStatblock | null;
  onChange: (next: CombatantStatblock) => void;
  disabled?: boolean;
  /** Hide the template HP when a live combatant already exposes its real hpMax. */
  showTemplateHp?: boolean;
  ruleSystem?: string | null;
  customMechanicsProfile?: CustomMechanicsProfile | null;
}) {
  const { t } = useTranslation();
  const statblock = useMemo(() => value ?? defaultCombatantStatblock(), [value]);
  const presentation = useMemo(() => statblockPresentation(ruleSystem), [ruleSystem]);
  const adapter = useMemo(
    () => ruleSystemAdapter(ruleSystem, customMechanicsProfile),
    [ruleSystem, customMechanicsProfile],
  );
  const abilityFields = useMemo(
    () => adapter.characterSheet?.abilityFields ?? STANDARD_D20_ABILITY_FIELDS,
    [adapter],
  );

  const patch = (partial: Partial<CombatantStatblock>) => onChange({ ...statblock, ...partial });

  // Issues #2080, #2228: ac and hp are nullable (genuinely unknown), so an empty draft is a
  // valid, distinct state from "invalid input" — clearing either field commits `null` rather
  // than reverting to the prior value.
  const [acDraft, setAcDraft] = useState<string>(() => (statblock.ac == null ? '' : String(statblock.ac)));
  const [hpDraft, setHpDraft] = useState<string>(() => (statblock.hp == null ? '' : String(statblock.hp)));
  const [abilityDrafts, setAbilityDrafts] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {};
    for (const field of abilityFields) {
      initial[field.key] = String(statblock.abilityScores[field.key] ?? '');
    }
    return initial;
  });

  useEffect(() => {
    setAcDraft(statblock.ac == null ? '' : String(statblock.ac));
    setHpDraft(statblock.hp == null ? '' : String(statblock.hp));
    setAbilityDrafts(() => {
      const next: Record<string, string> = {};
      for (const field of abilityFields) {
        next[field.key] = String(statblock.abilityScores[field.key] ?? '');
      }
      return next;
    });
  }, [statblock.ac, statblock.hp, statblock.abilityScores, abilityFields]);

  const patchAction = (index: number, partial: Partial<CharacterAction>) => {
    const actions = [...statblock.actions];
    actions[index] = { ...actions[index], ...partial };
    patch({ actions });
  };

  const addAction = () => patch({ actions: [...statblock.actions, emptyAction(presentation.defense.short)] });
  const removeAction = (index: number) => patch({ actions: statblock.actions.filter((_, i) => i !== index) });

  return (
    <div className="flex flex-col gap-3" data-testid="combatant-statblock-editor">
      <div className="flex gap-2 flex-wrap">
        <label className="flex flex-col gap-1 text-sm flex-1" style={{ minWidth: 100 }}>
          <span title={t('fight.statblock.help.ac')}>{t(`fight.defense.${presentation.defense.full}`, { defaultValue: presentation.defense.full })}</span>
          <input
            type="number"
            className="input"
            min={0}
            max={99}
            disabled={disabled}
            placeholder={t('encounters.statblock.hpUnknown', { defaultValue: 'Unknown' })}
            value={acDraft}
            onChange={(e) => {
              const raw = e.target.value;
              setAcDraft(raw);
              if (raw.trim() === '') {
                patch({ ac: null });
                return;
              }
              const parsed = parseLocalizedInteger(raw);
              if (parsed.ok) patch({ ac: parsed.value });
            }}
            onBlur={() => {
              if (acDraft.trim() === '') return;
              const parsed = parseLocalizedInteger(acDraft);
              if (!parsed.ok) setAcDraft(statblock.ac == null ? '' : String(statblock.ac));
            }}
            aria-describedby="statblock-ac-help"
          />
          <span id="statblock-ac-help" className="text-[11px] text-muted m-0">
            {t('fight.statblock.help.ac')}
          </span>
        </label>

        {showTemplateHp && (
          <label className="flex flex-col gap-1 text-sm flex-1" style={{ minWidth: 100 }}>
            <span title={t('fight.statblock.help.hp')}>{t('encounters.statblock.maxHp', { defaultValue: 'Max HP' })}</span>
            <input
              type="number"
              className="input"
              min={1}
              disabled={disabled}
              placeholder={t('encounters.statblock.hpUnknown', { defaultValue: 'Unknown' })}
              value={hpDraft}
              onChange={(e) => {
                const raw = e.target.value;
                setHpDraft(raw);
                if (raw.trim() === '') {
                  // Issue #2080: an explicitly-cleared field commits `hp: null` (genuinely
                  // unknown), not a reverted-to-previous no-op — the field's whole point is
                  // to let "unknown" be typed, not just tolerated as a leftover default.
                  patch({ hp: null });
                  return;
                }
                const parsed = parseLocalizedInteger(raw);
                if (parsed.ok && parsed.value >= 1) patch({ hp: parsed.value });
              }}
              onBlur={() => {
                if (hpDraft.trim() === '') return;
                const parsed = parseLocalizedInteger(hpDraft);
                if (!parsed.ok || parsed.value < 1) setHpDraft(statblock.hp == null ? '' : String(statblock.hp));
              }}
              aria-describedby="statblock-hp-help"
            />
            <span id="statblock-hp-help" className="text-[11px] text-muted m-0">
              {t('fight.statblock.help.hp')}
            </span>
          </label>
        )}
      </div>

      <fieldset className="border border-neutral-700 rounded-md p-2 m-0">
        <legend className="text-sm px-1" title={t('fight.statblock.help.abilityScores')}>
          {t('fight.statblock.abilities')}
        </legend>
        {/* auto-fit, not a `sm:` breakpoint: `sm:grid-cols-6` keys off the VIEWPORT, so on
            a 1440px screen this editor got six columns even though it lives in the ~400px
            VTT rail — each field ended up ~50px wide and clipped a two-digit score. */}
        <div className="grid grid-cols-[repeat(auto-fit,minmax(4.5rem,1fr))] gap-2">
          {abilityFields.map((field) => (
            <label key={field.key} className="flex flex-col gap-0.5 text-xs">
              <span>{field.label}</span>
              <input
                type="number"
                className="input !min-h-8"
                disabled={disabled}
                value={abilityDrafts[field.key] ?? String(statblock.abilityScores[field.key] ?? '')}
                onChange={(e) => {
                  const raw = e.target.value;
                  setAbilityDrafts((prev) => ({ ...prev, [field.key]: raw }));
                  if (raw.trim() === '') {
                    // Cleared means "not stated" (issue #2229), so the score is removed, not set to 10.
                    const { [field.key]: _cleared, ...abilityScores } = statblock.abilityScores;
                    patch({ abilityScores });
                    return;
                  }
                  const parsed = parseLocalizedInteger(raw);
                  if (parsed.ok) {
                    patch({
                      abilityScores: { ...statblock.abilityScores, [field.key]: parsed.value },
                    });
                  }
                }}
                onBlur={() => {
                  const parsed = parseLocalizedInteger(abilityDrafts[field.key] ?? '');
                  if (!parsed.ok) {
                    setAbilityDrafts((prev) => ({ ...prev, [field.key]: String(statblock.abilityScores[field.key] ?? '') }));
                  }
                }}
              />
            </label>
          ))}
        </div>
      </fieldset>

      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-sm font-semibold" title={t('fight.statblock.help.actions')}>
            {t('fight.statblock.actions')}
          </span>
          <Btn type="button" ghost className="!min-h-8 text-xs" disabled={disabled} onClick={addAction}>
            {t('fight.statblock.addAction')}
          </Btn>
        </div>
        {statblock.actions.map((action, index) => (
          <div key={index} className="rounded-md border border-neutral-700 p-2 flex flex-col gap-2">
            {/* Wraps: three side-by-side fields plus Remove need ~380px, which the VTT
                rail does not have — unwrapped, "1d4+1 slashing" showed as "1d4·". */}
            <div className="flex flex-wrap gap-2 items-start">
              <label className="flex-1 basis-32 flex flex-col gap-0.5 text-xs">
                <span title={t('fight.statblock.help.actionName')}>{t('fight.statblock.name')}</span>
                <input
                  className="input !min-h-8"
                  disabled={disabled}
                  value={action.name}
                  onChange={(e) => patchAction(index, { name: e.target.value })}
                />
              </label>
              <label className="w-20 shrink-0 flex flex-col gap-0.5 text-xs">
                <span title={t('fight.statblock.help.toHit')}>{t('fight.statblock.toHit')}</span>
                <input
                  className="input !min-h-8"
                  disabled={disabled}
                  value={action.toHit}
                  onChange={(e) => patchAction(index, { toHit: e.target.value })}
                />
              </label>
              <label className="flex-1 basis-32 flex flex-col gap-0.5 text-xs">
                <span title={t('fight.statblock.help.damage')}>{t('fight.statblock.damage')}</span>
                <input
                  className="input !min-h-8"
                  disabled={disabled}
                  value={action.damage}
                  onChange={(e) => patchAction(index, { damage: e.target.value })}
                />
              </label>
              {!disabled && (
                <button type="button" className="btn btn-ghost !min-h-8 text-xs mt-5" onClick={() => removeAction(index)}>
                  {t('fight.statblock.remove')}
                </button>
              )}
            </div>
            <label className="flex flex-col gap-0.5 text-xs">
              <span title={t('fight.statblock.help.actionNotes')}>{t('fight.statblock.rules')}</span>
              <textarea
                className="input min-h-[3rem]"
                disabled={disabled}
                value={action.notes}
                onChange={(e) => patchAction(index, { notes: e.target.value })}
              />
            </label>
            {action.spec && (
              <p className="text-[11px] text-muted m-0" title={t('fight.statblock.help.resolvable')}>
                {isResolvableSpec(action.spec)
                  ? t('fight.statblock.ready')
                  : t('fight.statblock.prose')}
              </p>
            )}
          </div>
        ))}
      </div>

      <label className="flex flex-col gap-1 text-sm">
        <span title={t('fight.statblock.help.notes')}>{t('fight.statblock.notes')}</span>
        <textarea
          className="input min-h-[3rem]"
          disabled={disabled}
          value={statblock.notes}
          onChange={(e) => patch({ notes: e.target.value })}
        />
      </label>
    </div>
  );
}
