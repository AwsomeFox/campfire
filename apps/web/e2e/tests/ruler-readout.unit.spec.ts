/**
 * VTT ruler readout units (issue #477).
 *
 * Square grids label cells "sq"/"squares"; hex grids use "hex"/"hexes" for both
 * pointy-top and flat-top orientations. Real-world distance still flows through
 * adapter-configured gridScale + gridUnit.
 */
import { expect, test } from '@playwright/test';
import { enText as t } from '../lib/enText';
import {
  formatRulerReadout,
  measureToolHelp,
  rulerDistanceFeet,
} from '../../src/features/encounters/rulerReadout';

const BASE = {
  cells: 2.4,
  scale: 5,
  gridUnit: 'ft',
} as const;

test.describe('ruler readout units (issue #477)', () => {
  test('square grid labels', () => {
    expect(rulerDistanceFeet(2.4, 5)).toBe(12);
    expect(rulerDistanceFeet(2.6, 5)).toBe(13);
    expect(rulerDistanceFeet(0.4, 5)).toBe(2);
    expect(formatRulerReadout(t, { ...BASE, gridType: 'square' }, 'display')).toBe('2.4 sq · 12 ft');
    expect(formatRulerReadout(t, { ...BASE, gridType: 'square' }, 'announce')).toBe('2.4 squares · 12 ft');
    expect(measureToolHelp(t, 'square')).toBe('Click-drag to measure distance in squares');
  });

  test('pointy-top hex grid labels', () => {
    expect(formatRulerReadout(t, { ...BASE, gridType: 'hex', hexOrientation: 'pointy' }, 'display')).toBe(
      '2.4 hex · 12 ft',
    );
    expect(formatRulerReadout(t, { ...BASE, gridType: 'hex', hexOrientation: 'pointy' }, 'announce')).toBe(
      '2.4 hexes · 12 ft',
    );
    expect(measureToolHelp(t, 'hex')).toBe('Click-drag to measure distance in hexes');
  });

  test('flat-top hex grid labels match pointy-top copy', () => {
    expect(formatRulerReadout(t, { ...BASE, gridType: 'hex', hexOrientation: 'flat' }, 'display')).toBe(
      '2.4 hex · 12 ft',
    );
    expect(formatRulerReadout(t, { ...BASE, gridType: 'hex', hexOrientation: 'flat' }, 'announce')).toBe(
      '2.4 hexes · 12 ft',
    );
  });

  test('custom adapter units pass through unchanged', () => {
    expect(
      formatRulerReadout(t, { cells: 1, scale: 2, gridUnit: 'm', gridType: 'hex' }, 'display'),
    ).toBe('1.0 hex · 2 m');
  });
});
