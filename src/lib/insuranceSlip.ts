// Property insurance printed at a tenth of the stated rate. Shared by the Cost Study Repricer and the Farm Cost Planner
// (keep the two copies identical).
//
// From 2015 to 2024 many UC studies state property insurance as a percent of average value (0.843, 0.846, 0.886, 0.710)
// and charge a tenth of it in every table: the 2024 Sacramento Valley almond study states ".710 percent" (page 11) and
// prints $21 per acre of property insurance beside $290 of property taxes at 1 percent, which is 0.071 percent. The tools
// charge the stated rate, keeping the printed figure as the original, but only where the study's own rows show the slip.
import type { ParsedStudy } from '../data/studySchema';

export interface InsuranceSlip {
  statedPct: number;          // the rate the text states, percent of average value
  chargedPct: number;         // the rate the tables charge, a tenth of it
  taxPct: number | null;      // the property tax rate, to check each printed insurance amount against the taxes beside it
  page: number; quote: string;
  rows: number;               // equipment and investment rows that all show the tenth
}

const near = (a: number, b: number) => Math.abs(a - b) <= Math.max(1, Math.abs(b) * 0.02);

/** The slip, when every equipment and investment row charges a tenth of the stated rate on its average value and at least
 *  three rows are large enough that a tenth cannot be rounding. A stated rate above 2 percent is not taken at its word:
 *  the 2011 table olive study writes "7.75%" (page 8) and charges 0.775 percent, so its text, not its tables, is off. */
export function insuranceSlip(s: Pick<ParsedStudy, 'method' | 'equipment' | 'investments'>): InsuranceSlip | null {
  const stated = s.method.insuranceRatePct;
  if (!stated || !(stated.value > 0) || stated.value > 2) return null;
  const rows = [...s.equipment, ...s.investments].filter(e => e.price > 0 && e.insurance > 0);
  const want = (e: typeof rows[number]) => (e.price + e.salvageValue) / 2 * stated.value / 100;
  if (rows.filter(e => want(e) / 10 >= 5).length < 3 || !rows.every(e => near(want(e) / 10, e.insurance))) return null;
  return { statedPct: stated.value, chargedPct: stated.value / 10, taxPct: s.method.propertyTaxRatePct?.value ?? null, page: stated.page, quote: stated.quote, rows: rows.length };
}

/** A printed insurance amount at the stated rate. Insurance and property taxes are charged on the same average values, so
 *  the property taxes printed beside it confirm the tenth (taxes x charged rate / tax rate). Within rounding (3 percent)
 *  the amount at the stated rate is taxes x stated rate / tax rate, which does not multiply the printed rounding by ten;
 *  within 8 percent (a few items carry taxes but no insurance, or the reverse) it is ten times the printed amount, as the
 *  rate is a tenth. Null when there are no taxes to check against or they do not confirm the tenth. */
export function atStatedRate(slip: InsuranceSlip, insurance: number, taxes: number | null | undefined): { value: number; taxes: number; from: 'taxes' | 'tenfold' } | null {
  if (!slip.taxPct || taxes == null || !(taxes >= 0)) return null;
  const charged = taxes * slip.chargedPct / slip.taxPct, off = Math.abs(insurance - charged);
  if (off <= Math.max(0.6, charged * 0.03)) return { value: taxes * slip.statedPct / slip.taxPct, taxes, from: 'taxes' };
  if (off <= Math.max(1, charged * 0.08)) return { value: insurance * slip.statedPct / slip.chargedPct, taxes, from: 'tenfold' };
  return null;
}

/** A percent with as many decimals as it needs, at least three: 0.710, 0.071, 0.0843. */
export function slipPct(x: number): string {
  let d = 3;
  while (d < 6 && Math.abs(Number(x.toFixed(d)) - x) > 1e-9) d++;
  return x.toFixed(d);
}

/** Dollars as printed: whole when whole or large, else with cents ($15.71). */
export const slipMoney = (n: number) => (Math.abs(n) >= 100 || Math.abs(n - Math.round(n)) < 0.005 ? `$${Math.round(n).toLocaleString('en-US')}` : `$${n.toFixed(2)}`);
/** A tax rate as written: 1, 1.1. */
const plainPct = (x: number) => `${Number(x.toFixed(4))}`;

/** The plain note: "The study prints $21, which is 0.071 percent of average value; its text states 0.710 percent (page 11).
 *  Charged at the stated rate: $206." with how the amount was worked out. */
export function slipNote(slip: InsuranceSlip, printed: number, value: number, how: string): string {
  return `The study prints ${slipMoney(printed)}, which is ${slipPct(slip.chargedPct)} percent of average value; its text states ${slipPct(slip.statedPct)} percent (page ${slip.page}). Charged at the stated rate: ${slipMoney(value)} (${how}).`;
}

/** How a line was put at the stated rate: from the property taxes beside it, or ten times the printed amount. */
export const fromTaxes = (slip: InsuranceSlip, fix: { taxes: number; from: 'taxes' | 'tenfold' }, printed: number) => fix.from === 'taxes'
  ? `${slipMoney(fix.taxes)} property taxes at ${plainPct(slip.taxPct ?? 0)} percent x ${slipPct(slip.statedPct)} / ${plainPct(slip.taxPct ?? 0)}`
  : `${slipMoney(printed)} x ${slipPct(slip.statedPct)} / ${slipPct(slip.chargedPct)}; the ${slipMoney(fix.taxes)} of property taxes beside it confirm the tenth`;
