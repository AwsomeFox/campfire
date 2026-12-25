/** A shared recap while it loads. What a dead link shows is tested in the browser by `shared-recap-invalid-link`. */
import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { Route, Routes } from 'react-router-dom';
import '../../src/i18n';
import SharedRecapPage from '../../src/features/sessions/SharedRecapPage';
import { refuse, renderAs, serve } from './support/appServer';
import { deferred } from './support/browserStubs';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test('the wait is announced politely, and the announcement goes away with it', async () => {
  const answer = deferred<Response>();
  serve({ 'GET /shared/recaps/abc': () => answer.promise });
  renderAs(null, <Routes><Route path="/share/:token" element={<SharedRecapPage />} /></Routes>, '/share/abc');
  const wait = screen.getByText('Loading recap…');
  expect(wait.getAttribute('role')).toBe('status');
  expect(wait.getAttribute('aria-live')).toBe('polite');

  answer.resolve(refuse(404));
  expect(await screen.findByTestId('shared-recap-unavailable')).toBeTruthy();
  expect(screen.queryByText('Loading recap…')).toBeNull();
});
