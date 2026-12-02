import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import type { ParsedStudy } from '../data/studySchema';
import { atStatedRate, insuranceSlip } from './insuranceSlip';
import { DEFAULT_SETTINGS, referencePeriod, repriceStudy } from './reprice';

// Property insurance printed at a tenth of the stated rate (the lead's decision: charge the stated rate, keep the printed
// figure as the original). The 2024 Sacramento Valley almond study states ".710 percent" (page 11) and prints $21 per acre
// beside $290 of property taxes at 1 percent: 0.071 percent.

const load = (id: string) => JSON.parse(readFileSync(`data/studies/parsed/${id}.json`, 'utf8')) as ParsedStudy;
const ALMONDS = load('almonds-2024sacvalleyalmonds7-5-24-final-draft');
const own = (s: ParsedStudy) => ({ targetPeriod: referencePeriod(s, DEFAULT_SETTINGS).period });
const row = (t: ReturnType<typeof repriceStudy>, id: string) => t.rows.find(r => r.id === id)!;

describe('the slip, read from the study\'s own rows', () => {
  it('finds it where every equipment and investment row charges a tenth of the stated rate', () => {
    expect(insuranceSlip(ALMONDS)).toMatchObject({ statedPct: 0.71, chargedPct: 0.071, taxPct: 1, page: 11 });
  });
  it('does not guess: a study charging its stated rate, a stated rate that is itself a typo, and too few rows to tell', () => {
    expect(insuranceSlip(load('apples-apples-santa-cruz-conv-processing'))).toBeNull(); // 0.74 percent stated and charged
    expect(insuranceSlip(load('olives-olivetablesv2011'))).toBeNull(); // "7.75%" on page 8, 0.775 percent charged
    expect(insuranceSlip(load('grapes-wine-2020napawinegrape'))).toBeNull(); // one row
  });
  it('confirms each printed amount by the property taxes beside it', () => {
    const slip = insuranceSlip(ALMONDS)!;
    expect(atStatedRate(slip, 21, 290)).toEqual({ value: 290 * 0.71, taxes: 290, from: 'taxes' }); // 290 x 0.071% = 20.59: rounding
    expect(atStatedRate(slip, 24, 352)?.from).toBe('tenfold');                                      // 25.0 expected: within 8 percent
    expect(atStatedRate(slip, 24, 352)?.value).toBeCloseTo(240, 6);
    expect(atStatedRate(slip, 210, 290)).toBeNull();                                                // already at the stated rate
    expect(atStatedRate(slip, 21, null)).toBeNull();                                                // nothing to check against
  });
});

describe('the repricer charges the stated rate', () => {
  const on = repriceStudy(ALMONDS, { ...own(ALMONDS), layout: 'production' });
  const off = repriceStudy(ALMONDS, { ...own(ALMONDS), layout: 'production', statedInsurance: false });

  it('almonds 2024 Sacramento Valley: property insurance $21 printed, $207 at 0.710 percent; total $7,800 printed, $8,030', () => {
    // The $21 line holds the $5.29 establishment share (investment table, page 23) and $15.71 on the other investments.
    expect(row(on, 'oh-7').cells.total).toMatchObject({ original: 15.71, statedInsurance: true });
    expect(row(on, 'oh-7').cells.total.repriced).toBeCloseTo(290 * 0.71 - 52.9, 2); // $205.90 less the share at ten times $5.29
    expect(row(on, 'oh-7-establishment').cells.total).toMatchObject({ original: 5.29, statedInsurance: true });
    // 0.710% x the establishment cost / 2; the cost rises with the establishment years' insurance at the stated rate.
    expect(row(on, 'oh-7-establishment').cells.total.repriced).toBeCloseTo(54.34, 2);
    expect(row(on, 'total').cells.total.original).toBe(7800);
    expect(row(on, 'total').cells.total.repriced).toBeCloseTo(8029.84, 1);
    expect(row(off, 'total').cells.total.repriced).toBeCloseTo(7800, 0);
    expect(on.notes).toContain('Property Insurance, other investments: The study prints $15.71, which is 0.071 percent of average value; its text states 0.710 percent (page 11). Charged at the stated rate: $153 ($290 property taxes at 1 percent x 0.710 / 1, less the establishment share of $52.90; repriced with the CPI).');
    expect(on.statedInsurance?.cells.map(c => c.rowId).sort()).toEqual(['oh-7', 'oh-7-establishment']);
    expect(off.statedInsurance).toBeNull();
  });

  it('the establishment years too, and every total and accumulated cost above them', () => {
    const e = repriceStudy(ALMONDS, own(ALMONDS)), e0 = repriceStudy(ALMONDS, { ...own(ALMONDS), statedInsurance: false });
    const ins = e.rows.find(r => r.label === 'Property Insurance')!;
    expect(ins.cells.y4).toMatchObject({ original: 21, statedInsurance: true });
    expect(ins.cells.y4.repriced).toBeCloseTo(205.9, 2);
    const acc = (t: typeof e) => t.rows.find(r => r.label === 'ACCUMULATED NET CASH COSTS/ACRE')!.cells;
    const added = Object.keys(ins.cells).map(c => (ins.cells[c].repriced ?? 0) - (ins.cells[c].original ?? 0));
    expect(acc(e0).y6.repriced).toBeCloseTo(20224, 0);
    expect(acc(e).y6.repriced! - acc(e0).y6.repriced!).toBeCloseTo(added.reduce((a, b) => a + b, 0), 6);
  });

  it('at a later month the corrected line is repriced like the rest of cash overhead', () => {
    const t = repriceStudy(ALMONDS, { targetPeriod: '2026-07', layout: 'production' });
    const c = row(t, 'oh-7').cells.total;
    expect(c.original).toBe(15.71);
    expect(c.repriced! / 153).toBeCloseTo(c.factor!, 6);
  });
});

describe('every study: the correction is documented where it is made', () => {
  const IDS = readdirSync('data/studies/parsed').filter(f => f.endsWith('.json')).map(f => f.replace(/\.json$/, ''));
  it('each corrected cell keeps the printed figure as its original and says why; nothing else moves at the study\'s own month', () => {
    const bad: string[] = [];
    let corrected = 0;
    for (const id of IDS) {
      const s = load(id);
      if (!s.costsPerAcre.totalCost && !s.costsPerAcre.operatingTotal) continue;
      const on = repriceStudy(s, { ...own(s), layout: 'production' });
      const off = repriceStudy(s, { ...own(s), layout: 'production', statedInsurance: false });
      if (on.statedInsurance) corrected++;
      for (const r of on.rows) for (const [k, c] of Object.entries(r.cells)) {
        if (!c) continue;
        if (c.statedInsurance && (c.original == null || !/Charged at the stated rate/.test(c.note ?? ''))) bad.push(`${id} ${r.id}.${k}: no original or note`);
        const was = off.rows.find(o => o.id === r.id)?.cells[k as keyof typeof r.cells];
        // only the insurance cells, and the totals and charges that include them, may differ from the print-kept run
        if (!on.statedInsurance && was && Math.abs((c.repriced ?? 0) - (was.repriced ?? 0)) > 0.005) bad.push(`${id} ${r.id}.${k} moved with no correction`);
      }
    }
    expect(bad).toEqual([]);
    expect(corrected).toBeGreaterThan(80);
  });
});
