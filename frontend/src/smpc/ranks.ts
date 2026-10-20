/**
 * Ранги, методы агрегации и коэффициент конкордации — контракт
 * `docs/architecture.md` §4.2, §4.4, §4.5, §4.6, §4.7.
 *
 * Поправка на неразличимые альтернативы (§4.3) живёт отдельно, в
 * `tieCorrection.ts`: она считается по итоговым целым рангам, которые уходят на
 * сервер, и держать её рядом с предокруглённым миром `exactRanksByAlternative`
 * опасно — слишком легко просунуть не тот вектор.
 *
 * Всё в этом модуле — чистые функции без сети и без состояния: их можно
 * проверять на эталонных примерах из методички (см. `ranks.test.ts`).
 */

import { SmpcError } from './splitSecret';

/** Упорядоченные группы неразличимых альтернатив; внутри группы — порядок индексов. */
export type TieGroups = readonly (readonly number[])[];

/**
 * §4.2. Стандартизированный (средний) ранг группы из `size` альтернатив,
 * занимающих места `start, start+1, …, start+size-1` (нумерация с 1):
 *
 *     r̄ = k + (t − 1) / 2
 */
export function midRank(start: number, size: number): number {
  if (!Number.isInteger(start) || start < 1) {
    throw new SmpcError(`начальная позиция группы должна быть ≥ 1, получено: ${String(start)}`);
  }
  if (!Number.isInteger(size) || size < 1) {
    throw new SmpcError(`размер группы должен быть ≥ 1, получено: ${String(size)}`);
  }
  return start + (size - 1) / 2;
}

/**
 * §4.2. Точные (полуцелые) средние ранги всех альтернатив, упорядоченные
 * **по индексу альтернативы** — в том же порядке, в котором потом
 * вычисляются доли (`shares["0"], shares["1"], …`).
 */
export function exactRanksByAlternative(
  alternativesCount: number,
  groups: TieGroups,
): number[] {
  if (!Number.isInteger(alternativesCount) || alternativesCount < 1) {
    throw new SmpcError(`число альтернатив должно быть ≥ 1, получено: ${String(alternativesCount)}`);
  }
  const exact = new Array<number>(alternativesCount).fill(0);
  const seen = new Array<boolean>(alternativesCount).fill(false);

  let start = 1;
  for (const group of groups) {
    const size = group.length;
    if (size === 0) throw new SmpcError('пустая группа неразличимых альтернатив');
    const rank = midRank(start, size);
    for (const alternativeIndex of group) {
      if (
        !Number.isInteger(alternativeIndex) ||
        alternativeIndex < 0 ||
        alternativeIndex >= alternativesCount
      ) {
        throw new SmpcError(`индекс альтернативы вне диапазона: ${String(alternativeIndex)}`);
      }
      if (seen[alternativeIndex]) {
        throw new SmpcError(`альтернатива ${alternativeIndex} встречается дважды`);
      }
      seen[alternativeIndex] = true;
      exact[alternativeIndex] = rank;
    }
    start += size;
  }

  if (start - 1 !== alternativesCount) {
    throw new SmpcError('группы не покрывают все альтернативы');
  }
  return exact;
}

/**
 * §4.2 + §3.1. Точные стандартизированные ранги в **масштабе 2**.
 *
 * Доли аддитивного разделения — целые числа, поэтому полуцелый средний ранг
 * (например, 2.5 для пары на местах 2–3) нельзя отправить как есть. Умножение
 * всех рангов на 2 делает любой стандартизированный ранг целым: группа из `t`
 * альтернатив, начинающаяся с места `k`, получает `2k + t − 1`. Сумма рангов
 * эксперта при этом тоже удваивается (`n(n+1)`), а сервер делит итоговые суммы
 * обратно на 2 — поэтому в результатах видны настоящие средние ранги (5.5), а
 * не их округления. Largest-Remainder здесь НЕ применяется: он бы развёл
 * полуцелые ранги и молча уничтожил ничью из двух альтернатив.
 */
export function doubledExactRanks(alternativesCount: number, groups: TieGroups): number[] {
  return exactRanksByAlternative(alternativesCount, groups).map((value) => {
    const scaled = value * 2;
    if (!Number.isInteger(scaled)) {
      throw new SmpcError(`ранг в масштабе 2 не целый: ${String(scaled)}`);
    }
    return scaled;
  });
}

