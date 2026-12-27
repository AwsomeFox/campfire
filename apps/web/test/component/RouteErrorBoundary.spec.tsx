/** A page that crashed must not leave its error message on the next page. */
import { useEffect, type ReactElement } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import '../../src/i18n';
import { RouteErrorBoundary } from '../../src/app/RouteErrorBoundary';

// Campfire behind a proxy at /campfire.
vi.mock('../../src/lib/public-base', () => ({ joinPublicBase: (path: string) => `/campfire${path}` }));

const crash = 'Something went wrong on this screen';
const mounted = vi.fn();

function Fight() {
  useEffect(() => { mounted(); }, []);
  return <p>Fight</p>;
}
function Broken(): never {
  throw new Error('broken page');
}

const page = (element: ReactElement) => <RouteErrorBoundary>{element}</RouteErrorBoundary>;
function open(path: string) {
  const router = createMemoryRouter([{
    element: <Outlet />,
    children: [
      { path: '/broken', element: page(<Broken />) },
      { path: '/also-broken', element: page(<Broken />) },
      { path: '/quests', element: page(<p>Quests</p>) },
      { path: '/fights/:id', element: page(<Fight />) },
    ],
  }], { initialEntries: [path] });
  render(<RouterProvider router={router} />);
  return (to: string) => act(() => router.navigate(to));
}

beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test('the message goes away on the next page, and comes back when that one crashes too', async () => {
  const go = open('/quests');
  screen.getByText('Quests');
  await go('/broken');
  screen.getByText(crash);
  await go('/also-broken');
  screen.getByText(crash);
  await go('/quests');
  screen.getByText('Quests');
  expect(screen.queryByText(crash)).toBeNull();
});

test('the way back leads to the first page of Campfire, also when it runs under a subpath', () => {
  open('/broken');
  expect(screen.getByRole('link', { name: 'Back to campaigns' }).getAttribute('href')).toBe('/campfire/');
});

test('a page that works stays as it is when its address changes', async () => {
  const go = open('/fights/1');
  await go('/fights/2');
  screen.getByText('Fight');
  expect(mounted).toHaveBeenCalledTimes(1);
});
