import {
  CompendiumSnapshot,
  damageDefensesFromStatblock,
  DND5E_DAMAGE_TYPES,
  isOpenLicense,
  isValidUploadLicense,
} from '@campfire/schema';
import {
  fetchOpen5eDocuments,
  fetchOpen5eSection,
  mapArmor,
  mapCreature,
  mapMagicItem,
  mapWeapon,
} from '../../src/modules/rules/open5e-importer';
import srd51 from '../fixtures/open5e-srd-5.1-creatures.json';
import srdActions from '../fixtures/open5e-srd-actions.json';

describe('Open5e creature importer', () => {
  it('preserves explicitly published creature save and skill modifiers for encounter rolls (issue #1314)', () => {
    const entry = mapCreature({
      key: 'rollable-target',
      name: 'Rollable target',
      dexterity_save: 4,
      saves: { wisdom: 3 },
      skills: { stealth: 6 },
    });

    expect(JSON.parse(entry.dataJson!)).toMatchObject({
      dexterity_save: 4,
      saves: { wisdom: 3 },
      skills: { stealth: 6 },
    });
  });

  it('preserves damage defences for encounter damage resolution (issue #605)', () => {
    const entry = mapCreature({
      key: 'defended-target',
      name: 'Defended target',
      resistances_and_immunities: {
        damage_resistances_display: 'fire, lightning',
        damage_resistances: [{ name: 'Fire', key: 'fire' }, { name: 'Lightning', key: 'lightning' }],
        damage_vulnerabilities_display: 'cold',
        damage_vulnerabilities: [{ name: 'Cold', key: 'cold' }],
        damage_immunities_display: 'poison',
        damage_immunities: [{ name: 'Poison', key: 'poison' }],
      },
    });

    const data = JSON.parse(entry.dataJson!);
    expect(data).toMatchObject({
      resistances_and_immunities: {
        damage_resistances: [{ name: 'Fire', key: 'fire' }, { name: 'Lightning', key: 'lightning' }],
        damage_vulnerabilities: [{ name: 'Cold', key: 'cold' }],
        damage_immunities: [{ name: 'Poison', key: 'poison' }],
      },
      damage_resistances: [{ name: 'Fire', key: 'fire' }, { name: 'Lightning', key: 'lightning' }],
    });
    expect(damageDefensesFromStatblock(data, DND5E_DAMAGE_TYPES)).toEqual({
      resistances: ['fire', 'lightning'],
      vulnerabilities: ['cold'],
      immunities: ['poison'],
    });
  });

  it('keeps unconditional structured entries and excludes qualified ones without erasing metadata', () => {
    const data = {
      resistances_and_immunities: {
        damage_resistances: [
          { name: 'Fire', key: 'fire' },
          {
            damage_type: { name: 'Slashing', key: 'slashing' },
            qualifier: 'from nonmagical attacks',
            exceptions: ['silvered'],
          },
        ],
      },
    };
    const entry = mapCreature({ key: 'mixed', name: 'Mixed', ...data });
    expect(JSON.parse(entry.dataJson!).resistances_and_immunities.damage_resistances[1]).toEqual(
      expect.objectContaining({ qualifier: 'from nonmagical attacks', exceptions: ['silvered'] }),
    );
    expect(damageDefensesFromStatblock(JSON.parse(entry.dataJson!), DND5E_DAMAGE_TYPES).resistances).toEqual(['fire']);
  });

  it.each([
    {
      creature: 'Air Elemental',
      display: 'lightning, thunder; damage from nonmagical weapons',
      expected: ['lightning', 'thunder'],
    },
    {
      creature: 'Balor',
      display: 'cold, lightning; damage from nonmagical weapons',
      expected: ['cold', 'lightning'],
    },
    {
      creature: 'Barbed Devil',
      display: 'cold; damage from nonmagical, non-silvered weapons',
      expected: ['cold'],
    },
  ])('retains unconditional clauses from the live Open5e v2 $creature shape', ({ display, expected }) => {
    const data = {
      resistances_and_immunities: {
        damage_resistances_display: display,
        damage_resistances: [
          { name: 'Cold', key: 'cold' },
          { name: 'Lightning', key: 'lightning' },
          { name: 'Thunder', key: 'thunder' },
          { name: 'Bludgeoning', key: 'bludgeoning' },
          { name: 'Piercing', key: 'piercing' },
          { name: 'Slashing', key: 'slashing' },
        ],
      },
    };
    expect(damageDefensesFromStatblock(data, DND5E_DAMAGE_TYPES).resistances).toEqual(expected);
  });

  it('conservatively excludes a wholly qualified Open5e v2 display group', () => {
    const data = {
      resistances_and_immunities: {
        damage_resistances_display: 'damage from nonmagical weapons',
        damage_resistances: [
          { name: 'Bludgeoning', key: 'bludgeoning' },
          { name: 'Piercing', key: 'piercing' },
          { name: 'Slashing', key: 'slashing' },
        ],
      },
    };
    expect(damageDefensesFromStatblock(data, DND5E_DAMAGE_TYPES).resistances).toEqual([]);
  });

  it('treats an empty adapter vocabulary as best-effort parsing', () => {
    expect(damageDefensesFromStatblock(
      { damage_resistances: ['fire', 'cold'] },
      [],
    ).resistances).toEqual(['fire', 'cold']);
  });

  it('rejects malformed array-shaped aggregate defenses and keeps direct fallbacks', () => {
    const entry = mapCreature({
      key: 'malformed-defenses',
      name: 'Malformed defenses',
      resistances_and_immunities: [{ damage_resistances: ['cold'] }],
      damage_resistances: ['fire'],
    });
    const data = JSON.parse(entry.dataJson!);
    expect(data.resistances_and_immunities).toBeNull();
    expect(data.damage_resistances).toEqual(['fire']);
    expect(damageDefensesFromStatblock(data, DND5E_DAMAGE_TYPES).resistances).toEqual(['fire']);
  });
});

