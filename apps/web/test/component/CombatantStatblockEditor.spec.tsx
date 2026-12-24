/** Issue #2228: an armor class nobody stated must look unset, not like a 10. */
import { useState } from 'react';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { describe, test, expect, afterEach } from 'vitest';
import { CombatantStatblock } from '@campfire/schema';
import '../../src/i18n';
import { CombatantStatblockEditor } from '../../src/features/encounters/CombatantStatblockEditor';

afterEach(cleanup);

describe('CombatantStatblockEditor armor class', () => {
  test('shows an unset value as blank, and lets it be set and cleared', () => {
    let current = CombatantStatblock.parse({});
    function Harness() {
      const [value, setValue] = useState(current);
      current = value;
      return <CombatantStatblockEditor value={value} onChange={setValue} ruleSystem="dnd5e" />;
    }
    render(<Harness />);
    const input = screen.getByLabelText(/^Armor Class/) as HTMLInputElement;
    expect(input.value).toBe('');

    fireEvent.change(input, { target: { value: '18' } });
    expect(current.ac).toBe(18);

    fireEvent.change(input, { target: { value: '' } });
    fireEvent.blur(input);
    expect(current.ac).toBeNull();
    expect(input.value).toBe('');
  });
});
