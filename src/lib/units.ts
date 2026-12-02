import { unitWord } from './cropPrices';

/** A study's unit as the screen says it after "per": "Lb." and "lbs" read lb, "Crtn" and "*cartons" read carton; a unit
 *  that is not a common sale unit ("40 lb box", "bale equivalent") keeps its wording without footnote marks. */
export function unitLabel(raw: string | null | undefined): string | null {
  if (!raw) return null;
  return unitWord(raw) ?? (raw.replace(/\*/g, '').replace(/\.$/, '').trim() || null);
}

/** The unit the establishment sale price is quoted per: the yield label's own "@ $1.50/lb", else the main return line's
 *  unit (the same price), else the unit the yield label counts in ("Tons Per Acre" is ton, "28 Pound Boxes" is box). */
export function saleUnit(yieldLabel: string, mainLineUnit?: string | null): string {
  const priced = yieldLabel.match(/@\s*\$[\d,.]+\s*(?:\/|per\s+)\s*([A-Za-z]+)/i)?.[1];
  const counted = unitWord(yieldLabel.match(/([A-Za-z]+)\s*(?:per|\/)\s*acre/i)?.[1]) ?? yieldLabel.split(/[^A-Za-z]+/).map(unitWord).filter(Boolean).pop();
  return unitLabel(priced) ?? unitLabel(mainLineUnit) ?? counted ?? 'unit';
}
