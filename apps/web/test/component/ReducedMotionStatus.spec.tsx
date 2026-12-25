/** With reduced motion a status is still said in words (#594). Replaced a check of the source text (#2327). */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, test } from 'vitest';
import '../../src/i18n';
import { AiDmPresenceTag } from '../../src/features/ai-dm/AiDmActivityChip';
import { Skeleton } from '../../src/components/ui';
import { installBrowserStubs, setReducedMotion } from './support/browserStubs';

beforeAll(installBrowserStubs);
afterEach(cleanup);

describe('status without motion', () => {
  test.each([true, false])('the AI table says what it is doing (reduced motion: %s)', (reduced) => {
    setReducedMotion(reduced);
    const { rerender } = render(<AiDmPresenceTag turnActive />);
    expect(screen.getByText(/AI DM is acting…/)).toBeTruthy();
    expect(screen.getByTestId('ai-dm-presence-dot').style.animation !== '').toBe(!reduced);
    rerender(<AiDmPresenceTag turnActive={false} />);
    expect(screen.getByText(/AI DM is at the table/)).toBeTruthy();
    expect(screen.getByTestId('ai-dm-presence-dot').style.animation).toBe('');
  });

  test('a placeholder says that it is loading', () => {
    render(<Skeleton />);
    expect(screen.getByRole('status').textContent).toMatch(/Loading…/);
  });
});
