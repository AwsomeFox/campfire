import { flattenNullableNumericFks, publishNullableAsSingleType, publishToolInputSchema } from '../../src/modules/mcp/mcp-tools';

// Issue #371: nullable numeric FK fields offered to the in-app AI carry a top-level
// numeric `type`, not an untyped `anyOf` union.
describe('flattenNullableNumericFks (#371)', () => {
  it('flattens anyOf:[<integer>, null] into a top-level type:["integer","null"], keeping constraints & metadata', () => {
    const input = {
      type: 'object',
      properties: {
        giverNpcId: {
          anyOf: [{ type: 'integer', exclusiveMinimum: 0 }, { type: 'null' }],
          default: null,
          description: 'Quest giver',
        },
      },
    };
    const out = flattenNullableNumericFks(input) as {
      properties: { giverNpcId: { type?: unknown; exclusiveMinimum?: unknown; default?: unknown; description?: unknown; anyOf?: unknown } };
    };
    const fk = out.properties.giverNpcId;
    expect(fk.type).toEqual(['integer', 'null']);
    expect(fk.exclusiveMinimum).toBe(0);
    expect(fk.default).toBeNull();
    expect(fk.description).toBe('Quest giver');
    expect(fk.anyOf).toBeUndefined();
  });

  it('flattens the null-first ordering too', () => {
    const out = flattenNullableNumericFks({ anyOf: [{ type: 'null' }, { type: 'number' }] }) as { type?: unknown };
    expect(out.type).toEqual(['number', 'null']);
  });

  it('leaves already-flat nullable numbers untouched (mapX/mapY)', () => {
    const node = { type: ['number', 'null'], default: null };
    expect(flattenNullableNumericFks(node)).toEqual(node);
  });

  it('leaves non-null numeric FKs untouched', () => {
    const node = { type: 'integer', exclusiveMinimum: 0, description: 'Campaign id' };
    expect(flattenNullableNumericFks(node)).toEqual(node);
  });

  it('does not touch non-numeric nullable unions (e.g. string|null)', () => {
    const node = { anyOf: [{ type: 'string' }, { type: 'null' }] };
    expect(flattenNullableNumericFks(node)).toEqual(node);
  });

  it('recurses into nested properties', () => {
    const out = flattenNullableNumericFks({
      type: 'object',
      properties: {
        nested: {
          type: 'object',
          properties: { parentId: { anyOf: [{ type: 'integer' }, { type: 'null' }] } },
        },
      },
    }) as { properties: { nested: { properties: { parentId: { type?: unknown } } } } };
    expect(out.properties.nested.properties.parentId.type).toEqual(['integer', 'null']);
  });
});

// Issue #2211: MCP clients get ONE plain type per field; null is announced beside it.
describe('publishNullableAsSingleType (#2211)', () => {
  it('turns a type list with null into the one type, keeping limits and dropping a null default', () => {
    expect(publishNullableAsSingleType({ type: ['integer', 'null'], minimum: 0, default: null })).toEqual({
      type: 'integer',
      minimum: 0,
      nullable: true,
      description: 'null means none',
    });
  });

  it('merges a null variant in either order, for numbers, text and objects', () => {
    for (const variant of [
      { type: 'integer', exclusiveMinimum: 0 },
      { type: 'string', maxLength: 500 },
      { type: 'object', properties: { x: { type: 'number' } } },
    ]) {
      const expected = { ...variant, nullable: true, description: 'null means none' };
      expect(publishNullableAsSingleType({ anyOf: [variant, { type: 'null' }] })).toEqual(expected);
      expect(publishNullableAsSingleType({ anyOf: [{ type: 'null' }, variant] })).toEqual(expected);
    }
  });

  it('keeps a real default and a description that already explains null', () => {
    const node = { type: ['integer', 'null'], default: 10, description: 'Armor class; null clears it' };
    expect(publishNullableAsSingleType(node)).toEqual({ ...node, type: 'integer', nullable: true });
    expect(publishNullableAsSingleType({ type: ['string', 'null'], description: 'Label' })).toMatchObject({
      description: 'Label (null means none)',
    });
  });

  it('adds the shared type to a union of objects and keeps its variants', () => {
    const anyOf = [{ type: 'object', required: ['a'] }, { type: 'object', required: ['b'] }];
    expect(publishNullableAsSingleType({ anyOf })).toEqual({ type: 'object', anyOf });
    expect(publishNullableAsSingleType({ anyOf: [...anyOf, { type: 'null' }] })).toMatchObject({
      type: 'object',
      anyOf,
      nullable: true,
    });
  });

  it('leaves everything else alone, including mixed unions, conditions and data', () => {
    for (const node of [
      { type: 'integer', exclusiveMinimum: 0, description: 'Campaign id' },
      { anyOf: [{ type: 'string', const: 'top' }, { type: 'integer' }] },
      { anyOf: [{ anyOf: [{ type: 'string' }, { type: 'integer' }] }, { type: 'null' }], default: null },
      { anyOf: [{ required: ['x'] }, { required: ['y'] }] },
      { type: 'object', default: { type: ['integer', 'null'] } },
    ]) {
      expect(publishNullableAsSingleType(node)).toEqual(node);
    }
  });

  it('says on update tools that null clears and leaving out keeps, but not inside lists or objects', () => {
    const field = { type: ['integer', 'null'] };
    const inputSchema = {
      type: 'object',
      properties: {
        parentId: field,
        ac: { ...field, description: 'null goes back to the default' },
        group: { type: 'object', properties: { dc: field } },
        rows: { type: 'array', items: { type: 'object', properties: { dc: field } } },
      },
      additionalProperties: false,
    };
    const published = (note: string) => ({ type: 'integer', nullable: true, description: note });
    const expected = (note: string) => ({
      ...inputSchema,
      properties: {
        parentId: published(note),
        ac: published('null goes back to the default'),
        group: { type: 'object', properties: { dc: published('null means none') } },
        rows: { type: 'array', items: { type: 'object', properties: { dc: published('null means none') } } },
      },
    });
    for (const name of ['update_quest', 'upsert_npc', 'set_turn_state']) {
      expect(publishToolInputSchema(name, inputSchema)).toEqual(expected('null clears it; leave it out to keep it'));
    }
    expect(publishToolInputSchema('create_quest', inputSchema)).toEqual(expected('null means none'));
  });
});
