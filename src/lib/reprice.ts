import type { EstablishmentSource, EstablishmentSummary, EstablishmentTable, EstablishmentTableRow, OperationRow, ParsedStudy } from '../data/studySchema';
import type { Category, CategoryMapping, ColumnKeyEntry, EstablishmentNet, EstablishmentTotalKey, LaborDetail, LaborRates, LaborWage, PublishedPrice, RepriceSettings, RepricedCell, RepricedRow, RepricedTable, Series } from './types';
import { classifyRow, impliedInterest, rowCategory, type CellClass } from './classify';
import { DEFAULT_MAPPING, REPAIRS_SERIES_ID, SEEDS_SERIES_ID } from '../data/mapping';
import { SERIES, latestPeriod, periodKey, ratio, seriesById } from './series';
import { crf } from './crf';
import { publishedNote, publishedPrice, unitWord, type PriceLookup } from './cropPrices';
import postHarvestCreditJson from './postHarvestCredit.json';
import { interestPlan, scaledInterest, seasonInterest, seasonSpan, type InterestPlan } from './seasonInterest';
import { atStatedRate, fromTaxes, insuranceSlip, slipMoney, slipNote, slipPct, type InsuranceSlip } from './insuranceSlip';

/** Studies whose text says post-harvest operations are discounted back to the last harvest month with a negative interest charge,
 *  with the page and sentence (scripts/postHarvestCredit.py reads the study PDFs). */
export const POST_HARVEST_CREDIT: Record<string, { page: number; quote: string }> = postHarvestCreditJson;

export const DEFAULT_SETTINGS: RepriceSettings = { targetPeriod: '', referenceMonth: 6, interestRate: null, capitalRecoveryRate: null, overrides: {}, mapping: DEFAULT_MAPPING };