/**
 * §4.5. **Largest-Remainder (Hare quota)** поверх всех `n` альтернатив сразу.
 * Используется только для рангового канала `scores`, где ничьи задаются равными
 * оценками, а полуцелые средние ранги приходится приводить к целым.
 *
 * Единственный алгоритм, который одновременно:
 *   (а) даёт целые ранги (доли — только целые, JSON);
 *   (б) сохраняет `Σ_j r_j = n(n+1)/2` в точности;
 *   (в) минимизирует отклонение от точного полуцелого `r̄` (не более 0.5).
 *
 * Пошагово ровно как в контракте:
 *   1. `base[i] = floor(exact[i])`
 *   2. `rem   = n(n+1)/2 − Σ base` (целое: Σ exact = n(n+1)/2)
 *   3. сортировка индексов по убыванию дробной части, при равенстве — по индексу
 *   4. первым `rem` индексам прибавляем 1
 */
export function largestRemainderIntegerize(exact: readonly number[]): number[] {
  const n = exact.length;
  if (n === 0) throw new SmpcError('нечего округлять: пустой список рангов');

  const base: number[] = [];
  const fractions: number[] = [];
  let baseSum = 0;

  for (let i = 0; i < n; i += 1) {
    const value = exact[i];
    if (value === undefined || !Number.isFinite(value)) {
      throw new SmpcError(`ранг альтернативы ${i} не является числом`);
    }
    const floored = Math.floor(value);
    base.push(floored);
    fractions.push(value - floored);
    baseSum += floored;
  }

  const target = (n * (n + 1)) / 2;
  const remainder = target - baseSum;

  if (!Number.isInteger(remainder)) {
    throw new SmpcError('остаток округления не целый — исходные ранги некорректны');
  }
  if (remainder < 0 || remainder > n) {
    throw new SmpcError(`остаток округления вне диапазона [0, n]: ${remainder}`);
  }

  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => {
    const fa = fractions[a] ?? 0;
    const fb = fractions[b] ?? 0;
    if (fb !== fa) return fb - fa;
    return a - b;
  });

  const result = base.slice();
  for (let position = 0; position < remainder; position += 1) {
    const index = order[position];
    if (index === undefined) throw new SmpcError('индекс вне диапазона при округлении');
    result[index] = (result[index] ?? 0) + 1;
  }

  verifyIntegerized(result, exact, target);
  return result;
}

/** Инварианты §4.5: целые значения в `[1, n]`, точная сумма, ошибка ≤ 0.5. */
function verifyIntegerized(
  result: readonly number[],
  exact: readonly number[],
  target: number,
): void {
  const n = result.length;
  let total = 0;
  for (let i = 0; i < n; i += 1) {
    const value = result[i];
    const source = exact[i];
    if (value === undefined || source === undefined) {
      throw new SmpcError('после округления появились пропуски');
    }
    if (!Number.isInteger(value)) {
      throw new SmpcError(`ранг после округления не целый: ${String(value)}`);
    }
    if (value < 1 || value > n) {
      throw new SmpcError(`ранг после округления вне [1, n]: ${value}`);
    }
    if (Math.abs(value - source) > 0.5) {
      throw new SmpcError(`отклонение от точного ранга больше 0.5: ${value} vs ${source}`);
    }
    total += value;
  }
  if (total !== target) {
    throw new SmpcError(`сумма рангов ${total} ≠ n(n+1)/2 = ${target}`);
  }
}

/**
 * §4.5. Целые ранги эксперта с ничьями: точные средние ранги по всем
 * альтернативам → Largest-Remainder. Возвращает массив по индексу альтернативы.
 * Именно этот массив — источник `T_k` (`tieCorrection.ts`, §4.3).
 */
export function integerizeTieRanks(alternativesCount: number, groups: TieGroups): number[] {
  return largestRemainderIntegerize(exactRanksByAlternative(alternativesCount, groups));
}

/**
 * Группы неразличимых альтернатив, которые задаёт вектор **оценок**: равные
 * оценки — это ничья, и группы упорядочены по месту, которое они делят.
 *
 * Оценки не ранги, поэтому «лучше» здесь — `higher_better` (§4.7/D3), и
 * альтернатива с наибольшей оценкой занимает первое место. Порядок внутри
 * группы — по индексу альтернатив, как и всюду: он детерминирует ничью и не несёт
 * смысла.
 */
