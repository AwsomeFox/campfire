import type { TFunction } from 'i18next';
import type { GridType } from '@campfire/schema';

/** Pointy-top vs flat-top hex overlay (issue #238 / #477). */
export type HexOrientation = 'pointy' | 'flat';

export type RulerReadoutInput = {
  cells: number;
  scale: number;
  gridUnit: string;
  gridType: GridType;
  /** Reserved for future hex geometry; labels are the same for both orientations today. */
  hexOrientation?: HexOrientation;
};

export type RulerReadoutStyle = 'display' | 'announce';


/** Real-world distance from fractional cell count and per-cell scale. */
export function rulerDistanceFeet(cells: number, scale: number): number {
  // Round to two decimals so fractional scales (e.g. 0.5 m/cell) are preserved
  // while whole-number scales still produce an integer in the readout.
  return Math.round(cells * scale * 100) / 100;
}

/**
 * Format a ruler readout using adapter-configured scale + unit (gridScale/gridUnit).
 * Display style uses abbreviated cell units; announce style uses plural words for SR.
 */
export function formatRulerReadout(
  t: TFunction,
  input: RulerReadoutInput,
  style: RulerReadoutStyle = 'display',
): string {
  const { cells, scale, gridUnit, gridType } = input;
  const feet = rulerDistanceFeet(cells, scale);
  return t(`battleMap.ruler.${style}.${gridType}`, { cells: cells.toFixed(1), distance: feet, unit: gridUnit });
}

/** Tooltip / help copy for the measure tool. */
export function measureToolHelp(t: TFunction, gridType: GridType): string {
  return t(`battleMap.tool.measureHelp.${gridType}`);
}
