/**
 * Sign-in + landing screen. A visitor's first impression of a Campfire server:
 * a compact value statement followed by authentication and the fuller pitch.
 * Mirrors design/claude-design/Campfire.dc.html's "Login" screen aesthetic —
 * flame mark on a radial-gradient ground — extended into a two-column landing on
 * wide screens while preserving one semantic intro -> auth -> pitch order at
 * every viewport. SSO is first when OIDC is configured; local authentication is
 * the primary option when OIDC is off and secondary/collapsible when both are available.
 */
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { AI_EXTERNAL_PROVIDER_PRIVACY, type Me } from '@campfire/schema';
import { api, ApiError, API } from '../../lib/api';
import { safeInternalPath } from '../../lib/safeInternalPath';
import { joinPublicBase } from '../../lib/public-base';
import { useAuth } from '../../app/auth';
import { useAuthStatus } from '../../app/AuthStatusGate';
import { useAnnounce, useClearAnnouncements } from '../../components/Announcer';
import { BootstrapRecoveryScreen } from '../../app/BootstrapRecoveryScreen';
import { loginBootstrapSurface, retryAuthBootstrap } from '../../app/authBootstrapState';
import { GameIcon } from '../../components/GameIcon';
import { BrandMark } from '../../components/BrandMark';
import { PasswordInput } from '../../components/PasswordInput';
import {
  AUTH_CREDENTIALS_ERROR,
  AUTH_ERROR_IDS,
  AUTH_FIELD_IDS,
  AUTH_GENERIC_ERROR,
  AUTH_LOCAL_DISABLED_ERROR,
  AUTH_RATE_LIMIT_ERROR,
  type AuthErrorState,
  describedBy,
  focusAuthError,
} from './authFormA11y';
import { UI_ICON_SIZE } from '../../lib/uiIcons';

/** Footer tagline on the login landing pitch (sourced from the privacy manifest). */
export const LOGIN_FOOTER_TAGLINE = AI_EXTERNAL_PROVIDER_PRIVACY.loginTagline;

/** The value-prop highlights shown on the landing hero. Icons degrade gracefully. */
export const FEATURES: { icon: string; title: string; body: string }[] = [
  {
    icon: 'rolling-dices',
    title: 'An AI Dungeon Master',
    body: 'Two modes, plainly different. As a co-DM it only proposes — every change waits in a queue for a human DM to approve before anything is applied. In Driver mode it holds the DM seat and acts directly — narrating, rolling dice, moving HP and conditions, and running the table within the limits you set.',
  },
  {
    icon: 'treasure-map',
    title: 'Battle maps & fog of war',
    body: 'Grid maps, tokens, initiative and HP bands — with the monster HP and hidden NPCs only the DM can see.',
  },
  {
    icon: 'open-book',
    title: 'Real rule systems',
    body: 'D&D 5e, Pathfinder 2e, Open Legend and more — statblocks, spells and rules lookups, installed from open sources.',
  },
  {
    icon: 'quill-ink',
    title: 'Your whole world, in one place',
    body: 'Quests, NPCs, factions, locations, a living timeline, session prep and auto-drafted recaps.',
  },
  {
    icon: 'processor',
    title: 'Agent-operable over MCP',
    body: 'Run an entire campaign from an AI agent with a scoped token — every action audited, every write role-gated.',
  },
  {
    icon: 'shield',
    title: AI_EXTERNAL_PROVIDER_PRIVACY.loginFeatureTitle,
    body: AI_EXTERNAL_PROVIDER_PRIVACY.loginFeatureBody,
  },
];

function BrandIntro() {
  return (
    <header className="login-intro">
      <div className="flex items-center gap-3">
        <BrandMark size={36} />
        <span style={{ fontSize: 22, fontWeight: 800, letterSpacing: '-0.01em', color: 'var(--color-text)' }}>Campfire</span>
      </div>

      <h1>Gather your whole campaign around one fire.</h1>
      <p className="text-muted">
        The self-hosted home for your tabletop game — private, shared, and ready when your table is.
      </p>
    </header>
  );
}

