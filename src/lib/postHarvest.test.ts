import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import type { ParsedStudy } from '../data/studySchema';
import { operatingInterest, POST_HARVEST_CREDIT } from './reprice';

const load = (id: string) => JSON.parse(readFileSync(`data/studies/parsed/${id}.json`, 'utf8')) as ParsedStudy;

describe('post-harvest interest credit', () => {
  it('almonds 2024 SV: 79 through August less the post-harvest credit, printed 63 (p.10, monthly table p.21)', () => {
    const s = load('almonds-2024sacvalleyalmonds7-5-24-final-draft');
    expect(POST_HARVEST_CREDIT[s.source.id]?.page).toBe(10);
    const op = s.monthly!.operatingPerAcre!.reduce((a, b) => a + b, 0);
    const r = operatingInterest(s, op, 0.09)!;
    expect(r.value).toBeGreaterThan(62);
    expect(r.value).toBeLessThan(66);
    expect(r.note).toMatch(/negative interest charge/);
  });
});
