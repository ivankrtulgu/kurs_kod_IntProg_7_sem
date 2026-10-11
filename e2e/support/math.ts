/**
 * Независимая реализация агрегации «методички» (docs/architecture.md §4).
 *
 * Нужна одна причина: тест обязан считать эталон сам, а не доверять значению,
 * которое вернул сервер. Если обе стороны используют один и тот же код,
 * опечатка в `aggregation.py` останется незамеченной.
 *
 * Формулы переписаны по ТЗ AGENTS.md §8, а не портированы из бэкенда.
 */

import type { RankingItemView } from './contract';

/** Сумма рангов: R_j = Σ_i r_ij. Для `ranking` это и есть базовый метод. */
export function rankTotals(rankVectors: readonly (readonly number[])[]): number[] {
  const count = rankVectors.length;
  if (count < 1) throw new Error('rankTotals: нужен хотя бы один эксперт');
  const width = rankVectors[0]?.length ?? 0;
  if (width < 2) throw new Error('rankTotals: минимум две альтернативы');
  rankVectors.forEach((vector, index) => {
    if (vector.length !== width) {
      throw new Error(`rankTotals: вектор ${index} имеет длину ${vector.length}, ожидалось ${width}`);
    }
  });
  const totals = new Array<number>(width).fill(0);
  for (const vector of rankVectors) {
    for (let j = 0; j < width; j += 1) {
      const rank = vector[j];
      if (rank === undefined) throw new Error(`rankTotals: нет ранга для индекса ${j}`);
      totals[j] = (totals[j] ?? 0) + rank;
    }
  }
  return totals;
}

/** Принцип Борда: s_j = N·n − R_j. Больше — лучше. */
export function bordaReference(
  totals: readonly number[],
  expertsCount: number,
  alternativesCount: number,
): number[] {
  const ceiling = expertsCount * alternativesCount;
  return totals.map((total) => ceiling - total);
}

/**
 * Коэффициент конкордации Кендалла W (§8.4).
 *
 * W = 12·S / (N²·(n³ − n) − N·Σ T_k), где S = Σ_j (R_j − N(n+1)/2)².
 * `tieCorrectionSum` = Σ_k T_k. Для `ranking` без ничьих он равен 0.
 * Результат округляется до 6 знаков — так же, как в контракте.
 */
export function kendallWReference(
  totals: readonly number[],
  expertsCount: number,
  alternativesCount: number,
  tieCorrectionSum = 0,
): number | null {
  if (expertsCount < 2) return null;
  const n = alternativesCount;
  const expectedSum = (expertsCount * (n + 1)) / 2;
  const deviation = totals.reduce((sum, total) => sum + (total - expectedSum) ** 2, 0);
  const denominator = expertsCount ** 2 * (n ** 3 - n) - expertsCount * tieCorrectionSum;
  if (denominator <= 0) return null;
  return roundTo(12 * deviation / denominator, 6);
}

/** Итоговый порядок: меньшая сумма — лучше; ничья решается исходным индексом. */
export function rankingReference(
  totals: readonly number[],
  borda: readonly number[] | null,
): RankingItemView[] {
  const order = totals
    .map((total, index) => ({ total, index }))
    .sort((left, right) => left.total - right.total || left.index - right.index);
  return order.map((entry, position) => ({
    index: entry.index,
    name: '',
    total: entry.total,
    borda: borda === null ? null : (borda[entry.index] ?? null),
    position: position + 1,
  }));
}

export function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/**
 * Точность сравнения коэффициента W.
 *
 * `lobby_results.concordance_w` объявлен как REAL, то есть float4
 * (backend/migrations/001_init.sql:64). После round-trip через колонку
 * значение теряет точность: 0.822222 приходит как 0.8222219944000244.
 * Контракт §4.4 обещает округление до 6 знаков, а float4 столько не хранит —
 * тот же допуск уже зафиксирован в backend/tests/test_api.py (W_ABS_TOLERANCE).
 */
export const W_DECIMAL_PLACES = 6;

/**
 * Разбиение секрета на K целочисленных долей — зеркало `frontend/src/smpc/splitSecret.ts`.
 *
 * Смысл: сервер складывает доли и получает исходное значение, не видя ни одной
 * доли. Проверяем именно инвариант «сумма равна секрету», а не конкретные числа.
 */
export function splitSecretReference(value: number, shares: number, rng: () => number): number[] {
  if (!Number.isInteger(shares) || shares < 1) {
    throw new Error(`splitSecretReference: некорректное K=${shares}`);
  }
  if (shares === 1) return [value];
  const out: number[] = [];
  let running = 0;
  for (let i = 0; i < shares - 1; i += 1) {
    const share = Math.floor(rng() * 2e9) - 1e9;
    out.push(share);
    running += share;
  }
  out.push(value - running);
  return out;
}

/** Стандартный ранг для неразличимых альтернатив (§8.2): k + (t−1)/2. */
export function standardizedTieRank(firstPlace: number, groupSize: number): number {
  if (groupSize < 1) throw new Error('standardizedTieRank: группа пуста');
  return firstPlace + (groupSize - 1) / 2;
}

/** Поправка на ничьи одного ранжирования: T_k = Σ (t³ − t). */
export function tieCorrectionReference(groupSizes: readonly number[]): number {
  return groupSizes.reduce((total, size) => total + (size ** 3 - size), 0);
}
