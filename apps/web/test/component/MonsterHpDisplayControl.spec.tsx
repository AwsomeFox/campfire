/**
 * How the DM chooses what players see of a monster's HP (issue #1925).
 *
 * Each choice is saved at once and changes what every player receives. So moving over the
 * options with the arrow keys must save nothing: on the way from "band" to "hidden" the real
 * numbers would otherwise reach the players for a moment.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import '../../src/i18n';
import { MonsterHpDisplayControl } from '../../src/features/encounters/MonsterHpDisplayControl';

afterEach(cleanup);

function renderControl() {
  const onChange = vi.fn();
  render(<MonsterHpDisplayControl value="band" onChange={onChange} />);
  const [band, exact, hidden] = screen.getAllByRole('radio');
  return { onChange, band: band!, exact: exact!, hidden: hidden! };
}
const checked = () => screen.getAllByRole('radio').map((el) => el.getAttribute('aria-checked'));
const tabStops = () => screen.getAllByRole('radio').map((el) => (el as HTMLButtonElement).tabIndex);

describe('MonsterHpDisplayControl', () => {
  test('arrow keys only move the focus; what is saved, and announced as chosen, stays', () => {
    const { onChange, band, exact, hidden } = renderControl();
    band.focus();
    fireEvent.keyDown(band, { key: 'ArrowRight' });
    fireEvent.keyDown(exact, { key: 'ArrowRight' });

    expect(document.activeElement).toBe(hidden);
    expect(tabStops()).toEqual([-1, -1, 0]);
    expect(checked()).toEqual(['true', 'false', 'false']);
    expect(onChange).not.toHaveBeenCalled();
  });

  test('Enter saves the option you stopped at, and only that one', () => {
    const { onChange, band, exact, hidden } = renderControl();
    fireEvent.keyDown(band, { key: 'ArrowRight' });
    fireEvent.keyDown(exact, { key: 'ArrowRight' });
    fireEvent.keyDown(hidden, { key: 'Enter' });
    expect(onChange.mock.calls).toEqual([['hidden']]);
  });

  test('a click saves at once; a click on the current option saves nothing', () => {
    const { onChange, band, exact } = renderControl();
    fireEvent.click(band);
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(exact);
    expect(onChange.mock.calls).toEqual([['exact']]);
  });
});