/** Prefer the establishment table's stated price over the production assumptions. Never invent a missing price. */
export function studySalePrice(study: ParsedStudy | null): number | null {
  if (!study) return null;
  const printed = study.establishment?.table?.yieldRow?.label.match(/\$\s*(\d[\d,]*(?:\.\d+)?)/);
  const value = printed ? Number(printed[1].replace(/,/g, '')) : study.assumptions.pricePerUnit?.value;
  return value != null && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Return line edits live in `settings.overrides` as `ret-<index>:price`, `ret-<index>:quantity` and `ret-<index>:total`. */
export const returnKey = (index: number, field: 'price' | 'quantity' | 'total') => `ret-${index}:${field}`;
/** True for override keys that edit gross returns in the production table (return lines, or the single gross row). */
export const isReturnKey = (key: string) => /^ret-\d+:(price|quantity|total)$/.test(key) || key === 'gross:total' || key === 'gross';

/** The unit the establishment table's yield row counts in, read from its label ("Meat Pounds Per Acre" is lb, "Cartons/Acre" is carton). */
function yieldUnit(study: ParsedStudy): string | null {
  const label = study.establishment?.table?.yieldRow?.label ?? '';
  const before = label.match(/([A-Za-z]+)\s*(?:per|\/)\s*acre/i)?.[1];
  // otherwise the last unit word is the counted thing: "28 Pound Boxes" counts boxes
  return unitWord(before) ?? label.split(/[^A-Za-z]+/).map(unitWord).filter(Boolean).pop() ?? null;
}

/** Labor edits live in `settings.overrides` too: `op-<index>:laborHours` (operator labor hours per acre) and the study-wide
 *  wages `wage:machine` and `wage:general` (dollars per hour, overhead included). Labor dollars stay `op-<index>:labor`. */
export const laborKey = (index: number) => `op-${index}:laborHours`;
/** Machine time edits: `op-<index>:machineHours` (machine hours per acre, the Time column). They ride with the labor edits. */
export const machineKey = (index: number) => `op-${index}:machineHours`;
export const isLaborKey = (key: string) => /^op-\d+:(laborHours|machineHours)$/.test(key) || key === 'wage:machine' || key === 'wage:general';

/** The study's labor rates in study dollars: machine operator and general wages per labor hour, overhead included, and
 *  operator hours per machine hour. */
interface StudyLabor { machine: number; general: number | null; ratio: number; how: LaborRates['how']; overheadPct: number | null; baseMachine: number; baseGeneral: number | null; ratioStated: boolean; matched: number; timed: number }
/** Printed labor is whole dollars (now and then cents) and time two decimals: a fit is within 50 cents plus 1 percent. */
const laborFits = (pred: number, printed: number) => Math.abs(pred - printed) <= 0.5 + 0.01 * Math.max(pred, printed);
/** Which rate reproduces an operation's printed labor from its time column: the machine rate (time x ratio x wage) or the
 *  general rate (time x wage, the time column holding hand-labor hours). Equipment costs on the row break a tie toward machine. */
function laborFit(o: OperationRow, perMachineHr: number, general: number | null): 'machine' | 'general' | null {
  const t = o.timeHrsPerAcre ?? 0, l = o.labor ?? 0;
  if (!(t > 0) || !(l > 0)) return null;
  const m = laborFits(t * perMachineHr, l), g = general != null && laborFits(t * general, l);
  return m && (!g || (o.fuel ?? 0) + (o.lubeRepairs ?? 0) > 0) ? 'machine' : g ? 'general' : null;
}

/** The wages that reproduce the printed labor: the stated wages (overhead added when the study states it apart), else, when
 *  the parsed text gives base wages but no overhead, the whole-percent overhead that reproduces the most rows. Null unless
 *  hours x wage reproduces at least 3 operations and half of those with time and labor: never an unverified wage. */
function studyLabor(study: ParsedStudy): StudyLabor | null {
  const { laborMachineRate: wm, laborNonMachineRate: wg, laborOverheadPct: oh } = study.assumptions;
  if (!(wm?.value && wm.value > 0)) return null;
  const timed = study.costsPerAcre.operations.filter(o => (o.timeHrsPerAcre ?? 0) > 0 && (o.labor ?? 0) > 0);
  const stated = study.method.machineLaborFactor?.value;
  const general = wg?.value && wg.value > 0 ? wg.value : null;
  const count = (ratio: number, mult: number) => timed.filter(o => laborFit(o, wm.value * ratio * mult, general == null ? null : general * mult)).length;
  type Try = { n: number; ratio: number; pct: number | null; how: LaborRates['how'] };
  let best: Try | null = null;
  // No stated ratio: the UC default 1.2 first, then the other ratios studies use.
  for (const ratio of stated ? [stated] : [1.2, 1, 1.1, 1.15, 1.25])
    for (const pct of oh?.value ? [null, oh.value] : [null]) {
      const n = count(ratio, 1 + (pct ?? 0) / 100);
      if (!best || n > best.n) best = { n, ratio, pct, how: pct == null ? 'stated' : 'stated overhead' };
    }
  const enough = (t: Try | null) => !!t && t.n >= 3 && t.n >= 0.5 * timed.length;
  if (!enough(best) && stated && !oh?.value) {
    // The middle of the longest run of percents that reproduce the most rows.
    const counts = Array.from({ length: 71 }, (_, p) => count(stated, 1 + p / 100));
    const max = Math.max(...counts);
    let run: [number, number] = [0, 0];
    for (let p = 0, len = -1; p <= 70; p++) if (counts[p] === max) { let q = p; while (q < 70 && counts[q + 1] === max) q++; if (q - p > len) { run = [p, q]; len = q - p; } p = q; }
    if (max > (best?.n ?? 0)) best = { n: max, ratio: stated, pct: Math.round((run[0] + run[1]) / 2), how: 'inferred overhead' };
  }
  if (!enough(best)) return null;
  const mult = 1 + (best!.pct ?? 0) / 100;
  return { machine: wm.value * mult, general: general == null ? null : general * mult, ratio: best!.ratio, how: best!.how, overheadPct: best!.pct, baseMachine: wm.value, baseGeneral: general, ratioStated: !!stated, matched: best!.n, timed: timed.length };
}

function laborNote(l: StudyLabor, wageWord: string): string {
  const base = l.overheadPct == null ? '' : ` (${money2(l.baseMachine)}${l.baseGeneral != null ? ` and ${money2(l.baseGeneral)}` : ''} as stated, plus ${l.overheadPct} percent overhead${l.how === 'inferred overhead' ? ', the overhead that reproduces the cost table; the parsed study text gives no overhead' : ''})`;
  return `Labor: operator hours x wage reproduces the study's labor on ${l.matched} of ${l.timed} operations with time. Machine operators ${money2(l.machine)} per hour${l.general != null ? `, general labor ${money2(l.general)}` : ''} in the study${base}; operator hours are ${l.ratio} x machine time${l.ratioStated ? '' : ' (the study states no ratio; this one reproduces its labor)'}. ${wageWord}`;
}

/** The study's main crop line: the first return line whose unit matches the establishment yield unit; the first line when
 *  there is no establishment yield to share with. -1 when the study prints no lines, or when the establishment yield is
 *  counted in a unit no line uses (olive oil priced per gallon against a yield in tons): a price per gallon times tons is
 *  meaningless, so the two views keep separate prices. */
export function mainReturnIndex(study: ParsedStudy): number {
  const lines = study.assumptions.returns ?? [];
  if (!lines.length) return -1;
  if (!study.establishment?.table?.yieldRow) return 0;
  const unit = yieldUnit(study);
  return unit ? lines.findIndex(l => unitWord(l.unit) === unit) : -1;
}

/** One sale price shared by the main crop line in the production table and the establishment years' income (yield x price).
 *  The lender's edit of the main line's price wins; `pricePerUnit` is the same price set from the establishment view. Null when unedited. */
export function sharedSalePrice(study: ParsedStudy, settings: Pick<RepriceSettings, 'overrides' | 'pricePerUnit'>): number | null {
  const main = mainReturnIndex(study);
  const edit = main >= 0 ? settings.overrides?.[returnKey(main, 'price')] : undefined;
  const v = edit !== undefined ? edit : settings.pricePerUnit;
  return v != null && Number.isFinite(v) ? v : null;
}

/** The line a commodity's general USDA rule prices: the main crop line, or the first line when the main line is unclear. */
const pricingIndex = (study: ParsedStudy) => (study.assumptions.returns ?? []).length ? Math.max(0, mainReturnIndex(study)) : -1;

/** The USDA price for the sale price shared with the establishment years: the main return line's, or, for a study
 *  without return lines, the establishment yield's unit. Null when USDA prices are off or there is no line to price. */
export function mainPublishedPrice(study: ParsedStudy, settings: Pick<RepriceSettings, 'cropPrices'>, target: string): PriceLookup | null {
  if (!settings.cropPrices) return null;
  const lines = study.assumptions.returns ?? [];
  const main = mainReturnIndex(study);
  if (main >= 0) return publishedPrice(study, lines[main], true, target, settings.cropPrices);
  if (lines.length || !study.establishment?.table?.yieldRow) return null;
  return publishedPrice(study, { name: study.source.commodity, unit: yieldUnit(study) ?? '', price: studySalePrice(study) }, true, target, settings.cropPrices);
}

/** The sale price before any lender edit: the USDA-adjusted price when one applies, else the study's. */
export function defaultSalePrice(study: ParsedStudy | null, settings: Pick<RepriceSettings, 'cropPrices'>, target: string): { price: number; published: PublishedPrice | null } | null {
  if (!study) return null;
  const published = mainPublishedPrice(study, settings, target)?.published ?? null;
  if (published) return { price: published.price, published };
  const price = studySalePrice(study);
  return price == null ? null : { price, published: null };
}

const money2 = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
/** The establishment sale price's USDA note: the study price, the USDA ratio, and the adjusted price. */
function establishmentUsdaNote(study: ParsedStudy, p: PublishedPrice): string {
  const line = study.assumptions.returns?.[mainReturnIndex(study)];
  const text = publishedNote(p, line?.unit ?? yieldUnit(study) ?? 'unit');
  return `Sale price for the establishment years and the main return line: ${text}${p.disclaimers.length ? ` ${p.disclaimers.join(' ')}` : ''} Income lowers the accumulated net cash cost, which is the basis of the recalculated yearly establishment charge.`;
}
function sharedPriceNote(study: ParsedStudy, price: number): string {
  const main = mainReturnIndex(study);
  const line = study.assumptions.returns?.[main];
  if (!line) return `Sale price: your price of ${money2(price)} per unit is used for income in the establishment years (each printed yield x price).`;
  const units = unitWord(line.unit) && yieldUnit(study) && unitWord(line.unit) !== yieldUnit(study) ? ` The return line is priced per ${line.unit} and the establishment yield is counted in ${yieldUnit(study)}; check that the price fits both.` : '';
  return `Shared sale price: your price of ${money2(price)} per ${line.unit} for "${line.name}" (study: ${money2(line.price)}) is used for that return line in mature production and for income in the establishment years (each printed yield x price). Income lowers the accumulated net cash cost, which is the basis of the recalculated yearly establishment charge.${units}`;
}

export interface Factor { seriesId: string | null; indexFrom: number | null; indexTo: number | null; factor: number | null; note: string | null }

const NO_ESTABLISHMENT: EstablishmentSummary = { perennial: false, status: 'none', total: null, annualCharge: null, reason: null };
/** The study's establishment summary; older data without one reads as "no establishment information". */
export const establishmentSummaryOf = (study: ParsedStudy): EstablishmentSummary => study.establishmentSummary ?? NO_ESTABLISHMENT;
const SOURCE_WORDS: Record<EstablishmentSource, string> = { table: 'the establishment table', production: 'the production table', investment: 'the investment table', prose: 'the study text' };
const dollars = (n: number) => `$${Math.round(n).toLocaleString('en-US')}`;
/** Where the study printed its establishment cost, in plain words. */
export const establishmentSource = (total: NonNullable<EstablishmentSummary['total']>) => `printed in ${SOURCE_WORDS[total.source] ?? 'the study'}, page ${total.page}`;
export const NO_ESTABLISHMENT_NOTE = 'This study prints no establishment cost we could find; establishment is not included.';
const ESTABLISHMENT_CPI_NOTE = 'Establishment cost without a usable establishment table is repriced with the CPI (BLS CPI-U, all items).';
const sentence = (s: string) => { const t = s.trim(); return `${t[0].toUpperCase()}${t.slice(1)}${/[.!?"']$/.test(t) ? '' : '.'}`; };
/** Why the study charges no yearly establishment cost (it does not amortize it), as the parser states it; null otherwise. */
const noChargeReason = (e: EstablishmentSummary) => e.status !== 'none' && e.capitalRecovery === null && !e.annualCharge && e.reason?.trim() ? sentence(e.reason) : null;
const hasUsableTable = (study: ParsedStudy) => !!(study.establishment?.table?.years.length && study.establishment.table.rows.length);
const pct = (rate: number) => `${Number((rate * 100).toFixed(3))}%`;
export const NOT_REPRODUCED_NOTE = 'Establishment yearly charge: the study\'s printed charge could not be reproduced from its stated rate and years, so it is adjusted by the CPI instead.';

/** The repriced establishment cost the yearly charge is recalculated from, and the same figure in study dollars. */
interface EstablishmentBasis { original: number; repriced: number; words: string }
/** The UC capital recovery inputs, ready to recalculate the yearly establishment charge, insurance and taxes. */
interface EstablishmentRecalc { basis: EstablishmentBasis; rate: number; years: number; rateSource: 'lender' | 'interest' | 'study' }

/** Establishment-table rows a study may amortize, in order of preference, with their plain words. Labels may be split ("CAS H"). */
const BASIS_ROWS: { test: (r: EstablishmentTableRow) => boolean; words: string }[] = [
  { test: r => r.kind === 'accumulated' && /CAS\s*H/i.test(r.label), words: 'accumulated net cash cost' },
  { test: r => r.kind === 'accumulated', words: 'accumulated net cost' },
  { test: r => r.kind === 'net' && /NET\s*CAS\s*H/i.test(r.label), words: 'net cash cost' },
  { test: r => r.kind === 'total' && /^TOTAL\s*CAS\s*H\s*COS\s*TS?\b/i.test(r.label), words: 'total cash cost' },
  { test: r => r.kind === 'total' && /^TOTAL\s*OPERATING\s*COS\s*TS?\b/i.test(r.label), words: 'total operating cost' },
];
const squash = (s: string) => s.replace(/\s+/g, '').toUpperCase();
const rowWords = (r: EstablishmentTableRow) => BASIS_ROWS.find(b => b.test(r))?.words ?? r.label.replace(/\s+/g, ' ').replace(/\s*(\/\s*ACRE|PER ACRE)\b/i, '').trim().toLowerCase();

/** The establishment-table row the study amortizes at the basis year: the parser's named row, else the preferred row whose
 *  printed value equals the cited establishment total, else the accumulated net cash cost row. -1 when none. */
function basisRow(study: ParsedStudy, est: EstablishmentTable, index: number): number {
  const { basisYear: by, total } = establishmentSummaryOf(study);
  if (by?.row) { const i = est.rows.findIndex(r => squash(r.label) === squash(by.row!)); if (i >= 0) return i; }
  const near = (v: number | null | undefined) => v != null && total != null && Math.abs(v - total.value) <= Math.max(1, 0.005 * Math.abs(total.value));
  for (const b of BASIS_ROWS) { const i = est.rows.findIndex(r => b.test(r) && near(r.values[index])); if (i >= 0) return i; }
  return est.rows.findIndex(BASIS_ROWS[0].test);
}

/** The printed establishment total repriced with the CPI, for a study whose table gives no basis row. */
function printedTotalCell(study: ParsedStudy, F: (c: CellClass) => Factor): RepricedCell | null {
  const t = establishmentSummaryOf(study).total;
  const cls: CellClass = { category: 'establishmentCpi', confidence: 'column' };
  return t ? cellFrom(t.value, cls, F(cls)) : null;
}

/** Tier 1: the establishment-table row the study amortizes, at its amortization year, from the repriced table.
 *  Tier 2: the repriced printed establishment total (including any lender edit). Null when neither is available. */
function establishmentBasis(study: ParsedStudy, settings: RepriceSettings, ref: string, target: string, F: (c: CellClass) => Factor, totalRow: RepricedRow | null): EstablishmentBasis | null {
  const est = study.establishment?.table;
  if (est && hasUsableTable(study)) {
    const by = establishmentSummaryOf(study).basisYear;
    const i = by && by.index >= 0 && by.index < est.years.length ? basisRow(study, est, by.index) : -1;
    if (by && i >= 0) {
      const t = establishmentLayout(study, est, { ...settings, layout: 'establishment' }, ref, target, F);
      const cell = t.rows.find(r => r.id === `e-${i}`)?.cells[`y${by.index + 1}`];
      // A costs-only table amortized net of that year's returns (peppermint): the cited returns come off, not indexed.
      const less = by.lessReturns?.value ?? 0;
      if (cell?.original != null && cell.repriced != null) return { original: cell.original - less, repriced: cell.repriced - less, words: `repriced establishment cost (year ${by.index + 1}, ${rowWords(est.rows[i])}${less ? ` less ${dollars(less)} returns` : ''})` };
    }
  }
  const c = totalRow?.cells.total ?? printedTotalCell(study, F);
  if (c?.original == null || c.repriced == null) return null;
  return { original: c.original, repriced: c.repriced, words: 'repriced establishment cost (printed total)' };
}

function establishmentRecalc(study: ParsedStudy, settings: RepriceSettings, ref: string, target: string, F: (c: CellClass) => Factor, totalRow: RepricedRow | null): EstablishmentRecalc | null {
  const cr = establishmentSummaryOf(study).capitalRecovery;
  if (!cr?.reproduces || !(cr.years.value > 0)) return null;
  const basis = establishmentBasis(study, settings, ref, target, F, totalRow);
  if (!basis) return null;
  // The adopted rate: the lender's capital recovery rate, else the interest rate in use, else the study's.
  const ok = (r: number | null | undefined): r is number => r != null && Number.isFinite(r);
  const rateSource = ok(settings.capitalRecoveryRate) ? 'lender' : ok(settings.interestRate) ? 'interest' : 'study';
  const rate = rateSource === 'lender' ? settings.capitalRecoveryRate! : rateSource === 'interest' ? settings.interestRate! : cr.ratePct.value / 100;
  return { basis, rate, years: cr.years.value, rateSource };
}

/** The yearly establishment charge the UC way: basis x CRF(rate, years), salvage 0. */
function recalculatedCharge(r: EstablishmentRecalc): { value: number; note: string } {
  const basis = Math.max(0, r.basis.repriced);
  const value = basis * crf(r.rate, r.years);
  const clamp = r.basis.repriced < 0 ? ` The ${r.basis.words} is below zero, so it counts as $0.` : '';
  return { value, note: `Recalculated: ${dollars(basis)} ${r.basis.words} x CRF(${pct(r.rate)}, ${r.rateSource === 'lender' ? 'lender rate' : r.rateSource === 'interest' ? 'interest rate in use' : 'study rate'}, ${r.years} years) = ${dollars(value)}.${clamp}` };
}

/** Insurance or property tax on the establishment investment: rate x average value, or the study's per-acre amount scaled
 *  by the change in the basis when the rate is missing or does not reproduce it. The UC studies define average value as
 *  (new cost + salvage value) / 2; the establishment salvage is 0. Insurance the study charges at a tenth of its stated
 *  rate (insuranceSlip.ts) is charged at the stated rate, `stated` set. */
function recalculatedInvestmentCharge(r: EstablishmentRecalc, share: number, ratePct: number | null, what: string, slip: InsuranceSlip | null = null): { value: number; note: string; stated?: boolean } | null {
  const basis = Math.max(0, r.basis.repriced);
  const byRate = ratePct != null ? ratePct / 100 * r.basis.original / 2 : null;
  if (slip && what === 'insurance' && ratePct === slip.statedPct && byRate != null && Math.abs(byRate / 10 - share) <= Math.max(0.6, share * 0.03)) {
    const value = ratePct / 100 * basis / 2;
    return { value, stated: true, note: slipNote(slip, share, value, `${pct(ratePct / 100)} x average value (${dollars(basis)} cost + $0 salvage) / 2; the cost is the ${r.basis.words}`) };
  }
  if (ratePct != null && byRate != null && Math.abs(byRate - share) <= Math.max(1, share * 0.02)) {
    const value = ratePct / 100 * basis / 2;
    return { value, note: `Recalculated: ${pct(ratePct / 100)} ${what} x average value (${dollars(basis)} cost + $0 salvage) / 2 = ${dollars(value)}; the cost is the ${r.basis.words}.` };
  }
  if (!(r.basis.original > 0)) return null;
  const value = share * basis / r.basis.original;
  return { value, note: `Recalculated: ${dollars(share)} study ${what} on establishment x (${dollars(basis)} ${r.basis.words} / ${dollars(r.basis.original)} in the study) = ${dollars(value)}.` };
}

/** The property insurance and property taxes lines among a study's overhead lines (not liability, crop or payroll). */
const INSURANCE_LINE = (d: string) => /insurance/i.test(d) && !/liability|crop|worker|health|auto|vehicle|umbrella|tax|rent/i.test(d);
const TAX_LINE = (d: string) => /\btax/i.test(d) && !/payroll|income|sales|insurance|rent/i.test(d);

const SECTION_LABEL: Record<OperationRow['category'], string> ={ cultural: 'Cultural', harvest: 'Harvest', assessment: 'Assessment', postharvest: 'Postharvest', other: 'Other' };
const round = (n: number | null) => (n == null ? null : Math.round(n));

/** Reference convention: June of the study year, even when its prose names another price month. */
export function referencePeriod(study: ParsedStudy, settings: RepriceSettings): { period: string; note: string } {
  const year = study.source.year ?? study.source.priceYear?.value ?? study.source.indexYear;
  if (!year) throw new Error('This study has no reference year.');
  return { period: periodKey(year, settings.referenceMonth), note: `Reference is month ${settings.referenceMonth} of the ${year} study (June of the study year by convention).` };
}

/** The series and factor for one classified cell. Seeds use the seeds index when present; combined fuel columns use fuels. */
export function factorFor(cls: CellClass, from: string, to: string, mapping: CategoryMapping[], series: Series[]): Factor {
  const map = mapping.find(m => m.category === cls.category);
  let id: string | null = map?.seriesId ?? null;
  if (cls.part === 'seeds' && seriesById(SEEDS_SERIES_ID, series)) id = SEEDS_SERIES_ID;
  if (cls.part === 'repairs' && seriesById(REPAIRS_SERIES_ID, series)) id = REPAIRS_SERIES_ID;
  const tryIds = [id, map?.fallbackSeriesId ?? null, 'bls.cpi'].filter((x): x is string => !!x);
  for (const sid of tryIds) {
    const s = seriesById(sid, series); if (!s) continue;
    const r = ratio(s, from, to); if (!r) continue;
    const notes: string[] = [];
    if (sid !== id) notes.push(`${id} unavailable, ${sid} used`);
    if (!r.from.exact) notes.push(`no ${from} value in ${sid}; ${r.from.period} used`);
    if (!r.to.exact) notes.push(`no ${to} value in ${sid}; ${r.to.period} used`);
    return { seriesId: sid, indexFrom: r.from.value, indexTo: r.to.value, factor: r.factor, note: notes.length ? notes.join('; ') : null };
  }
  return { seriesId: null, indexFrom: null, indexTo: null, factor: null, note: 'no series covers this period' };
}

function cellFrom(original: number | null, cls: CellClass | null, f: Factor | null): RepricedCell {
  const repriced = original == null ? null : f?.factor == null ? original : original * f.factor;
  const cell: RepricedCell = { original, category: cls?.category ?? null, seriesId: f?.seriesId ?? null, indexFrom: f?.indexFrom ?? null, indexTo: f?.indexTo ?? null, factor: f?.factor ?? null, note: f?.note, repriced, overridden: false };
  if (cls?.confidence === 'fallback' && f) cell.fallback = true;
  return cell;
}
const plainCell = (original: number | null, repriced: number | null, category: Category | null = null): RepricedCell => ({ original, category, seriesId: null, indexFrom: null, indexTo: null, factor: original && repriced != null ? repriced / original : null, repriced, overridden: false });
const sumCells = (rows: RepricedRow[], col: string): RepricedCell => plainCell(
  rows.reduce((s, r) => s + (r.cells[col]?.original ?? 0), 0),
  rows.reduce((s, r) => s + (r.cells[col]?.repriced ?? 0), 0));

const PROD_COLUMNS = [
  { key: 'labor', label: 'Labor Cost' }, { key: 'fuelLubeRepairs', label: 'Fuel, Lube & Repairs' }, { key: 'materials', label: 'Material Cost' },
  { key: 'custom', label: 'Custom/Rent' }, { key: 'total', label: 'Total Cost' },
];

/** How this study's interest is charged (seasonInterest.ts interestPlan), checked against its printed interest on its own operation rows. */
export function studyInterestPlan(study: ParsedStudy): InterestPlan {
  const c = study.costsPerAcre;
  const printed = c.operatingInterest?.value ?? impliedInterest(study)?.value ?? null;
  const rate = study.assumptions.operatingInterestRatePct?.value;
  return interestPlan({ monthly: study.monthly, printedInterest: printed, yearlyRate: rate ? rate / 100 : null,
    operating: c.operations.reduce((s, o) => s + (o.totalCost ?? 0), 0), postHarvestCredit: !!POST_HARVEST_CREDIT[study.source.id] });
}

/** Interest on operating capital, the study's way (seasonInterest.ts): each month's cumulative cash operating cost carries the monthly rate, in the
 *  monthly table's own column order (OCT..APR for lettuce, AUG..OCT of the next year for strawberries), through the last month the study charges.
 *  Studies that say so (POST_HARVEST_CREDIT, with their page) then discount post-harvest operations back to that month with a negative charge: each
 *  month after it takes off the monthly rate x the operating cost still to come (almonds 2024 p.10 and its monthly table p.21: 79 through August,
 *  then -6 -5 -4 -1, printed 63). Where that does not reproduce the study's printed interest at its own rate and costs (studyInterestPlan), the
 *  printed interest is scaled by the rate and the operating cost instead, and the note says why. */
export function operatingInterest(study: ParsedStudy, operatingExInterest: number, yearlyRate: number): { value: number; note: string } | null {
  const plan = studyInterestPlan(study);
  const studyRate = study.assumptions.operatingInterestRatePct?.value ?? null;
  if (plan.scaled) {
    const value = scaledInterest(plan.scaled, operatingExInterest, yearlyRate);
    return { value, note: `The study's ${plan.scaled.interest} scaled by the rate ratio (${(yearlyRate * 100).toFixed(2)} over ${studyRate ?? '?'} percent) and by repriced over original operating cost: ${plan.scaled.why}.` };
  }
  const m = study.monthly;
  const season = plan.season;
  const stated = POST_HARVEST_CREDIT[study.source.id];
  const r = season && seasonInterest(season, operatingExInterest, yearlyRate, !!stated);
  if (!m || !season || !r) return null;
  const { from, through } = seasonSpan(season);
  const why = season.basis === 'interest row' ? `, the last month the study's monthly table charges interest` : season.basis === 'harvest' ? ', the last harvest month' : '';
  const creditNote = r.credit > 0 ? ` Post-harvest operations are discounted back to ${through} with a negative interest charge of ${r.credit.toFixed(2)}, as the study states (page ${stated!.page}).` : '';
  return { value: r.value, note: `Recomputed monthly on repriced operating costs from ${from} through ${through}${why}, at ${(yearlyRate * 100).toFixed(2)} percent a year, following the study's monthly table (page ${m.page}).${creditNote}` };
}

export function repriceStudy(study: ParsedStudy, settingsIn: Partial<RepriceSettings> = {}, series: Series[] = SERIES): RepricedTable {
  const settings: RepriceSettings = { ...DEFAULT_SETTINGS, ...settingsIn, mapping: settingsIn.mapping ?? DEFAULT_MAPPING, overrides: settingsIn.overrides ?? {} };
  const ref = referencePeriod(study, settings);
  const target = settings.targetPeriod || latestPeriod(series);
  const F = (cls: CellClass) => factorFor(cls, ref.period, target, settings.mapping, series);
  const est = study.establishment?.table;
  const table = settings.layout !== 'production' && est && est.years.length && est.rows.length
    ? establishmentLayout(study, est, settings, ref.period, target, F, establishmentCharge(study, settings, ref.period, target, F))
    : productionLayout(study, settings, ref.period, target, F);
  return table;
}

function applyOverride(row: RepricedRow, col: string, settings: RepriceSettings) {
  const cell = row.cells[col];
  if (!cell) return;
  cell.autoFactor = cell.factor;
  const factor = settings.factorOverrides?.[`${row.id}:${col}`];
  if (factor !== undefined && Number.isFinite(factor) && factor >= 0 && cell.original != null && cell.original > 0 && (row.kind === 'operation' || row.kind === 'overheadItem')) {
    row.cells[col] = { ...cell, factor, repriced: cell.original * factor, overridden: true, factorOverridden: true };
  }
  const v = settings.overrides[`${row.id}:${col}`] ?? (col === 'total' ? settings.overrides[row.id] : undefined);
  if (v === undefined || !Number.isFinite(v)) return;
  row.cells[col] = { ...row.cells[col], repriced: v, overridden: true, factorOverridden: false, factor: cell.original ? v / cell.original : null };
}

const COST_COLS = ['labor', 'fuelLubeRepairs', 'materials', 'custom'] as const;
export const MACHINE_NOTE = 'Machine time: fuel, lube and repairs are costs per machine hour (the ASABE method the study uses), so an operation with edited machine hours has its repriced fuel, lube and repairs x your hours / the study\'s hours. Where its labor is machine labor, operator labor hours are your machine hours x the study\'s labor factor, unless you typed the labor hours.';
/** A row's repriced total, anchored on its printed total: the printed cells are rounded (and now and then a study's row total
 *  disagrees with its own cells), so the cells' repriced sum is scaled by printed total / printed cells. Every factor at 1
 *  gives the printed total back. A row with no cells keeps its total unrepriced. */
function rowTotal(origTotal: number, cells: Record<string, RepricedCell>): number {
  const orig = COST_COLS.reduce((s, k) => s + (cells[k].original ?? 0), 0);
  const rep = COST_COLS.reduce((s, k) => s + (cells[k].repriced ?? 0), 0);
  return orig !== 0 ? origTotal * rep / orig : origTotal;
}

function productionLayout(study: ParsedStudy, settings: RepriceSettings, ref: string, target: string, F: (c: CellClass) => Factor): RepricedTable {
  const rows: RepricedRow[] = [];
  const ops = study.costsPerAcre.operations;
  const opRows: RepricedRow[] = [];
  const bySection = new Map<OperationRow['category'], RepricedRow[]>();
  // Labor: where operator hours x wage reproduce the printed labor, the lender edits the hours or the wage (indexed by the
  // labor index unless typed) and the labor cost follows; elsewhere only the labor dollars are editable.
  const lab = studyLabor(study);
  const num = (key: string) => { const v = settings.overrides[key]; return v !== undefined && Number.isFinite(v) && v >= 0 ? v : undefined; };
  const fLabor = F({ category: 'labor', confidence: 'column' }).factor ?? 1;
  const wage = (key: LaborWage['key'], rate: number, base: number): LaborWage => ({ key, study: rate, indexed: rate * fLabor, current: num(key) ?? rate * fLabor, edited: num(key) !== undefined, base, overheadPct: lab!.overheadPct });
  const laborRates: LaborRates | null = lab && {
    machine: wage('wage:machine', lab.machine, lab.baseMachine), general: lab.general != null ? wage('wage:general', lab.general, lab.baseGeneral!) : null,
    ratio: lab.ratio, how: lab.how, matched: lab.matched, timed: lab.timed,
    note: laborNote(lab, `Repriced, wages move with the labor index (x ${fLabor.toFixed(3)}); the other operations keep their labor dollars, editable directly.`),
  };
  ops.forEach((o, i) => {
    const c = classifyRow(o);
    const fuelPart = o.fuel ?? 0, repairPart = o.lubeRepairs ?? 0;
    const fFuel = F(c.fuel), fRep = F(c.lubeRepairs);
    const flr: RepricedCell = o.fuel == null && o.lubeRepairs == null ? cellFrom(null, c.fuel, fFuel) : {
      ...cellFrom(fuelPart + repairPart, c.fuel, fFuel),
      parts: [cellFrom(o.fuel, c.fuel, fFuel), cellFrom(o.lubeRepairs, c.lubeRepairs, fRep)],
      repriced: fuelPart * (fFuel.factor ?? 1) + repairPart * (fRep.factor ?? 1),
      seriesId: repairPart > 0 && fRep.seriesId !== fFuel.seriesId ? `${fFuel.seriesId}+${fRep.seriesId}` : fFuel.seriesId,
    };
    if (flr.original) flr.factor = (flr.repriced ?? 0) / flr.original;
    const cells: Record<string, RepricedCell> = {
      labor: cellFrom(o.labor, c.labor, F(c.labor)),
      fuelLubeRepairs: flr,
      materials: cellFrom(o.materials, c.materials, o.materials ? F(c.materials) : null),
      custom: cellFrom(o.customRent, c.customRent, o.customRent ? F(c.customRent) : null),
    };
    const origTotal = o.totalCost ?? COST_COLS.reduce((s, k) => s + (cells[k].original ?? 0), 0);
    cells.total = plainCell(origTotal, rowTotal(origTotal, cells));
    const kind = lab ? laborFit(o, lab.machine * lab.ratio, lab.general) : null;
    const w = kind === 'machine' ? laborRates!.machine : kind === 'general' ? laborRates!.general : null;
    const hours = w ? o.timeHrsPerAcre! * (kind === 'machine' ? lab!.ratio : 1) : null;
    const hoursEdit = w ? num(laborKey(i)) : undefined;
    // Machine time. The UC studies cost equipment the ASABE way (their "Equipment Operating Costs" section: repairs from
    // ASABE repair coefficients and hours of use, fuel and lube from ASABE equations), which makes fuel, lube and repairs
    // costs per machine hour: a row's fuel, lube and repairs scale with its machine hours. Operator labor is machine time x
    // the study's labor factor (method.machineLaborFactor, e.g. "Labor time for operations involving machinery is 20
    // percent higher than the equipment time"), so machine labor hours follow too, unless the lender typed the labor
    // hours. Only a printed machine time on a machine operation is editable: on a hand operation the Time column holds
    // labor hours, edited as labor.
    const t = o.timeHrsPerAcre ?? 0;
    const machineTimed = t > 0 && kind !== 'general' && (fuelPart + repairPart > 0 || kind === 'machine');
    const mEdit = machineTimed ? num(machineKey(i)) : undefined;
    const mh = mEdit !== undefined && Math.abs(mEdit - t) > 1e-9 ? mEdit : undefined; // the study's own hours typed back is no edit
    const derived = kind === 'machine' && mh !== undefined && hoursEdit === undefined ? mh * lab!.ratio : undefined;
    const laborHours = hoursEdit ?? derived;
    if (w && hours != null && (laborHours !== undefined || w.edited)) {
      const h = laborHours ?? hours, v = h * w.current;
      const fmt = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 3 });
      cells.labor = { ...cells.labor, repriced: v, factor: v / o.labor!, overridden: true, note: `${derived !== undefined ? `${fmt(mh!)} machine hrs x ${lab!.ratio} = ` : ''}${fmt(h)} labor hrs x ${money2(w.current)} per hour${w.edited ? ' (your wage)' : ''} = ${money2(v)}.` };
    }
    const row: RepricedRow = { id: `op-${i}`, label: o.name, kind: 'operation', section: SECTION_LABEL[o.category], timeHrs: o.timeHrsPerAcre, cells, page: o.page, quote: o.quote };
    for (const col of Object.keys(cells)) applyOverride(row, col, settings);
    if (mh !== undefined) {
      // Fuel, lube and repairs per acre = the repriced cost per machine hour x the lender's hours: repriced x new / study hours.
      // A typed fuel, lube and repairs figure wins; a typed factor still sets the price change.
      const c0 = row.cells.fuelLubeRepairs, s = mh / t;
      if (c0.original && !(c0.overridden && !c0.factorOverridden)) {
        const v = (c0.repriced ?? 0) * s;
        row.cells.fuelLubeRepairs = {
          ...c0, repriced: v, hoursScale: s, overridden: true,
          parts: c0.parts?.map(p => ({ ...p, repriced: p.repriced == null ? null : p.repriced * s })),
          note: `${money2(c0.repriced ?? 0)} at the study's ${t.toLocaleString('en-US', { maximumFractionDigits: 3 })} machine hrs x ${mh.toLocaleString('en-US', { maximumFractionDigits: 3 })} / ${t.toLocaleString('en-US', { maximumFractionDigits: 3 })} hrs = ${money2(v)}.`,
        };
      }
    }
    if (row.cells.total.overridden === false && COST_COLS.some(k => row.cells[k].overridden)) {
      const repriced = rowTotal(origTotal, row.cells);
      row.cells.total = { ...row.cells.total, repriced, factor: origTotal ? repriced / origTotal : null };
    }
    if ((o.labor ?? 0) > 0) {
      const l = row.cells.labor;
      row.labor = {
        kind: kind ?? 'dollars', machineHrs: kind === 'machine' ? o.timeHrsPerAcre : null, ratio: kind === 'machine' ? lab!.ratio : null, wage: w,
        hours: hours == null ? null : { original: hours, current: laborHours ?? hours, edited: hoursEdit !== undefined },
        dollars: { original: o.labor!, current: l.repriced ?? o.labor!, edited: l.overridden },
      } satisfies LaborDetail;
    }
    if (machineTimed) row.machine = { original: t, current: mh ?? t, edited: mh !== undefined, laborRatio: kind === 'machine' ? lab!.ratio : null };
    opRows.push(row);
    const list = bySection.get(o.category) ?? []; list.push(row); bySection.set(o.category, list);
  });
  // No readable operation rows (the table is an image in the PDF) but a printed operating total: reprice that one
  // figure with the CPI fallback, flagged like any other fallback row. It already includes the study's interest.
  const printedOperating = study.costsPerAcre.operatingTotal;
  if (!ops.length && printedOperating) {
    const cls: CellClass = { category: 'otherMaterials', confidence: 'fallback' };
    const row: RepricedRow = { id: 'op-printed', label: 'Operating costs, printed total (rows not readable in the study)', kind: 'operation', section: 'Operating', timeHrs: null, cells: { total: cellFrom(printedOperating.value, cls, F(cls)) }, page: printedOperating.page, quote: printedOperating.quote };
    applyOverride(row, 'total', settings);
    opRows.push(row);
    rows.push(row);
  }
  const order: OperationRow['category'][] = ['cultural', 'harvest', 'assessment', 'postharvest', 'other'];
  for (const sec of order) {
    const list = bySection.get(sec); if (!list) continue;
    rows.push({ id: `h-${sec}`, label: `${SECTION_LABEL[sec]} costs`, kind: 'heading', section: SECTION_LABEL[sec], timeHrs: null, cells: {}, page: null, quote: null });
    rows.push(...list);
    rows.push({ id: `st-${sec}`, label: `TOTAL ${SECTION_LABEL[sec].toUpperCase()} COSTS`, kind: 'subtotal', section: SECTION_LABEL[sec], timeHrs: null, cells: Object.fromEntries(PROD_COLUMNS.map(c => [c.key, sumCells(list, c.key)])), page: null, quote: null });
  }
  // Interest on operating capital.
  const interest = impliedInterest(study);
  const opOrig = opRows.reduce((s, r) => s + (r.cells.total.original ?? 0), 0);
  const opRep = opRows.reduce((s, r) => s + (r.cells.total.repriced ?? 0), 0);
  let interestRow: RepricedRow | null = null;
  if (interest) {
    let rep: number; let note: string;
    if (settings.interestRate != null) {
      const calc = operatingInterest(study, opRep, settings.interestRate);
      if (calc) { rep = calc.value; note = calc.note; }
      else { const studyRate = (study.assumptions.operatingInterestRatePct?.value ?? 0) / 100; rep = studyRate > 0 ? interest.value * (settings.interestRate / studyRate) * (opOrig > 0 ? opRep / opOrig : 1) : interest.value * (opOrig > 0 ? opRep / opOrig : 1); note = `No monthly table: the study's interest scaled by the rate ratio (${(settings.interestRate * 100).toFixed(2)} over ${study.assumptions.operatingInterestRatePct?.value ?? '?'} percent) and by repriced over original operating cost.`; }
    } else { rep = interest.value * (opOrig > 0 ? opRep / opOrig : 1); note = `Study's own rate${study.assumptions.operatingInterestRatePct ? ` (${study.assumptions.operatingInterestRatePct.value} percent)` : ''} kept; interest scales with repriced operating cost.`; }
    interestRow = { id: 'interest', label: 'Interest on operating capital', kind: 'interest', section: 'Operating', timeHrs: null, cells: { total: { ...plainCell(interest.value, rep, 'operatingInterest'), seriesId: settings.interestRate != null ? 'kcfed.operatingRate' : null } }, page: null, quote: `${interest.note} ${note}` };
    applyOverride(interestRow, 'total', settings);
    rows.push(interestRow);
  }
  const totalOperating: RepricedRow = { id: 'total-operating', label: 'TOTAL OPERATING COSTS/ACRE', kind: 'total', section: 'Operating', timeHrs: null, cells: Object.fromEntries(PROD_COLUMNS.map(c => [c.key, c.key === 'total' ? plainCell(opOrig + (interestRow?.cells.total.original ?? 0), opRep + (interestRow?.cells.total.repriced ?? 0)) : sumCells(opRows, c.key)])), page: study.costsPerAcre.operatingTotal?.page ?? null, quote: study.costsPerAcre.operatingTotal?.quote ?? null };
  rows.push(totalOperating);

  // Establishment is repriced with the CPI, not the machinery index. When the study's capital
  // recovery inputs reproduce its printed yearly charge, that charge and the insurance and taxes on the establishment
  // investment are recalculated from the repriced establishment cost instead.
  const estCls: CellClass = { category: 'establishmentCpi', confidence: 'column' };
  const estSummary = establishmentSummaryOf(study);
  const charge = estSummary.annualCharge;
  const notes: string[] = [];
  if (laborRates && opRows.some(r => r.labor?.dollars.edited)) notes.push(laborRates.note);
  if (opRows.some(r => r.machine?.edited)) notes.push(MACHINE_NOTE);
  const estTotal = estSummary.total;
  let estTotalRow: RepricedRow | null = null;
  if (estTotal && !hasUsableTable(study)) {
    estTotalRow = {
      id: 'establishment-total', label: 'Establishment cost per acre, accumulated (CPI)', kind: 'overheadItem', section: 'Establishment', timeHrs: null,
      cells: { total: { ...cellFrom(estTotal.value, estCls, F(estCls)), note: 'One-time investment, not added to the yearly total cost.' } },
      page: estTotal.page, quote: estTotal.quote,
    };
    applyOverride(estTotalRow, 'total', settings);
  }
  const recalc = establishmentRecalc(study, settings, ref, target, F, estTotalRow);
  if (estSummary.capitalRecovery && !estSummary.capitalRecovery.reproduces) notes.push(NOT_REPRODUCED_NOTE);
  /** A row whose value is recalculated rather than indexed. The study's printed figure stays as the original; lender edits still apply. */
  const recalcRow = (row: RepricedRow, original: number, calc: { value: number; note: string }) => {
    row.cells = { total: { ...plainCell(original, calc.value), note: calc.note, recalculated: true } };
    row.sourceNote = calc.note;
    applyOverride(row, 'total', settings);
    notes.push(`${row.label}: ${calc.note}`);
    return row;
  };

  // Cash overhead items.
  rows.push({ id: 'h-cash', label: 'CASH OVERHEAD', kind: 'heading', section: 'Cash overhead', timeHrs: null, cells: {}, page: null, quote: null });
  const ohCls: CellClass = { category: 'cashOverhead', confidence: 'column' };
  const items = study.costsPerAcre.cashOverheadItems;
  const ic = recalc ? estSummary.investmentCharges : null;
  // Property insurance and property taxes lines aggregate every investment; the establishment share is split out of each.
  const pickLine = (test: (d: string) => boolean) => {
    const matches = items.map((it, i) => ({ it, i })).filter(x => test(x.it.description));
    return (matches.find(x => /property/i.test(x.it.description)) ?? matches[0])?.i ?? -1;
  };
  const shares = ic ? ([
    { what: 'insurance', label: 'Property insurance', share: ic.insurance, ratePct: ic.insuranceRatePct, line: pickLine(d => /insurance/i.test(d) && !/liability|crop|worker|health|auto|vehicle|umbrella/i.test(d)) },
    { what: 'property tax', label: 'Property taxes', share: ic.taxes, ratePct: ic.taxRatePct, line: pickLine(d => /\btax/i.test(d) && !/payroll|income|sales/i.test(d)) },
  ]).filter(x => x.share > 0) : [];
  // A line of insurance alone and one of property taxes alone (a combined "Taxes & Insurance" line cannot be checked).
  const insLine = pickLine(INSURANCE_LINE), taxLine = pickLine(TAX_LINE);
  // Property insurance printed at a tenth of the stated rate is charged at the stated rate (insuranceSlip.ts): the printed
  // line stays the original, the property taxes beside it confirm the tenth and give the amount at the stated rate.
  const slip = settings.statedInsurance === false ? null : insuranceSlip(study);
  const stated: NonNullable<RepricedTable['statedInsurance']>['cells'] = [];
  const lineAtStated = slip && insLine >= 0 ? atStatedRate(slip, items[insLine].value, taxLine >= 0 ? items[taxLine].value : null) : null;
  if (slip && insLine >= 0 && !lineAtStated) notes.push(`Property insurance: the study's tables charge ${slipPct(slip.chargedPct)} percent of average value where its text states ${slipPct(slip.statedPct)} percent (page ${slip.page}), but its printed ${dollars(items[insLine].value)} could not be checked against property taxes printed beside it, so it is kept as printed.`);
  const estShareRow = (id: string, label: string, x: typeof shares[number]): RepricedRow | null => {
    const calc = recalculatedInvestmentCharge(recalc!, x.share, x.ratePct, x.what, slip);
    if (!calc) return null;
    const row = recalcRow({ id, label, kind: 'overheadItem', section: 'Cash overhead', timeHrs: null, cells: {}, page: ic!.page, quote: ic!.quote }, x.share, calc);
    if (calc.stated) { row.cells.total.statedInsurance = true; stated.push({ rowId: id, column: 'total', printed: x.share, stated: calc.value }); }
    return row;
  };
  const ohRows: RepricedRow[] = items.flatMap((it, i) => {
    const x = shares.find(s => s.line === i && it.value >= s.share - 0.5);
    const rest = x ? it.value - x.share : it.value;
    const row: RepricedRow = { id: `oh-${i}`, label: x ? `${it.description}, other investments` : it.description, kind: 'overheadItem', section: 'Cash overhead', timeHrs: null, cells: { total: cellFrom(rest, ohCls, F(ohCls)) }, page: it.page, quote: it.quote };
    if (x) row.sourceNote = `The study's ${dollars(it.value)} less the establishment share of ${dollars(x.share)}, repriced with the CPI.`;
    applyOverride(row, 'total', settings);
    const est = x ? estShareRow(`oh-${i}-establishment`, `${it.description}, establishment share`, x) : null;
    if (x && !est) { row.label = it.description; row.sourceNote = null; row.cells = { total: cellFrom(it.value, ohCls, F(ohCls)) }; applyOverride(row, 'total', settings); }
    if (est) x!.line = -2; // handled
    if (i === insLine && lineAtStated) {
      // With an establishment share split out, this row is the rest of the line: the line at the stated rate less the
      // establishment share at the stated rate (ten times its printed tenth).
      const estShare = est ? (est.cells.total.statedInsurance ? x!.share * 10 : x!.share) : 0;
      const printed = est ? rest : it.value, value = lineAtStated.value - estShare;
      const note = slipNote(slip!, printed, value, `${fromTaxes(slip!, lineAtStated, it.value)}${est ? `, less the establishment share of ${slipMoney(estShare)}` : ''}; repriced with the CPI`);
      row.cells = { total: { ...cellFrom(value, ohCls, F(ohCls)), original: printed, note, statedInsurance: true } };
      row.sourceNote = note;
      notes.push(`${row.label}: ${note}`);
      stated.push({ rowId: row.id, column: 'total', printed, stated: value });
      applyOverride(row, 'total', settings);
    }
    return est ? [row, est] : [row];
  });
  const cashOhOrig = study.costsPerAcre.cashOverheadTotal?.value ?? ohRows.reduce((s, r) => s + (r.cells.total.original ?? 0), 0);
  let itemsOrig = ohRows.reduce((s, r) => s + (r.cells.total.original ?? 0), 0);
  // No matching overhead line: the establishment shares become their own rows only when the printed total still reconciles.
  const unmatched = shares.filter(x => x.line !== -2);
  if (unmatched.length) {
    const need = unmatched.reduce((s, x) => s + x.share, 0);
    const fits = cashOhOrig - itemsOrig >= need - 0.5 && unmatched.every(x => recalculatedInvestmentCharge(recalc!, x.share, x.ratePct, x.what, slip));
    if (fits) { unmatched.forEach((x, k) => ohRows.push(estShareRow(`oh-establishment-${k}`, `${x.label} on establishment`, x)!)); itemsOrig += need; }
    else notes.push(`The study's ${unmatched.map(x => `${x.what} on the establishment investment (${dollars(x.share)} per acre)`).join(' and ')}, page ${ic!.page}, could not be matched to a cash overhead line without changing the printed cash overhead total, so ${unmatched.length > 1 ? 'they are' : 'it is'} not recalculated.`);
  }
  rows.push(...ohRows);
  // If the printed total differs from the parsed items, the remainder is carried as its own line so totals still match the
  // study: a rounding difference when it is within half a dollar per item, else cash overhead the parsed table does not itemize.
  const rest = cashOhOrig - itemsOrig;
  if (rest > 1 || (Math.abs(rest) >= 0.5 && Math.abs(rest) <= 0.5 * Math.max(1, items.length))) {
    const rounding = Math.abs(rest) <= 0.5 * Math.max(1, items.length);
    const row: RepricedRow = { id: 'oh-rest', label: rounding ? 'Rounding difference between the itemized and the printed cash overhead' : 'Other cash overhead (not itemized in the parsed table)', kind: 'overheadItem', section: 'Cash overhead', timeHrs: null, cells: { total: cellFrom(rest, ohCls, F(ohCls)) }, page: null, quote: null };
    applyOverride(row, 'total', settings); ohRows.push(row); rows.push(row);
  }
  const totalCashOh: RepricedRow = { id: 'total-cash-oh', label: 'TOTAL CASH OVERHEAD COSTS', kind: 'subtotal', section: 'Cash overhead', timeHrs: null, cells: { total: sumCells(ohRows, 'total') }, page: null, quote: null };
  rows.push(totalCashOh);
  rows.push({ id: 'total-cash', label: 'TOTAL CASH COSTS/ACRE', kind: 'total', section: 'Cash overhead', timeHrs: null, cells: { total: plainCell((totalOperating.cells.total.original ?? 0) + (totalCashOh.cells.total.original ?? 0), (totalOperating.cells.total.repriced ?? 0) + (totalCashOh.cells.total.repriced ?? 0)) }, page: null, quote: null });

  // Non-cash overhead: itemized when the parser gives items, else the printed total as one line.
  rows.push({ id: 'h-noncash', label: 'NON-CASH OVERHEAD', kind: 'heading', section: 'Non-cash overhead', timeHrs: null, cells: {}, page: null, quote: null });
  const ncItems = (study.costsPerAcre as { nonCashOverheadItems?: { description: string; value: number; page: number; quote: string }[] }).nonCashOverheadItems;
  const ncRows: RepricedRow[] = [];
  const ncCls: CellClass = { category: 'nonCashOverhead', confidence: 'column' };
  const ncRow = (id: string, label: string, value: number, cls: CellClass, page: number | null, quote: string | null): RepricedRow => {
    const row: RepricedRow = { id, label, kind: 'overheadItem', section: 'Non-cash overhead', timeHrs: null, cells: { total: cellFrom(value, cls, F(cls)) }, page, quote };
    if (cls === estCls && recalc) recalcRow(row, value, recalculatedCharge(recalc));
    else applyOverride(row, 'total', settings);
    ncRows.push(row); return row;
  };
  const chargeHow = recalc ? 'is recalculated from the repriced establishment cost with the study\'s capital recovery factor' : 'is repriced with the CPI (BLS CPI-U, all items)';
  if (ncItems && ncItems.length) {
    ncItems.forEach((it, i) => ncRow(`nc-${i}`, it.description, it.value, /establish/i.test(it.description) ? estCls : ncCls, it.page, it.quote));
    if (ncItems.some(it => /establish/i.test(it.description))) notes.push(`The establishment line in non-cash overhead ${chargeHow}; the other non-cash overhead lines use the machinery index.`);
  } else if (study.costsPerAcre.nonCashOverheadTotal) {
    const t = study.costsPerAcre.nonCashOverheadTotal;
    if (charge && charge.value > 0 && Math.abs(charge.value - t.value) <= 0.5) {
      // the establishment charge is the whole non-cash overhead (one investment, or the one-page budgets' amortization line)
      ncRow('nc-establishment', recalc ? 'Establishment cost, yearly charge (recalculated)' : 'Establishment cost, yearly charge (CPI)', t.value, estCls, t.page, t.quote);
      notes.push(`The study's non-cash overhead total of ${dollars(t.value)} (page ${t.page}) is its yearly establishment charge. That charge ${chargeHow}.`);
    } else if (charge && charge.value > 0 && charge.value < t.value) {
      ncRow('nc-0', 'Capital recovery, insurance and taxes on equipment and other investments (printed total less the establishment charge)', t.value - charge.value, ncCls, t.page, t.quote);
      ncRow('nc-establishment', recalc ? 'Establishment cost, yearly charge (recalculated)' : 'Establishment cost, yearly charge (CPI)', charge.value, estCls, charge.page, charge.quote);
      notes.push(`The study's non-cash overhead total of ${dollars(t.value)} (page ${t.page}) includes a yearly establishment charge of ${dollars(charge.value)} (page ${charge.page}). That charge ${chargeHow}; the remaining ${dollars(t.value - charge.value)} uses the machinery index.`);
    } else {
      ncRow('nc-0', 'Capital recovery, insurance and taxes on equipment and investments (printed total)', t.value, ncCls, t.page, t.quote);
      if (charge) notes.push(`The study's yearly establishment charge of ${dollars(charge.value)} (page ${charge.page}) could not be separated from the non-cash overhead total, so the whole total uses the machinery index.`);
    }
  }
  rows.push(...ncRows);
  const totalNc: RepricedRow = { id: 'total-noncash', label: 'TOTAL NON-CASH OVERHEAD COSTS', kind: 'subtotal', section: 'Non-cash overhead', timeHrs: null, cells: { total: sumCells(ncRows, 'total') }, page: null, quote: null };
  rows.push(totalNc);
  const totalOrig = (totalOperating.cells.total.original ?? 0) + (totalCashOh.cells.total.original ?? 0) + (totalNc.cells.total.original ?? 0);
  const totalRep = (totalOperating.cells.total.repriced ?? 0) + (totalCashOh.cells.total.repriced ?? 0) + (totalNc.cells.total.repriced ?? 0);
  rows.push({ id: 'total', label: 'TOTAL COSTS/ACRE', kind: 'total', section: 'Total', timeHrs: null, cells: { total: plainCell(totalOrig, totalRep) }, page: study.costsPerAcre.totalCost?.page ?? null, quote: study.costsPerAcre.totalCost?.quote ?? null });

  // Returns are never indexed by a cost series. When USDA prices are on, a line's price is the study price times USDA's
  // California price ratio (latest year / study year)
  // where one applies (see cropPrices.ts); the lender changes any line by override. When the study prints return
  // lines (crop plus byproducts), each line is its own row and GROSS RETURNS/ACRE is their subtotal: the printed gross
  // plus the change in the lines, so an unedited study without USDA prices shows exactly its printed figures. A study
  // that prints no lines keeps the single editable gross row, empty when the study prints no per-acre gross returns.
  const gross = study.costsPerAcre.grossReturns;
  const lines = study.assumptions.returns ?? [];
  const priceSources: NonNullable<RepricedTable['priceSources']> = [];
  let gr: RepricedRow;
  let grossOrig: number | null;
  if (lines.length) {
    const main = mainReturnIndex(study);
    const shared = sharedSalePrice(study, settings);
    const pricing = pricingIndex(study);
    const lineRows = lines.map((l, i): RepricedRow => {
      const id = `ret-${i}`;
      const ov = (f: 'price' | 'quantity' | 'total') => { const v = settings.overrides[returnKey(i, f)]; return v !== undefined && Number.isFinite(v) ? v : undefined; };
      const usda = settings.cropPrices ? publishedPrice(study, l, i === pricing, target, settings.cropPrices) : null;
      const pub = usda?.published ?? null;
      const priceEdit = ov('price') ?? (i === main && shared != null ? shared : undefined);
      const qtyEdit = ov('quantity');
      const totalEdit = ov('total');
      const usePub = pub != null && priceEdit === undefined && totalEdit === undefined;
      const defaultPrice = pub?.price ?? l.price ?? null;
      const q = qtyEdit ?? l.quantity ?? null, p = priceEdit ?? defaultPrice;
      const computed = l.quantity != null && l.price != null ? l.quantity * l.price : null;
      const mismatch = computed != null && Math.abs(computed - l.value) > 1 ? computed - l.value : null;
      const lineNotes: string[] = [];
      if (mismatch != null) lineNotes.push(`The study prints ${dollars(l.value)} for this line; its quantity x price gives ${dollars(computed!)}. ${usePub ? 'The printed value is adjusted by the USDA change.' : 'The printed value is kept until you change the price or quantity.'}`);
      let value = l.value;
      if (totalEdit !== undefined) { value = totalEdit; lineNotes.push('Your value replaces quantity x price for this line.'); }
      else if ((priceEdit !== undefined || qtyEdit !== undefined) && q != null && p != null) { value = q * p; lineNotes.push(`${q.toLocaleString('en-US')} ${l.unit} x ${money2(p)} = ${dollars(value)}.`); }
      else if (usePub) { value = l.value * (1 + pub.change); lineNotes.push(`${dollars(l.value)} x ${(1 + pub.change).toFixed(4)} = ${dollars(value)}.`); }
      if (i === main && shared != null && ov('price') === undefined && totalEdit === undefined) lineNotes.push('Uses the sale price you entered for the establishment years.');
      const priceNote = pub ? [publishedNote(pub, l.unit), ...pub.disclaimers].join(' ') : usda?.kept ? `Study price kept: ${usda.kept}` : null;
      if (usePub && usda?.series) { priceSources.push({ series: usda.series, year: pub.year, value: pub.value }); notes.push(`Gross returns, "${l.name}": ${priceNote}`); }
      else if (usda?.kept && i === pricing) notes.push(`Gross returns, "${l.name}": study price kept. ${usda.kept}`);
      const edited = totalEdit !== undefined || priceEdit !== undefined || qtyEdit !== undefined;
      return {
        id, label: l.name, kind: 'returns', section: 'Returns', timeHrs: null, page: l.page ?? null, quote: l.quote ?? null,
        sourceNote: mismatch != null ? lineNotes[0] : null,
        cells: { total: { ...plainCell(l.value, value), factor: null, overridden: edited, note: [usePub ? null : 'Returns are not indexed.', priceNote, ...lineNotes].filter(Boolean).join(' ') } },
        returnLine: {
          unit: l.unit, main: i === main && !!study.establishment?.table?.yieldRow,
          quantity: { original: l.quantity ?? null, current: totalEdit !== undefined ? l.quantity ?? null : q, edited: qtyEdit !== undefined && totalEdit === undefined },
          price: { original: l.price ?? null, current: totalEdit !== undefined ? defaultPrice : p, edited: priceEdit !== undefined && totalEdit === undefined },
          valueEdited: totalEdit !== undefined, mismatch,
          published: pub, default: defaultPrice, kept: usda?.kept ?? null,
        },
      };
    });
    rows.push({ id: 'h-returns', label: 'GROSS RETURNS', kind: 'heading', section: 'Returns', timeHrs: null, cells: {}, page: null, quote: null });
    rows.push(...lineRows);
    const sumOrig = lines.reduce((s, l) => s + l.value, 0);
    grossOrig = gross?.value ?? sumOrig;
    const delta = lineRows.reduce((s, r) => s + (r.cells.total.repriced ?? 0) - (r.cells.total.original ?? 0), 0);
    const residual = grossOrig - sumOrig;
    const grossNote = [`Sum of the return lines.${priceSources.length ? '' : ' Returns are not indexed.'}`, Math.abs(residual) > 0.5 ? `The printed gross returns differ from the sum of the lines by ${dollars(residual)}; that difference is kept.` : ''].filter(Boolean).join(' ');
    gr = { id: 'gross', label: 'GROSS RETURNS/ACRE', kind: 'subtotal', section: 'Returns', timeHrs: null, cells: { total: { ...plainCell(grossOrig, grossOrig + delta), factor: null, note: grossNote } }, page: gross?.page ?? null, quote: gross?.quote ?? null };
    // A 'gross:total' override (from an older link, made before return lines were shown) still replaces the subtotal,
    // so the old link reproduces the same net returns. The lines keep their own values; the note says the subtotal is the lender's.
    applyOverride(gr, 'total', settings);
    if (gr.cells.total.overridden) gr.cells.total.note = 'Your gross returns figure replaces the sum of the return lines. Reset edits to use the lines again.';
    if (shared != null && main >= 0 && study.establishment?.table?.yieldRow) notes.push(sharedPriceNote(study, shared));
  } else {
    grossOrig = gross?.value ?? null;
    const grossNote = grossOrig == null
      ? 'The study prints no per-acre gross returns. Type a value to compute net returns.'
      : `Returns are not indexed. Type a value to update.${settings.cropPrices ? ' The study prints no quantity and price for its returns, so no USDA price change can be applied.' : ''}`;
    gr = { id: 'gross', label: 'GROSS RETURNS/ACRE', kind: 'returns', section: 'Returns', timeHrs: null, cells: { total: { ...plainCell(grossOrig, grossOrig), note: grossNote } }, page: gross?.page ?? null, quote: gross?.quote ?? null };
    applyOverride(gr, 'total', settings);
  }
  rows.push(gr);
  const g = gr.cells.total.repriced;
  const net = (cost: number | null | undefined, costRep: number | null | undefined) => plainCell(grossOrig == null ? null : grossOrig - (cost ?? 0), g == null ? null : g - (costRep ?? 0));
  rows.push({ id: 'net-operating', label: 'NET RETURNS ABOVE OPERATING COSTS', kind: 'net', section: 'Returns', timeHrs: null, cells: { total: net(totalOperating.cells.total.original, totalOperating.cells.total.repriced) }, page: null, quote: null });
  rows.push({ id: 'net-total', label: 'NET RETURNS ABOVE TOTAL COSTS', kind: 'net', section: 'Returns', timeHrs: null, cells: { total: net(totalOrig, totalRep) }, page: null, quote: null });

  // Establishment cost when the study prints a figure but no usable table (tier 2): repriced by CPI, shown apart, never added to the yearly totals.
  let establishmentNote: string | null = null;
  if (estTotal && estTotalRow) {
    const yearly = charge ? ' The yearly establishment charge in non-cash overhead already is.' : '';
    rows.push({ id: 'h-establishment', label: 'ESTABLISHMENT COST (ONE-TIME INVESTMENT)', kind: 'heading', section: 'Establishment', timeHrs: null, cells: {}, page: null, quote: null });
    estTotalRow.sourceNote = `${establishmentSource(estTotal)[0].toUpperCase()}${establishmentSource(estTotal).slice(1)}. One-time investment, not added to the yearly total cost.${yearly}`;
    rows.push(estTotalRow);
    const noCharge = noChargeReason(estSummary);
    establishmentNote = `Establishment cost: ${dollars(estTotal.value)} per acre in the study, ${establishmentSource(estTotal)}, repriced with the CPI. It is a one-time investment and is not added to the yearly total cost.${yearly}${noCharge ? ` ${noCharge}` : ''}`;
    notes.push(ESTABLISHMENT_CPI_NOTE);
  } else if (!estTotal && estSummary.status === 'none' && estSummary.perennial && !hasUsableTable(study)) {
    establishmentNote = NO_ESTABLISHMENT_NOTE;
    if (estSummary.reason) notes.push(`Establishment: ${estSummary.reason}`);
  } else if (noChargeReason(estSummary)) {
    // The study does not amortize its establishment cost: say why, and add no yearly charge.
    establishmentNote = `Establishment: ${noChargeReason(estSummary)} No yearly establishment charge is included.`;
  }

  return {
    studyId: study.source.id, title: study.costsPerAcre.title ?? study.source.title, layout: 'production', labor: laborRates, columnKey: productionColumnKey(study, lab?.ratio ?? null),
    columns: [{ key: 'timeHrs', label: 'Time (Hrs/A)' }, ...PROD_COLUMNS],
    statedInsurance: slip && stated.length ? { slip, cells: stated } : null,
    rows, referencePeriod: ref, targetPeriod: target, notes, establishmentNote, priceSources, defaultSalePrice: defaultSalePrice(study, settings, target),
    summary: summarize(rows.filter(r => r.section !== 'Establishment'), totalOrig, totalRep, (totalOperating.cells.total.repriced ?? 0) + (totalCashOh.cells.total.repriced ?? 0)),
  };
}

