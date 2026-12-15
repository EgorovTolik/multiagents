import { describe, it, expect } from 'vitest';
// WP-11: чистая логика WS-клиента из фронта (react при импорте не исполняется —
// хуки дёргаются только внутри useServer, который тест не трогает).
import { nextReconnectDelayMs } from '../../web/src/api';

describe('WS reconnect backoff (WP-11)', () => {
  it('экспоненциальная последовательность 1s→2s→4s→…', () => {
    expect(nextReconnectDelayMs(0)).toBe(1000);
    expect(nextReconnectDelayMs(1)).toBe(2000);
    expect(nextReconnectDelayMs(2)).toBe(4000);
    expect(nextReconnectDelayMs(3)).toBe(8000);
    expect(nextReconnectDelayMs(4)).toBe(16000);
  });

  it('кап на 30s для больших attempt', () => {
    expect(nextReconnectDelayMs(5)).toBe(30000);
    expect(nextReconnectDelayMs(10)).toBe(30000);
    expect(nextReconnectDelayMs(100)).toBe(30000);
  });

  it('monotonic и никогда не превышает макс', () => {
    let prev = 0;
    for (let i = 0; i < 20; i++) {
      const d = nextReconnectDelayMs(i);
      expect(d).toBeGreaterThanOrEqual(prev);
      expect(d).toBeLessThanOrEqual(30000);
      prev = d;
    }
  });
});