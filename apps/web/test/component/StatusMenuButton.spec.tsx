/**
 * Keys pressed right after the menu opens (#2467). Each one goes to whatever has the focus at
 * that moment, so the menu must take the focus with the key that opened it, not a frame later.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { StatusMenuButton } from '../../src/components/StatusMenuButton';

// No frame ever comes: the keys are faster.
beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', () => 0);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test('open, down, Enter saves the next choice without waiting for a frame', () => {
  const onSelect = vi.fn();
  render(
    <StatusMenuButton
      triggerLabel="Who can see it"
      value="private"
      options={[{ value: 'private', label: 'Private' }, { value: 'dm', label: 'DM' }, { value: 'party', label: 'Party' }]}
      onSelect={onSelect}
    />,
  );
  const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key });
  screen.getByRole('button', { name: 'Who can see it' }).focus();
  press('ArrowDown');
  expect(document.activeElement).toBe(screen.getByRole('option', { name: /Private/ }));
  press('ArrowDown');
  press('Enter');
  expect(onSelect).toHaveBeenCalledExactlyOnceWith('dm');
});
