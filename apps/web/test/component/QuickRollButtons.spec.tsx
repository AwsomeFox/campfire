/** Issue #2245: the damage button pairs every amount with its icon, also in right-to-left languages. */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import '../../src/i18n';
import { QuickRollButtons } from '../../src/features/encounters/QuickRollButtons';

afterEach(() => cleanup());

test('the damage label keeps its own left-to-right direction', () => {
  render(
    <div dir="rtl">
      <QueryClientProvider client={new QueryClient()}>
        <QuickRollButtons encounterId={1} actionName="Shortsword" damage="1d6 + 4 Piercing + 5d6 Poison" />
      </QueryClientProvider>
    </div>,
  );
  const label = screen.getByTestId('quick-roll-damage').querySelector('bdi');
  expect(label?.getAttribute('dir')).toBe('ltr');
  expect(label?.textContent).toBe('[1d6+4 ⚔️ + 5d6 🧪]');
});
