/** Jumping to something in the fight page's side panel, on a computer that is slow to show it. */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { REVEAL_COCKPIT_PANEL_EVENT, revealCockpitPanel } from '../../src/features/encounters/vtt/revealCockpitPanel';

let frames: FrameRequestCallback[] = [];
const nextFrame = () => frames.splice(0).forEach((run) => run(0));

beforeEach(() => {
  frames = [];
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((run) => frames.push(run));
  document.body.innerHTML = '<div id="panel" hidden><div id="target" tabindex="-1"></div></div>';
});
afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

test('waits until the panel shows', () => {
  const asked = vi.fn();
  window.addEventListener(REVEAL_COCKPIT_PANEL_EVENT, asked, { once: true });
  const then = vi.fn();
  revealCockpitPanel('target', then);
  expect(asked).toHaveBeenCalledTimes(1);
  nextFrame();
  nextFrame();
  expect(then).not.toHaveBeenCalled();
  document.getElementById('panel')!.hidden = false;
  nextFrame();
  nextFrame();
  expect(then).toHaveBeenCalledTimes(1);
});

test('does nothing when the panel stays hidden, because the person chose another tab', () => {
  const then = vi.fn();
  revealCockpitPanel('target', then);
  for (let i = 0; i < 100; i += 1) nextFrame();
  expect(then).not.toHaveBeenCalled();
  expect(frames).toHaveLength(0);
});
