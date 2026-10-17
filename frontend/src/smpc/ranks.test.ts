/**
 * §4.2, §4.5 — стандартизированные ранги и Largest-Remainder;
 * §4.6, §4.7 — принцип Борда и итоговый порядок.
 * Эталоны — из `docs/architecture.md` §4.2, §4.5, §4.6, §4.7 и §7.
 *
 * §4.4 (коэффициент конкордации) намеренно живёт в `kendallW.test.ts`: это
 * самый объёмный набор проверок в ядре, и вместе с §4.2/§4.5/§4.6/§4.7 файл
 * не поместился бы в 250 строк.
 */
import { describe, expect, it } from 'vitest';

import {
  bordaScores,
  exactRanksByAlternative,
  inducedRanksFromScores,
  integerizeTieRanks,
  largestRemainderIntegerize,
  midRank,
  orderByTotals,
  tieGroupsFromScores,
} from './ranks';
import { SmpcError } from './splitSecret';
import { sum, setPartitions, randomPartitions } from './testData';

// ─────────────────────────────────────────────────────────────────────────────
// §4.2 / §4.5 — стандартизированные ранги и Largest-Remainder
// ─────────────────────────────────────────────────────────────────────────────

describe('midRank — §4.2', () => {
  it('r̄ = k + (t − 1)/2', () => {
    expect(midRank(1, 1)).toBe(1);
    expect(midRank(3, 1)).toBe(3);
    expect(midRank(1, 2)).toBe(1.5);
    expect(midRank(2, 3)).toBe(3);
    expect(midRank(1, 3)).toBe(2);
    expect(midRank(1, 4)).toBe(2.5);
    expect(midRank(5, 2)).toBe(5.5);
  });
});

describe('exactRanksByAlternative — раскладка по индексам альтернатив', () => {
  it('раскладывает полуцелые средние ранги по индексам в порядке альтернатив', () => {
    // группы: [0,1] на местах 1–2 (r̄=1.5), [2] на месте 3 (r̄=3), [3,4] на местах 4–5 (r̄=4.5)
    const exact = exactRanksByAlternative(5, [[0, 1], [2], [3, 4]]);
    expect(exact).toEqual([1.5, 1.5, 3, 4.5, 4.5]);
  });

  it('сумма точных рангов всегда равна n(n+1)/2', () => {
    const cases: readonly (readonly (readonly number[])[])[] = [
      [[0], [1], [2], [3], [4]],
      [[0, 1], [2], [3], [4]],
      [[0], [1, 2], [3], [4]],
      [[0, 1, 2], [3], [4]],
      [[0, 1], [2, 3], [4]],
      [[0, 1, 2, 3], [4]],
      [[0, 1, 2], [3, 4]],
      [[0], [1, 2, 3], [4]],
      [[0, 1, 2, 3, 4]],
    ];
    for (const groups of cases) {
      const exact = exactRanksByAlternative(5, groups);
      expect(sum(exact)).toBe((5 * 6) / 2);
    }
  });

  it('ловит повтор альтернативы и неполное покрытие', () => {
    expect(() => exactRanksByAlternative(3, [[0, 1], [1]])).toThrow(SmpcError);
    expect(() => exactRanksByAlternative(3, [[0, 1]])).toThrow(SmpcError);
    expect(() => exactRanksByAlternative(3, [[], [0, 1, 2]])).toThrow(SmpcError);
  });
});

