import { damagePartAmount, expandRawStatblockAction, inferActionSpecFromText, quickDamageParts, readDamageList } from '@campfire/schema';

/** One reader for the quick-roll button, the quick roll and the resolver (issue #2245). */
describe('reading a printed damage list', () => {
  const read = (text: string) => quickDamageParts(text).map((part) => [damagePartAmount(part), part.type]);

  it.each([
    ['20d6 + 6d6 Fire', [['20d6+6d6', 'Fire']]],
    ['1 Piercing', [['1', 'Piercing']]],
    ['+1 Piercing + 1d6 Acid', [['1', 'Piercing'], ['1d6', 'Acid']]],
    ['1d6 + 4 Piercing + 5d6 Poison', [['1d6+4', 'Piercing'], ['5d6', 'Poison']]],
    // Untyped weapon dice do not take the type of the dice after them.
    ['1d8+3 + 1d6 fire', [['1d8+3', ''], ['1d6', 'fire']]],
    ['1d8 + 1d6 fire', [['1d8', ''], ['1d6', 'fire']]],
    ['1d8+4 + 2d6 radiant', [['1d8+4', ''], ['2d6', 'radiant']]],
    ['1d8 + 3 + 1d4 cold', [['1d8+3', ''], ['1d4', 'cold']]],
    ['1d8+3+1d6 fire', [['1d8+3', ''], ['1d6', 'fire']]],
    ['1d6 + 2 + 2d8 Necrotic', [['1d6+2', ''], ['2d8', 'Necrotic']]],
    ['5 + 1d6 fire', [['5', ''], ['1d6', 'fire']]],
    ['20d6 + 8d8 fire', [['20d6', ''], ['8d8', 'fire']]],
    // Nor does a weapon that already has its bonus take the type of a second one.
    ['1d8+3 + 2 fire', [['1d8+3', ''], ['2', 'fire']]],
    ['2d6 + 4 + 5 radiant', [['2d6+4', ''], ['5', 'radiant']]],
    ['1d8-1 + 2 fire + 1d4 cold', [['1d8-1', ''], ['2', 'fire'], ['1d4', 'cold']]],
    ['1d8 + 3 fire', [['1d8+3', 'fire']]],
    ['1d8 + 3 - 1 fire', [['1d8+2', 'fire']]],
    // One amount: written tight, or split only because the roller takes 20 dice at once.
    ['1d8+1d6 piercing', [['1d8+1d6', 'piercing']]],
    ['20d6 + 20d6 + 5d6 + 4 fire', [['20d6+20d6+5d6+4', 'fire']]],
    ['2d6 fire plus 1d6 radiant', [['2d6', 'fire'], ['1d6', 'radiant']]],
    ['1d8-1 slashing damage', [['1d8-1', 'slashing']]],
    ['1d8 slashing + 1d3 fire', [['1d8', 'slashing'], ['1d3', 'fire']]],
    ['1d4 + -1 cold', [['1d4', ''], ['-1', 'cold']]],
  ])('reads every part of "%s"', (text, expected) => {
    expect(read(text)).toEqual(expected);
  });

  it.each([
    '3d6 fire (half on save)',
    '2d4 plus grab',
    '1d8 ichor',
    '1d8 F',
    '1d8 + 3 slashing + 1d6 fire if raging',
    '2d6 cold or fire',
    '4d6kh3',
    '3-5 fire',
    '3-5 + 1d6 fire',
    '10 (3d6) fire',
    'DC 15 DEX, 2d6 fire',
    'Might vs Guard',
    '',
  ])('does not add up "%s"', (text) => {
    expect(readDamageList(text)).toBeNull();
  });

  // Every other damage format in the tests, seeds and templates, against the reader used before.
  it.each([
    '1d8+4 slashing', '1d8+3', '1d6', '2d6+5', '1d8 S', '1d6 P', '1d6 E', '1d8 F', '1d4+2 piercing', '8d6 fire', '4d10+18 piercing',
    '2d4 plus grab', '3d6 fire (half on save)', '1d8 ichor', '1d8-1 slashing', '9d9+9 force', '1d6+7 B', '2d6 + 4', '3d6 cold or fire',
    '1d8+4 slashing + 1d6 if raging', '1d8 slashing + 1d7 fire', '1d3 + 2 piercing', '1d6+1000 fire',
    '001d6 slashing', 'DC 15 DEX, 2d6 fire', 'Might vs Guard', 'a big hit', 'nonsense', '4d6kh3 fire', '2d20kh1', '+5-2', '10 (3d6) fire',
  ])('rolls "%s" as before', (text) => {
    const before = /^(\d+d\d+(?:\s*[+-]\s*\d+)?)\s*(.*)$/i.exec(text);
    expect(read(text)).toEqual(before ? [[before[1].replace(/\s+/g, ''), before[2].trim()]] : []);
  });

  it.each(['1d8+3 + 1d6 fire', '1d8 + 1d6 fire', '1d8+4 + 2d6 radiant', '1d8+1d6 piercing', '2d6 fire + 1d4 cold', '5 fire'])(
    'gives a character sheet attack the button\'s parts for "%s"',
    (text) => expect(inferActionSpecFromText('+5', text)?.outcomes.hit?.damage).toEqual(quickDamageParts(text)),
  );

  // Homebrew damage can be 100,000 characters long, and the server reads it when the action is used.
  it.each([
    ['spaces', `1d6${' '.repeat(100_000)}x`],
    ['spaces after a sign', `1d6 +${' '.repeat(100_000)}x`],
    ['spaces after a type', `1d6 fire${' '.repeat(100_000)}x`],
    ['mixed blanks', `1d6${' \n\t'.repeat(33_000)}x\ny`],
    ['digits', '1'.repeat(100_000)],
    ['digits after a sign', `1d6+${'1'.repeat(100_000)}`],
    ['dice', '1d6+'.repeat(25_000)],
    ['spaced dice', '1d6 + '.repeat(17_000)],
    ['typed dice', '1d6 fire + '.repeat(9_000)],
    ['spaces between dice', `1d6${' '.repeat(500)}+`.repeat(200)],
    ['commas', `1d6${','.repeat(100_000)}`],
    ['spaced commas', `1d6${' ,'.repeat(50_000)}`],
    ['plus', `1d6${' plus'.repeat(20_000)}`],
    ['and', `1d6 fire${' and'.repeat(25_000)}`],
  ])('reads 100,000 characters of %s quickly', (_what, text) => {
    const start = performance.now();
    readDamageList(text);
    quickDamageParts(text);
    inferActionSpecFromText('+5', text);
    try {
      expandRawStatblockAction({ name: 'Bite', attackBonus: 5, damage: [{ expression: text, type: 'fire' }] }, 'action', '');
    } catch {
      // Too long for an action; only the time matters here.
    }
    expect(performance.now() - start).toBeLessThan(2_000);
  });

  it('gives the resolver the same parts, with a fixed amount outside the dice', () => {
    const damage = [{ expression: '1', type: 'Piercing' }, { expression: '20d6 + 6d6', type: 'Fire' }, { expression: '1d6 + 4', type: null }];
    const parts = [{ formula: '', flat: 1, type: 'piercing' }, { formula: '20d6+6d6', flat: 0, type: 'fire' }, { formula: '1d6', flat: 4, type: '' }];
    const action = expandRawStatblockAction({ name: 'Bite', attackBonus: 5, damage }, 'action', '');
    expect(action.spec?.outcomes.hit?.damage).toEqual(parts);
    expect(quickDamageParts(action.damage).map((part) => ({ ...part, type: part.type.toLowerCase() }))).toEqual(parts);
    expect(inferActionSpecFromText('+5', action.damage)?.outcomes.hit?.damage).toEqual(parts);
  });

  it.each([
    ['1d8+3 + 1d6', '1d8+1d6+3 fire', { formula: '1d8+1d6', flat: 3 }],
    ['1d8 + 1d6', '1d8+1d6 fire', { formula: '1d8+1d6', flat: 0 }],
    ['1d8+3 + 2', '1d8+5 fire', { formula: '1d8', flat: 5 }],
    ['1d8 - 1d4 + 1d6', '1d8-1d4+1d6 fire', { formula: '1d8-1d4+1d6', flat: 0 }],
    ['20d6 + 6d6', '20d6 + 6d6 fire', { formula: '20d6+6d6', flat: 0 }],
  ])('keeps the one type of a homebrew "%s" on all of it, on the button too', (expression, text, amount) => {
    const action = expandRawStatblockAction({ name: 'Bite', attackBonus: 5, damage: [{ expression, type: 'fire' }] }, 'action', '');
    expect(action.damage).toBe(text);
    expect(action.spec?.outcomes.hit?.damage).toEqual([{ ...amount, type: 'fire' }]);
    expect(quickDamageParts(action.damage)).toEqual([{ ...amount, type: 'fire' }]);
  });
});
