/**
 * A dialog and the page behind it (#791): while it is open nothing behind it can be reached, also
 * when a second dialog opens on top. That it is drawn above the phone's bars is in
 * e2e/tests/dialog-layering.spec.ts. Replaced checks of the source text (#2327).
 */
import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, expect, test } from 'vitest';
import '../../src/i18n';
import { AnnounceProvider } from '../../src/components/Announcer';
import { ConfirmDialog } from '../../src/components/ConfirmDialog';
import { Dialog } from '../../src/components/ui';
import { installBrowserStubs } from './support/browserStubs';

beforeAll(installBrowserStubs);
afterEach(cleanup);

function Page() {
  const [edit, setEdit] = useState(false);
  const [sure, setSure] = useState(false);
  return (
    <AnnounceProvider>
      <aside {...{ inert: '' }} data-testid="asleep" />
      <main>
        <button type="button" onClick={() => setEdit(true)}>Edit</button>
        {edit && (
          <Dialog title="Editor" ariaLabel="Editor" onBackdropClick={() => setEdit(false)}>
            <button type="button" onClick={() => setSure(true)}>Delete</button>
          </Dialog>
        )}
        {sure && <ConfirmDialog title="Sure?" body="" confirmLabel="Yes" onConfirm={() => setSure(false)} onCancel={() => setSure(false)} />}
      </main>
    </AnnounceProvider>
  );
}
const reachable = (el: Element) => el.closest('[inert]') === null;
const button = (name: string) => screen.getByText(name, { selector: 'button' });

test('only the dialog on top can be reached, and closing it gives back exactly what it took', () => {
  render(<Page />);
  const edit = button('Edit');
  const live = screen.getByTestId('app-announcer-polite');
  edit.focus();
  fireEvent.click(edit);
  expect(screen.getByRole('dialog').closest('.dialog-backdrop')!.parentElement).toBe(document.body);
  expect([reachable(edit), reachable(button('Delete')), reachable(live)]).toEqual([false, true, true]);

  button('Delete').focus();
  fireEvent.click(button('Delete'));
  expect(button('Yes').closest('.dialog-backdrop')!.parentElement).toBe(document.body);
  expect([reachable(edit), reachable(button('Delete')), reachable(button('Yes')), reachable(live)]).toEqual([false, false, true, true]);

  fireEvent.click(button('Yes'));
  expect([reachable(edit), reachable(button('Delete'))]).toEqual([false, true]);
  expect(document.activeElement).toBe(button('Delete'));

  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(reachable(edit)).toBe(true);
  expect(document.activeElement).toBe(edit);
  // This part of the page was switched off before the dialog came, and stays so.
  expect(reachable(screen.getByTestId('asleep'))).toBe(false);
});
