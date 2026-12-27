import { useEffect, useRef } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Trans, useTranslation } from 'react-i18next';
import {
  OidcRecoveryCategory as OidcRecoveryCategorySchema,
  type OidcRecoveryCategory,
} from '@campfire/schema';
import { useAuthStatus } from '../../app/AuthStatusGate';
import { joinPublicBase } from '../../lib/public-base';
import { BrandMark } from '../../components/BrandMark';

const SUPPORT_REFERENCE = /^[A-F0-9]{16}$/;

function safeRecoveryDetails(search: string): { category: OidcRecoveryCategory; reference: string | null } {
  const params = new URLSearchParams(search);
  const parsedCategory = OidcRecoveryCategorySchema.safeParse(params.get('category'));
  const rawReference = params.get('ref');
  return {
    category: parsedCategory.success ? parsedCategory.data : 'client_token_failure',
    reference: rawReference && SUPPORT_REFERENCE.test(rawReference) ? rawReference : null,
  };
}

export function OidcRecoveryPage() {
  const { t } = useTranslation();
  const location = useLocation();
  const { status, loading } = useAuthStatus();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const { category, reference } = safeRecoveryDetails(location.search);

  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  return (
    <main
      className="min-h-screen w-full grid place-items-center px-4 py-8"
      style={{
        background: 'radial-gradient(90% 55% at 15% 0%, var(--color-neutral-900) 0%, var(--color-bg) 65%)',
      }}
    >
      <section
        className="card elev-md w-full flex flex-col items-center text-center"
        aria-labelledby="oidc-recovery-title"
        aria-describedby="oidc-recovery-body oidc-recovery-hint"
        style={{ maxWidth: 480, padding: 'clamp(24px, 7vw, 38px)', gap: 16 }}
      >
        <BrandMark />
        <div className="flex flex-col gap-2">
          <p className="text-muted" style={{ margin: 0, fontSize: 12, fontWeight: 700, letterSpacing: '0.08em', textTransform: 'uppercase' }}>
            {t('auth.sso.kicker')}
          </p>
          <h1
            id="oidc-recovery-title"
            ref={headingRef}
            tabIndex={-1}
            style={{ margin: 0, fontSize: 'clamp(24px, 7vw, 32px)', lineHeight: 1.15 }}
          >
            {t(`auth.sso.${category}.title`)}
          </h1>
        </div>

        <div className="flex flex-col gap-2" style={{ maxWidth: '42ch' }}>
          <p id="oidc-recovery-body" style={{ margin: 0, lineHeight: 1.55 }}>
            {t(`auth.sso.${category}.body`)}
          </p>
          <p id="oidc-recovery-hint" className="text-muted" style={{ margin: 0, fontSize: 13, lineHeight: 1.55 }}>
            {t(`auth.sso.${category}.hint`)}
          </p>
        </div>

        <div className="w-full flex flex-col gap-3" style={{ marginTop: 4 }}>
          <a
            href={joinPublicBase('/api/v1/auth/oidc/login')}
            className="btn btn-primary btn-block"
            style={{ minHeight: 44 }}
          >
            {t('auth.sso.tryAgain')}
          </a>
          {!loading && status?.localLoginEnabled ? (
            <Link
              to="/login?local=1"
              className="btn btn-secondary btn-block"
              style={{ minHeight: 44 }}
            >
              {t('auth.sso.useLocal')}
            </Link>
          ) : null}
        </div>

        {reference ? (
          <p className="text-muted" style={{ margin: '4px 0 0', fontSize: 12, lineHeight: 1.5 }}>
            <Trans
              i18nKey="auth.sso.reference"
              values={{ reference }}
              components={[<code key="ref" style={{ color: 'var(--color-text)', overflowWrap: 'anywhere' }} />]}
            />
          </p>
        ) : (
          <p className="text-muted" style={{ margin: '4px 0 0', fontSize: 12, lineHeight: 1.5 }}>
            {t('auth.sso.noReference')}
          </p>
        )}
      </section>
    </main>
  );
}
