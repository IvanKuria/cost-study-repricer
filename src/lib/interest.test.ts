import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import type { ParsedStudy } from '../data/studySchema';
import { operatingInterest, studyInterestPlan } from './reprice';

const load = (id: string) => JSON.parse(readFileSync(`data/studies/parsed/${id}.json`, 'utf8')) as ParsedStudy;
const opsOf = (s: ParsedStudy) => s.costsPerAcre.operations.reduce((t, o) => t + (o.totalCost ?? 0), 0);
const atStudyRate = (id: string) => {
  const s = load(id);
  return { s, plan: studyInterestPlan(s), r: operatingInterest(s, opsOf(s), s.assumptions.operatingInterestRatePct!.value / 100)! };
};

// Interest on operating capital at the study's own rate and costs reproduces the printed figure, one class of fix each.
describe('interest on operating capital reproduces the print', () => {
  it('months in the table\'s column order, not calendar order: 2023 iceberg lettuce, NOV..APR, printed 144', () => {
    const { plan, r } = atStudyRate('lettuce-2023-iceberglettuce-full-final');
    expect(plan.season!.months.map(m => m.month)).toEqual([10, 11, 0, 1, 2, 3]);
    expect(Math.abs(r.value - 144)).toBeLessThan(2);
  });

  it('a season longer than a year keeps all its columns: 2024 strawberries, 15 months, printed 4257', () => {
    const { plan, r } = atStudyRate('strawberries-2024strawberry-full-final-march2024');
    expect(plan.season!.months).toHaveLength(15);
    expect(plan.scaled).toBeNull();
    expect(Math.abs(r.value - 4257) / 4257).toBeLessThan(0.02);
  });

  it('a 12-column table that starts mid-season is rotated to the printed interest row: 2002 minneola, MAY..APR, printed 124', () => {
    const { plan, r } = atStudyRate('citrus-minneola-minneolovs02');
    expect(plan.season!.months[0].month).toBe(4);
    expect(Math.abs(r.value - 124)).toBeLessThan(1);
  });

  it('the costs table\'s rate where the text disagrees and the print is at the table\'s: 2011 cherries, 5.75 not 7.75, printed 60', () => {
    const { s, r } = atStudyRate('cherries-cherryvn2011');
    expect(s.assumptions.operatingInterestRatePct!.value).toBe(5.75);
    expect(Math.abs(r.value - 60)).toBeLessThan(2);
  });

  it('the text\'s rate where the print is at the text\'s: 2016 SJV alfalfa, 4.25 not the table\'s 5.75, printed 11', () => {
    const { s, r } = atStudyRate('alfalfa-16alfalfasjv300acfinal-41916');
    expect(s.assumptions.operatingInterestRatePct!.value).toBe(4.25);
    expect(Math.abs(r.value - 11)).toBeLessThan(2.5);
  });

  it('where month by month cannot reproduce the print, the printed figure is scaled, and says so: 2011 SD avocados, printed 94.73', () => {
    const { plan, r } = atStudyRate('avocados-avocadoconventionalsdr2011');
    expect(plan.season).toBeNull();
    expect(plan.scaled!.why).toMatch(/not the printed 94.73/);
    expect(r.value).toBeCloseTo(94.73, 2);
    expect(r.note).toMatch(/scaled by the rate ratio/);
  });

  it('a study that prints no interest and whose rows equal TOTAL OPERATING charges none: 2020 NF pasture', () => {
    const { r } = atStudyRate('pasture-20pasturesnfhproduction');
    expect(r.value).toBe(0);
  });
});