/**
 * Issue #2096 — mundane gear. `/v2/magicitems/` never contained a Longsword, so these two
 * mappers are what makes an ordinary weapon reachable at all. What matters here is faithful
 * ingestion: the fields a consumer needs to build an attack survive, and the shapes that are
 * NOT clean (a non-dice `damage_dice`, a melee weapon reporting a thrown range) are passed
 * through untouched rather than "corrected" or dropped.
 */
describe('Open5e weapon importer (#2096)', () => {
  const longsword = {
    key: 'srd-2024_longsword',
    name: 'Longsword',
    damage_dice: '1d8',
    damage_type: { name: 'Slashing', key: 'slashing' },
    distance_unit: 'feet',
    range: 0,
    long_range: 0,
    is_simple: false,
    is_improvised: false,
    properties: [
      { property: { name: 'Versatile', type: null, desc: 'One or two hands.' }, detail: '1d10' },
      { property: { name: 'Sap', type: 'Mastery', desc: 'Disadvantage on the next attack.' }, detail: null },
    ],
  };

  it('maps a weapon to an item entry carrying the stats an attack needs', () => {
    const entry = mapWeapon(longsword);
    expect(entry.type).toBe('item');
    expect(entry.name).toBe('Longsword');
    expect(entry.slug).toBe('srd-2024_longsword');
    expect(JSON.parse(entry.dataJson!)).toMatchObject({
      itemKind: 'weapon',
      damageDice: '1d8',
      damageType: 'Slashing',
      range: 0,
      longRange: 0,
      isSimple: false,
    });
  });

  it("preserves a property's per-weapon detail, which is where Versatile's two-handed die lives", () => {
    const data = JSON.parse(mapWeapon(longsword).dataJson!);
    expect(data.properties).toContainEqual({ name: 'Versatile', type: null, detail: '1d10' });
  });

  it('keeps a 2024 weapon mastery distinguishable from a physical property', () => {
    const data = JSON.parse(mapWeapon(longsword).dataJson!);
    expect(data.properties).toContainEqual({ name: 'Sap', type: 'Mastery', detail: null });
    // The summary describes what the weapon IS, so it lists physical properties only —
    // a mastery is a choice the wielder makes, not a trait of the object.
    expect(mapWeapon(longsword).summary).toContain('Versatile');
    expect(mapWeapon(longsword).summary).not.toContain('Sap');
  });

  it('passes a non-dice damage_dice through verbatim instead of dropping the weapon', () => {
    // The live SRD serves the Net exactly like this. Deciding it is unusable belongs to
    // whoever builds an action from it; silently discarding it here would hide the row.
    const entry = mapWeapon({
      key: 'srd-2024_net',
      name: 'Net',
      damage_dice: '0',
      damage_type: { name: 'Bludgeoning', key: 'bludgeoning' },
      range: 5,
      long_range: 15,
      is_simple: false,
      properties: [],
    });
    expect(entry.name).toBe('Net');
    expect(JSON.parse(entry.dataJson!).damageDice).toBe('0');
  });

  it('does not treat a thrown melee weapon as ranged just because it reports a range', () => {
    const data = JSON.parse(
      mapWeapon({
        key: 'srd-2024_dagger',
        name: 'Dagger',
        damage_dice: '1d4',
        damage_type: { name: 'Piercing', key: 'piercing' },
        range: 20,
        long_range: 60,
        is_simple: true,
        properties: [
          { property: { name: 'Finesse', type: null }, detail: null },
          { property: { name: 'Thrown', type: null }, detail: 'Range 20/60' },
        ],
      }).dataJson!,
    );
    // Both facts are recorded side by side; neither is collapsed into a melee/ranged verdict.
    expect(data.range).toBe(20);
    expect(data.properties.map((p: { name: string }) => p.name)).toEqual(['Finesse', 'Thrown']);
  });

  it('renders a body from the stats, since these rows carry no desc at all', () => {
    const body = mapWeapon(longsword).body;
    expect(body).toContain('1d8 slashing');
    expect(body).toContain('Versatile (1d10)');
    expect(mapWeapon(longsword).body.length).toBeGreaterThan(0);
  });

  it('tolerates a row with no properties array and no booleans', () => {
    const entry = mapWeapon({ key: 'homebrew_stick', name: 'Stick' });
    expect(entry.name).toBe('Stick');
    expect(JSON.parse(entry.dataJson!)).toMatchObject({ itemKind: 'weapon', damageDice: null, isSimple: null, properties: [] });
  });
});

