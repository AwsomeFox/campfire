/**
 * The connect command on the API tokens page has to work once a real token is
 * put in place of <TOKEN> (issue #2233). It used to leave out `Bearer`, so
 * following its own instructions always ended in a 401.
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import '../../src/i18n';

vi.mock('../../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/api')>();
  return { ...actual, api: { ...actual.api, get: vi.fn(async () => []) } };
});

import { TokensCard } from '../../src/features/admin/TokensCard';

afterEach(cleanup);

test('the standing connect command sends the token as a Bearer credential', async () => {
  render(<TokensCard />);
  const command = await screen.findByText(/^claude mcp add/);
  expect(command.textContent).toBe(
    `claude mcp add --transport http campfire ${window.location.origin}/mcp --header "Authorization: Bearer <TOKEN>"`,
  );
});
