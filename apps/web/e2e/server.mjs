/**
 * Boots the built Campfire API server for the Playwright suite, configured to
 * ALSO serve the built web SPA from the same origin (WEB_DIST) — exactly the
 * single-image production topology, minus TLS.
 *
 * Why a launcher instead of pointing `webServer.command` straight at
 * `node ../server/dist/main.js`:
 *  - a fresh, isolated temp DATA_DIR per run, so every run starts from an empty
 *    DB and first-run /auth/setup succeeds deterministically (global-setup seeds
 *    it). The dir is created here and its path exported so nothing leaks into the
 *    repo `data/` dir. This launcher also removes it, once the server has ended.
 *  - ALLOW_INSECURE_HTTP=1: over plain http://127.0.0.1 the default helmet CSP
 *    `upgrade-insecure-requests` would rewrite every asset/`/api` request to
 *    https:// (where nothing listens) and the session cookie would be `Secure`
 *    (silently dropped over http). This flag drops both, matching the documented
 *    no-TLS homelab escape hatch.
 *  - DEV_AUTH is deliberately NOT set: the suite exercises REAL cookie sessions
 *    with REAL campaign memberships (dm/player/viewer), which the dev-header
 *    bypass can't model (dev users have no memberships, so client role gating —
 *    driven by `roleIn()` — wouldn't reflect the role under test).
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

const here = dirname(fileURLToPath(import.meta.url));
const repoWebRoot = resolve(here, '..'); // apps/web
const serverEntry = resolve(repoWebRoot, '../server/dist/main.js');
const webDist = resolve(repoWebRoot, 'dist');

// One folder for everything this run writes: the data, and what the server puts in
// the temp folder (uploaded backups, for example).
const runDir = mkdtempSync(resolve(tmpdir(), 'campfire-e2e-'));
const dataDir = resolve(runDir, 'data');
const serverTmpDir = resolve(runDir, 'tmp');
mkdirSync(dataDir);
mkdirSync(serverTmpDir);
const port = process.env.CAMPFIRE_E2E_PORT || '8123';

const child = spawn(process.execPath, [serverEntry], {
  stdio: 'inherit',
  env: {
    ...process.env,
    NODE_ENV: 'development',
    DATA_DIR: dataDir,
    TMPDIR: serverTmpDir,
    WEB_DIST: webDist,
    PORT: port,
    ALLOW_INSECURE_HTTP: '1',
    // Keep the strict auth throttler out of the way — the seed step fires several
    // rapid login/setup calls that aren't testing rate limiting.
    THROTTLE_DISABLED: '1',
    // Same reasoning for the AI-map generation limiter: it is per CAMPAIGN, and every
    // spec shares one seeded campaign, so one spec generating a map charged the next
    // spec's generation and surfaced a rate-limit error where that spec expected a
    // moderation block. The limiter's own behaviour is covered directly in the server
    // unit suite, so switching it off here loses no coverage.
    CAMPFIRE_AI_MAP_RATE_LIMIT_MS: '0',
    // `ai-approval-switch.spec.ts` and `driver-whole-fight.spec.ts` run their fake AI service on this computer.
    AI_PROVIDER_BASEURL_ALLOW_CIDRS: '127.0.0.1/32',
    // No dev-auth bypass: real sessions only (see header note).
    DEV_AUTH: '',
    // Issue #445 fixture: proves the admin can clear an encrypted key and see the
    // matching operator environment credential become ready without exposing it.
    OPENAI_API_KEY: 'e2e-openai-environment-key-never-render',
  },
});

// SIGKILL: the data is thrown away, so there is nothing to wait for or to save.
const shutdown = () => child.kill('SIGKILL');
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('exit', shutdown);

child.on('exit', (code) => {
  rmSync(runDir, { recursive: true, force: true, maxRetries: 5 });
  process.exit(code ?? 0);
});
