import express from 'express';
import type { Server } from 'node:http';

/**
 * Minimal fake Open5e v2 API for e2e tests, run in-process on an ephemeral
 * port. Serves 2-3 entries per section using the REAL v2 response shape
 * (verified against the live api.open5e.com during development — see
 * src/modules/rules/open5e-importer.ts's header comment for the field-shape
 * notes), so the importer under test exercises the same mapping code path it
 * would against the real API, without depending on network access in CI.
 */
export interface FakeOpen5e {
  baseUrl: string;
  server: Server;
  close(): Promise<void>;
}

function page(results: Array<Record<string, unknown>>) {
  return { count: results.length, next: null, previous: null, results };
}

/**
 * One row of `/v2/documents/`, the only place the live API states a book's licences and
 * authors (verified against api.open5e.com 2026-12-23, issue #2230).
 */
function documentRow(row: {
  key: string;
  name: string;
  licenses: Array<{ name: string; key: string }>;
  publisher: { name: string; key: string };
  author: string;
  permalink: string;
}) {
  return {
    ...row,
    display_name: row.name,
    gamesystem: { name: '5th Edition 2014', key: '5e-2014' },
    desc: '',
    type: 'SOURCE',
    publication_date: '2023-01-23T00:00:00',
    distance_unit: 'feet',
    weight_unit: 'lb',
  };
}

/** The `document` sub-object a list row embeds: it names the book but carries NO licences. */
function embedded({ name, key, type, display_name, publisher, gamesystem, permalink }: ReturnType<typeof documentRow>) {
  return { name, key, type, display_name, publisher, gamesystem, permalink };
}

const CC_BY = { name: 'Creative Commons Attribution 4.0', key: 'cc-by-40' };
const OGL = { name: 'Open Game License v1.0a', key: 'ogl-10a' };
const WOTC = { name: 'Wizards of the Coast', key: 'wizards-of-the-coast' };
const SRD_PERMALINK = 'https://dnd.wizards.com/resources/systems-reference-document';

const SRD_52 = documentRow({ key: 'srd-2024', name: 'System Reference Document 5.2', licenses: [CC_BY], publisher: WOTC, author: 'Wizards of the Coast', permalink: SRD_PERMALINK });
// `srd` is the key SRD 5.1 had before upstream renamed it `srd-2014`. The importer's
// preference order still names it, so the de-dupe fixtures below keep using it.
const SRD_51 = documentRow({ key: 'srd', name: 'System Reference Document 5.1', licenses: [OGL], publisher: WOTC, author: 'Mike Mearls, Jeremy Crawford', permalink: SRD_PERMALINK });
const A5E = documentRow({ key: 'a5e-ag', name: "Adventurer's Guide", licenses: [CC_BY, OGL], publisher: { name: 'EN Publishing', key: 'en-publishing' }, author: 'EN Publishing', permalink: 'https://a5esrd.com/a5esrd' });

/** Serves `/v2/documents/` and counts the requests, so a test can pin "once per install". */
function serveDocuments(app: express.Express): { requests: number } {
  const counter = { requests: 0 };
  app.get('/v2/documents/', (_req, res) => {
    counter.requests += 1;
    res.json(page([SRD_52, SRD_51, A5E]));
  });
  return counter;
}

const DOCUMENT = embedded(SRD_52);

const SPELLS = [
  { key: 'srd_fireball', name: 'Fireball', desc: 'A bright streak flashes to a point and blossoms into fire.', level: 3, school: { name: 'Evocation', key: 'evocation' }, casting_time: 'action', range_text: '150 feet', duration: 'instantaneous', concentration: false, ritual: false, document: DOCUMENT },
  { key: 'srd_mage-armor', name: 'Mage Armor', desc: 'You touch a willing creature to protect it with a magical force.', level: 1, school: { name: 'Abjuration', key: 'abjuration' }, casting_time: 'action', range_text: 'touch', duration: '8 hours', concentration: false, ritual: false, document: DOCUMENT },
];

