/**
 * Shared labeled metadata field group for campaign name + description +
 * danger level (issue #750).
 *
 * The dashboard quick edit (StatusHeader) and the Settings > General card
 * (CampaignSettingsPage) edit the same three fields against the same PATCH
 * endpoint. Before this component existed the dashboard rendered placeholder-
 * only inputs with no durable labels, while Settings used properly labeled
 * `<label htmlFor>` pairs — a form-usability and accessibility regression
 * documented in the persona audit. Both surfaces now compose this group so
 * the two editors stay structurally identical: visible labels, stable ids,
 * a required marker on name, character-count help, and an error slot are
 * owned in one place.
 *
 * This component is a controlled presentational group. The parent owns the
 * values, dirty/saving/saved status, and submission. Keeping the submit
 * button out of this group lets each surface keep its own chrome (the
 * dashboard's inline Save/Cancel pair vs Settings' dirty-disabled Save
 * changes CTA) while the inputs themselves are byte-for-byte identical.
 */
import { useTranslation } from 'react-i18next';
import type { Campaign, DangerLevel } from '@campfire/schema';
import { formatNumber } from '../lib/format';
import { TermHelp } from './TermHelp';

export const CAMPAIGN_NAME_MAX = 120;
export const CAMPAIGN_DESC_MAX = 10_000;

const DANGER_LEVELS: DangerLevel[] = ['low', 'moderate', 'high', 'deadly'];

export type CampaignMetadataFieldsProps = {
  /** Disambiguates the input ids when the group is mounted twice (it never is today, but guards against future embedding). */
  idPrefix: string;
  name: string;
  description: string;
  dangerLevel: DangerLevel;
  onNameChange: (value: string) => void;
  onDescriptionChange: (value: string) => void;
  onDangerLevelChange: (value: DangerLevel) => void;
  /** Field-level error (e.g. server validation). Rendered with role="alert" so screen readers announce it. */
  error?: string | null;
  /** Disable every control during a save. */
  disabled?: boolean;
  /** Optional aria-describedby id on the host page, so the labelled controls share an error/announcement target. */
  describedBy?: string;
};

export function CampaignMetadataFields({
  idPrefix,
  name,
  description,
  dangerLevel,
  onNameChange,
  onDescriptionChange,
  onDangerLevelChange,
  error,
  disabled,
  describedBy,
}: CampaignMetadataFieldsProps) {
  const { t } = useTranslation();
  const nameId = `${idPrefix}-name`;
  const nameHelpId = `${idPrefix}-name-help`;
  const nameErrorId = `${idPrefix}-name-error`;
  const descId = `${idPrefix}-desc`;
  const descHelpId = `${idPrefix}-desc-help`;
  const dangerId = `${idPrefix}-danger`;

  const trimmed = name.trim();
  const nameError = trimmed.length === 0 ? t('home.fields.nameRequired') : null;
  // Surface the live error when the user has touched the field; otherwise let
  // the parent's submission gate drive the visible message.
  const showNameError = nameError !== null && name.length > 0;
  const nameDescribedBy = [nameHelpId, showNameError ? nameErrorId : null, describedBy]
    .filter(Boolean)
    .join(' ') || undefined;

  return (
    <>
      <div className="field">
        <label htmlFor={nameId}>
          {t('home.fields.name')}{' '} <span aria-hidden="true" style={{ color: 'var(--color-danger, #f87171)' }}>*</span>
          <span className="sr-only" style={{ position: 'absolute', width: 1, height: 1, padding: 0, margin: -1, overflow: 'hidden', clip: 'rect(0 0 0 0)', whiteSpace: 'nowrap', border: 0 }}>
            {t('home.fields.required')}
          </span>
        </label>
        <input
          id={nameId}
          className="input"
          type="text"
          value={name}
          onChange={(e) => onNameChange(e.target.value)}
          maxLength={CAMPAIGN_NAME_MAX}
          required
          aria-required="true"
          aria-invalid={showNameError || undefined}
          aria-describedby={nameDescribedBy}
          disabled={disabled}
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
        />
        <p id={nameHelpId} className="text-muted" style={{ margin: 0, fontSize: 12 }}>
          {t('home.fields.characters', { used: trimmed.length, max: CAMPAIGN_NAME_MAX })}
        </p>
        {showNameError && (
          <p id={nameErrorId} role="alert" className="text-sm" style={{ margin: 0, color: 'var(--color-danger, #f87171)' }}>
            {nameError}
          </p>
        )}
      </div>

      <div className="field">
        <label htmlFor={descId}>{t('home.fields.description')}</label>
        <textarea
          id={descId}
          className="input"
          style={{ minHeight: 90, resize: 'vertical' }}
          value={description}
          onChange={(e) => onDescriptionChange(e.target.value)}
          maxLength={CAMPAIGN_DESC_MAX}
          aria-describedby={[descHelpId, describedBy].filter(Boolean).join(' ')}
          disabled={disabled}
        />
        <p id={descHelpId} className="text-muted" style={{ margin: 0, fontSize: 12 }}>
          {t('home.fields.characters', { used: formatNumber(description.length), max: formatNumber(CAMPAIGN_DESC_MAX) })}
        </p>
      </div>

      <div className="field" style={{ maxWidth: 240 }}>
        {/* Issue #871: labeled "Campaign danger level" (not bare "Danger level") so the field
            itself communicates scope — this is a campaign-wide backdrop, not the live threat of
            the current scene/session/encounter. TermHelp carries the full object/timeframe/
            audience/owner/consequence definition and explicitly distinguishes it from encounter
            difficulty, HP danger bands, and Session Zero safety boundaries.

            The trigger sits AFTER the <select> rather than between the label and it, so the
            label-then-control reading order is preserved and a keyboard user reaches the select
            itself — the thing they came to change — before the help affordance. It does add a
            Tab stop: TermHelp renders a focusable <button>, so the order becomes
            Name → Description → danger select → help → Cancel/Save. An earlier version of this
            comment claimed the placement did not shift tab position at all, which was wrong and
            would have misled the next person reasoning about focus order (issue #871 review). */}
        <label htmlFor={dangerId}>{t('home.fields.danger')}</label>
        <div className="flex items-center gap-2 flex-wrap">
          <select
            id={dangerId}
            className="input"
            value={dangerLevel}
            onChange={(e) => onDangerLevelChange(e.target.value as DangerLevel)}
            aria-describedby={describedBy}
            disabled={disabled}
          >
            {DANGER_LEVELS.map((level) => (
              <option key={level} value={level}>
                {t(`home.danger.${level}`)}
              </option>
            ))}
          </select>
          <TermHelp termId="dangerLevel" />
        </div>
      </div>

      {error && (
        <p role="alert" className="text-sm" style={{ margin: 0, color: 'var(--color-danger, #f87171)' }}>
          {error}
        </p>
      )}
    </>
  );
}

/**
 * Dirty check for the three metadata fields. Used by both surfaces so they
 * agree on when the Save control is live, regardless of whether they store
 * extra fields (e.g. Settings also tracks `dmControlsProgression`).
 */
export function isCampaignMetadataDirty(
  baseline: Pick<Campaign, 'name' | 'description' | 'dangerLevel'>,
  next: Pick<Campaign, 'name' | 'description' | 'dangerLevel'>,
): boolean {
  return (
    next.name !== baseline.name ||
    next.description !== baseline.description ||
    next.dangerLevel !== baseline.dangerLevel
  );
}
