# Installation

Campfire ships as a single multi-arch Docker image. You need Docker (or any
OCI runtime) and one persistent volume. That's it — SQLite and uploaded files
both live under one data directory.

## Quick start (Docker)

```bash
docker run -d --name campfire \
  -p 8080:8080 \
  -v campfire-data:/data \
  -e TZ=America/New_York \
  ghcr.io/awsomefox/campfire:latest
```

Open `http://localhost:8080`. The first visit shows **“Light the fire”** —
create the initial administrator account, and you're in.

!!! note "Runs as a non-root user"
    The container runs as the unprivileged `node` user (uid 1000), not root. A
    named Docker volume gets the right ownership automatically; if you bind-mount a
    host directory for `/data`, make sure uid 1000 can write to it (e.g.
    `chown -R 1000:1000 <dir>`).

!!! tip "That first account"
    The first user you create is the **server admin**. They can immediately run
    a campaign, or hand campaigns off to others — being the admin does not force
    you to be anyone's DM. See [Roles & who does what](roles.md).

## Docker Compose

```yaml
services:
  campfire:
    image: ghcr.io/awsomefox/campfire:latest
    container_name: campfire
    restart: unless-stopped
    init: true                       # graceful shutdown (PID 1 signal handling)
    environment:
      - TZ=America/New_York
      - NODE_ENV=production
      - PORT=8080
      - DATA_DIR=/data
    volumes:
      - /srv/campfire/data:/data     # SQLite db + uploads — back up this one path
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:8080/readyz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
      interval: 30s
      timeout: 10s
      retries: 3
```

## Behind a reverse proxy (Traefik + SSO)

The SPA and API are served **same-origin**, so no CORS configuration is needed.
Put Campfire behind Traefik (or any proxy) for TLS, and optionally in front of an
identity provider. A homelab-style stack with Traefik labels and Authentik OIDC is
documented in [Authentication](../administration/authentication.md).

## Configuration