describe('Open5e armor importer (#2096)', () => {
  it('maps armor to an item entry with the AC fields and its wearer requirements', () => {
    const entry = mapArmor({
      key: 'srd-2024_chain-mail',
      name: 'Chain Mail',
      category: 'heavy',
      ac_display: '16',
      ac_base: 16,
      ac_add_dexmod: false,
      ac_cap_dexmod: null,
      grants_stealth_disadvantage: true,
      strength_score_required: 13,
    });
    expect(entry.type).toBe('item');
    expect(JSON.parse(entry.dataJson!)).toMatchObject({
      itemKind: 'armor',
      armorCategory: 'heavy',
      acDisplay: '16',
      acBase: 16,
      acAddDex: false,
      grantsStealthDisadvantage: true,
      strengthScoreRequired: 13,
    });
    expect(entry.body).toContain('disadvantage');
  });

  it('keeps a capped Dex bonus distinguishable from no Dex bonus at all', () => {
    const capped = JSON.parse(
      mapArmor({ key: 'a', name: 'Breastplate', category: 'medium', ac_display: '14 + Dex modifier (max 2)', ac_base: 14, ac_add_dexmod: true, ac_cap_dexmod: 2 }).dataJson!,
    );
    expect(capped).toMatchObject({ acAddDex: true, acCapDex: 2 });
    const none = JSON.parse(
      mapArmor({ key: 'b', name: 'Chain Mail', category: 'heavy', ac_display: '16', ac_base: 16, ac_add_dexmod: false, ac_cap_dexmod: null }).dataJson!,
    );
    expect(none).toMatchObject({ acAddDex: false, acCapDex: null });
  });
});