export function tieGroupsFromScores(
  scores: readonly number[],
  direction: RankDirection = 'higher_better',
): TieGroups {
  if (scores.length === 0) {
    throw new SmpcError('пустой вектор оценок: ранжирование из него не выводится');
  }
  for (let index = 0; index < scores.length; index += 1) {
    if (!Number.isFinite(scores[index])) {
      throw new SmpcError(`оценка альтернативы ${index} не является числом`);
    }
  }
  const order = Array.from({ length: scores.length }, (_, index) => index).sort((a, b) => {
    const left = scores[a] ?? 0;
    const right = scores[b] ?? 0;
    if (left !== right) return direction === 'lower_better' ? left - right : right - left;
    return a - b;
  });

  const groups: number[][] = [];
  let current: number[] = [];
  let currentScore = scores[order[0] ?? 0] ?? 0;
  for (const index of order) {
    const score = scores[index] ?? 0;
    if (score !== currentScore) {
      groups.push(current);
      current = [];
      currentScore = score;
    }
    current.push(index);
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

/**
 * Ранговая строка ВТОРОГО канала для `scores`: порядок, который задают оценки
 * эксперта, приведённый к целым (§4.5). Именно этот вектор замаскируется под
 * `kind='rank'` и уходит серверу — у него оценок нет, и только отсюда берётся W.
 *
 * Инвариант, который обязателен и проверяется сервером: `Σ = n(n+1)/2`.
 */
export function inducedRanksFromScores(
  alternativesCount: number,
  scores: readonly number[],
  direction: RankDirection = 'higher_better',
): number[] {
  return integerizeTieRanks(alternativesCount, tieGroupsFromScores(scores, direction));
}

/**
 * §4.6. Принцип Борда: `s_j = Σ_i (n − r_ij) = N·n − R_j`.
 * Применяется только для `ranking` / `ranking_with_ties`.
 */
export function bordaScores(totals: readonly number[], expertsCount: number): number[] {
  const n = totals.length;
  return totals.map((total) => expertsCount * n - total);
}

/**
 * §4.4. Коэффициент конкордации Кендалла W (поправка на ничьи — D1):
 *
 *     c = N(n+1)/2
 *     S = Σ_j (R_j − c)²
 *     W = 12·S / (N²(n³ − n) − N·Σ T_k)
 *
 * Границы: `N < 2` → null; знаменатель ≤ 0 → null; `S = 0` → 0.0.
 *
 * Результат округляется до 6 знаков и **не приводится к [0, 1]**. Значение вне
 * диапазона — признак бага (неверный `tieCorrectionSum` или инверсия рангов при
 * округлении §4.5), и оно обязано оставаться видимым: серверный `kendall_w` в
 * `services/aggregation.py` тоже возвращает неограниченное значение, и любое
 * приведение к [0, 1] маскировало бы расхождение двух реализаций формулы.
 */
export function kendallW(
  totals: readonly number[],
  expertsCount: number,
  tieCorrectionSum: number,
): number | null {
  if (expertsCount < 2) return null;
  if (!Number.isFinite(tieCorrectionSum)) return null;

  const n = totals.length;
  if (n < 2) return null;

  const centre = (expertsCount * (n + 1)) / 2;
  let s = 0;
  for (const total of totals) {
    const deviation = total - centre;
    s += deviation * deviation;
  }

  const denominator = expertsCount * expertsCount * (n * n * n - n) - expertsCount * tieCorrectionSum;
  if (denominator <= 0) return null;
  if (s === 0) return 0;

  const w = (12 * s) / denominator;
  if (!Number.isFinite(w)) return null;
  return roundTo(w, 6);
}

/** §4.7. Направление «лучше» (D3). */
export type RankDirection = 'lower_better' | 'higher_better';

/**
 * §4.7. Итоговый порядок: сортировка по сумме, при равенстве — по индексу
 * (детерминированно). Используется для локальной сверки с серверным рейтингом
 * и как источник направления в UI.
 */
export function orderByTotals(
  totals: Readonly<Record<string, number>>,
  alternatives: readonly string[],
  direction: RankDirection,
): Array<{ index: number; name: string; total: number; position: number }> {
  const rows = alternatives.map((name, index) => ({
    index,
    name,
    total: totals[String(index)] ?? 0,
    position: 0,
  }));
  rows.sort((a, b) => {
    if (a.total !== b.total) return direction === 'lower_better' ? a.total - b.total : b.total - a.total;
    return a.index - b.index;
  });
  return rows.map((row, position) => ({ ...row, position: position + 1 }));
}

function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
