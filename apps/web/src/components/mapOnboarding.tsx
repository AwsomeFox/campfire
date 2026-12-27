import type { CSSProperties } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

export type MapPurpose = 'world' | 'handout' | 'encounter';

export const MAP_PURPOSE_ORDER: MapPurpose[] = ['world', 'handout', 'encounter'];

const glossaryStyle: CSSProperties = {
  display: 'grid',
  gap: 6,
  gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
};

const boxStyle: CSSProperties = {
  border: '1px solid var(--color-divider)',
  borderRadius: 'var(--radius-md)',
  padding: '8px 10px',
  background: 'rgba(15,23,42,.24)',
};

export function MapConceptGlossary({ compact = false }: { compact?: boolean }) {
  const { t } = useTranslation();
  return (
    <div className="cf-inset" data-testid="map-concept-glossary" style={{ padding: compact ? '8px 10px' : 12 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap', marginBottom: 6 }}>
        <span className="card-kicker">{t('common.mapPurpose.conceptsTitle')}</span>
        <span className="text-muted" style={{ fontSize: 11 }}>
          {t('common.mapPurpose.conceptsHint')}
        </span>
      </div>
      <div style={glossaryStyle}>
        {MAP_PURPOSE_ORDER.map((purpose) => (
          <div key={purpose} style={boxStyle}>
            <strong style={{ display: 'block', fontSize: 12 }}>{t(`common.mapPurpose.${purpose}.label`)}</strong>
            <p className="text-muted" style={{ fontSize: 11, margin: '2px 0 0' }}>
              {t(`common.mapPurpose.${purpose}.description`)}
            </p>
          </div>
        ))}
      </div>
    </div>
  );
}

export function MapPurposePicker({
  value,
  onChange,
  surfacePurpose,
}: {
  value: MapPurpose;
  onChange: (value: MapPurpose) => void;
  surfacePurpose: MapPurpose;
}) {
  const { t } = useTranslation();
  return (
    <fieldset
      data-testid="map-purpose-picker"
      style={{ border: 0, padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: 6 }}
    >
      <legend className="card-kicker" style={{ marginBottom: 2 }}>
        {t('common.mapPurpose.intendedUse')}
      </legend>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))', gap: 6 }}>
        {MAP_PURPOSE_ORDER.map((purpose) => {
          const active = value === purpose;
          const currentSurface = surfacePurpose === purpose;
          return (
            <label
              key={purpose}
              className="cf-inset"
              style={{
                padding: '8px 10px',
                cursor: 'pointer',
                borderColor: active ? 'var(--color-accent)' : 'var(--color-divider)',
              }}
            >
              <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <input
                  type="radio"
                  name="map-purpose"
                  value={purpose}
                  checked={active}
                  onChange={() => onChange(purpose)}
                />
                <strong style={{ fontSize: 12 }}>{t(`common.mapPurpose.${purpose}.label`)}</strong>
              </span>
              <span className="text-muted" style={{ display: 'block', fontSize: 10, marginTop: 3 }}>
                {currentSurface ? t('common.mapPurpose.savesHere') : t(`common.mapPurpose.${purpose}.route`)}
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

export function MapPurposePreview({
  purpose,
  surfacePurpose,
  mode = 'save',
}: {
  purpose: MapPurpose;
  surfacePurpose?: MapPurpose;
  mode?: 'save' | 'upload' | 'reveal' | 'preview';
}) {
  const { t } = useTranslation();
  const mismatch = surfacePurpose != null && purpose !== surfacePurpose;
  return (
    <div
      data-testid={`map-purpose-preview-${purpose}`}
      className="cf-inset"
      style={{
        padding: '8px 10px',
        borderColor: mismatch ? 'rgba(251,191,36,.45)' : 'var(--color-divider)',
        background: mismatch ? 'rgba(251,191,36,.08)' : undefined,
      }}
    >
      <div style={{ display: 'flex', gap: 6, alignItems: 'baseline', flexWrap: 'wrap' }}>
        <span className="card-kicker">{t(`common.mapPurpose.${purpose}.label`)}</span>
        <span className="text-muted" style={{ fontSize: 11 }}>
          {t(`common.mapPurpose.mode.${mode}`)}
        </span>
      </div>
      <ul className="text-muted" style={{ fontSize: 11, margin: '4px 0 0', paddingInlineStart: 18 }}>
        <li>{t(`common.mapPurpose.${purpose}.storage`)}</li>
        <li>{t(`common.mapPurpose.${purpose}.visibility`)}</li>
        <li>{t(`common.mapPurpose.${purpose}.preview`)}</li>
      </ul>
      {mismatch && surfacePurpose && (
        <p className="text-amber-300/90" style={{ fontSize: 11, margin: '6px 0 0' }} data-testid="map-purpose-route-warning">
          {t('common.mapPurpose.mismatch', {
            surface: t(`common.mapPurpose.${surfacePurpose}.label`),
            purpose: t(`common.mapPurpose.${purpose}.label`),
            route: t(`common.mapPurpose.${purpose}.route`),
          })}
        </p>
      )}
    </div>
  );
}

export function mapPurposeMismatchMessage(purpose: MapPurpose, surfacePurpose: MapPurpose, t: TFunction): string | null {
  if (purpose === surfacePurpose) return null;
  return t('common.mapPurpose.routeRequired', {
    surface: t(`common.mapPurpose.${surfacePurpose}.label`),
    route: t(`common.mapPurpose.${purpose}.route`),
  });
}