const CREATURES = [
  {
    key: 'srd_goblin',
    name: 'Goblin',
    type: { name: 'Humanoid', key: 'humanoid' },
    size: { name: 'Small', key: 'small' },
    challenge_rating: 0.25,
    armor_class: 15,
    hit_points: 7,
    speed: { walk: 30, unit: 'feet' },
    ability_scores: { strength: 8, dexterity: 14 },
    actions: [
      {
        name: 'Scimitar',
        desc: 'Melee Weapon Attack: +4 to hit, reach 5 ft., one target. Hit: 5 (1d6 + 2) slashing damage.',
        attacks: [
          {
            name: 'Scimitar attack',
            attack_type: 'WEAPON',
            to_hit_mod: 4,
            reach: 5,
            damage_die_count: 1,
            damage_die_type: 'D6',
            damage_bonus: 2,
            damage_type: { name: 'Slashing', key: 'slashing' },
            extra_damage_die_count: null,
            extra_damage_die_type: null,
            extra_damage_bonus: null,
            extra_damage_type: null,
            distance_unit: 'feet',
          },
        ],
        action_type: 'ACTION',
        order_in_statblock: 0,
        legendary_action_cost: null,
        usage_limits: null,
      },
    ],
    traits: [{ name: 'Nimble Escape', desc: 'The goblin can take the Disengage or Hide action as a bonus action.' }],
    document: DOCUMENT,
  },
  {
    // Synthetic open fixture, expressed in the exact live Open5e v2 creature shape:
    // traits[] plus one actions[] list partitioned by action_type.
    key: 'srd_fixture-sentinel',
    name: 'Fixture Sentinel',
    type: { name: 'Construct', key: 'construct' },
    size: { name: 'Large', key: 'large' },
    challenge_rating: 3,
    armor_class: 13,
    hit_points: 59,
    speed: { walk: 40, unit: 'feet' },
    resistances_and_immunities: {
      damage_immunities_display: 'poison',
      damage_immunities: [{ name: 'Poison', key: 'poison' }],
      damage_resistances_display: 'fire, lightning',
      damage_resistances: [{ name: 'Fire', key: 'fire' }, { name: 'Lightning', key: 'lightning' }],
      damage_vulnerabilities_display: 'cold',
      damage_vulnerabilities: [{ name: 'Cold', key: 'cold' }],
      condition_immunities_display: '',
      condition_immunities: [],
    },
    ability_scores: { strength: 20, dexterity: 12, constitution: 16, intelligence: 4, wisdom: 12, charisma: 6 },
    actions: [
      {
        name: 'Multiattack',
        desc: 'The sentinel makes two arc blade attacks.',
        attacks: [],
        action_type: 'ACTION',
        order_in_statblock: 0,
        legendary_action_cost: null,
        usage_limits: null,
      },
      {
        name: 'Arc Blade',
        desc: 'Melee Weapon Attack: +6 to hit. Hit: 11 (2d6 + 4) lightning damage.',
        attacks: [
          {
            name: 'Arc Blade attack',
            attack_type: 'WEAPON',
            to_hit_mod: 6,
            damage_die_count: 2,
            damage_die_type: 'D6',
            damage_bonus: 4,
            damage_type: { name: 'Lightning', key: 'lightning' },
            extra_damage_die_count: null,
            extra_damage_die_type: null,
            extra_damage_bonus: null,
            extra_damage_type: null,
          },
        ],
        action_type: 'ACTION',
        order_in_statblock: 1,
        legendary_action_cost: null,
        usage_limits: null,
      },
      {
        name: 'Static Burst',
        desc: 'Each nearby creature must make a DC 15 Dexterity saving throw or take 14 (4d6) lightning damage.',
        attacks: [],
        action_type: 'ACTION',
        order_in_statblock: 2,
        legendary_action_cost: null,
        usage_limits: { type: 'RECHARGE_ON_ROLL', param: 5 },
      },
      {
        name: 'Deflect',
        desc: 'The sentinel adds 2 to its armor class against one attack that would hit it.',
        attacks: [],
        action_type: 'REACTION',
        order_in_statblock: 0,
        legendary_action_cost: null,
        usage_limits: null,
      },
      {
        name: 'Sweep',
        desc: 'The sentinel makes one arc blade attack.',
        attacks: [],
        action_type: 'LEGENDARY_ACTION',
        order_in_statblock: 0,
        legendary_action_cost: 2,
        usage_limits: null,
      },
    ],
    traits: [{ name: 'Immutable Form', desc: 'The sentinel is immune to effects that would alter its form.' }],
    document: DOCUMENT,
  },
];