describe('largestRemainderIntegerize — §4.5 (Largest-Remainder / Hare quota)', () => {
  it('эталон §4.5: группа из 3 на местах 1..3 → exact 2,2,2 → base уже даёт 6', () => {
    expect(largestRemainderIntegerize([2, 2, 2])).toEqual([2, 2, 2]);
  });

  it('эталон §4.5: n = 2, полная ничья → exact 1.5,1.5 → [2, 1], сумма 3', () => {
    const result = largestRemainderIntegerize([1.5, 1.5]);
    expect(sum(result)).toBe(3);
    expect(result).toEqual([2, 1]);
  });

  it('целые точные ранги не трогаются', () => {
    expect(largestRemainderIntegerize([1, 2, 3, 4, 5])).toEqual([1, 2, 3, 4, 5]);
  });

  it('две пары подряд: ничьи «1–2» и «3–4» дают сумму 10 и отклонение ≤ 0.5', () => {
    const exact = exactRanksByAlternative(4, [[0, 1], [2, 3]]);
    expect(exact).toEqual([1.5, 1.5, 3.5, 3.5]);
    const result = largestRemainderIntegerize(exact);
    expect(sum(result)).toBe(10);
    for (let i = 0; i < 4; i += 1) {
      expect(Math.abs((result[i] ?? 0) - (exact[i] ?? 0))).toBeLessThanOrEqual(0.5);
    }
  });

  it('полный перебор всех разбиений для n = 2..11: сумма n(n+1)/2 и |err| ≤ 0.5', () => {
    for (let n = 2; n <= 11; n += 1) {
      const partitions = setPartitions(n);
      for (const groups of partitions) {
        const exact = exactRanksByAlternative(n, groups);
        const result = largestRemainderIntegerize(exact);
        expect(sum(result)).toBe((n * (n + 1)) / 2);
        for (let i = 0; i < n; i += 1) {
          const e = exact[i] ?? 0;
          const r = result[i] ?? 0;
          expect(Number.isInteger(r)).toBe(true);
          expect(Math.abs(r - e)).toBeLessThanOrEqual(0.5);
        }
      }
    }
  });

  it('выборочный перебор для n = 12..20: инварианты держатся', () => {
    for (let n = 12; n <= 20; n += 1) {
      for (const groups of randomPartitions(n, 3000)) {
        const exact = exactRanksByAlternative(n, groups);
        const result = largestRemainderIntegerize(exact);
        expect(sum(result)).toBe((n * (n + 1)) / 2);
        for (let i = 0; i < n; i += 1) {
          expect(Math.abs((result[i] ?? 0) - (exact[i] ?? 0))).toBeLessThanOrEqual(0.5);
        }
      }
    }
  });

  it('детерминирован: один и тот же вход — один и тот же выход', () => {
    const exact = exactRanksByAlternative(6, [[0, 1], [2, 3], [4], [5]]);
    expect(largestRemainderIntegerize(exact)).toEqual(largestRemainderIntegerize(exact));
  });

  it('при равенстве дробных частей решает меньший индекс', () => {
    // 4 полуцелых: 1.5, 1.5, 2.5, 2.5 → base 1,1,2,2 sum 6, target 10, rem 4
    const result = largestRemainderIntegerize([1.5, 1.5, 2.5, 2.5]);
    expect(result).toEqual([2, 2, 3, 3]);
    expect(sum(result)).toBe(10);
  });
});

