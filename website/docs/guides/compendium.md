# The compendium (rules)

The compendium is a searchable library of rule content — monsters, spells, magic
items, and conditions — that a DM can look up and drop straight into play.

## Installing content

Rule packs install under **Admin → Rules and AI → Rule packs** (`/admin/rules`), which has a
**per-source picker**: choose a system, tick the sections you want, and install.
Installing is open to a **server admin _or_ the DM of any campaign** — packs are
server-wide, so a DM setting up their table can add content without a server-admin
round-trip. (Removing a pack stays server-admin only, since it affects every campaign
that selected it.)

Every install runs as a **background job**: the screen shows per-section progress
while it works, so you can keep building. Installs are also **incremental** — add a
section later and it merges in without reinstalling what's already there. Reinstalling
an Open5e section refreshes its imported fields in place, so older monster entries gain
newly supported statblock details without losing their ids or manual icon choices.

### Live, one-click sources

Six systems import **live** from an official open-licensed data source — no file to
find, just pick the sections (Conditions, Monsters, Magic items, Spells… — the picker
offers whatever each source provides) and install:

- **D&D 5e SRD** — from the Open5e API.
- **Pathfinder 2e** and **Starfinder 2e** — from the Archives of Nethys.
- **Open Legend** — banes, boons and feats from the official Open Legend core-rules
  repository. There are no monsters in it.
- **Ironsworn: Starforged** — from the datasworn dataset.
- **Cepheus Engine SRD** — only text to read and search. A campaign cannot use it as its
  rule system.

### Mirror-URL / upload sources

Four more systems are wired up but have **no reliable public API**, so the picker asks
for a **mirror URL** (a self-hosted or community copy of the open-licensed data) — or
you can bring the data yourself as a JSON upload (below):

- **Pathfinder 1e**, **Starfinder 1e**, **13th Age (Archmage Engine)**, and **OSR
  retroclones** (Basic Fantasy, OSRIC, Swords & Wizardry, Labyrinth Lord,
  Old-School Essentials).

### Upload a generic dataset

For anything else, **upload a generic open-licensed dataset** as a JSON rule pack. The
pack must declare an **open license** (OGL, ORC, Creative Commons, or public domain) —
anything else is rejected before the import starts. Uploads run as the same kind of
background job as a live install.

Content installs server-wide, and a campaign points at it via its rule system.

## What Campfire works out for your game

Installing the rules gives you text and monsters. How much Campfire can count for you
depends on the game. The app says this in one line where you choose a game: in the
**New campaign** form, in the campaign's settings and under **Rule packs**.

- **D&D 5e SRD** — Campfire works out: initiative, ability checks, skills, saving throws,
  attack rolls, weapon attack bonuses, actions in a turn, counting spell slots, rests,
  dying, when a level-up is due, and how hard a fight is.
- **Pathfinder 2e** — Campfire works out: initiative, ability checks, skills, saving throws,
  attack rolls, weapon attack bonuses, actions in a turn, and when a level-up is due. You do
  or check yourself: counting spell slots, rests, dying, and how hard a fight is.
- **Starfinder 2e** — Campfire works out: initiative, ability checks, skills, saving throws,
  attack rolls, weapon attack bonuses, actions in a turn, and when a level-up is due. You do
  or check yourself: counting spell slots, rests, dying, and how hard a fight is.
- **Pathfinder 1e SRD** — Campfire works out: initiative, ability checks, attack rolls,
  counting spell slots, and when a level-up is due. You do or check yourself: skills, saving
  throws, critical hits, weapon attack bonuses, actions in a turn, rests, dying, and how hard
  a fight is.
- **Starfinder 1e** — Campfire works out: initiative, ability checks, attack rolls, rests, and
  when a level-up is due. You do or check yourself: skills, saving throws, critical hits,
  weapon attack bonuses, actions in a turn, counting spell slots, dying, and how hard a fight
  is.
- **13th Age (Archmage SRD)** — Campfire works out: initiative and attack rolls. You do or
  check yourself: ability checks, skills, saving throws, critical hits, weapon attack bonuses,
  actions in a turn, counting spell slots, rests, dying, when a level-up is due, and how hard
  a fight is.
- **Open Legend** — Campfire works out: attack rolls. You do or check yourself: initiative,
  ability checks, actions in a turn, rests, dying, and how hard a fight is.
- **OSR retroclones** — Campfire works out: initiative and attack rolls. You do or check
  yourself: ability checks, skills, saving throws, weapon attack bonuses, actions in a turn,
  counting spell slots, rests, dying, when a level-up is due, and how hard a fight is.
- **Ironsworn: Starforged** — You do or check yourself: ability checks, attack rolls, rests,
  dying, and how hard a fight is.

In every game, Campfire keeps track of hit points, turn order and conditions. What a
condition does and what a new level brings, you do yourself.

