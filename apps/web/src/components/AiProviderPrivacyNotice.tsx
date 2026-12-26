/**
 * Disclosure of what leaves the server when an external AI provider is enabled (issue #455).
 * Rendered before saving/testing a provider so admins and DMs see the context boundary
 * up front. What is listed comes from the canonical `AI_EXTERNAL_PROVIDER_PRIVACY` manifest in
 * @campfire/schema; the words come from the catalog of the reader's language. A component test
 * holds the English words to the manifest, so the notice cannot drift from it.
 */
import { useTranslation } from 'react-i18next';
import { AI_EXTERNAL_PROVIDER_PRIVACY } from '@campfire/schema';

const privacy = AI_EXTERNAL_PROVIDER_PRIVACY;
/** Catalog names of the manifest's `exclusions`, in its order. */
const EXCLUSIONS = ['apiKeys', 'dmSecrets', 'otherCampaigns', 'optIn'] as const;

export function AiProviderPrivacyNotice({ compact = false }: { compact?: boolean }) {
  const { t } = useTranslation();
  return (
    <section
      id={privacy.settingsAnchorId}
      aria-label={t('settings.aiPrivacy.label')}
      className="flex flex-col gap-2"
      style={{
        padding: compact ? '10px 12px' : '12px 14px',
        borderRadius: 'var(--radius-md)',
        border: '1px solid var(--color-divider)',
        background: 'var(--color-neutral-900)',
        scrollMarginTop: 'var(--app-jump-offset)',
      }}
      data-testid="ai-provider-privacy-notice"
    >
      <p
        id={`${privacy.settingsAnchorId}-title`}
        style={{ margin: 0, fontSize: compact ? 12 : 13, fontWeight: 700, color: 'var(--color-text)' }}
      >
        {t('settings.aiPrivacy.title')}
      </p>
      <p className="text-muted" style={{ margin: 0, fontSize: 11.5, lineHeight: 1.45 }}>
        {t('settings.aiPrivacy.localByDefault')}
      </p>
      <p className="text-muted" style={{ margin: 0, fontSize: 11.5, lineHeight: 1.45 }}>
        {t('settings.aiPrivacy.externalException')}
      </p>
      {!compact && (
        <>
          <p style={{ margin: '2px 0 0', fontSize: 11, fontWeight: 700, color: 'var(--color-neutral-200)' }}>
            {t('settings.aiPrivacy.contextTitle')}
          </p>
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 11.5, lineHeight: 1.45 }} className="text-muted">
            {privacy.contextCategories.map(({ copyKeyword }) => (
              <li key={copyKeyword}>
                <span style={{ color: 'var(--color-text)', fontWeight: 600 }}>{t(`settings.aiPrivacy.categories.${copyKeyword}.label`)}</span>
                {' — '}
                {t(`settings.aiPrivacy.categories.${copyKeyword}.description`)}
              </li>
            ))}
          </ul>
          <p style={{ margin: '2px 0 0', fontSize: 11, fontWeight: 700, color: 'var(--color-neutral-200)' }}>
            {t('settings.aiPrivacy.neverSent')}
          </p>
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 11.5, lineHeight: 1.45 }} className="text-muted">
            {EXCLUSIONS.map((item) => (
              <li key={item}>{t(`settings.aiPrivacy.exclusions.${item}`)}</li>
            ))}
          </ul>
        </>
      )}
      <p className="text-muted" style={{ margin: 0, fontSize: 11.5, lineHeight: 1.45 }}>
        <strong style={{ color: 'var(--color-text)' }}>{t('settings.aiPrivacy.retention')}</strong> {t('settings.aiPrivacy.retentionNote')}
      </p>
    </section>
  );
}
