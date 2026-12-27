import { keepUnnamedEntries } from '../../src/modules/characters/sheet-entries';

describe('keepUnnamedEntries', () => {
  const sword = { name: 'Sword', damage: '1d8' };
  const club = { name: 'Club', damage: '1d4' };

  it('counts each sent entry once, because two attacks may have the same name', () => {
    const second = { ...sword, damage: '1d10' };
    const sent = { ...sword, damage: '2d6' };
    expect(keepUnnamedEntries({ actions: [sword, club, second] }, { actions: [sent] })).toEqual({ actions: [sent, club, second] });
  });

  it('leaves out fields that are neither sent nor removed, and everything that is no list', () => {
    expect(keepUnnamedEntries({ actions: [sword], skills: { Arcana: 'expert' }, notes: 'Old' }, { notes: 'New' })).toEqual({ notes: 'New' });
  });

  it('puts a sent entry in for one that is removed under the same name', () => {
    expect(keepUnnamedEntries({ actions: [sword, club] }, { actions: [{ name: 'Sword' }] }, [{ field: 'actions', name: 'sword' }])).toEqual({
      actions: [club, { name: 'Sword' }],
    });
  });

  it('survives what an AI may send before it is checked', () => {
    expect(keepUnnamedEntries({ actions: [sword] }, { actions: null }, [null as never])).toEqual({ actions: [sword] });
  });

  it('keeps what is spent of a spell slot level that does not say it, and survives a level that is no object', () => {
    const spellSlots = { 1: { max: 4, used: 3 } };
    expect(keepUnnamedEntries({ spellSlots }, { spellSlots: { 1: { max: 2 }, 3: { max: 1 }, 4: null } })).toEqual({
      spellSlots: { 1: { max: 2, used: 2 }, 3: { max: 1, used: 0 }, 4: null },
    });
  });
});
