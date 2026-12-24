import { expect, test } from '@playwright/test';
import { aiTableLayout, STORY_SHARE } from '../../src/features/ai-dm/useAiTableLayout';

const roomy = { windowPx: 900, visiblePx: 900, topPx: 60, tabbarPx: 0, otherPx: 160, typingInAlerts: false, needPx: 0 };

test.describe('AI table layout', () => {
  test('gives the story its share and the alerts what is left', () => {
    expect(aiTableLayout(roomy)).toMatchObject({
      keyboardUp: false,
      heightPx: 840,
      storyMinPx: 900 * STORY_SHARE,
      alertsMaxPx: 840 - 360 - 160,
    });
  });

  test('stops above the tab bar, and above a keyboard that covers it', () => {
    const phone = { ...roomy, windowPx: 812, visiblePx: 812, topPx: 100, tabbarPx: 64 };
    expect(aiTableLayout(phone).heightPx).toBe(812 - 64 - 100);
    const typing = aiTableLayout({ ...phone, visiblePx: 476 });
    expect(typing.keyboardUp).toBe(true);
    expect(typing.heightPx).toBe(476 - 100);
    expect(typing.storyMinPx).toBe(Math.ceil(476 * STORY_SHARE));
  });

  test('browser chrome sliding in is not a keyboard', () => {
    expect(aiTableLayout({ ...roomy, visiblePx: 844 }).keyboardUp).toBe(false);
  });

  test('never squeezes a decision to nothing: the page scrolls instead', () => {
    const cramped = { ...roomy, windowPx: 500, visiblePx: 500, topPx: 200 };
    const layout = aiTableLayout(cramped);
    expect(layout.storyMinPx).toBe(200);
    // whatever the first line and the buttons of what is waiting measure
    expect(aiTableLayout({ ...cramped, needPx: 131.4 }).alertsMaxPx).toBe(132);
    expect(aiTableLayout({ ...cramped, typingInAlerts: true }).alertsMaxPx).toBeGreaterThan(layout.alertsMaxPx);
  });
});
