/**
 * WP-R3d (#46-гигиена): validateParam — проверка «..» сегментами пути,
 * а не substring-поиском (легитимные имена вида «my..file.md» больше не режутся).
 */

import { describe, it, expect } from 'vitest';
import { validateParam } from '../src/utils';

describe('validateParam (WP-R3d: сегментная проверка «..»)', () => {
  it('отклоняет пустое значение, «/» и сегмент «..»', () => {
    expect(validateParam('')).toBe(false);
    expect(validateParam('..')).toBe(false);
    expect(validateParam('../x')).toBe(false);
    expect(validateParam('a/b')).toBe(false); // параметр — один сегмент пути
    expect(validateParam('.%2f..')).toBe(true); // % не декодируется здесь — литерал-имя
  });

  it('обычные идентификаторы и имена файлов валидны', () => {
    expect(validateParam('agent-1')).toBe(true);
    expect(validateParam('lessons.md')).toBe(true);
    expect(validateParam('...')).toBe(true); // «...» — не сегмент «..»
  });

  it('«..»-субстрат внутри имени легитимен (#46: раньше резалось)', () => {
    expect(validateParam('my..file.md')).toBe(true);
    expect(validateParam('a...b')).toBe(true);
    expect(validateParam('note..txt.bak')).toBe(true);
  });
});
