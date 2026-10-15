/**
 * §3.1 — аддитивное разбиение секрета: инварианты, диапазон, свежесть случайности.
 * Эталоны — из `docs/architecture.md` §3.1, D6, D7 и §7.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  MAX_SHARE_ABS,
  MAX_SHARES,
  MIN_SHARES,
  SHARE_LIMIT,
  SmpcError,
  assertSharesPayload,
  assertSplit,
  randomShare,
  splitSecret,
  splitSecretVector,
} from './splitSecret';
import { sum } from './testData';

afterEach(() => {
  vi.restoreAllMocks();
});

// ─────────────────────────────────────────────────────────────────────────────
// §3.1 — разбиение секрета
// ─────────────────────────────────────────────────────────────────────────────

describe('splitSecret — инварианты §3.1', () => {
  it('даёт ровно K долей, сумма равна секрету, всё целое и |share| < 2^31', () => {
    for (let k = MIN_SHARES; k <= MAX_SHARES; k += 1) {
      for (let value = 0; value <= 20; value += 1) {
        const shares = splitSecret(value, k);
        expect(shares).toHaveLength(k);
        expect(sum(shares)).toBe(value);
        for (const share of shares) {
          expect(Number.isSafeInteger(share)).toBe(true);
          expect(Math.abs(share)).toBeLessThan(2 ** 31);
        }
      }
    }
  });

  it('выдерживает 1000 вызовов на каждом K без нарушения инвариантов', () => {
    for (let k = MIN_SHARES; k <= MAX_SHARES; k += 1) {
      for (let i = 0; i < 1000; i += 1) {
        const value = i % 21; // 0..20
        const shares = splitSecret(value, k);
        expect(shares).toHaveLength(k);
        expect(sum(shares)).toBe(value);
        expect(shares.every((s) => Number.isSafeInteger(s) && Math.abs(s) <= MAX_SHARE_ABS)).toBe(
          true,
        );
      }
    }
  });

  it('устойчив при отрицательных значениях (не используется, но инвариант должен держаться)', () => {
    for (let k = MIN_SHARES; k <= MAX_SHARES; k += 1) {
      const shares = splitSecret(-7, k);
      expect(shares).toHaveLength(k);
      expect(sum(shares)).toBe(-7);
    }
  });

  /**
   * K = 1 и K = 2 недопустимы (MIN_SHARES): итог публикуется открытым текстом,
   * поэтому при двух экспертах второй восстанавливается вычитанием — разбиение
   * на 1 или 2 доли конфиденциальности не даёт.
   */
  it('отказывает в K = 1 и K = 2: без ≥ 3 долей разбиение не прячет секрет', () => {
    for (const k of [0, 1, 2]) {
      expect(() => splitSecret(9, k)).toThrow(SmpcError);
    }
  });

  it('перестановка долей не меняет сумму (структурная невозможность выделить замыкающую)', () => {
    const original = splitSecret(4, 6);
    const shuffled = [...original].sort((a, b) => b - a);
    expect(shuffled).toHaveLength(original.length);
    expect(sum(shuffled)).toBe(sum(original));
  });

  it('две разные разбивки одного секрета не совпадают — секрет не восстановим из одной строки', () => {
    const a = splitSecret(3, 5);
    const b = splitSecret(3, 5);
    expect(a).not.toEqual(b);
  });

  /**
   * BUG 3: каждое значение обязано брать свежую случайность. Переиспользование
   * доли для двух секретов раскрывало бы их разность (побочный канал), поэтому
   * проверяем именно пересечение долей, а не просто различие массивов.
   *
   * Замыкающая доля при переносе излишка может упереться в границу ±MAX_SHARE_ABS;
   * такая «насыщенная» доля детерминирована и не является переиспользованием
   * случайности, поэтому из сравнения её исключаем.
   */
  it('два последовательных вызова с разными секретами не имеют общей доли', () => {
    for (const [first, second] of [
      [7, 13],
      [0, 42],
      [-5, 5],
    ] as const) {
      const a = splitSecret(first, 4);
      const b = splitSecret(second, 4);
      expect(a).toHaveLength(4);
      expect(b).toHaveLength(4);
      for (const share of a) {
        if (Math.abs(share) === MAX_SHARE_ABS) continue;
        expect(b).not.toContain(share);
      }
    }
  });

  it('использует crypto.getRandomValues, а не Math.random', () => {
    const spy = vi.spyOn(Math, 'random').mockImplementation(() => {
      throw new Error('Math.random() недопустим в SMPC-ядре (D7)');
    });
    const spyCrypto = vi.spyOn(globalThis.crypto, 'getRandomValues');
    try {
      const shares = splitSecret(2, 5);
      expect(sum(shares)).toBe(2);
      expect(spyCrypto).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      spyCrypto.mockRestore();
    }
  });

  it('случайные доли лежат в [-1e9, 1e9] и не вырождены', () => {
    const sample = Array.from({ length: 500 }, () => randomShare());
    for (const share of sample) {
      expect(Math.abs(share)).toBeLessThanOrEqual(SHARE_LIMIT);
    }
    expect(new Set(sample).size).toBe(sample.length);
    const positive = sample.filter((s) => s > 0).length;
    expect(positive).toBeGreaterThan(100);
    expect(positive).toBeLessThan(400);
  });

  it('отрицает некорректный вход', () => {
    expect(() => splitSecret(1.5, 3)).toThrow(SmpcError);
    expect(() => splitSecret(Number.NaN, 3)).toThrow(SmpcError);
    expect(() => splitSecret(1, 0)).toThrow(SmpcError);
    // Граница берётся от константы, а не зашивается числом: предел K поднимали
    // с 20 до 100, и литерал `21` перестал быть «чуть выше предела» — он стал
    // допустимым значением, из-за чего проверка перестала что-либо утверждать.
    expect(() => splitSecret(1, MAX_SHARES + 1)).toThrow(SmpcError);
    expect(() => splitSecret(1, 2.5)).toThrow(SmpcError);
  });

  it('assertSplit ловит нарушенный набор долей', () => {
    expect(() => assertSplit(6, 3, [1, 2, 3])).not.toThrow();
    expect(() => assertSplit(5, 3, [1, 2])).toThrow(SmpcError);
    expect(() => assertSplit(5, 3, [1, 2, 1])).toThrow(SmpcError);
    expect(() => assertSplit(5, 3, [1, 2, 2 ** 31])).toThrow(SmpcError);
  });
});

describe('splitSecretVector — формат тела submit-shares', () => {
  it('строит ключи 0..n-1 и каждое значение разбито на K долей', () => {
    const payload = splitSecretVector([3, 1, 2], 4);
    expect(Object.keys(payload)).toEqual(['0', '1', '2']);
    expect(sum(payload['0'] ?? [])).toBe(3);
    expect(sum(payload['1'] ?? [])).toBe(1);
    expect(sum(payload['2'] ?? [])).toBe(2);
    for (const row of Object.values(payload)) expect(row).toHaveLength(4);
  });

  it('assertSharesPayload пропускает корректный payload и ловит лишние/пропущенные индексы', () => {
    const payload = splitSecretVector([1, 1], 3);
    expect(() => assertSharesPayload(payload, [5, 6, 7], 2, 3)).not.toThrow();
    expect(() => assertSharesPayload({ ...payload, '2': [1, 2, 3] }, undefined, 2, 3)).toThrow(
      SmpcError,
    );
    expect(() => assertSharesPayload({ '0': [1, 2, 3] }, undefined, 2, 3)).toThrow(SmpcError);
    expect(() => assertSharesPayload(payload, [1, 2], 2, 3)).toThrow(SmpcError);
  });
});
