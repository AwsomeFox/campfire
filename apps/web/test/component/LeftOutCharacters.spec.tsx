import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import '../../src/i18n';
import { LeftOutCharacters } from '../../src/features/encounters/LeftOutCharacters';

afterEach(cleanup);

const cato = { id: 1, name: 'Cato', status: 'draft' as const };
const dora = { id: 2, name: 'Dora', status: 'draft' as const };

test('"Leave out" covers only the characters it named (issue #2323)', () => {
  const onAdd = vi.fn(async () => {});
  const { rerender } = render(<LeftOutCharacters characters={[cato]} disabled={false} onAdd={onAdd} />);
  fireEvent.click(screen.getByRole('button', { name: 'Leave out' }));
  expect(screen.queryByTestId('left-out-characters')).toBeNull();

  rerender(<LeftOutCharacters characters={[cato, dora]} disabled={false} onAdd={onAdd} />);
  expect(screen.getByTestId('left-out-characters').textContent).toContain('Not in this fight: Dora (draft)');
  fireEvent.click(screen.getByRole('button', { name: 'Add to the fight' }));
  expect(onAdd).toHaveBeenCalledWith([dora]);
});