/**
 * Issue #2144 — a magic item embeds the base item it is built on, and that block is the only
 * place the SRD states a magic weapon's damage. Dropping it left "Longsword (+1)" with no
 * dice at all, so equipping one derived no attack: the #2097 feature looked broken for the
 * very items a DM actually hands out (550 of the 2.3k magic items are category "Weapon").
 */
describe('Open5e magic item importer (#2144)', () => {
  const longswordPlus1 = {
    key: 'srd-2024_longsword-plus-1',
    name: 'Longsword (+1)',
    desc: 'You have a bonus to attack and damage rolls made with this magic weapon.',
    category: { name: 'Weapon', key: 'weapon' },
    rarity: { name: 'Uncommon', key: 'uncommon' },
    requires_attunement: false,
    weapon: {
      name: 'Longsword',
      key: 'srd-2024_longsword',
      damage_dice: '1d8',
      damage_type: { name: 'Slashing', key: 'slashing' },
      distance_unit: 'feet',
      is_simple: false,
      is_improvised: false,
      properties: [{ property: { name: 'Versatile', type: null }, detail: '1d10' }],
    },
    armor: null,
  };

  it('keeps the nested base weapon, in the same shape a mundane weapon row produces', () => {
    const data = JSON.parse(mapMagicItem(longswordPlus1).dataJson!);
    expect(data).toMatchObject({
      category: 'Weapon',
      rarity: 'Uncommon',
      requiresAttunement: false,
      itemKind: 'weapon',
      damageDice: '1d8',
      damageType: 'Slashing',
    });
    // The magic-item shelf and the weapon discriminator are different axes and both survive.
    expect(data.properties).toContainEqual({ name: 'Versatile', type: null, detail: '1d10' });
    // …and the base weapon's NAME, which the item's own name never states (#2144 review):
    // a character trained in `Longsword` is trained with a Longsword (+1).
    expect(data.baseItem).toBe('Longsword');
  });

  it('renders the base stats above the prose that describes the magic', () => {
    const entry = mapMagicItem(longswordPlus1);
    expect(entry.body.indexOf('1d8 slashing')).toBeLessThan(entry.body.indexOf('bonus to attack'));
    expect(entry.body).toContain('**Base item:** Longsword');
    expect(entry.summary).toContain('1d8 slashing');
  });

  it('keeps a nested base armor the same way', () => {
    const data = JSON.parse(
      mapMagicItem({
        key: 'srd-2024_adamantine-armor-breastplate',
        name: 'Adamantine Armor (Breastplate)',
        desc: 'Any Critical Hit against you becomes a normal hit.',
        category: { name: 'Armor', key: 'armor' },
        rarity: { name: 'Uncommon', key: 'uncommon' },
        weapon: null,
        armor: { name: 'Breastplate', category: 'medium', ac_base: 14, ac_display: '14 + Dex modifier (max 2)', ac_add_dexmod: true, ac_cap_dexmod: 2 },
      }).dataJson!,
    );
    expect(data).toMatchObject({ category: 'Armor', itemKind: 'armor', acBase: 14, acCapDex: 2 });
  });

  it('still maps a magic item with no base item, exactly as it did before', () => {
    // The SRD's generic "+1 Weapon" names no base weapon, and a Wondrous Item has none to
    // name. Both must keep working — the nested block is an addition, not a requirement.
    const data = JSON.parse(
      mapMagicItem({
        key: 'srd-2024_bag-of-holding',
        name: 'Bag of Holding',
        desc: 'This bag has an interior space considerably larger than its outside.',
        category: { name: 'Wondrous Item', key: 'wondrous-item' },
        rarity: { name: 'Uncommon', key: 'uncommon' },
        requires_attunement: false,
        weapon: null,
        armor: null,
      }).dataJson!,
    );
    // No base item, so no `baseItem` key at all — not a null to render or match against.
    expect(data).toEqual({ category: 'Wondrous Item', rarity: 'Uncommon', requiresAttunement: false });
  });
});