// Magic items from /v2/magicitems/. A magic WEAPON row nests the complete base weapon it is
// built on under `weapon` (and magic armour nests `/v2/armor/`'s object under `armor`) —
// 521 of the live SRD's 2.3k rows do, verified 2026-08-09 — which is the only place the API
// states a magic weapon's damage. Issue #2144: dropping that block left every magic weapon in
// the compendium with no stats, so equipping one derived no attack. The Bag of Holding keeps
// the no-base-item shape covered, since most magic items have none.
const MAGIC_ITEMS = [
  { key: 'srd_bag-of-holding', name: 'Bag of Holding', desc: 'This bag has an interior space considerably larger than its outside dimensions.', category: { name: 'Wondrous Item', key: 'wondrous-item' }, rarity: { name: 'Uncommon', key: 'uncommon' }, requires_attunement: false, weapon: null, armor: null, document: DOCUMENT },
  { key: 'srd-2024_longsword-plus-1', name: 'Longsword (+1)', desc: 'You have a bonus to attack and damage rolls made with this magic weapon.', category: { name: 'Weapon', key: 'weapon' }, rarity: { name: 'Uncommon', key: 'uncommon' }, requires_attunement: false, weapon: { name: 'Longsword', key: 'srd-2024_longsword', damage_dice: '1d8', damage_type: { name: 'Slashing', key: 'slashing' }, distance_unit: 'feet', is_simple: false, is_improvised: false, properties: [{ property: { name: 'Versatile', type: null, desc: 'A Versatile weapon can be used with one or two hands.' }, detail: '1d10' }] }, armor: null, document: DOCUMENT },
];

const CONDITIONS = [
  { key: 'srd_prone', name: 'Prone', descriptions: [{ desc: 'A prone creature has disadvantage on attack rolls.', document: 'srd-2024' }], document: DOCUMENT },
  { key: 'srd_grappled', name: 'Grappled', descriptions: [{ desc: "A grappled creature's speed becomes 0.", document: 'srd-2024' }], document: DOCUMENT },
  // Petrified deliberately precedes Poisoned (matching Open5e's alphabetical order) and its
  // body mentions the Poisoned condition — the issue #33 ranking scenario: searching
  // "poisoned" must put the exact-name match first, not the body-only match with the lower rowid.
  { key: 'srd_petrified', name: 'Petrified', descriptions: [{ desc: 'A petrified creature is immune to the Poisoned condition.', document: 'srd-2024' }], document: DOCUMENT },
  { key: 'srd_poisoned', name: 'Poisoned', descriptions: [{ desc: 'A poisoned creature has disadvantage on attack rolls and ability checks.', document: 'srd-2024' }], document: DOCUMENT },
];

// v2 classes usually have an EMPTY `desc` — the prose lives in `features[]`; subclasses
// share the list with a non-null `subclass_of` sub-object (see open5e-importer.ts header).
const CLASSES = [
  { key: 'srd_barbarian', name: 'Barbarian', desc: '', hit_dice: 'D12', caster_type: 'NONE', subclass_of: null, saving_throws: [{ name: 'Strength' }, { name: 'Constitution' }], primary_abilities: [], features: [{ key: 'srd_barbarian_rage', name: 'Rage', desc: 'In battle, you fight with primal ferocity.', feature_type: 'CLASS_LEVEL_FEATURE', gained_at: [{ level: 1, detail: null }] }], document: DOCUMENT },
  { key: 'srd_berserker', name: 'Path of the Berserker', desc: '', hit_dice: null, caster_type: 'NONE', subclass_of: { key: 'srd_barbarian', name: 'Barbarian' }, saving_throws: [], primary_abilities: [], features: [{ key: 'srd_berserker_frenzy', name: 'Frenzy', desc: 'You can go into a frenzy when you rage.', feature_type: 'CLASS_LEVEL_FEATURE', gained_at: [{ level: 3, detail: null }] }], document: DOCUMENT },
];