interface EstablishmentCharge { value: number; note: string; after: number; studyValue: number }

// Establishment table labels, matched without spaces: the text layer splits some words ("TOTAL CAS H COS TS"), and the
// Spanish studies print their own wording.
const squashU = (s: string) => s.toUpperCase().replace(/\s+/g, '');
/** Which total an establishment table row is, from its label. */
export function establishmentTotalKey(label: string): EstablishmentTotalKey | null {
  const D = squashU(label);
  if (/^TOTALOPERATING|^COSTOSTOTALESDEOPERACI/.test(D)) return 'operating';
  if (/^TOTALCASHOVERHEAD|^COSTOSTOTALESGENERALESENEFECTIVO/.test(D)) return 'cashOh';
  if (/^TOTAL(?:NON-?CASH|CAPITALRECOVERY|INTERESTONINVESTMENT)|^COSTOTOTALGENERALSINEFECTIVO/.test(D)) return 'noncash';
  if (/^TOTAL(?:ALL)?CASHCOSTS?|^TOTALDECOSTOSDEEFECTIVO/.test(D)) return 'cash';
  if (/^TOTAL(?:ALL)?COSTS?(?:\/ACRE|PERACRE|FORTHEYEAR|$)|^COSTO\/ACRETOTAL/.test(D)) return 'total';
  return null;
}
const noncashSection = (section: string) => /NON-?CASH|CAPITALRECOVERY|INTERESTONINVESTMENT|SINEFECTIVO|RECUPERACI[OÓ]NDECAPITAL/.test(squashU(section));
const cashSection = (section: string) => /CASHOVERHEAD/.test(squashU(section)) && !noncashSection(section);
/** A net row's label: a profit (income less cost) or a net cost, and the cost it nets: operating, cash, or total
 *  (a TOTAL label, or a net row of the non-cash section that does not say cash). */