describe('Open5e licences and credit (issue #2230)', () => {
  const BASE = 'https://open5e.test/v2';
  const CC = { name: 'Creative Commons Attribution 4.0', key: 'cc-by-40' };
  const OGL = { name: 'OPEN GAME LICENSE Version 1.0a', key: 'ogl-10a' };
  // Copied from the live document list (2026-12-23).
  const SRD_51_AUTHORS =
    'Mike Mearls, Jeremy Crawford, Chris Perkins, Rodney Thompson, Peter Lee, James Wyatt, Robert J. Schwalb, Bruce R. Cordell, Chris Sims, and Steve Townshend, based on original material by E. Gary Gygax and Dave Arneson.';
  const SRD_LINK = 'https://dnd.wizards.com/resources/systems-reference-document';
  const WOTC = { name: 'Wizards of the Coast', key: 'wizards-of-the-coast' };
  const DOCUMENTS = [
    { key: 'srd-2014', name: 'System Reference Document 5.1', licenses: [CC, OGL], publisher: WOTC, author: SRD_51_AUTHORS, permalink: SRD_LINK },
    { key: 'srd-2024', name: 'System Reference Document 5.2', licenses: [CC], publisher: WOTC, author: 'Wizards of the Coast', permalink: SRD_LINK },
    { key: 'deepmx', name: 'Deep Magic Extended', licenses: [OGL], publisher: { name: 'Kobold Press' }, author: 'Not sure.', permalink: 'https://koboldpress.com/deepmagic' },
    { key: 'a5e-ag', name: "Adventurer's Guide", licenses: [CC, OGL], publisher: { name: 'EN Publishing' }, author: 'EN Publishing', permalink: 'https://a5esrd.com/a5esrd' },
    { key: 'bare', name: 'No licence listed', licenses: [], publisher: { name: 'Someone' }, author: 'Someone', permalink: 'javascript:alert(1)' },
  ];
  const logger = { warn: jest.fn(), info: jest.fn() };
  let fetchSpy: jest.SpyInstance;

  /** Serves each list path from `pages`, one array of rows per page. */
  function serve(pages: Record<string, unknown[][]>) {
    fetchSpy.mockImplementation(async (input: string) => {
      const url = new URL(input);
      const name = url.pathname.split('/')[2];
      const index = Number(url.searchParams.get('page') ?? '1') - 1;
      const next = pages[name][index + 1] ? `${BASE}/${name}/?page=${index + 2}` : null;
      return new Response(JSON.stringify({ count: 0, next, previous: null, results: pages[name][index] }));
    });
  }

  // A live-shaped row: the embedded document names the book but has no `licenses`.
  const spell = (key: string, name: string, document: unknown) => ({ key, name, desc: 'Text.', document });
  const book = (key: string) => ({ key, name: `Book ${key}`, type: 'SOURCE' });

  beforeEach(() => {
    logger.warn.mockClear();
    fetchSpy = jest.spyOn(globalThis, 'fetch');
  });
  afterEach(() => fetchSpy.mockRestore());

  it('gives each entry every licence, the credit and the link of its own book', async () => {
    serve({
      documents: [DOCUMENTS.slice(0, 2), DOCUMENTS.slice(2)], // read across pages
      spells: [[
        spell('srd-2014_a', 'A', book('srd-2014')),
        spell('srd-2024_b', 'B', book('srd-2024')),
        spell('deepmx_c', 'C', book('deepmx')),
        spell('a5e-ag_d', 'D', 'a5e-ag'), // some rows carry the bare key
      ]],
    });
    const documents = await fetchOpen5eDocuments(BASE, logger);
    const { entries } = await fetchOpen5eSection(BASE, 'spells', documents, logger);

    const both = 'Creative Commons Attribution 4.0 / OPEN GAME LICENSE Version 1.0a';
    expect(entries.map(({ license, author, attribution, sourceUrl }) => ({ license, author, attribution, sourceUrl }))).toEqual([
      { license: both, author: 'Wizards of the Coast', attribution: `Credit: ${SRD_51_AUTHORS.slice(0, -1)}`, sourceUrl: SRD_LINK },
      { license: CC.name, author: 'Wizards of the Coast', attribution: 'Credit: Wizards of the Coast', sourceUrl: SRD_LINK },
      { license: OGL.name, author: 'Kobold Press', attribution: 'Credit: Kobold Press', sourceUrl: 'https://koboldpress.com/deepmagic' },
      { license: both, author: 'EN Publishing', attribution: 'Credit: EN Publishing', sourceUrl: 'https://a5esrd.com/a5esrd' },
    ]);
    // An over-long field would make an acquired item's saved copy of the entry invalid.
    for (const entry of entries) {
      expect(CompendiumSnapshot.safeParse({ ...entry, dataJson: null }).success).toBe(true);
      expect(isValidUploadLicense(entry.license)).toBe(true);
    }
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('labels an entry unknown, and warns, when its book is missing or lists no licence', async () => {
    serve({
      documents: [DOCUMENTS],
      spells: [[
        spell('gone_a', 'A', book('gone')),
        spell('bare_b', 'B', book('bare')),
        // The slug looks like SRD 5.2, but the row does not say so: do not guess a licence.
        spell('srd-2024_c', 'C', undefined),
      ]],
    });
    const documents = await fetchOpen5eDocuments(BASE, logger);
    const { entries } = await fetchOpen5eSection(BASE, 'spells', documents, logger);

    expect(entries.map((e) => e.license)).toEqual(['License unknown', 'License unknown', 'License unknown']);
    expect(isOpenLicense('License unknown')).toBe(false);
    expect(entries[1].sourceUrl).toBe(''); // only http(s) links are kept
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][0]).toMatch(/gone \(1\), bare \(1\), \(no document\) \(1\)/);
  });

  it('keeps a restricted licence from passing as open, and a long list within what a saved copy holds', async () => {
    const licenses = (...names: string[]) => names.map((name) => ({ name }));
    serve({
      documents: [[
        { key: 'mixed', licenses: licenses(CC.name, 'All Rights Reserved') },
        { key: 'many', licenses: licenses(...[1, 2, 3, 4, 5].map((n) => `Creative Commons Attribution ${n}.0 International`)) },
      ]],
      spells: [[spell('mixed_a', 'A', book('mixed')), spell('many_b', 'B', book('many'))]],
    });
    const documents = await fetchOpen5eDocuments(BASE, logger);
    const { entries } = await fetchOpen5eSection(BASE, 'spells', documents, logger);

    expect(isValidUploadLicense(entries[0].license)).toBe(false); // the install refuses it
    expect(isValidUploadLicense(entries[1].license)).toBe(true);
    expect(CompendiumSnapshot.safeParse({ ...entries[1], dataJson: null }).success).toBe(true);
  });

  it.each([
    ['an error status', async () => new Response('{}', { status: 404 }), /documents list .* HTTP 404/],
    ['an empty list', async () => new Response(JSON.stringify({ next: null, results: [] })), /documents list .* is empty/],
    [
      'a list it cannot finish',
      async () => new Response(JSON.stringify({ next: 'https://elsewhere.test/v2/documents/?page=2', results: DOCUMENTS })),
      /documents list .* could not be read to the end/,
    ],
  ])('refuses to continue when the document list is %s', async (_name, respond, message) => {
    fetchSpy.mockImplementation(respond);
    await expect(fetchOpen5eDocuments(BASE, logger)).rejects.toThrow(message);
  });

  /**
   * The preference order still names `srd`, a key upstream has since renamed `srd-2014`, so SRD
   * 5.1 no longer beats SRD 5.2. Correcting that would swap monsters under existing campaigns, so
   * this pins what is chosen today: licences must not influence it.
   */
  it('does not change which same-name entry is kept, or the order', async () => {
    serve({
      documents: [DOCUMENTS],
      spells: [[
        spell('a5e-ag_fireball', 'Fireball', book('a5e-ag')),
        spell('gone_bless', 'Bless', book('gone')),
        spell('a5e-ag_bless', 'Bless', book('a5e-ag')),
        spell('srd-2024_fireball', 'Fireball', book('srd-2024')),
        spell('srd-2014_fireball', 'Fireball', book('srd-2014')),
        spell('srd-2014_light', 'Light', book('srd-2014')),
        spell('srd-2024_light', 'Light', book('srd-2024')),
        spell('deepmx_zap', 'Zap', book('deepmx')),
      ]],
    });
    const documents = await fetchOpen5eDocuments(BASE, logger);
    const { entries, dedupedCount } = await fetchOpen5eSection(BASE, 'spells', documents, logger);
    expect(entries.map((e) => e.slug)).toEqual(['srd-2024_fireball', 'gone_bless', 'srd-2014_light', 'deepmx_zap']);
    expect(dedupedCount).toBe(4);
  });
});

