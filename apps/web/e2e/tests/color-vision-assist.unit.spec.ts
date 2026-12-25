/**
 * Color-vision-assist mode (issue #1942): non-color channels layered onto the
 * existing color-only combat indicators — token identity, HP danger escalation,
 * current-turn marker, crit/fumble overlay.
 *
 * Only the pure helpers are here. That the marks appear when the preference is on, and only
 * then, is in test/component: RunSessionPage.liveFight, CombatantRow, DiceRollOverlay and
 * PreferencesPage.
 */
import { expect, test } from '@playwright/test';
import { simulateColorVision } from '../../src/app/accentPalette';
import type { ColorVisionSim } from '../../src/app/accentPalette';
import {
  TOKEN_COLOR_RAMP,
  TOKEN_IDENTITY_SHAPES,
  TOKEN_IDENTITY_SHAPE_CLIP_PATH,
  tokenIdentityColor,
  tokenIdentityShape,
} from '../../src/features/encounters/tokenIdentity';
import { hpTone, hpToneGlyph } from '../../src/components/ui';

const CVD: ColorVisionSim[] = ['protanopia', 'deuteranopia', 'tritanopia'];

test.describe('token identity shape (issue #1942)', () => {
  test('is deterministic per combatantId — same combatant always yields the same shape', () => {
    for (const id of [1, 2, 3, 12, 13, 41, 999, -7]) {
      const first = tokenIdentityShape(id);
      const second = tokenIdentityShape(id);
      expect(first).toBe(second);
      expect(TOKEN_IDENTITY_SHAPES).toContain(first);
    }
  });

  test('every shape has a clip-path — no shape renders as a blank badge', () => {
    for (const shape of TOKEN_IDENTITY_SHAPES) {
      expect(TOKEN_IDENTITY_SHAPE_CLIP_PATH[shape]).toMatch(/circle|inset|polygon/);
    }
  });

  test('adjacent ramp entries always get a different shape — the property the CVD guard below relies on', () => {
    // 12 ramp entries mod 4 shapes guarantees every consecutive pair differs (N and N+1
    // can only share a residue mod k when k divides 1, impossible for k > 1). This is
    // what actually protects two color-adjacent identities from collapsing together —
    // the (shape, simulated-color) tuple below can only match if BOTH halves match, and
    // this test pins that the shape half never does for a neighbouring ramp entry.
    for (let i = 0; i < TOKEN_COLOR_RAMP.length; i += 1) {
      const a = tokenIdentityShape(i);
      const b = tokenIdentityShape((i + 1) % TOKEN_COLOR_RAMP.length);
      expect(a, `ramp[${i}] vs ramp[${(i + 1) % TOKEN_COLOR_RAMP.length}]`).not.toBe(b);
    }
  });

  test('CVD guard: no two ADJACENT ramp entries share a (shape, simulated-color) tuple under any deficiency', () => {
    // Mirrors accent-palette.unit.spec.ts's CVD-guard pattern (issue #795): assign
    // each of the 12 ramp colors the same shape a combatant at that index would get
    // (tokenIdentityColor/tokenIdentityShape both key off `combatantId % ramp.length`),
    // then confirm adjacent ramp entries never collapse to the identical
    // (shape, simulated-color) tuple — the exact regression issue #1942 exists to close.
    for (const sim of CVD) {
      const tuples = TOKEN_COLOR_RAMP.map((_, index) => {
        const combatantId = index; // tokenIdentityColor(index) === TOKEN_COLOR_RAMP[index] for index < ramp.length
        expect(tokenIdentityColor(combatantId)).toBe(TOKEN_COLOR_RAMP[index]);
        return {
          shape: tokenIdentityShape(combatantId),
          color: simulateColorVision(TOKEN_COLOR_RAMP[index], sim),
        };
      });
      for (let i = 0; i < tuples.length; i += 1) {
        const a = tuples[i];
        const b = tuples[(i + 1) % tuples.length];
        const collides = a.shape === b.shape && a.color === b.color;
        expect(collides, `ramp[${i}] vs ramp[${(i + 1) % tuples.length}] under ${sim}`).toBe(false);
      }
    }
  });
});

test.describe('HP danger glyph (issue #1942)', () => {
  test('crit and low each get a distinct glyph; healthy gets none', () => {
    expect(hpToneGlyph('crit')).toBe('▲▲');
    expect(hpToneGlyph('low')).toBe('▲');
    expect(hpToneGlyph('')).toBeNull();
  });

  test('glyph tracks the same threshold table hpTone uses — no drift between the two', () => {
    expect(hpToneGlyph(hpTone(10, 100))).toBe('▲▲'); // 10% — critical
    expect(hpToneGlyph(hpTone(40, 100))).toBe('▲'); // 40% — low
    expect(hpToneGlyph(hpTone(80, 100))).toBeNull(); // 80% — healthy
  });
});
