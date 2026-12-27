# Roadmap & status

This page is an **honest, exhaustive** account of what Campfire does today, what's
half-built, and what's planned — maintained as a living audit rather than
marketing. If a feature isn't here, assume it doesn't exist yet.

Legend: ✅ done & tested · 🔨 in progress · 🟡 partial / stale / needs polish · ⬜ planned

## Core play loop ✅

The end-to-end tabletop loop is complete and covered by an automated test suite.

- ✅ **Campaigns** — create (guided wizard), rename, danger level, current location, delete (cascades all children)
- ✅ **Quests** — board + detail, objectives (player-tickable), subquests, giver NPC, reward, DM-only secret
- ✅ **Storylines** — a DM-only branching arc/beat planner: arcs group ordered beats, and each beat carries labelled branches (next-options) toward other beats, so you can sketch where the story might fork before it does
- ✅ **In-world timeline** — a campaign calendar the DM sequences by narrative order: events with free-text in-fiction dates (fantasy calendars aren't ISO), optional era grouping, a "current in-world date", plus DM secrets and hideable-until-reveal events
- ✅ **NPCs** — disposition, location, body, DM secret
- ✅ **Factions / organizations** (#221) — campaign-scoped groups with member NPCs, a party-**reputation** score + standing label the DM adjusts, a DM secret, and hideable-until-reveal factions (hidden ones 404 for non-DMs)
- ✅ **Locations** — pin map, status (unexplored → explored → current), uploaded map image with draggable pins
- ✅ **Session zero / table charter** — a per-campaign charter the whole table can read: **lines** (hard limits) & **veils** (soft limits), agreed **safety tools** (X-Card, Open Door…), **house rules**, and **tone & expectations**; the DM edits it, everyone sees it (also readable over MCP)
- ✅ **Characters** — stats, AC, HP, conditions, portrait upload, markdown bio, owner-or-DM editing, plus saving throws, skills, actions, and spell slots; XP & guided level-up; a DM-only secret field. A player may own **multiple characters** (backup PC, familiar) and create/delete their own. **D&D Beyond import** pulls a public sheet by id or URL
- ✅ **Sessions** — numbered recaps, timeline, scheduling with RSVPs + public ICS feed, per-session **attendance** (which characters played), read-only recap share links, a DM-only secret field, and a recap template scaffold
- ✅ **Notes** — private / share-with-DM / share-with-party, anchored to any entity
- ✅ **Scribe inbox** — zero-friction quick capture → DM resolves into canon
- ✅ **Discussion / comments** (#123) — a threaded comment layer anchored to any entity (quest, NPC, location, session, character, campaign), visible to all members, with replies and an `inCharacter` flag for play-by-post scenes; the author or DM can edit/delete
- ✅ **Revision history + optimistic concurrency** (#157) — prose edits on quests, NPCs, sessions, notes, locations, and factions keep a per-entity revision history you can restore, plus a concurrency guard that returns `409` (rather than silently overwriting) when two people edit the same field at once
- ✅ **Encounters / run-session** — initiative (auto-rolled d20+DEX), turn order, next-turn, at-table HP & conditions, **temp HP**, the 5e **death-save** lifecycle (dying → stable/dead, plus overkill), adding several identical monsters at once (auto-numbered) and renaming combatants, add monsters from the compendium, HP writes back to sheets on end
- ✅ **Battle maps / VTT** (#39/#40) — a grid the DM configures (size, scale, unit, snap), draggable **tokens** with sizes, a **measure/ruler** tool, and **fog of war**: the DM reveals rectangular regions and a non-DM viewer never learns the position of a token hidden in the dark (the server redacts unrevealed token coordinates)
- ✅ **Procedural map generator** (#306/#409) — a first-party, offline, license-clean generator (dungeon / cave / wilderness, size, complexity, theme, reproducible seed). The generate/preview REST endpoints and the `generate_map` MCP tool ship the engine; the web **generation wizard** is the human workflow: preview a candidate map and reroll it **without** attaching or spending storage quota, then **Use this map** to atomically attach it to an encounter with an aligned grid (kept DM-only, hidden from Handouts). Discoverable beside upload on the encounter and region-map surfaces
- ✅ **Dice roller** — server-side, audited, on the dashboard and in combat, with a campaign-shared roll log every member sees; supports keep/drop notation (`khN`/`klN`/`dhN`/`dlN`, i.e. advantage/disadvantage and 4d6-drop-lowest) and an optional DC + label so a roll records success/failure
- ✅ **Compendium** — **multi-source** rule packs from a per-source picker: **live one-click** imports for D&D 5e (Open5e), Pathfinder 2e and Starfinder 2e (Archives of Nethys), Open Legend, Ironsworn: Starforged and Cepheus Engine (text only), **mirror-URL / JSON upload** for Pathfinder 1e, Starfinder 1e, 13th Age and OSR retroclones, **plus a generic open-licensed dataset upload** for anything else (license-gated). Installs run as non-blocking background jobs with per-section progress, and a DM (not just the server admin) can install; exact-name-first full-text search and a reader
- ✅ **Campaign search & @-mentions** — campaign-wide, role-safe search across entities, encounters, and scheduled-session title/date/time/table notes, with stable deep links and @-mention link targets
- ✅ **Proposals** — AI/collab writes queue for DM approval, with before/after diffs against current state
- ✅ **Notifications** — recap posted, note reply, added to a campaign, next session — with an in-app bell
- ✅ **Live updates** — combat (the run-session and player display) streams over SSE; the dashboard, quest board, party HP, dice log and notes refresh on a ~5s poll that pauses while the tab is backgrounded
- ✅ **Inventory & loot** — party treasury (coin) + per-character items
- ✅ **Soft-delete / trash** (#116) — deleting a campaign, quest, NPC, location, session, note, or character moves it to the trash (kept on disk, hidden from normal reads) and it can be **restored** exactly as it was during a grace period
- ✅ **Campaign archive, cloning & import** — a real read-only "completed" state, full/template campaign duplication, and **import** of a Campfire JSON export (round-trips export, remaps every id) to move a campaign between servers
- ✅ **Export** — whole campaign to JSON or Markdown zip (the JSON re-imports)

## Platform ✅

- ✅ **Auth** — local accounts, first-run admin setup, sessions, change password, optional self-service signup, and admin-approved forgot-password reset
- ✅ **SSO** — OIDC / Authentik, auto-provisioning, admin-group mapping, and a sign-in allowlist group (`OIDC_ALLOWED_GROUP`)
- ✅ **Per-campaign roles** — dm / player / viewer, with last-DM & last-admin protection
- ✅ **MCP server** — AI-operable over streamable HTTP, PAT-authenticated, scope-capped
- ✅ **Single-image deploy** — multi-arch Docker image (runs as an unprivileged `node` user), one data volume, same-origin SPA serving, Traefik/Authentik ready
- ✅ **Installable PWA** — a web-app manifest and a service worker precache the app shell so Campfire installs to a device and opens offline; the last successful read of a page stays available without a connection
- ✅ **Preferences** — per-user accent colour and text size

## AI operability ✅

An AI agent can run an entire campaign over MCP alone — verified end-to-end:

- ✅ **Full MCP parity — 277 tools** covering campaign lifecycle, characters (incl. XP awards & level-up), story arcs/beats/branches, the whole combat loop (including dealing damage to combatants), the session-zero charter, the AI Dungeon Master seat, members, membership-integrity recovery, rule packs, deletes, and read-back; tool schemas serialize inline (no broken `$ref`s) and strict-schema violations return the documented `{error}` JSON
- ✅ **MCP resources & prompts** — 6 read surfaces plus 2 prep/recap prompts, beyond the 277-tool set
- ✅ **Strict schemas & structured errors** — unknown args are rejected with named keys; errors are machine-parseable `{status, code, message}` JSON
- ✅ **Headless agent auth** — `POST /auth/token` (credentials → PAT) and an admin "mint a token for a user", so agents and whole tables bootstrap without a browser
- ✅ **Self-describing REST** — OpenAPI annotations across every controller

## Admin ⁄ DM separation ✅

The operator and the storyteller are kept distinct
(see [Admin vs DM](../administration/access-model.md)):

- ✅ **DM invite links / join codes** — a DM generates a `/join/<code>` link from **Members → Invite** (player/viewer, expiring, revocable); whoever opens it creates their own account and lands in the campaign
- ✅ **Optional self-service signup** — a server setting for open registration (off by default)
- ✅ **Admin ≠ auto-DM** — a server admin no longer implicitly sees every campaign's DM secrets; server power ≠ story access

## Half-built & stale 🟡

Honest rough edges that exist but aren't finished:

- 🟡 **Combat mechanical depth** — the tracker covers initiative, turns, HP (incl. temp HP and 5e death saves) and conditions, but deeper 5e mechanics (concentration, legendary/lair actions, automated condition effects) aren't modelled — fine for a tracker, a limit for crunchy tables
- 🟡 **Mobile live-combat nav** — the run-session screen works on a phone, but reaching it is a couple of taps deep in the "More" menu and the "Live" chip only surfaces on the dashboard
- 🟡 **Published-adventure import** — you can clone/template a campaign, import a Campfire JSON export, and install a **campaign module** (only over the API, no page of the app uses it; off by default, the server owner [turns it on](../administration/operations.md#campaign-modules-and-organized-play); a versioned package with a stable UUID, semver, authors/license, compatibility range, dependency contract and per-artifact hashes) that a publisher can later ship corrections for — update previews are a real three-way compare against the content as installed, local edits survive as overlays, conflicts surface per field, and a bad update rolls back. What's still missing is an importer for *third-party* adventure formats: modules must be packaged as Campfire module packages today, and a module ships prep text only (locations, NPCs, quests, factions) — no maps or portraits

## Planned ⬜

See the [operator's reality check](operator-audit.md) for these in the context of
who hits them. Grouped by theme:

**Account lifecycle & self-service** — ✅ shipped

- ✅ **DM invites / join codes**, ✅ **optional self-service signup** (see [Admin vs DM](../administration/access-model.md)), and ✅ **forgot-password / self-service reset** (admin-approved one-time codes)

**Between-session engagement** — ✅ shipped

- ✅ **Notifications**, ✅ **read-only recap share links**, ✅ **session scheduling with an ICS feed**, and ✅ **a campaign-shared dice log**
- ✅ **In-world calendar / campaign timeline**, ✅ **campaign-wide search & @-mentions**, and ✅ **"what changed since last session"** (a quest-changes-since-a-timestamp read, defaulting to the previous session's date)

**Table depth**

- ✅ **XP & levelling** — XP tracking (D&D 5e, Pathfinder 1e and 2e, and Starfinder 1e and 2e each with their own level table), DM awards to the characters the DM selects, and a guided level-up (level +1, new max HP, damage carried over)
- ✅ **Inventory & loot** — party treasury (coin) and per-character items
- ✅ **Campaign archive** — a real read-only "completed" state, enforced server-wide
- ✅ **Campaign templates / cloning / import** — full or template (prep-only) duplication, plus import of a Campfire JSON export (round-trips the export)
- ✅ **D&D Beyond import** — pull a **public** D&D Beyond character sheet by id or URL (unofficial, read-only)
- ✅ **Multi-system rule packs** — **live one-click** importers for D&D 5e (Open5e), Pathfinder 2e and Starfinder 2e (Archives of Nethys), Open Legend, Ironsworn: Starforged and Cepheus Engine (text only); **mirror-URL / JSON upload** for Pathfinder 1e, Starfinder 1e, 13th Age and OSR retroclones; and a **generic open-licensed dataset upload** for anything else (all license-gated)
- ✅ **DM-installable content** — a DM (not just the server admin) can install rule packs, and install runs as a non-blocking background job with per-section progress

**Operator confidence**

- ✅ **Backup & restore** — WAL-safe whole-server backup (`VACUUM INTO` + uploads) and restore over the API, plus opt-in scheduled on-disk backups (`BACKUP_SCHEDULE_ENABLED`) — see [Backups & upgrades](../administration/operations.md)
- ✅ **In-app OIDC config & test** — configure OIDC from **Admin → People and sign-in → Sign-in → OIDC single sign-on** with a **Test connection** check, alongside (and overridable by) env vars
- ✅ **Admin observability** — a server-admin metrics snapshot on the **Admin overview** (`/admin`): entity counts, on-disk DB size, uptime, running version, and recent activity
- ✅ **Server-wide audit** — a server-admin audit trail at **Admin → Data → Audit log** (`/admin/audit`) of admin actions not tied to any one campaign, alongside the existing per-campaign audit
- ✅ **Storage management** — a server-admin storage console at **Admin → Data → Storage and backups** (`/admin/storage`): total upload bytes, a per-campaign breakdown with **quotas** and over-quota flags (uploads past a cap are rejected with `413`), the real on-disk total, and an orphan summary (rows-without-file, files-without-row) for cleanup

**Security hardening** — ✅ shipped in the latest release

- ✅ **Scoped PATs can't escalate** — a token can only mint tokens no broader than its own scope/campaign/admin capability
- ✅ **PAT lifecycle** — a password reset revokes the user's tokens & sessions; admins can list and revoke another user's tokens
- ✅ **OIDC sign-in allowlist** (`OIDC_ALLOWED_GROUP`), ✅ **docs gated behind auth in production**, ✅ **upload content-sniffing** (magic-byte vs declared MIME), and ✅ **readiness probe** (`/readyz` does a real DB check)
- ✅ **DM-only secrets on characters & sessions**, matching quests/NPCs/locations
- ✅ **Deploy-time interlocks** — the `DEV_AUTH` auth-bypass is hard-disabled under `NODE_ENV=production` (and warns loudly when active in dev), `TRUST_PROXY` is coerced so per-IP rate limiting sees the real client behind a proxy, `ALLOW_INSECURE_HTTP` is an explicit opt-in for plain-HTTP LAN deployments, and the container runs as an unprivileged user

**AI depth**

- ✅ **MCP resources & prompts** — 6 read surfaces plus 2 prep/recap prompts, beyond the 277-tool set
- ✅ **AI Dungeon Master seat** (issue #28, still experimental & admin-gated) — a per-campaign "DM seat" with a full **web UI** (**Settings → AI Dungeon Master**) and one question, **who runs the game**: the DM with AI help (it proposes only → the approval queue), the AI with every change approved by the DM, the AI alone, or no AI at all. Unless the AI runs the game alone, its **canon writes are forced through proposals**; alone, it makes them itself but **deletes nothing**. It's **tool-scoped to live-play tools** with cross-campaign and admin/destructive tools refused. The UI configures provider (OpenAI/Anthropic/mock) + a **write-only, encrypted API key** (only last-4 shown), a model allowlist, a token budget, and steering instructions; a server admin gets an **AI console** at `/admin/ai` (kill switch, server-wide token cap, provider health). The **shipped default provider is still a no-op that makes no vendor call** — Campfire never calls an LLM vendor from the server by default; narration comes from a connected MCP agent (dm-scoped PAT) or a provider you configure. Players can **nudge / flag / table-vote / request a human takeover** when the AI is stuck. All turns are metered against the budget and **audited**. See [AI capabilities](../ai/capabilities.md)
- ✅ **AI help for the DM** — generated NPCs, encounters, recaps, and story beats always routed through the **approval queue**, never written to canon directly
- ✅ **Scheduled AI scribe** — an opt-in scribe that drafts session recaps (after a scheduled session ends, or on a per-campaign cron) and files each **as a proposal** for the DM to approve; same experimental gating and token budget as the seat

## How this list is kept

Campfire went through repeated adversarial review rounds — product, architecture,
security, QA, and real-DM personas — plus a dedicated AI-operability pass. Findings
that were fixed are folded into the ✅ sections above; everything still open is
listed honestly here. Spot something missing from this page?
[Open an issue](https://github.com/AwsomeFox/campfire/issues).