// Served from /v2/species/ — v2 has no /races/ route (mirrors the monsters->creatures quirk).
const SPECIES = [
  { key: 'srd_dwarf', name: 'Dwarf', desc: 'Bold and hardy, dwarves are known as skilled warriors and miners.', is_subspecies: false, subspecies_of: null, traits: [{ name: 'Darkvision', desc: 'You can see in dim light within 60 feet.', type: null, order: null }, { name: 'Dwarven Resilience', desc: 'You have advantage on saving throws against poison.', type: null, order: null }], document: DOCUMENT },
  { key: 'srd_hill-dwarf', name: 'Hill Dwarf', desc: 'As a hill dwarf, you have keen senses and remarkable resilience.', is_subspecies: true, subspecies_of: 'srd_dwarf', traits: [{ name: 'Dwarven Toughness', desc: 'Your hit point maximum increases by 1 per level.', type: null, order: null }], document: DOCUMENT },
];

const FEATS = [
  { key: 'srd_grappler', name: 'Grappler', desc: 'You have developed the skills necessary to hold your own in close-quarters grappling.', prerequisite: 'Strength 13 or higher', has_prerequisite: true, benefits: [{ desc: 'You have advantage on attack rolls against a creature you are grappling.' }, { desc: 'You can use your action to try to pin a creature grappled by you.' }], type: 'GENERAL', document: DOCUMENT },
];

// Mundane weapons from /v2/weapons/ (issue #2096). These rows carry NO `desc` — the live
// endpoint serves pure structured data — and nest each property as
// { property: { name, type, desc }, detail } where `detail` holds the per-weapon
// particulars (Versatile's two-handed die, Thrown's range). `type: 'Mastery'` marks a 2024
// weapon mastery, a different axis from a physical property like Finesse.
//
// The four rows are chosen to cover the shapes the mapper has to survive:
//  - Longsword: martial melee (range 0/0) with a Versatile `detail` that must be preserved.
//  - Longbow:   ranged (150/600), two-handed, ammunition.
//  - Dagger:    simple, Finesse AND Thrown — a MELEE weapon that still reports a real
//               range (20/60), so range alone can never classify a weapon as ranged.
//  - Net:       `damage_dice: '0'` — not a dice expression at all, exactly as the live SRD
//               serves it. Must still import as a normal entry rather than being dropped.
const WEAPONS = [
  { key: 'srd-2024_longsword', name: 'Longsword', damage_dice: '1d8', damage_type: { name: 'Slashing', key: 'slashing' }, distance_unit: 'feet', range: 0, long_range: 0, is_simple: false, is_improvised: false, properties: [{ property: { name: 'Versatile', type: null, desc: 'A Versatile weapon can be used with one or two hands.' }, detail: '1d10' }, { property: { name: 'Sap', type: 'Mastery', desc: 'The target has disadvantage on its next attack roll.' }, detail: null }], document: DOCUMENT },
  { key: 'srd-2024_longbow', name: 'Longbow', damage_dice: '1d8', damage_type: { name: 'Piercing', key: 'piercing' }, distance_unit: 'feet', range: 150, long_range: 600, is_simple: false, is_improvised: false, properties: [{ property: { name: 'Ammunition', type: null, desc: 'You can use a weapon that has the Ammunition property to make a ranged attack.' }, detail: 'Range 150/600; Arrow' }, { property: { name: 'Two-Handed', type: null, desc: 'A Two-Handed weapon requires two hands.' }, detail: null }], document: DOCUMENT },
  { key: 'srd-2024_dagger', name: 'Dagger', damage_dice: '1d4', damage_type: { name: 'Piercing', key: 'piercing' }, distance_unit: 'feet', range: 20, long_range: 60, is_simple: true, is_improvised: false, properties: [{ property: { name: 'Finesse', type: null, desc: 'A Finesse weapon may use Strength or Dexterity.' }, detail: null }, { property: { name: 'Thrown', type: null, desc: 'A Thrown weapon can be thrown to make a ranged attack.' }, detail: 'Range 20/60' }], document: DOCUMENT },
  { key: 'srd-2024_net', name: 'Net', damage_dice: '0', damage_type: { name: 'Bludgeoning', key: 'bludgeoning' }, distance_unit: 'feet', range: 5, long_range: 15, is_simple: false, is_improvised: false, properties: [{ property: { name: 'Special (Net)', type: null, desc: 'A Net has special rules.' }, detail: null }], document: DOCUMENT },
];