describe('integerizeTieRanks — целые ранги эксперта с ничьями', () => {
  it('n = 3, ничья первых двух (1.5, 1.5) и третья отдельно (3)', () => {
    // exact = [1.5, 1.5, 3] → base [1,1,3] sum 5, target 6, rem 1 → [2, 1, 3]
    const result = integerizeTieRanks(3, [[0, 1], [2]]);
    expect(result).toEqual([2, 1, 3]);
    expect(sum(result)).toBe(6);
  });

  it('n = 3, только вторая и третья связаны', () => {
    const result = integerizeTieRanks(3, [[0], [1, 2]]);
    expect(sum(result)).toBe(6);
    expect(result).toEqual([1, 3, 2]);
  });

  it('n = 3, все три неразличимы (r̄ = 2) — округлять нечего', () => {
    const result = integerizeTieRanks(3, [[0, 1, 2]]);
    expect(result).toEqual([2, 2, 2]);
  });

  it('n = 2, обе альтернативы неразличимы — как в эталоне §4.4 (1.5, 1.5)', () => {
    const result = integerizeTieRanks(2, [[0, 1]]);
    expect(sum(result)).toBe(3);
    expect(result).toEqual([2, 1]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §4.6 / §4.7 — Борда и порядок
// ─────────────────────────────────────────────────────────────────────────────

describe('bordaScores — §4.6', () => {
  it('эталон §4.6: N=3, n=4, R=(3,6,9,12) → s=(9,6,3,0), лучшая — ранг 1', () => {
    expect(bordaScores([3, 6, 9, 12], 3)).toEqual([9, 6, 3, 0]);
  });

  it('совпадает с прямой формулой Σ(n − r)', () => {
    const n = 5;
    const expertRanks = [
      [1, 2, 3, 4, 5],
      [2, 1, 4, 3, 5],
      [5, 4, 3, 2, 1],
    ];
    const totals = [0, 1, 2, 3, 4].map((j) =>
      expertRanks.reduce((acc, ranks) => acc + (ranks[j] ?? 0), 0),
    );
    const s = bordaScores(totals, expertRanks.length);
    for (let j = 0; j < n; j += 1) {
      const direct = expertRanks.reduce((acc, ranks) => acc + (n - (ranks[j] ?? 0)), 0);
      expect(s[j]).toBe(direct);
    }
  });
});

describe('orderByTotals — §4.7 / D3', () => {
  it('lower_better сортирует по возрастанию суммы, tie — по индексу', () => {
    const rows = orderByTotals({ '0': 6, '1': 3, '2': 6 }, ['A', 'B', 'C'], 'lower_better');
    expect(rows.map((r) => [r.index, r.total, r.position])).toEqual([
      [1, 3, 1],
      [0, 6, 2],
      [2, 6, 3],
    ]);
  });

  it('higher_better сортирует по убыванию', () => {
    const rows = orderByTotals({ '0': 2, '1': 7 }, ['A', 'B'], 'higher_better');
    expect(rows.map((r) => r.index)).toEqual([1, 0]);
    expect(rows.map((r) => r.position)).toEqual([1, 2]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Ранжирование, выведенное из ОЦЕНОК (тип `scores`, второй канал W)
// ─────────────────────────────────────────────────────────────────────────────

describe('tieGroupsFromScores — порядок, который задают оценки', () => {
  it('единодушные убывающие оценки дают три группы по одному', () => {
    expect(tieGroupsFromScores([10, 5, 1])).toEqual([[0], [1], [2]]);
  });

  it('равные оценки схлопываются в ничью, порядок внутри — по индексу', () => {
    // Оценки 5,5,1 → 0 и 1 делят первое-второе места, 2 — третье.
    expect(tieGroupsFromScores([5, 5, 1])).toEqual([[0, 1], [2]]);
  });

  it('lower_better переворачивает порядок: меньшее лучше', () => {
    expect(tieGroupsFromScores([1, 5, 10], 'lower_better')).toEqual([[0], [1], [2]]);
  });

  it('отвергает пустой и нечисловой вектор', () => {
    expect(() => tieGroupsFromScores([])).toThrow(SmpcError);
    expect(() => tieGroupsFromScores([1, Number.NaN])).toThrow(SmpcError);
  });
});

describe('inducedRanksFromScores — целые ранги канала W', () => {
  it('единодушие даёт строгий порядок 1..n', () => {
    expect(inducedRanksFromScores(3, [10, 5, 1])).toEqual([1, 2, 3]);
  });

  it('ничья нечётного размера переживает Largest-Remainder', () => {
    // Три равные верхние оценки делят места 1..3 → средний ранг 2; четвёртая — 4.
    expect(inducedRanksFromScores(4, [5, 5, 5, 1])).toEqual([2, 2, 2, 4]);
  });

  it('Σ r = n(n+1)/2 всегда — инвариант, который проверяет сервер', () => {
    const n = 4;
    const target = (n * (n + 1)) / 2;
    for (const scores of [
      [1, 2, 3, 4],
      [4, 3, 2, 1],
      [2, 2, 2, 2],
      [9, 7, 8, 5],
    ]) {
      const ranks = inducedRanksFromScores(n, scores);
      expect(sum(ranks)).toBe(target);
      expect(ranks.every((rank) => rank >= 1 && rank <= n)).toBe(true);
    }
  });
});
