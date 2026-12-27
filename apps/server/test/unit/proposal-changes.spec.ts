import { proposalChanges, proposalOnto } from '@campfire/schema';

/** What a DM is shown, and what is written onto a newer state (issue #2564). */
describe('proposalChanges and proposalOnto', () => {
  const base = {
    notes: 'Tall.',
    skills: { Arcana: 'expert', Stealth: 'trained' },
    resistances: ['fire', 'cold'],
    actions: [{ name: 'Claw', damage: '1d4' }, { name: 'Claw', damage: '1d6' }, { name: 'Bite', damage: '1d8' }],
    stats: { STR: 8, DEX: 14 },
    hpCurrent: 10,
    hpMax: 20,
  };

  it('names only what changes, entry by entry', () => {
    expect(
      proposalChanges(base, {
        notes: 'Tall.',
        skills: { stealth: 'expert', Nature: 'trained' },
        resistances: ['cold', 'acid'],
        stats: { str: 8, dex: 16 },
        reward: '1 gp',
      }),
    ).toEqual([
      { field: 'skills', entry: 'Arcana', before: 'expert', after: undefined },
      { field: 'skills', entry: 'Stealth', before: 'trained', after: 'expert' },
      { field: 'skills', entry: 'Nature', before: undefined, after: 'trained' },
      { field: 'resistances', entry: 'fire', before: 'fire', after: undefined },
      { field: 'resistances', entry: 'acid', before: undefined, after: 'acid' },
      { field: 'stats', entry: 'DEX', before: 14, after: 16 },
      { field: 'reward', before: undefined, after: '1 gp' },
    ]);
  });

  it('takes entries with the same name together', () => {
    const [claw, ...rest] = proposalChanges(base, { actions: [base.actions[0], base.actions[2]] });
    expect(rest).toEqual([]);
    expect(claw).toEqual({ field: 'actions', entry: 'Claw', before: base.actions.slice(0, 2), after: base.actions[0] });
    const now = { ...base, actions: [...base.actions, { name: 'Tail', damage: '1d10' }] };
    expect(proposalOnto(base, { actions: [base.actions[0], base.actions[2]] }, now)).toEqual({
      update: { actions: [base.actions[0], base.actions[2], now.actions[3]] },
      outdated: [],
    });
  });

  it('a new order is a change of the whole list', () => {
    const actions = [...base.actions].reverse();
    expect(proposalChanges(base, { actions })).toEqual([{ field: 'actions', before: base.actions, after: actions }]);
    expect(proposalOnto(base, { actions }, { ...base, notes: 'x' })).toEqual({ update: { actions }, outdated: [] });
    expect(proposalOnto(base, { actions }, { ...base, actions: base.actions.slice(1) }).outdated).toEqual(['actions']);
  });

  it('writes only the changes, and nothing that is so already', () => {
    const now = { ...base, notes: 'Short.', hpCurrent: 3, skills: { ...base.skills, Stealth: 'expert' } };
    expect(proposalOnto(base, { notes: 'Tall.', skills: { Arcana: 'master', Stealth: 'expert' }, stats: { DEX: 16 } }, now)).toEqual({
      update: { skills: { Arcana: 'master', Stealth: 'expert' }, stats: { DEX: 16 } },
      outdated: [],
    });
    expect(proposalOnto(base, { hpMax: 30 }, now).outdated).toEqual(['hpCurrent']);
  });

  it('a number that is as suggested already may be another change', () => {
    expect(proposalOnto(base, { hpMax: 30, stats: { DEX: 16 } }, { ...base, hpMax: 30, stats: { STR: 8, DEX: 16 } }).outdated).toEqual(['hpMax', 'stats: DEX']);
  });

  it('so may an entry with a value that is gone, but not a word', () => {
    const { Arcana: _gone, ...skills } = base.skills;
    const now = { ...base, skills, resistances: ['cold'], actions: base.actions.slice(1) };
    const sent = { skills: { Stealth: 'trained', Nature: 'expert' }, resistances: ['cold'], actions: [{ name: 'Talon', damage: '1d4' }, ...base.actions.slice(1)] };
    expect(proposalOnto(base, sent, now)).toEqual({ update: { skills: { ...skills, Nature: 'expert' }, actions: [...now.actions, sent.actions[0]] }, outdated: ['skills: Arcana', 'actions: Claw'] });
  });
});