function netLabel(label: string, section: string): Omit<EstablishmentNet, 'clamped'> {
  const D = squashU(label);
  return { profit: /PROFIT|RETURNS|INCOME|GANANCIA|RETORNO/.test(D), basis: /OPERATING/.test(D) ? 'operating' : /TOTAL/.test(D) || (!/CASH/.test(D) && noncashSection(section)) ? 'total' : 'cash' };
}

/** The recalculated yearly establishment charge for the establishment table's bearing years, from the same basis and
 *  rate as the production table. Null when the study's charge cannot be recalculated. */
function establishmentCharge(study: ParsedStudy, settings: RepriceSettings, ref: string, target: string, F: (c: CellClass) => Factor): EstablishmentCharge | null {
  const recalc = establishmentRecalc(study, settings, ref, target, F, null);
  const { basisYear: by, capitalRecovery: cr } = establishmentSummaryOf(study);
  if (!recalc || !by || !cr) return null;
  return { ...recalculatedCharge(recalc), after: by.index, studyValue: Math.max(0, recalc.basis.original) * crf(cr.ratePct.value / 100, cr.years.value) };
}

function establishmentLayout(study: ParsedStudy, est: EstablishmentTable, settings: RepriceSettings, ref: string, target: string, F: (c: CellClass) => Factor, charge: EstablishmentCharge | null = null): RepricedTable {
  const cols = est.years.map((label, i) => ({ key: `y${i + 1}`, label }));
  const rows: RepricedRow[] = [];
  const notes = new Set<string>([
    'Establishment rows combine inputs. Each whole row uses the category inferred from its label; labor, materials and machinery are not separately priced in this table.',
    'Printed subtotal differences are retained, unindexed. Repriced totals equal the printed total plus changes in its underlying rows; original study figures remain unchanged.',
    ...study.parse.warnings.filter(w => /establishment table/.test(w)),
  ]);
  const details: RepricedRow[] = [];
  const totals = new Map<string, RepricedRow>();
  const incomeCells: Record<string, RepricedCell> = {};
  const sum = (rs: RepricedRow[], c: string, field: 'original' | 'repriced') => rs.reduce((v, r) => v + (r.cells[c]?.[field] ?? 0), 0);
  const isCash = (r: RepricedRow) => cashSection(r.section);
  const isNoncash = (r: RepricedRow) => noncashSection(r.section);
  // A table without a TOTAL COST row (e.g. the 2011 avocado studies) still has a total cost: cash plus non-cash.
  const amount = (key: string, col: string, field: 'original' | 'repriced'): number => key === 'total' && !totals.has('total') && totals.has('cash')
    ? amount('cash', col, field) + amount('noncash', col, field)
    : totals.get(key)?.cells[col]?.[field] ?? 0;
  const deltaTotal = (original: number | null, before: number, after: number): RepricedCell => {
    const delta = after - before;
    return plainCell(original, original === null && Math.abs(delta) < 1e-8 ? null : (original ?? 0) + delta);
  };
  // One sale price for the establishment years and the main return line of the production table: the lender's, else
  // the study price adjusted by the USDA price change when one applies, else each year's printed income.
  const lenderPrice = sharedSalePrice(study, settings);
  const mainUsda = lenderPrice == null && est.yieldRow ? mainPublishedPrice(study, settings, target) : null;
  const usdaSale = mainUsda?.published ?? null;
  const salePrice = lenderPrice ?? usdaSale?.price ?? null;
  const priceSources: NonNullable<RepricedTable['priceSources']> = usdaSale && mainUsda?.series ? [{ series: mainUsda.series, year: usdaSale.year, value: usdaSale.value }] : [];
  if (lenderPrice != null && est.yieldRow) notes.add(sharedPriceNote(study, lenderPrice));
  else if (usdaSale) notes.add(establishmentUsdaNote(study, usdaSale));
  else if (mainUsda?.kept) notes.add(`Sale price for the establishment years: the study's printed income is kept. ${mainUsda.kept}`);
  const incomeNote = !est.yieldRow ? 'Returns are not indexed. Type a value to update.'
    : usdaSale ? `Income is each printed yield x the study price adjusted by USDA's California price change (${money2(usdaSale.price)}, ${usdaSale.studyYear} to ${usdaSale.year}). Change the sale price per unit or type a value to update.`
      : 'Returns are not indexed. Change the sale price per unit or type a value to update.';
  // The study's figures, to read how each net row was printed. A total row's printed value in a column, as of row `before`.
  const near = (a: number, b: number) => Math.abs(a - b) <= Math.max(2, Math.abs(b) * 0.005);
  // Any row kind: 2013 walnuts print TOTAL CAPITAL RECOVERY as an item line of the cash overhead section.
  const keys = est.rows.map(r => r.kind === 'heading' || r.kind === 'net' || r.kind === 'accumulated' ? null : establishmentTotalKey(r.label));
  const printedTotal = (key: EstablishmentTotalKey, k: number, before: number): number | null => {
    for (let j = before - 1; j >= 0; j--) if (keys[j] === key) return est.rows[j].values[k] ?? null;
    if (key !== 'total') return null;
    const c = printedTotal('cash', k, before), n = printedTotal('noncash', k, before);
    return c == null && n == null ? null : (c ?? 0) + (n ?? 0);
  };
  // One income per year for every net row: the printed income that matches the year's yield x the study price, else the
  // first printed. Studies sometimes print another figure in a later section (2002 minneola: $8 a carton in the cash
  // section, the $13 its text states in the total section; 2002 boysenberry: the cash profit in place of the income).
  const incomeRows = est.rows.filter(r => r.kind === 'income');
  const studyPrice = studySalePrice(study);
  const canon = cols.map((_, k) => {
    const vs = incomeRows.map(r => r.values[k]).filter((v): v is number => v != null);
    const y = est.yieldRow?.values[k], target = studyPrice != null && y != null ? y * studyPrice : null;
    return (target == null ? undefined : vs.find(v => Math.abs(v - target) <= Math.max(2, target * 0.02))) ?? vs[0] ?? null;
  });
  // A TOTAL COST row whose figures are cash plus non-cash less income (the 2011 avocado studies) is the net cost.
  est.rows.forEach((r, i) => {
    if (keys[i] !== 'total') return;
    const cols2 = r.values.map((v, k) => ({ v, k, cost: (printedTotal('cash', k, i) ?? 0) + (printedTotal('noncash', k, i) ?? 0), inc: canon[k] ?? 0 })).filter(x => x.v != null);
    if (cols2.some(x => x.inc > 0 && !near(x.v!, x.cost)) && cols2.every(x => near(x.v!, x.cost - x.inc))) {
      keys[i] = null;
      notes.add(`${r.label} (page ${r.page}): the study's figures are cash plus non-cash costs less income, so the row is the net cost for the year, computed that way; total cost is cash plus non-cash costs.`);
    }
  });
  const netAsTotal = new Set(est.rows.flatMap((r, i) => r.kind === 'total' && keys[i] == null && establishmentTotalKey(r.label) === 'total' ? [i] : []));
  // Each net row: its label's profit or cost and basis; another basis when only that one reproduces its printed figures
  // (2011 mandarins print the profit above total cost as "PROFIT ABOVE CASH COSTS"); clamped when it prints no negative
  // but a blank or 0 the other way (a paired cost and profit row, or a NET INCOME row printing 0 for a loss).
  const nets = new Map<number, EstablishmentNet>(), mirrorBlanks = new Map<number, boolean[]>();
  est.rows.forEach((r, i) => {
    if (r.kind !== 'net' && !netAsTotal.has(i)) return;
    const lab = netLabel(r.label, r.section);
    if (netAsTotal.has(i)) Object.assign(lab, { profit: false, basis: 'total' });
    const sign = lab.profit ? -1 : 1;
    // The income the study netted in this row: the section's own income row above it, else the year's income.
    const localIncome = (k: number) => { for (let j = i - 1; j >= 0 && est.rows[j].section === r.section; j--) if (est.rows[j].kind === 'income') return est.rows[j].values[k] ?? 0; return canon[k] ?? 0; };
    const raw = (b: EstablishmentNet['basis'], k: number) => { const c = printedTotal(b, k, i); return c == null ? null : sign * (c - localIncome(k)); };
    const fits = (b: EstablishmentNet['basis']) => {
      let any = false;
      for (const [k, v] of r.values.entries()) {
        if (v == null) continue;
        const x = raw(b, k);
        if (x == null) return false;
        if (near(v, x)) { any ||= v !== 0; continue; }
        if (v === 0 && x < 0) continue;
        return false;
      }
      return any;
    };
    const other = (['operating', 'cash', 'total'] as const).filter(b => b !== lab.basis && fits(b));
    if (!fits(lab.basis) && other.length === 1) {
      notes.add(`${r.label} (page ${r.page}): its figures are income less ${other[0]} costs, not ${lab.basis} costs as the label says, so it is computed against ${other[0]} costs.`);
      lab.basis = other[0];
    }
    const paired = est.rows.some((x, j) => j !== i && x.kind === 'net' && x.section === r.section && netLabel(x.label, x.section).profit !== lab.profit);
    const clamped = !r.values.some(v => v != null && v < 0) && (paired || r.values.some((v, k) => !v && (raw(lab.basis, k) ?? 0) < -2));
    nets.set(i, { ...lab, clamped });
  });
  // A pair where one row prints negatives shows each year once: 2012 pears print the profit row only in bearing years,
  // 2023 raspberries the year-2 loss only in the returns row. A blank there stays blank.
  for (const [i, n] of nets) {
    const r = est.rows[i], mates = [...nets].filter(([j, m]) => j !== i && est.rows[j].section === r.section && m.profit !== n.profit);
    if (mates.length && (!n.clamped || mates.some(([, m]) => !m.clamped))) mirrorBlanks.set(i, r.values.map((v, k) => v == null && mates.some(([j]) => est.rows[j].values[k] != null)));
  }
  // Property insurance rows of a study that charges a tenth of its stated rate, each with the property taxes row of its section.
  const slip = settings.statedInsurance === false ? null : insuranceSlip(study);
  const stated: NonNullable<RepricedTable['statedInsurance']>['cells'] = [];
  const insuranceTax = new Map<number, number>();
  if (slip) est.rows.forEach((r, i) => {
    if (r.kind !== 'overheadItem' || !INSURANCE_LINE(r.label)) return;
    const t = est.rows.findIndex(x => x.section === r.section && x.kind === 'overheadItem' && TAX_LINE(x.label));
    if (t >= 0) insuranceTax.set(i, t);
  });
  const netMisses = new Map<number, string[]>(), incomeMisses = new Map<number, string[]>();
  const miss = (m: Map<number, string[]>, i: number, s: string) => m.set(i, [...(m.get(i) ?? []), s]);
  let sectionDetails: RepricedRow[] = [];
  est.rows.forEach((r, i) => {
    const net = nets.get(i);
    const kind: RepricedRow['kind'] = net ? 'net' : r.kind === 'income' ? 'returns' : r.kind === 'accumulated' ? 'total' : r.kind;
    const row: RepricedRow = { id: `e-${i}`, label: r.label, kind, section: r.section, timeHrs: null, cells: {}, page: r.page, quote: r.quote };
    if (kind === 'heading') { sectionDetails = []; rows.push(row); return; }
    const L = r.label.toUpperCase(), totalKey = keys[i];
    if (totalKey) row.totalKey = totalKey;
    if (net) row.net = net;
    cols.forEach((c, k) => {
      const original = r.values[k] ?? null;
      if (kind === 'operation' || kind === 'overheadItem') {
        const cls = rowCategory(r.label, r.section);
        // The yearly establishment charge in the years after the amortized year is recalculated, as in the production table.
        // It scales the printed charge by the recalculated charge over the same formula on the study's own figures, so
        // an unchanged study keeps its printed (rounded) charge.
        // Property insurance printed at a tenth of the stated rate: each year at the stated rate, from the property taxes
        // printed in the same year and section (insuranceSlip.ts); the printed figure stays the original.
        const fix = slip && original != null && insuranceTax.has(i) ? atStatedRate(slip, original, est.rows[insuranceTax.get(i)!].values[k]) : null;
        if (charge && charge.studyValue > 0 && k > charge.after && original != null && original > 0 && isNoncash(row) && /establish/i.test(r.label)) {
          row.cells[c.key] = { ...plainCell(original, original * charge.value / charge.studyValue), note: charge.note, recalculated: true };
          row.sourceNote = charge.note;
          notes.add(`${r.label}: ${charge.note}`);
        } else if (fix && original != null && Math.abs(fix.value - original) > 1e-9) {
          const note = slipNote(slip!, original, fix.value, `${fromTaxes(slip!, fix, original)}; repriced like the row`);
          row.cells[c.key] = { ...cellFrom(fix.value, cls, F(cls)), original, note, statedInsurance: true };
          notes.add(`${r.label} (page ${r.page}): the study's tables charge ${slipPct(slip!.chargedPct)} percent of average value where its text states ${slipPct(slip!.statedPct)} percent (page ${slip!.page}); each year is charged at the stated rate, from the property taxes printed beside it.`);
          stated.push({ rowId: row.id, column: c.key, printed: original, stated: fix.value });
        } else row.cells[c.key] = cellFrom(original, cls, F(cls));
        applyOverride(row, c.key, settings);
      } else if (kind === 'interest') {
        const ops = details.filter(d => d.kind === 'operation');
        const before = sum(ops, c.key, 'original'), after = sum(ops, c.key, 'repriced');
        const printedRate = r.label.match(/(?:@|at|:)\s*([\d.]+)\s*%/i);
        const studyRate = printedRate ? Number(printedRate[1]) / 100 : (study.assumptions.operatingInterestRatePct?.value ?? 0) / 100;
        if (settings.interestRate != null && studyRate > 0) row.displayLabel = `Interest On Operating Capital @ ${(settings.interestRate * 100).toFixed(2)}%`;
        const rateRatio = settings.interestRate == null ? 1 : studyRate > 0 ? settings.interestRate / studyRate : 1;
        const note = studyRate > 0 || settings.interestRate == null
          ? 'Establishment interest scales by the change in operating costs and the lender rate divided by the printed study rate; no year-specific monthly schedule is available.'
          : 'The study has no usable operating rate; the lender rate cannot be applied. Interest scales only with operating costs.';
        notes.add(note);
        row.cells[c.key] = { ...plainCell(original, original == null ? null : original * (before > 0 ? after / before : 1) * rateRatio, 'operatingInterest'), note };
        applyOverride(row, c.key, settings);
      } else if (kind === 'returns') {
        // Every income row carries the year's one income; a row printing another figure, or a blank, keeps it as its original.
        if (!incomeCells[c.key]) {
          const yieldValue = est.yieldRow?.values[k];
          const rep = salePrice != null && yieldValue != null ? yieldValue * salePrice : canon[k];
          incomeCells[c.key] = { ...plainCell(canon[k], rep), note: incomeNote };
          const v = settings.overrides[`income:${c.key}`];
          if (v != null) incomeCells[c.key] = { ...incomeCells[c.key], repriced: v, overridden: true };
        }
        const income = incomeCells[c.key];
        row.cells[c.key] = { ...income, ...plainCell(original, original == null && !income.original && !income.repriced ? null : income.repriced), note: income.note, overridden: income.overridden };
        if (income.original != null && (original == null ? income.original !== 0 : Math.abs(original - income.original) > 2)) miss(incomeMisses, i, `${c.label} ${original == null ? 'blank' : dollars(original)}, ${dollars(income.original)} used`);
      } else if (r.kind === 'accumulated') {
        const key = /CASH|EFECTIVO/.test(squashU(L)) ? 'cash' : 'total';
        let before = 0, after = 0;
        for (const prev of cols.slice(0, k + 1)) {
          before += amount(key, prev.key, 'original') - (incomeCells[prev.key]?.original ?? 0);
          after += amount(key, prev.key, 'repriced') - (incomeCells[prev.key]?.repriced ?? 0);
        }
        // The Spanish studies print the running total as net returns: -$23,245 is a $23,245 accumulated net cost.
        const flip = original != null && original !== 0 && near(original, -before) && !near(original, before) ? -1 : 1;
        row.cells[c.key] = deltaTotal(original, flip * before, flip * after);
      } else if (net) {
        // Computed from this year's (repriced) cost total and income, never carried from the printed figure.
        const value = (f: 'original' | 'repriced'): number | null => {
          const has = (key: string) => totals.get(key)?.cells[c.key]?.[f] != null;
          const inc = incomeCells[c.key]?.[f] ?? null;
          if (mirrorBlanks.get(i)?.[k] || (!(net.basis === 'total' && !totals.has('total') ? has('cash') || has('noncash') : has(net.basis)) && inc == null)) return null;
          const x = (net.profit ? -1 : 1) * (amount(net.basis, c.key, f) - (inc ?? 0));
          return !net.clamped || x >= 0 ? x : original === 0 ? 0 : null;
        };
        const study = value('original');
        row.cells[c.key] = plainCell(original, value('repriced'));
        if ((original ?? 0) !== 0 || (study ?? 0) !== 0 ? original == null || study == null || Math.abs(original - study) > 2 : false) miss(netMisses, i, `${c.label} ${original == null ? 'blank' : dollars(original)}, computed ${study == null ? 'blank' : dollars(study)}`);
      } else {
        // A total's parts: the items since the last heading or total line (a study may print no heading above its cash
        // overhead lines, as the almond studies do, or its non-cash lines, as 2003 apricots do), else those of its section.
        let group = sectionDetails;
        if (totalKey === 'operating') group = details.filter(d => d.kind === 'operation' || d.kind === 'interest');
        if (totalKey === 'cashOh' && !group.length) group = details.filter(isCash);
        if (totalKey === 'noncash' && !group.length) group = details.filter(isNoncash);
        // Higher totals: their part totals plus any lines printed after them (2002 Riverside grapes: interest after cash overhead).
        if (totalKey === 'cash') group = [...['operating', 'cashOh'].flatMap(key => totals.get(key) ? [totals.get(key)!] : []), ...sectionDetails];
        if (totalKey === 'total') group = [...['cash', 'noncash'].flatMap(key => totals.get(key) ? [totals.get(key)!] : []), ...sectionDetails];
        const before = sum(group, c.key, 'original'), after = sum(group, c.key, 'repriced');
        // A total printed without its lines (the Spanish summary tables' overhead) is priced by its own category.
        if (!group.length && original != null) {
          const cls: CellClass = totalKey === 'cashOh' ? { category: 'cashOverhead', confidence: 'column' } : totalKey === 'noncash' ? { category: 'nonCashOverhead', confidence: 'column' } : rowCategory(r.label, r.section);
          row.cells[c.key] = cellFrom(original, cls, F(cls));
          return;
        }
        row.cells[c.key] = deltaTotal(original, before, after);
        const residual = original == null ? 0 : original - before;
        if (residual) row.cells[c.key].note = `Printed total differs from its parsed components by $${residual.toLocaleString('en-US')}; this difference is retained without indexing.`;
        if (Math.abs(residual) > Math.max(3, Math.abs(original ?? 0) * 0.02)) notes.add(`${r.label}, ${c.label}: printed total differs from its parsed components by $${residual.toLocaleString('en-US')}.`);
      }
    });
    if (totalKey) totals.set(totalKey, row);
    if (kind === 'operation' || kind === 'overheadItem' || kind === 'interest') { details.push(row); sectionDetails.push(row); }
    else sectionDetails = []; // a total, income, net or accumulated line closes the lines above it
    rows.push(row);
  });
  // Where the study's own figures disagree, say so; the rows show the figures computed from the study's costs and income.
  const where = (i: number) => `${est.rows[i].label} (page ${est.rows[i].page})`;
  for (const [i, m] of incomeMisses) notes.add(`${where(i)}: the study prints another income than the year's income from production (${m.join('; ')}); its net rows use the year's income.`);
  for (const [i, m] of netMisses) {
    const n = nets.get(i)!;
    notes.add(`${where(i)}: the printed figure is not ${n.profit ? `income less ${n.basis} costs` : `${n.basis} costs less income`} (${m.join('; ')}); the computed figure is shown.`);
  }
  const estTotal = establishmentSummaryOf(study).total;
  const noCharge = noChargeReason(establishmentSummaryOf(study));
  const establishmentNote = [estTotal && `Establishment cost total: ${dollars(estTotal.value)} per acre in the study, ${establishmentSource(estTotal)}.`, noCharge && `${noCharge} No yearly establishment charge is included.`].filter(Boolean).join(' ') || null;
  notes.add('Establishment costs are repriced row by row from the establishment table, each row with the index for its category.');
  const last = cols.find(c => c.key === settings.summaryColumn) ?? cols.at(-1)!;
  const totalRow = totals.get('total') ?? totals.get('cash');
  return {
    studyId: study.source.id, title: est.title, layout: 'establishment', columns: cols, rows, columnKey: establishmentColumnKey(study, est),
    statedInsurance: slip && stated.length ? { slip, cells: stated } : null,
    referencePeriod: ref, targetPeriod: target, notes: [...notes], establishmentNote, priceSources, defaultSalePrice: defaultSalePrice(study, settings, target), yieldRow: est.yieldRow && { ...est.yieldRow, label: salePrice != null ? est.yieldRow.label.replace(/\$[\d,.]+/, `$${salePrice.toFixed(2)}`) : est.yieldRow.label }, summaryColumn: last.label,
    summary: summarize(details, totalRow?.cells[last.key]?.original ?? null, totalRow?.cells[last.key]?.repriced ?? null, totals.get('cash')?.cells[last.key]?.repriced ?? null),
  };
}