/**
 * Issue #2245: Open5e's structured attack data often lacks extra dice or the flat bonus, or lists
 * both options of one attack, and saves have no structured damage at all. The rules text states it.
 */
describe('Open5e damage read from the rules text (issue #2245)', () => {
  type Action = { attackBonus: number | null; savingThrow: unknown; damage: Array<{ expression: string; type: string | null }>; attacks: Array<Record<string, unknown>> };
  const imported = (action: unknown): Action => {
    const { actions, legendaryActions } = JSON.parse(mapCreature({ key: 'x', name: 'X', actions: [action] }).dataJson!);
    return [...actions, ...legendaryActions][0];
  };
  const roll = (action: Action) => action.damage.map((d) => `${d.expression} ${d.type}`).join(' + ');
  const samples = srdActions.actions;

  it.each([
    ['srd-2024_assassin/Shortsword', '1d6 + 4 Piercing + 5d6 Poison'], // extra type named without dice
    ['srd_acolyte/Club', '1d4 Bludgeoning'], // no dice at all
    ['srd_ogre/Javelin', '2d6 + 4 Piercing'], // melee and ranged were added together
    ['srd_azer/Warhammer', '1d8 + 3 Bludgeoning + 1d6 Fire'], // two-handed option left out, fire kept
    ['srd_giant-spider/Bite', '1d8 + 3 Piercing'], // poison depends on a save
    ['srd-2024_goblin-warrior/Scimitar', '1d6 + 2 Slashing'], // extra only with Advantage
    ['srd_rat/Bite', '1 Piercing'], // a fixed number
    ['srd_djinni/Scimitar', '2d6 Slashing'], // "lightning or thunder" is a choice: source data kept
    ['srd-2024_aboleth/Tentacle', '2d6 + 5 Bludgeoning'], // was already right
  ] as const)('%s hits for %s', (key, expected) => {
    expect(roll(imported(samples[key]))).toBe(expected);
  });

  it('leaves everything else on the attack as the source has it', () => {
    const assassin = imported(samples['srd-2024_assassin/Shortsword']);
    expect(assassin).toMatchObject({ attackBonus: 7, savingThrow: null, desc: samples['srd-2024_assassin/Shortsword'].desc });
    // The stored source no longer names poison without dice, so the roll does not look incomplete.
    expect(assassin.attacks[0]).toMatchObject({ damage_type: { key: 'piercing' }, damage_die_count: 1, extra_damage_type: null });
    // An attack that could not be completed still shows what is missing.
    const unclear = { ...samples['srd-2024_assassin/Shortsword'], desc: 'Melee Attack Roll: +7, reach 5 ft. 7 (1d6 + 4) Piercing damage plus a dose of poison.' };
    expect(imported(unclear).attacks[0].extra_damage_type).toMatchObject({ key: 'poison' });
  });

  it.each([
    ['an average that does not fit its dice', 'Hit: 9 (1d6 + 4) piercing damage plus 7 (2d6) poison damage.'],
    ['a save for half inside the hit', 'Hit: 7 (1d6 + 4) piercing damage plus 22 (4d10) poison damage, or half as much poison damage with a successful DC 12 Constitution saving throw.'],
    ['a choice of type', 'Hit: 7 (1d6 + 4) piercing damage plus 7 (2d6) cold or fire damage.'],
    ['a first option with a condition', 'Hit: 4 (1d8) piercing damage if used with two hands, or 3 (1d6) piercing damage.'],
    ['a hit that starts with a condition', 'Hit: If the target is prone, 7 (2d6) piercing damage.'],
  ])('keeps the source damage for %s', (_what, hit) => {
    const attacks = [{ to_hit_mod: 5, damage_die_count: 1, damage_die_type: 'D6', damage_bonus: null, damage_type: { name: 'Piercing', key: 'piercing' } }];
    expect(roll(imported({ name: 'Bite', desc: `Melee Weapon Attack: +5 to hit, reach 5 ft., one target. ${hit}`, attacks }))).toBe('1d6 Piercing');
  });

  it.each([
    ['srd_adult-black-dragon/Acid Breath', 18, 'Dexterity', '12d8 Acid'],
    ['srd-2024_adult-black-dragon/Acid Breath', 18, 'Dexterity', '12d8 Acid'],
    // 26d6: the dice roller takes at most 20 dice in one term.
    ['srd-2024_ancient-red-dragon/Fire Breath', 24, 'Dexterity', '20d6 + 6d6 Fire'],
    // The save itself, not the "DC 14 Strength (Athletics) check" or the damage of later turns.
    ['srd-2024_water-elemental/Whelm', 15, 'Strength', '4d8 + 4 Bludgeoning'],
  ] as const)('%s is a DC %i %s save for %s', (key, dc, ability, expected) => {
    const action = imported(samples[key]);
    expect(action.savingThrow).toEqual({ dc, ability });
    expect(roll(action)).toBe(expected);
  });

  it('reads a save "against this magic", and guesses nothing when the text states no damage', () => {
    const lich = srd51.results.find((row) => row.name === 'Lich')!;
    const action = (name: string) => imported(lich.actions.find((a) => a.name === name));
    expect(action('Disrupt Life').savingThrow).toEqual({ dc: 18, ability: 'Constitution' });
    expect(roll(action('Disrupt Life'))).toBe('6d6 Necrotic');
    expect(action('Frightening Gaze')).toMatchObject({ savingThrow: { dc: 18, ability: 'Wisdom' }, damage: [] });
  });

  it('sets no save damage when a success is not half, there is a choice, or the save repeats', () => {
    expect(imported(samples['srd-2024_adult-black-dragon/Cloud of Insects'])).toMatchObject({ savingThrow: null, damage: [] });
    expect(imported(samples['srd_adult-gold-dragon/Breath Weapons'])).toMatchObject({ savingThrow: { dc: 21 }, damage: [] });
    const half = 'taking 7 (2d6) fire damage on a failed save, or half as much damage on a successful one.';
    for (const desc of [
      `A creature that starts its turn within 5 feet must make a DC 12 Dexterity saving throw, ${half}`,
      `The target must succeed on a DC 15 Strength saving throw or fall. It must then make a DC 12 Dexterity saving throw, ${half}`,
      `The target takes 7 (2d6) cold damage and must make a DC 12 Dexterity saving throw, ${half}`,
    ]) {
      expect(imported({ name: 'Aura', desc, attacks: [] }).damage).toEqual([]);
    }
  });
});
