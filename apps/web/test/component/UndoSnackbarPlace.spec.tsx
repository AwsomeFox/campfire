/**
 * Where the "Undo" bar stands (#794): it clears the phone's page strip and the keyboard from its
 * first picture on. The sums are in e2e/tests/undo-snackbar-layout.unit.spec.ts and the real
 * picture is in e2e/tests/undo-snackbar-mobile.spec.ts. Replaced checks of the source text (#2327).
 */
import { useEffect } from 'react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { useUndoSnackbarChrome } from '../../src/components/useUndoSnackbarChrome';

const placed = () => ['--cf-tabbar-content-height', '--cf-keyboard-inset'].map((name) => document.documentElement.style.getPropertyValue(name));

let frames: FrameRequestCallback[];
let stripHeight: number;
beforeEach(() => {
  frames = [];
  stripHeight = 48;
  vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => frames.push(frame));
  vi.stubGlobal('cancelAnimationFrame', () => { frames = []; });
  vi.stubGlobal('visualViewport', Object.assign(new EventTarget(), { height: window.innerHeight, offsetTop: 0 }));
  const strip = document.createElement('nav');
  strip.className = 'cf-tabbar';
  strip.getBoundingClientRect = () => ({ height: stripHeight }) as DOMRect;
  document.body.append(strip);
});
afterEach(() => {
  cleanup();
  document.querySelector('.cf-tabbar')!.remove();
  vi.unstubAllGlobals();
});

function Bar() {
  useUndoSnackbarChrome();
  return null;
}
/** Notes the place at the moment of the first picture: before any effect that runs after painting. */
function FirstPicture({ note }: { note: (place: string[]) => void }) {
  useEffect(() => note(placed()), [note]);
  return null;
}

test('the place is right in the first picture', () => {
  const note = vi.fn();
  render(<><FirstPicture note={note} /><Bar /></>);
  expect(note).toHaveBeenCalledWith(['48px', '0px']);
});

test('it follows the keyboard, once for each picture however often the window reports', () => {
  render(<Bar />);
  Object.assign(window.visualViewport!, { height: window.innerHeight - 300, offsetTop: 20 });
  stripHeight = 0;
  for (const type of ['resize', 'scroll', 'scroll']) window.visualViewport!.dispatchEvent(new Event(type));
  window.dispatchEvent(new Event('resize'));
  expect(placed()).toEqual(['48px', '0px']);
  expect(frames).toHaveLength(1);
  frames[0]!(0);
  expect(placed()).toEqual(['0px', '280px']);
});

test('with two bars, the place stays until the second one is gone', () => {
  const first = render(<Bar />);
  const second = render(<Bar />);
  first.unmount();
  expect(placed()).toEqual(['48px', '0px']);
  second.unmount();
  expect(placed()).toEqual(['', '']);
  // The hidden element that measures the edge of the phone is used again, not added again.
  expect(document.querySelectorAll('[data-cf-safe-area-probe]')).toHaveLength(1);
});
