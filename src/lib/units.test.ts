import { describe, expect, it } from 'vitest';
import { saleUnit, unitLabel } from './units';

describe('sale units on screen', () => {
  it('tidies the study\'s printed unit', () => {
    expect(unitLabel('Lb.')).toBe('lb');
    expect(unitLabel('Lbs.')).toBe('lb');
    expect(unitLabel('*cartons')).toBe('carton');
    expect(unitLabel('crtn*')).toBe('carton');
    expect(unitLabel('Crtn')).toBe('carton');
    expect(unitLabel('Ton')).toBe('ton');
    expect(unitLabel('40 lb box')).toBe('40 lb box');
    expect(unitLabel('bale equivalent')).toBe('bale equivalent');
    expect(unitLabel('')).toBeNull();
    expect(unitLabel(null)).toBeNull();
  });

  it('reads the establishment sale price unit from the yield label, then the main return line, never "unit" when either says', () => {
    expect(saleUnit('Meat Pounds Per Acre @ $2.50/lb')).toBe('lb');
    // "Tons Per Acre:" prints no price; the main line is per Ton (grapes, Napa 2020)
    expect(saleUnit('Tons Per Acre:', 'Ton')).toBe('ton');
    expect(saleUnit('Tons Per Acre:')).toBe('ton');
    expect(saleUnit('PACKOUT YIELD (37.5 lb Cartons/Acre):', 'ctn')).toBe('carton');
    expect(saleUnit('Yield: 28 Pound Boxes')).toBe('box');
    expect(saleUnit('Price: $1.25/Lb. Yield: Dry, In-Shell Pounds Per Acre:')).toBe('lb');
    expect(saleUnit('Flowers Per Acre')).toBe('unit');
  });
});