What the words mean:

- **Initiative** — in Open Legend, Campfire rolls a d20 plus Agility, not the dice of the game.
  It puts the fight in an order, but you may want to roll and type in the result yourself.
- **Ability checks** — Campfire rolls a d20 plus the bonus of the ability. In 13th Age, add the
  level and the background yourself. Many old-school games want a roll at or under the score
  instead. In Open Legend, open the dice tray and set the attribute and its score; Campfire
  then rolls the right dice.
- **Attack rolls** — the roll against the target's armor class, and the damage. Add what
  comes from the moment yourself, such as cover or the penalty for a second attack in
  Pathfinder 2e. One thing is already in the roll: in a 13th Age fight, Campfire adds the
  escalation die to the attacks of the characters, so do not add it again.
- **Critical hits** — where you check them yourself, Campfire uses the rule of D&D 5e: a
  natural 20 hits and doubles the damage dice.
- **Weapon attack bonuses** — Campfire fills in the bonus of an equipped weapon from the
  character's sheet. Where it does not, type the bonus into the action.
- **Skills and saving throws** — you can roll them on the character's sheet. The old-school
  games have only saving throws there, Open Legend and Ironsworn: Starforged have neither.
  Pathfinder 2e and Starfinder 2e have their own skills and the saves Fortitude, Reflex and
  Will. Set the rank of each on the sheet: trained, expert, master or legendary. A save or
  Perception that you do not set counts as trained. Add bonuses from items and spells yourself.
  A skill with a D&D 5e name, such as Persuasion, stays on such a sheet until you remove it. In
  the games other than D&D 5e and these two, the bonus for training is too simple: Campfire
  adds 2.
- **Counting spell slots** — you type in how many slots a character has. Campfire counts
  the used ones.
- **Rests** — in D&D 5e and Starfinder 1e the rests on a character's sheet follow the rules of
  the game, but a short rest in D&D 5e needs your help: **Short Rest** on the sheet spends no hit
  dice and heals nothing. To spend them, the DM uses **Rest party** on the party page. A
  Warlock's spell slots do not come back on a short rest; press **Restore** beside them. In the
  other games, a long rest gives back all hit points, which may be more than your rules say. A
  rest for the whole party does the same in Starfinder 1e and leaves stamina and resolve alone.
- **Dying** — in D&D 5e, Campfire keeps the death saves. In a Starfinder 1e fight, it marks a
  character at 0 hit points as dying, and takes 1 Resolve Point when a dying character is hit
  again, so do not take that one yourself. With no Resolve Points left after such a hit, or after
  massive damage, it marks the character dead. The Resolve Points lost each turn and getting
  stable are up to you. In the other games, a character at 0 hit points is just down.
- **When a level-up is due** — Campfire compares the experience points with the table of the
  game. Pathfinder 1e has three tables, and Campfire uses the medium one. If your group plays
  slow or fast, go by your rulebook. 13th Age has no experience points, so its sheets show none.
  The level-up itself adds one level and the hit points you type in, nothing more.

## Using it

- **Compendium** screen — search by name, filter by type, and open an entry in
  the reader. Imported Open5e monsters show their full structured statblock,
  including traits, actions, reactions, legendary actions, recharge/per-day
  limits, attack and damage details, and saving throws when the source provides
  them. The original rules descriptions remain visible in full.
- **In combat** — the *Add combatant → Compendium* tab searches monsters and pulls a
  creature's HP and initiative modifier from its statblock automatically. Expand
  **Statblock** on its combat card to read the same traits and action sections shown
  in the compendium reader (see [Combat](combat.md)).
- **Over MCP** — an AI assistant can `lookup_rule` and `get_rule_entry` to cite rules
  and build encounters (see [Connect an AI](../ai/connect.md)).

## Search capacity & pagination

`GET /api/v1/rules/search` returns a **page**, not a silently truncated array:

```json
{ "items": [/* RuleEntry */], "total": 1234, "hasMore": true, "nextCursor": "…", "limit": 50 }
```

- **Default page size** is 50; `?limit=` may raise it up to **100**. Larger result
  sets continue with the opaque `?cursor=` from the previous page's `nextCursor`.
- **`total` / `hasMore`** are always present so clients can show “Showing 50 of 1 234”
  and a Load more control — the API never hides that more matches exist.
- **Empty-query browse** is ordered stably by name, then id (deterministic across
  multi-pack ties). Ranked search uses name-match bucket → FTS/LIKE rank → id.
- The Compendium UI load-mores in place; `?q=` / `?type=` (and optional deep-link
  `?cursor=`) stay in the URL. Filter changes clear the cursor and refetch from
  the start.

## Licensing

Campfire only imports **open-licensed** content (Open5e is OGL/Creative Commons).
Your own homebrew and anything you type in stays in your database.
