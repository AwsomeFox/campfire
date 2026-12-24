/** Issue #2229: an ability score the source did not have must look unset, not like a 10. */
import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { CombatantStatblock } from '@campfire/schema';
import '../../src/i18n';
import { CombatantStatblockEditor } from '../../src/features/encounters/CombatantStatblockEditor';

afterEach(cleanup);

test('missing ability scores are blank, stay unset when left alone, and can be set and cleared', () => {
  let current = CombatantStatblock.parse({ abilityScores: { DEX: 14 } });
  const onChange = vi.fn();
  function Harness() {
    const [value, setValue] = useState(current);
    current = value;
    return <CombatantStatblockEditor value={value} onChange={(next) => { onChange(); setValue(next); }} ruleSystem="dnd5e" />;
  }
  render(<Harness />);
  const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
  expect([field('STR').value, field('DEX').value]).toEqual(['', '14']);

  fireEvent.focus(field('STR'));
  fireEvent.blur(field('STR'));
  expect(onChange).not.toHaveBeenCalled();
  expect(field('STR').value).toBe('');

  fireEvent.change(field('STR'), { target: { value: '18' } });
  expect(current.abilityScores).toEqual({ STR: 18, DEX: 14 });
  fireEvent.change(field('STR'), { target: { value: '' } });
  fireEvent.blur(field('STR'));
  expect(current.abilityScores).toEqual({ DEX: 14 });
  expect(field('STR').value).toBe('');
});