function LandingPitch() {
  return (
    <section className="login-pitch" aria-labelledby="login-pitch-title">
      <h2 id="login-pitch-title">Everything your table needs</h2>
      <div className="grid gap-x-5 gap-y-4 sm:grid-cols-2">
        {FEATURES.map((f) => (
          <div key={f.title} className="flex gap-3">
            <span
              className="shrink-0 grid place-items-center"
              style={{
                width: 34,
                height: 34,
                borderRadius: 'var(--radius-md, 10px)',
                background: 'var(--color-accent-900)',
                border: '1px solid var(--color-divider)',
              }}
            >
              <GameIcon slug={f.icon} size={UI_ICON_SIZE.md} className="text-[var(--color-accent)]" title={f.title} />
            </span>
            <div className="flex flex-col" style={{ gap: 2 }}>
              <span style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--color-text)' }}>{f.title}</span>
              <span className="text-muted" style={{ fontSize: 12, lineHeight: 1.5 }}>{f.body}</span>
            </div>
          </div>
        ))}
      </div>

      <p className="text-muted" style={{ margin: 0, fontSize: 12 }}>
        {LOGIN_FOOTER_TAGLINE}
      </p>
    </section>
  );
}

function LocalLoginForm({
  submitting,
  onSubmit,
  username,
  setUsername,
  password,
  setPassword,
  error,
  clearError,
  primary,
  focusOnMount = false,
}: {
  submitting: boolean;
  onSubmit: (e: FormEvent) => void;
  username: string;
  setUsername: (v: string) => void;
  password: string;
  setPassword: (v: string) => void;
  error: AuthErrorState | null;
  clearError: () => void;
  primary: boolean;
  focusOnMount?: boolean;
}) {
  // Credential failures associate both fields with one alert (announce once).
  // Rate-limit / server / disabled failures use a form summary only.
  const credentialsError =
    error?.kind === 'fields' ? error.fields.username ?? error.fields.password ?? null : null;
  const formError = error?.kind === 'form' ? error.message : null;
  const alertId = AUTH_ERROR_IDS.login;
  const fieldsInvalid = Boolean(credentialsError);

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-3" noValidate>
      <div className="field">
        <label htmlFor={AUTH_FIELD_IDS.username}>Username</label>
        <input
          id={AUTH_FIELD_IDS.username}
          className="input"
          value={username}
          onChange={(e) => {
            setUsername(e.target.value);
            if (error) clearError();
          }}
          autoComplete="username"
          autoFocus={primary || focusOnMount}
          aria-invalid={fieldsInvalid ? true : undefined}
          aria-describedby={describedBy(fieldsInvalid && alertId)}
          required
        />
      </div>
      <div className="field">
        <label htmlFor={AUTH_FIELD_IDS.password}>Password</label>
        <PasswordInput
          id={AUTH_FIELD_IDS.password}
          className="input"
          value={password}
          onChange={(e) => {
            setPassword(e.target.value);
            if (error) clearError();
          }}
          autoComplete="current-password"
          aria-invalid={fieldsInvalid ? true : undefined}
          aria-describedby={describedBy(fieldsInvalid && alertId)}
          required
        />
      </div>

      {(credentialsError || formError) && (
        <p
          id={alertId}
          role="alert"
          tabIndex={formError ? -1 : undefined}
          className="text-sm text-rose-400"
          style={{ margin: 0 }}
        >
          {credentialsError ?? formError}
        </p>
      )}

      <button type="submit" className={`btn ${primary ? 'btn-primary' : 'btn-secondary'} btn-block`} style={{ minHeight: 44 }} disabled={submitting}>
        {submitting ? 'Signing in…' : 'Sign in'}
      </button>

      <p className="text-center" style={{ margin: 0, fontSize: 12 }}>
        <Link to="/reset-password" className="text-muted">
          Forgot password?
        </Link>
      </p>
    </form>
  );
}