// Mundane armour from /v2/armor/ (issue #2096) — also `desc`-less. Chain Mail carries a
// strength requirement and stealth disadvantage; the Breastplate exercises the capped
// Dex-modifier shape (ac_add_dexmod true with ac_cap_dexmod 2).
const ARMOR = [
  { key: 'srd-2024_chain-mail', name: 'Chain Mail', category: 'heavy', ac_display: '16', ac_base: 16, ac_add_dexmod: false, ac_cap_dexmod: null, grants_stealth_disadvantage: true, strength_score_required: 13, document: DOCUMENT },
  { key: 'srd-2024_breastplate', name: 'Breastplate', category: 'medium', ac_display: '14 + Dex modifier (max 2)', ac_base: 14, ac_add_dexmod: true, ac_cap_dexmod: 2, grants_stealth_disadvantage: false, strength_score_required: null, document: DOCUMENT },
];

export async function startFakeOpen5e(): Promise<FakeOpen5e & { documentsRequestCount(): number }> {
  const app = express();

  // Spells are served ACROSS TWO PAGES to exercise the importer's pagination loop the
  // way the live API paginates (issue #53): page 1 returns the first spell plus a
  // same-origin `next` link to page 2 (mirroring Open5e's `?limit=&page=N` links), and
  // page 2 returns the rest with `next: null`. Total imported is still SPELLS.length, so
  // existing entryCount assertions hold — but now a test can prove page-2 entries (Mage
  // Armor) actually get imported, which the old single-page fake never covered.
  app.get('/v2/spells/', (req, res) => {
    const pageNum = Number(req.query.page ?? '1') || 1;
    const limit = req.query.limit ?? '';
    if (pageNum <= 1) {
      const next = `http://${req.get('host')}/v2/spells/?limit=${limit}&page=2`;
      res.json({ count: SPELLS.length, next, previous: null, results: SPELLS.slice(0, 1) });
      return;
    }
    res.json({ count: SPELLS.length, next: null, previous: null, results: SPELLS.slice(1) });
  });
  const documents = serveDocuments(app);
  app.get('/v2/creatures/', (_req, res) => res.json(page(CREATURES)));
  app.get('/v2/magicitems/', (_req, res) => res.json(page(MAGIC_ITEMS)));
  app.get('/v2/conditions/', (_req, res) => res.json(page(CONDITIONS)));
  app.get('/v2/classes/', (_req, res) => res.json(page(CLASSES)));
  app.get('/v2/species/', (_req, res) => res.json(page(SPECIES)));
  app.get('/v2/feats/', (_req, res) => res.json(page(FEATS)));
  app.get('/v2/weapons/', (_req, res) => res.json(page(WEAPONS)));
  app.get('/v2/armor/', (_req, res) => res.json(page(ARMOR)));

  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('failed to bind fake Open5e server');
  const baseUrl = `http://127.0.0.1:${address.port}/v2`;

  return {
    baseUrl,
    server,
    documentsRequestCount: () => documents.requests,
    close() {
      return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

/**
 * Fake Open5e server that exercises the importer's hardening (punch list item 10):
 *  - `/v2/spells/` page 1 has ONE malformed row (missing `name`/`key` -> mapper still
 *    succeeds since asString() falls back to '' rather than throwing... so instead we
 *    make the row a non-object, which DOES throw inside mapSpell's property access)
 *    plus one well-formed row, and a `next` link pointing at a DIFFERENT origin (a
 *    second, "evil" server bound on its own ephemeral port) — the importer must refuse
 *    to follow it.
 *  - The "evil" second server, if ever reached, serves an extra spell — its absence
 *    from the imported results proves the cross-origin guard actually worked, not just
 *    that pagination happened to stop.
 */
/**
 * Fake Open5e server exercising the importer's retry/timeout hardening (round-2 finding
 * #1): `/v2/spells/` fails with a 503 on its first TWO requests, then succeeds on the
 * third — pinning that fetchOpen5eSection retries (2 retries, 1s/3s backoff) rather than
 * failing the whole import on a single transient 5xx. Other sections succeed immediately
 * so the test isn't slowed down by unrelated retries.
 */
export interface FakeOpen5eFlaky extends FakeOpen5e {
  spellsRequestCount(): number;
}

export async function startFakeOpen5eFlaky(): Promise<FakeOpen5eFlaky> {
  let spellsRequests = 0;

  const app = express();
  app.get('/v2/spells/', (_req, res) => {
    spellsRequests += 1;
    if (spellsRequests <= 2) {
      res.status(503).json({ detail: 'temporarily unavailable' });
      return;
    }
    res.json(page(SPELLS));
  });
  serveDocuments(app);
  app.get('/v2/creatures/', (_req, res) => res.json(page(CREATURES)));
  app.get('/v2/magicitems/', (_req, res) => res.json(page(MAGIC_ITEMS)));
  app.get('/v2/conditions/', (_req, res) => res.json(page(CONDITIONS)));
  app.get('/v2/classes/', (_req, res) => res.json(page(CLASSES)));
  app.get('/v2/species/', (_req, res) => res.json(page(SPECIES)));
  app.get('/v2/feats/', (_req, res) => res.json(page(FEATS)));
  app.get('/v2/weapons/', (_req, res) => res.json(page(WEAPONS)));
  app.get('/v2/armor/', (_req, res) => res.json(page(ARMOR)));

  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('failed to bind fake Open5e server');
  const baseUrl = `http://127.0.0.1:${address.port}/v2`;

  return {
    baseUrl,
    server,
    spellsRequestCount: () => spellsRequests,
    close() {
      return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

/**
 * Fake Open5e server reproducing issue #143: a fresh install pulls the SAME named entry
 * from EVERY document, so "Fireball" and "Goblin" each arrive three times — once from
 * SRD 5.1 (`srd`, OGL), once from SRD 5.2 (`srd-2024`, CC-BY-4.0), and once from a
 * third-party book (`a5e-ag`). Keys are shaped `<document>_<name>` exactly like the live
 * API. The importer must collapse each to ONE canonical row (prefer `srd`), carry the
 * license `/v2/documents/` gives that document, and tag the source — not label the A5e content as SRD.
 */
const SRD_51_DOC = embedded(SRD_51);
const SRD_52_DOC = embedded(SRD_52);
const A5E_DOC = embedded(A5E);

const MULTI_DOC_SPELLS = [
  { key: 'a5e-ag_fireball', name: 'Fireball', desc: 'A5e fireball text.', level: 3, school: { name: 'Evocation', key: 'evocation' }, document: A5E_DOC },
  { key: 'srd-2024_fireball', name: 'Fireball', desc: 'SRD 5.2 fireball text.', level: 3, school: { name: 'Evocation', key: 'evocation' }, document: SRD_52_DOC },
  { key: 'srd_fireball', name: 'Fireball', desc: 'SRD 5.1 fireball text.', level: 3, school: { name: 'Evocation', key: 'evocation' }, document: SRD_51_DOC },
];

const MULTI_DOC_CREATURES = [
  { key: 'a5e-ag_goblin', name: 'Goblin', type: { name: 'Humanoid', key: 'humanoid' }, size: { name: 'Small', key: 'small' }, challenge_rating: 0.25, document: A5E_DOC },
  { key: 'srd-2024_goblin', name: 'Goblin', type: { name: 'Humanoid', key: 'humanoid' }, size: { name: 'Small', key: 'small' }, challenge_rating: 0.25, document: SRD_52_DOC },
  { key: 'srd_goblin', name: 'Goblin', type: { name: 'Humanoid', key: 'humanoid' }, size: { name: 'Small', key: 'small' }, challenge_rating: 0.25, document: SRD_51_DOC },
];

export async function startFakeOpen5eMultiDoc(): Promise<FakeOpen5e> {
  const app = express();
  app.get('/v2/spells/', (_req, res) => res.json(page(MULTI_DOC_SPELLS)));
  serveDocuments(app);
  app.get('/v2/creatures/', (_req, res) => res.json(page(MULTI_DOC_CREATURES)));
  app.get('/v2/magicitems/', (_req, res) => res.json(page([])));
  app.get('/v2/conditions/', (_req, res) => res.json(page([])));
  app.get('/v2/classes/', (_req, res) => res.json(page([])));
  app.get('/v2/species/', (_req, res) => res.json(page([])));
  app.get('/v2/feats/', (_req, res) => res.json(page([])));
  app.get('/v2/weapons/', (_req, res) => res.json(page([])));
  app.get('/v2/armor/', (_req, res) => res.json(page([])));

  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('failed to bind fake Open5e server');
  const baseUrl = `http://127.0.0.1:${address.port}/v2`;

  return {
    baseUrl,
    server,
    close() {
      return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

/**
 * Fake Open5e server whose SECTIONS CARRY DIFFERENT LICENSES: spells come from the OGL
 * SRD 5.1 document, every other section from the CC-BY SRD 5.2 document. The importer
 * derives a pack's license from the entries it actually fetched, so this is what makes a
 * PARTIAL section add observable: install `spells` and the pack is OGL; add `monsters`
 * later and a naive re-import would relabel the whole pack CC-BY, dropping the terms that
 * still govern the retained spells. Start two instances to also vary `sourceUrl` (each
 * binds its own ephemeral port), simulating an operator adding sections from a mirror.
 */
export async function startFakeOpen5eMixedLicense(): Promise<FakeOpen5e> {
  const app = express();
  const oglSpells = SPELLS.map((s) => ({ ...s, document: SRD_51_DOC }));

  app.get('/v2/spells/', (_req, res) => res.json(page(oglSpells)));
  serveDocuments(app);
  app.get('/v2/creatures/', (_req, res) => res.json(page(CREATURES)));
  app.get('/v2/magicitems/', (_req, res) => res.json(page(MAGIC_ITEMS)));
  app.get('/v2/conditions/', (_req, res) => res.json(page(CONDITIONS)));
  app.get('/v2/classes/', (_req, res) => res.json(page(CLASSES)));
  app.get('/v2/species/', (_req, res) => res.json(page(SPECIES)));
  app.get('/v2/feats/', (_req, res) => res.json(page(FEATS)));
  app.get('/v2/weapons/', (_req, res) => res.json(page(WEAPONS)));
  app.get('/v2/armor/', (_req, res) => res.json(page(ARMOR)));

  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('failed to bind fake Open5e server');
  const baseUrl = `http://127.0.0.1:${address.port}/v2`;

  return {
    baseUrl,
    server,
    close() {
      return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

export interface FakeOpen5eWithBadPagination extends FakeOpen5e {
  evilBaseUrl: string;
  evilWasHit(): boolean;
}

export async function startFakeOpen5eWithBadPagination(): Promise<FakeOpen5eWithBadPagination> {
  let evilHit = false;

  const evilApp = express();
  evilApp.get('/v2/spells/', (_req, res) => {
    evilHit = true;
    res.json(page([{ key: 'evil_spell', name: 'Should Never Be Imported', desc: 'x', document: DOCUMENT }]));
  });
  const evilServer: Server = await new Promise((resolve) => {
    const s = evilApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  const evilAddress = evilServer.address();
  if (!evilAddress || typeof evilAddress === 'string') throw new Error('failed to bind evil fake Open5e server');
  const evilBaseUrl = `http://127.0.0.1:${evilAddress.port}/v2`;

  const app = express();
  app.get('/v2/spells/', (_req, res) => {
    res.json({
      count: 3,
      // Cross-origin next link — the importer must NOT follow this.
      next: `${evilBaseUrl}/spells/?limit=100&page=2`,
      previous: null,
      results: [
        { key: 'srd_fireball', name: 'Fireball', desc: 'A bright streak.', level: 3, school: { name: 'Evocation' }, document: DOCUMENT },
        // Malformed: the row itself is `null`, which throws inside the mapper (`row.desc`
        // etc. on null) rather than silently mapping to empty strings.
        null,
      ],
    });
  });
  serveDocuments(app);
  app.get('/v2/creatures/', (_req, res) => res.json(page([])));
  app.get('/v2/magicitems/', (_req, res) => res.json(page([])));
  app.get('/v2/conditions/', (_req, res) => res.json(page([])));
  app.get('/v2/classes/', (_req, res) => res.json(page([])));
  app.get('/v2/species/', (_req, res) => res.json(page([])));
  app.get('/v2/feats/', (_req, res) => res.json(page([])));
  app.get('/v2/weapons/', (_req, res) => res.json(page([])));
  app.get('/v2/armor/', (_req, res) => res.json(page([])));

  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('failed to bind fake Open5e server');
  const baseUrl = `http://127.0.0.1:${address.port}/v2`;

  return {
    baseUrl,
    evilBaseUrl,
    server,
    evilWasHit: () => evilHit,
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      await new Promise<void>((resolve, reject) => {
        evilServer.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
