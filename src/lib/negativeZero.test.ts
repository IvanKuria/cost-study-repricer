import { describe, expect, it } from 'vitest';
import { money, num0 } from '@/ui';
import { fmt } from './exportShared';
import { changeValue } from './exportChanges';

// A figure that rounds to zero prints 0, never "-0" or "−$0" (the garbanzo study's interest total is -0.3).
describe('no negative zero', () => {
  it('on screen', () => {
    expect(num0(-0.3)).toBe('0');
    expect(money(-0.4)).toBe('$0');
    expect(money(-0.6)).toBe('−$1');
    expect(num0(-1234.4)).toBe('−1,234');
  });
  it('in the table and exports', () => {
    expect(fmt(-0.3)).toBe('0');
    expect(fmt(-0.5)).toBe('0');
    expect(fmt(-2.6)).toBe('-3');
  });
  it('in the changes list', () => {
    expect(changeValue(-0.2, 'money')).toBe('$0');
    expect(changeValue(-12.7, 'money')).toBe('-$13');
    expect(changeValue(-0.00001, 'money2')).toBe('$0.00');
    expect(changeValue(-1.5, 'money2')).toBe('-$1.50');
  });
});