export function LoginPage() {
  const { t } = useTranslation();
  const { status, loading, phase: statusPhase, refresh: refreshStatus } = useAuthStatus();
  const { me, ready, refresh } = useAuth();
  const announce = useAnnounce();
  const clearAnnouncements = useClearAnnouncements();
  const navigate = useNavigate();
  const location = useLocation();

  // Where to land after a successful sign-in: prefer an explicit `?redirect=`
  // (survives full-page navigations), then the location AuthedLayout bounced us
  // from (SPA redirect state), else the campaign list. All validated same-origin.
  const fromState = (location.state as { from?: { pathname?: string; search?: string; hash?: string } } | null)?.from;
  const fromStatePath = fromState
    ? `${fromState.pathname ?? ''}${fromState.search ?? ''}${fromState.hash ?? ''}`
    : null;
  const redirectTo =
    safeInternalPath(new URLSearchParams(location.search).get('redirect')) ??
    safeInternalPath(fromStatePath) ??
    '/';

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<AuthErrorState | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [showLocalForm, setShowLocalForm] = useState(
    () => new URLSearchParams(location.search).get('local') === '1',
  );

  // Issue #506: Layout's sign-out flow lands here via `navigate(..., { state:
  // { signedOut: true } })`. Move focus to the "Sign in" heading so keyboard and
  // screen-reader users get a clear landing point confirming the account is
  // gone — without this, focus is left wherever it was on the DOM node React
  // Router just removed (often nowhere, per WCAG 2.4.3). A normal cold visit or
  // a session-expiry bounce doesn't carry this flag, so the local form's own
  // autoFocus (aimed at the username field) is left alone for those.
  //
  // Assertive "Signed out" is announced here (not in Layout.onLogout) so it
  // survives AuthedLayout/Layout unmount clears from issue #434.
  //
  // Issue #885: mid-session expiry arrives with `{ sessionExpired: true, from }`
  // instead — show a distinct banner and announce, but keep username autofocus
  // so the user can reauth quickly without an extra focus hop.
  const loginState = location.state as {
    signedOut?: boolean;
    sessionExpired?: boolean;
  } | null;
  const cameFromSignOut = Boolean(loginState?.signedOut);
  const cameFromSessionExpiry = Boolean(loginState?.sessionExpired) && !cameFromSignOut;
  const headingRef = useRef<HTMLHeadingElement>(null);
  const announcedSignOut = useRef(false);
  const announcedSessionExpired = useRef(false);
  // useLayoutEffect so heading focus wins over a later paint; skip username
  // autoFocus when cameFromSignOut (see LocalLoginForm below).
  useLayoutEffect(() => {
    if (cameFromSignOut) headingRef.current?.focus();
  }, [cameFromSignOut]);

  useEffect(() => {
    if (!cameFromSignOut || announcedSignOut.current) return;
    announcedSignOut.current = true;
    announce(t('nav.signedOutAnnouncement'), { assertive: true });
  }, [cameFromSignOut, announce, t]);

  useEffect(() => {
    if (!cameFromSessionExpiry || announcedSessionExpired.current) return;
    announcedSessionExpired.current = true;
    announce(t('nav.sessionExpiredAnnouncement'), { assertive: true });
  }, [cameFromSessionExpiry, announce, t]);

  // Leaving /login (sign-in success, SSO bounce, etc.) must wipe the assertive
  // "Signed out" confirmation. AuthedLayout's scope hook also clears on first
  // mount; this covers the LoginPage-owned announcement path directly (#434).
  // Ref + empty deps: clear identity changes must not wipe mid-page.
  const clearAnnouncementsRef = useRef(clearAnnouncements);
  clearAnnouncementsRef.current = clearAnnouncements;
  useLayoutEffect(() => {
    return () => {
      clearAnnouncementsRef.current();
    };
  }, []);

  // Issue #449: after a failed submit, move focus to the first invalid field
  // (credentials) or the form summary (rate-limit / server / disabled).
  useLayoutEffect(() => {
    if (error) focusAuthError(error, { formErrorId: AUTH_ERROR_IDS.login });
  }, [error]);

  // React Router keeps this page mounted for query-only navigation. Mirror the
  // URL on back/forward and recovery-page navigation instead of treating the
  // initial query string as immutable component state.
  useEffect(() => {
    setShowLocalForm(new URLSearchParams(location.search).get('local') === '1');
  }, [location.search]);

  const bootstrap = loginBootstrapSurface({
    statusPhase,
    setupRequired: Boolean(status?.setupRequired),
  });

  // Session present (live or stale #579): prefer redirect over recovery so a
  // status outage does not trap a signed-in user on Retry — matches AuthedLayout
  // allowing `authed` when hasMe is true even if statusPhase is error.
  // During a successful submit, onSubmit owns the single history-replacing
  // navigation after refreshing identity. Do not race it with this guard.
  if (!submitting && ready && me) {
    return <Navigate to={redirectTo} replace />;
  }

  // Do not choose setup vs Sign in until /auth/status is known (#801).
  if (bootstrap === 'recovery') {
    return (
      <BootstrapRecoveryScreen
        onRetry={() => {
          void retryAuthBootstrap(refreshStatus, refresh);
        }}
      />
    );
  }
  if (bootstrap === 'setup') {
    return <Navigate to="/setup" replace />;
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await api.post<Me>(`${API}/auth/login`, { username, password });
      // The password was right. A 401 now means that the browser dropped the session cookie;
      // refresh() would only show this empty form again (issue #2405).
      const cookieDropped = await api.get<Me>(`${API}/me`).then(
        () => false,
        (err: unknown) => err instanceof ApiError && err.status === 401,
      );
      if (cookieDropped) {
        setError({ kind: 'form', message: t('nav.signInNotKept') });
        return;
      }
      await refresh();
      navigate(redirectTo, { replace: true });
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) {
        setError({ kind: 'form', message: AUTH_LOCAL_DISABLED_ERROR });
      } else if (err instanceof ApiError && err.status === 401) {
        // One alert, both fields marked invalid — distinguish from rate-limit /
        // server failures which stay form-summary-only (issue #449).
        setError({
          kind: 'fields',
          fields: {
            username: AUTH_CREDENTIALS_ERROR,
            password: AUTH_CREDENTIALS_ERROR,
          },
          focus: 'username',
        });
      } else if (err instanceof ApiError && err.status === 429) {
        setError({ kind: 'form', message: AUTH_RATE_LIMIT_ERROR });
      } else {
        setError({
          kind: 'form',
          message: err instanceof ApiError ? err.message : AUTH_GENERIC_ERROR,
        });
      }
    } finally {
      setSubmitting(false);
    }
  }

  const oidcEnabled = Boolean(status?.oidcEnabled);
  const localLoginEnabled = Boolean(status?.localLoginEnabled);
  const oidcProviderName = status?.oidcProviderName?.trim() || 'SSO';
  // Forward the intended target through SSO. The OIDC login endpoint stashes a
  // validated relative path and the callback returns there (issue #478).
  // The href is prefixed with PUBLIC_BASE so the reverse proxy routes the
  // /auth/oidc/login GET to this Campfire instance (issue #798).
  const oidcLoginBase = joinPublicBase('/api/v1/auth/oidc/login');
  const oidcLoginHref =
    redirectTo === '/'
      ? oidcLoginBase
      : `${oidcLoginBase}?redirect=${encodeURIComponent(redirectTo)}`;
  const signupEnabled = Boolean(status?.signupEnabled);
  const installHint = typeof window !== 'undefined'
    && !window.matchMedia('(display-mode: standalone)').matches
    && /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);

  const authCard = (
    <div className="login-auth-stack">
      <div className="card elev-md items-center text-center login-auth-card">
        <div className="login-auth-heading">
          <span className="login-auth-mark" aria-hidden="true"><BrandMark /></span>
          <div>
            <h2 id="login-title" ref={headingRef} tabIndex={-1} style={{ margin: 0 }}>
              Sign in
            </h2>
            <p className="text-muted" style={{ margin: '4px 0 0', fontSize: 13 }}>
              to your Campfire server
            </p>
          </div>
        </div>

        {cameFromSessionExpiry && (
          <div
            role="status"
            data-testid="session-expired-banner"
            style={{
              width: '100%',
              textAlign: 'left',
              padding: '10px 12px',
              borderRadius: 'var(--radius-md)',
              border: '1px solid var(--color-divider)',
              background: 'var(--color-neutral-900)',
              fontSize: 13,
              lineHeight: 1.45,
            }}
          >
            <p style={{ margin: 0, fontWeight: 700 }}>{t('nav.sessionExpiredTitle')}</p>
            <p className="text-muted" style={{ margin: '4px 0 0' }}>
              {t('nav.sessionExpiredBody')}
            </p>
          </div>
        )}

        {loading ? (
          <p role="status" className="text-muted" style={{ margin: 0, fontSize: 13 }}>
            Checking sign-in options…
          </p>
        ) : oidcEnabled ? (
          <>
            <a href={oidcLoginHref} className="btn btn-primary btn-block" style={{ minHeight: 44 }}>
              Sign in with {oidcProviderName}
            </a>
            <p className="text-muted" style={{ margin: '2px 0 0', fontSize: 11 }}>
              SSO creates your Campfire account.
              <br />
              Campaign access and DM, player, or viewer roles are assigned inside Campfire.
            </p>
            {showLocalForm ? (
              <div className="w-full flex flex-col gap-3" style={{ marginTop: 6 }}>
                <div className="hr" style={{ margin: 0 }} />
                {!localLoginEnabled && (
                  <p className="text-muted" style={{ margin: 0, fontSize: 12 }}>
                    Local sign-in is restricted to server administrators.
                  </p>
                )}
                <LocalLoginForm
                  submitting={submitting}
                  onSubmit={onSubmit}
                  username={username}
                  setUsername={setUsername}
                  password={password}
                  setPassword={setPassword}
                  error={error}
                  clearError={() => setError(null)}
                  primary={false}
                  focusOnMount
                />
              </div>
            ) : (
              <button
                type="button"
                className="btn btn-ghost"
                style={{ fontSize: 12.5, marginTop: 2 }}
                onClick={() => setShowLocalForm(true)}
              >
                {localLoginEnabled
                  ? 'Sign in with username & password instead'
                  : 'Administrator local sign-in'}
              </button>
            )}
          </>
        ) : (
          <div className="w-full">
            {!localLoginEnabled && (
              <p className="text-muted" style={{ margin: '0 0 10px', fontSize: 12 }}>
                Local sign-in is restricted to server administrators.
              </p>
            )}
            <LocalLoginForm
              submitting={submitting}
              onSubmit={onSubmit}
              username={username}
              setUsername={setUsername}
              password={password}
              setPassword={setPassword}
              error={error}
              clearError={() => setError(null)}
              primary={!cameFromSignOut}
            />
          </div>
        )}

        {!loading && signupEnabled && (
          <Link to="/signup" className="btn btn-ghost" style={{ fontSize: 12.5, marginTop: 2 }}>
            New here? Create an account
          </Link>
        )}
      </div>

      {installHint && (
        <div
          className="flex items-center gap-2.5 text-muted"
          style={{
            padding: '10px 14px',
            border: '1px solid var(--color-divider)',
            borderRadius: 'var(--radius-md)',
            fontSize: 12,
          }}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" className="shrink-0">
            <path d="M12 15V4m0 0L8 8m4-4l4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            <path d="M5 14v5h14v-5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <span>
            Installs like an app — open the browser menu and choose{' '}
            <span style={{ color: 'var(--color-text)' }}>Add to Home Screen</span>.
          </span>
        </div>
      )}

      <p className="text-center text-muted" style={{ margin: 0, fontSize: 11 }}>
        Self-hosted with ❤️ · campfire v{__APP_VERSION__}
      </p>
    </div>
  );

  return (
    <main
      className="login-page"
      style={{
        background: 'radial-gradient(90% 55% at 15% 0%, var(--color-neutral-900) 0%, var(--color-bg) 65%)',
      }}
    >
      <div className="login-shell">
        <BrandIntro />
        <section className="login-auth" aria-labelledby="login-title">
          {authCard}
        </section>
        <LandingPitch />
      </div>
    </main>
  );
}