const quoted = (c: { page: number; quote: string } | null | undefined) => c?.quote ? { page: c.page, quote: c.quote } : null;

/** The production table's key: one line per column, from the study's own sentences where the parsed text has them. The
 *  Fuel, Lube & Repairs column is machine operating cost only (ASABE repair, fuel and lube formulas); the operator's
 *  labor is in the Labor column, at machine time x the labor factor x the wage. */
export function productionColumnKey(study: ParsedStudy, ratio: number | null): ColumnKeyEntry[] {
  const a = study.assumptions, factor = study.method.machineLaborFactor;
  const r = ratio ?? factor?.value ?? null;
  return [
    { column: 'Time (Hrs/A)', text: 'Machine hours per acre for each machine operation. On a hand operation the figure is labor hours.', source: null },
    { column: 'Labor Cost', text: `Hired labor at the study's hourly wages.${r ? ` For a machine operation, the operator's hours are the machine time x ${r}.` : ''}`, source: quoted(factor) ?? quoted(a.laborMachineRate) },
    { column: 'Fuel, Lube & Repairs', text: 'Machine operating cost only: fuel, lubricants and repairs for the equipment, costed per machine hour with the ASABE formulas. The operator is not in this column; that cost is in Labor.', source: quoted(a.fuelPriceDiesel ?? a.fuelPriceGas) },
    { column: 'Material Cost', text: 'Inputs applied in the operation, such as fertilizer, pesticides, water, bees and trees, at the study\'s prices.', source: null },
    { column: 'Custom/Rent', text: 'Work hired from a custom operator, whose rate covers their machine, fuel and labor, and rented equipment.', source: null },
    { column: 'Total Cost', text: 'The row\'s labor, fuel, lube and repairs, materials and custom work together. Interest and overhead lines carry only a total.', source: null },
  ];
}

/** The establishment table's key: what the year columns and the kinds of rows hold. */
export function establishmentColumnKey(study: ParsedStudy, est: EstablishmentTable): ColumnKeyEntry[] {
  const e = study.establishment;
  const span = est.years.length > 1 ? `, ${est.years[0]} through ${est.years.at(-1)}` : '';
  return [
    { column: 'Year columns', text: `Cost per acre in each year of establishment${span}, counted from planting.`, source: null },
    { column: 'Operation rows', text: 'Each line is the operation\'s whole cost for the year (labor, machinery, materials and custom work together), repriced with the index for its category.', source: null },
    ...(est.yieldRow ? [{ column: 'Income', text: 'The year\'s yield per acre x the sale price, in the years the planting bears a crop.', source: null }] : []),
    { column: 'Net and accumulated rows', text: `Net cost is the year's cost less its income. The accumulated net cost adds the years up${establishmentSummaryOf(study).annualCharge ? '; the study spreads that establishment cost over the production years as a yearly charge in mature production' : ''}.`, source: quoted(e?.accumulatedNetCost) ?? quoted(e?.method) },
  ];
}

function summarize(rows: RepricedRow[], totalOrig: number | null, totalRep: number | null, cashRep: number | null): RepricedTable['summary'] {
  const byCat = new Map<string, { category: Category; orig: number; series: string }>();
  let all = 0;
  for (const r of rows) {
    if (r.kind !== 'operation' && r.kind !== 'overheadItem' && r.kind !== 'interest') continue;
    for (const [k, c] of Object.entries(r.cells)) {
      if (k === 'total' && Object.keys(r.cells).length > 1) continue;
      if (!c.category || !c.original) continue;
      const key = `${c.category}:${c.seriesId ?? ''}`;
      const cur = byCat.get(key) ?? { category: c.category, orig: 0, series: c.seriesId ?? '' };
      cur.orig += c.original; if (!cur.series && c.seriesId) cur.series = c.seriesId; byCat.set(key, cur); all += c.original;
    }
  }
  const coverage = [...byCat.values()].map(v => ({ category: v.category, share: all ? v.orig / all : 0, seriesId: v.series })).sort((a, b) => b.share - a.share);
  const cpiShare = coverage.filter(c => c.seriesId === 'bls.cpi').reduce((s, c) => s + c.share, 0);
  const { pricedRows, fallbackRows } = fallbackCount(rows);
  return { totalPerAcreOriginal: round(totalOrig), totalPerAcreRepriced: round(totalRep), cashPerAcreRepriced: round(cashRep), coverage, cpiShare, pricedRows, fallbackRows };
}

/** True when an amount on this row was priced by the CPI fallback because no specific index matched its label. */
export const usesFallback = (row: RepricedRow) => Object.values(row.cells).some(c => c.fallback && !!c.original && !c.overridden);

/** Rows with an indexed amount, and how many of them fell to the CPI fallback. */
export function fallbackCount(rows: RepricedRow[]): { pricedRows: number; fallbackRows: number } {
  const priced = rows.filter(r => (r.kind === 'operation' || r.kind === 'overheadItem') && Object.values(r.cells).some(c => !!c.original && c.seriesId));
  return { pricedRows: priced.length, fallbackRows: priced.filter(usesFallback).length };
}