**Core**

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `8080` | HTTP port |
| `DATA_DIR` | `/data` | SQLite db + uploads (the one volume to back up) |
| `TZ` | `UTC` | Timezone for timestamps |
| `ORIGIN` | *(unset)* | Only needed if you split the SPA onto a different origin; leave unset for the single-image deployment |
| `API_DOCS` | *(unset)* | API docs (`/api/docs`, `/api/openapi.json`) are off in production by default; set `1` to enable them (or `0` to force them off) |
| `LEGACY_FEATURES_ENABLED` | *(unset)* | Set to `1` to turn on [packaged campaign modules and organized play](../administration/operations.md#campaign-modules-and-organized-play), which are off by default |

**Reverse proxy & rate limiting**

| Variable | Default | Purpose |
|---|---|---|
| `TRUST_PROXY` | `1` (trust one hop) | Express `trust proxy` setting. Pass a hop count if you sit behind more than one proxy (`2`, `3`, …), `false` to disable, or an explicit IP/subnet allow-list. Needed so per-IP rate limiting and `req.ip`/`req.secure` see the real client IP behind a reverse proxy (Traefik in the reference deployment) rather than bucketing every request under the proxy's own address |
| `THROTTLE_DISABLED` | *(unset)* | Set to `1` to fully disable the built-in per-IP rate limiter. Intended for tests; leave unset in production |
| `ALLOW_INSECURE_HTTP` | *(unset)* | Set to `1` for a **no-TLS LAN/homelab deployment** reached over plain HTTP (e.g. `http://192.168.1.x:8080`). Drops the security headers that assume HTTPS — CSP `upgrade-insecure-requests` and HSTS — and issues the session cookie without the `Secure` attribute so login works. **Leave unset whenever you have TLS**; only enable it if you understand traffic is unencrypted |

**OIDC / SSO** — see [Authentication](../administration/authentication.md) for the full table.

| Variable | Default | Purpose |
|---|---|---|
| `OIDC_ISSUER` / `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` | *(unset)* | Enable SSO — all three must be set for OIDC to be considered enabled |
| `OIDC_REDIRECT_URI` | *(derived from `APP_URL`)* | OIDC callback URL, e.g. `https://campfire.example.com/api/v1/auth/oidc/callback` |
| `OIDC_PROVIDER_NAME` | *(unset)* | Optional public provider name on the login button; unset uses “Sign in with SSO” |
| `OIDC_ADMIN_GROUP` | *(unset)* | Members of this IdP group become **server admins** (synced on every login) |
| `OIDC_ALLOWED_GROUP` | *(unset)* | Restrict sign-in to members of this IdP group; others get a 403 and no account is provisioned |
| `OIDC_GROUPS_CLAIM` | `groups` | ID-token claim holding the user's group list |
| `OIDC_SCOPE` | `openid profile email` | Requested OAuth scopes |
| `OIDC_ALLOW_INSECURE` | *(unset)* | Allow OIDC over plain HTTP — dev/testing only, never in production |
| `APP_URL` | `http://localhost:8080` | Only used to build the default `OIDC_REDIRECT_URI` |

**AI provider host policy (SSRF)** — applies to every `baseUrl` on the server-default
and per-campaign AI provider forms (including Test connection / Fetch models). Cloud
metadata and link-local targets (`169.254.0.0/16`, `fe80::/10`,
`metadata.google.internal`, …) are **always blocked**. Private / loopback hosts
(RFC1918, `localhost`, ULA, …) are blocked by default so a campaign DM cannot use
the server as a blind SSRF proxy on a shared multi-tenant host.

| Variable | Default | Purpose |
|---|---|---|
| `AI_PROVIDER_ALLOW_PRIVATE_HOSTS` | *(unset)* | Set to `1` to allow private/loopback `baseUrl` hosts for **local model servers** (Ollama, llama.cpp, LM Studio on `http://127.0.0.1:11434`, a LAN IP, etc.). Metadata / link-local remain blocked. Only enable on a host you trust; a DM can then point probes at other machines on that private network |
| `AI_PROVIDER_BASEURL_ALLOW_HOSTS` | *(unset)* | Optional comma-separated hostname allowlist. When set, only listed hosts are accepted (metadata / link-local still blocked). Prefer this over the blanket private opt-in when you know the exact local hostname |
| `AI_PROVIDER_BASEURL_ALLOW_CIDRS` | *(unset)* | Optional comma-separated CIDR allowlist (e.g. `192.168.1.0/24`). Private addresses in these ranges are permitted without the blanket private opt-in. Metadata / link-local / multicast stay blocked |
| `AI_PROVIDER_BASEURL_DENY_HOSTS` | *(unset)* | Optional comma-separated hostname denylist — always rejected |
| `AI_PROVIDER_ENDPOINT_IS_LOCAL` | *(unset)* | Set to `1` to declare that your configured AI provider endpoint is **on-box / operator-controlled**, so generations through it are not treated as external use and member consent is not required for scribe source notes. Defaults to off (fail-closed). Distinct from `AI_PROVIDER_ALLOW_PRIVATE_HOSTS`, which only permits a private host as a *destination* — see [Member consent for external AI use](../ai/capabilities.md#member-consent-for-external-ai-use) |

**Backups** — see [Backups & upgrades](../administration/operations.md).

| Variable | Default | Purpose |
|---|---|---|
| `BACKUP_SCHEDULE_ENABLED` | *(unset)* | Set to `1` to enable periodic on-disk backups. Off by default |
| `BACKUP_INTERVAL_HOURS` | `24` | Hours between scheduled backups (only when scheduling is enabled) |
| `BACKUP_DIR` | `$DATA_DIR/backups` | Where scheduled backup archives are written (only when scheduling is enabled) |
| `BACKUP_KEY_PASSPHRASE` | *(unset)* | When set (≥12 characters), scheduled backups wrap the auto-generated `ai-config.key` in an encrypted envelope inside the archive (#496). Interactive downloads use `POST /api/v1/backup/download` with the same passphrase in the JSON body. |
| `BACKUP_KEEP_COUNT` | `14` | Keep this many newest verified scheduled archives (`0` disables count pruning) |
| `BACKUP_KEEP_DAYS` | `30` | Prune verified scheduled archives older than this many days (`0` disables age pruning) |
| `BACKUP_MAX_TOTAL_BYTES` | *(unset)* | Optional scheduled-backup directory size cap in bytes |
| `BACKUP_MIN_FREE_BYTES` | `536870912` | Free-space reserve; scheduled runs skip before writing if the next archive would breach it |
| `BACKUP_PROTECT_LAST_GOOD` | `true` | Protect the most recent verified scheduled archive from retention pruning |

Local username/password auth works out of the box; OIDC is entirely optional and
layered on when those variables are set.

## Upgrading

Take a backup, pull a newer image tag and recreate the container. Schema migrations run
automatically on boot and are idempotent. Your `/data` volume carries everything
across the upgrade. Without that backup you
[cannot go back to an older version](../administration/operations.md#going-back-to-an-older-version).
