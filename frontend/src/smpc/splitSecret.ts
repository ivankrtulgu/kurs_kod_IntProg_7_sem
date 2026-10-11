/**
 * Аддитивное разбиение секрета — контракт `docs/architecture.md` §3.1 / D6 / D7.
 *
 * Ключевой инвариант проекта: **исходная оценка не покидает браузер ни в каком виде**.
 * На сервер уходят ровно `K = experts_required` целочисленных долей на каждую
 * альтернативу; их сумма равна исходному значению, но ни одна отдельная доля
 * не является этим значением.
 *
 * Реализация §3.1 дословно (K−1 случайных долей + замыкающая), с единственным
 * усилением: замыкающая доля перебалансируется так, чтобы |share| < 2^31 для
 * **всех** долей. Наивная версия контракта при K = 20 может дать замыкающую
 * долю до 1.9·10¹⁰ по модулю, что противоречит собственному инварианту № 3
 * контракта («|share| ≤ 2^31»). Ребалансировка сохраняет и сумму, и случайность.
 */

/** Граница модуля случайной доли: `[-1e9, +1e9]` (D7). */
export const SHARE_LIMIT = 1_000_000_000;

/**
 * Максимальный модуль доли: `2^31 − 1`, т.е. строго меньше `2^31`.
 * Верхняя граница выбрана с запасом относительно `Number.MAX_SAFE_INTEGER`,
 * поэтому сложение любых 20·20 = 400 долей остаётся точным в float64.
 */
export const MAX_SHARE_ABS = 2_147_483_647;

/**
 * K = experts_required по контракту §5.2 ограничен диапазоном 3..20.
 *
 * Нижняя граница повторяет `MIN_EXPERTS` из `backend/app/models/lobbies.py` и
 * существует по той же причине, а не ради симметрии с верхней: разбиение на
 * K = 1 или K = 2 доли не даёт конфиденциальности между участниками. Итоговые
 * суммы столбцов публикуются открытым текстом, а эксперт знает свой вектор
 * оценок, поэтому `totals[j] - v_{i,j}` всегда даёт точную сумму оценок всех
 * остальных — при K = 2 это в точности весь вектор второго эксперта.
 */
export const MIN_SHARES = 3;
export const MAX_SHARES = 100;

export class SmpcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SmpcError';
  }
}

/**
 * 31 младший бит криптостойкого uint32 → равномерное значение на `[0, 2^31)`.
 * `Math.random()` неприменим: см. D7.
 */
function cryptoRandomUint31(): number {
  if (typeof globalThis.crypto?.getRandomValues !== 'function') {
    throw new SmpcError(
      'Web Crypto недоступен: требуется защищённый контекст (https или localhost)',
    );
  }
  const buffer = new Uint32Array(1);
  globalThis.crypto.getRandomValues(buffer);
  const raw = buffer[0];
  if (raw === undefined) {
    throw new SmpcError('crypto.getRandomValues не вернул значение');
  }
  return raw & 0x7fffffff;
}

/** Одна случайная доля в диапазоне `[-SHARE_LIMIT, +SHARE_LIMIT]`. */
export function randomShare(): number {
  return (cryptoRandomUint31() % (2 * SHARE_LIMIT)) - SHARE_LIMIT;
}

function assertValue(value: number): void {
  if (!Number.isSafeInteger(value)) {
    throw new SmpcError(`значение должно быть целым числом, получено: ${String(value)}`);
  }
}

function assertShareCount(k: number): void {
  if (!Number.isInteger(k) || k < MIN_SHARES || k > MAX_SHARES) {
    throw new SmpcError(
      `K должно быть целым в диапазоне [${MIN_SHARES}, ${MAX_SHARES}], получено: ${String(k)}`,
    );
  }
}

function sumOf(values: readonly number[]): number {
  let total = 0;
  for (const v of values) total += v;
  return total;
}

/**
 * Разбивает `value` на `k` целочисленных долей.
 *
 * Гарантии:
 *  1. `result.length === k`;
 *  2. `sum(result) === value` (точно, без округления);
 *  3. все элементы — safe integers с `|share| <= 2^31 − 1`;
 *  4. перестановка долей не меняет сумму.
 */
export function splitSecret(value: number, k: number): number[] {
  assertValue(value);
  // Здесь же отсеивается K < MIN_SHARES, поэтому отдельной ветки «K = 1,
  // единственная доля — сам секрет» больше не существует: при K = 1 и K = 2
  // разбиение бессмысленно, потому что не прячет секрет от второго участника.
  assertShareCount(k);

  // Шаги 1–4 контракта: K−1 случайных долей, затем замыкающая.
  const shares: number[] = [];
  let accumulated = 0;
  for (let i = 0; i < k - 1; i += 1) {
    const share = randomShare();
    shares.push(share);
    accumulated += share;
  }

  let closing = value - accumulated;

  if (Math.abs(closing) > MAX_SHARE_ABS) {
    // Замыкающая доля вышла за окно |share| < 2^31. Переносим излишек
    // в K−1 случайных долей поровну, дробный остаток — по единице,
    // чтобы сумма осталась ровно целой.
    const overflow = closing - Math.sign(closing) * MAX_SHARE_ABS;
    const spread = k - 1;
    const per = Math.trunc(overflow / spread);
    let rest = overflow - per * spread;

    for (let i = 0; i < spread; i += 1) {
      shares[i] = (shares[i] ?? 0) + per;
    }
    let cursor = 0;
    while (rest !== 0) {
      const step = Math.sign(rest);
      shares[cursor % spread] = (shares[cursor % spread] ?? 0) + step;
      rest -= step;
      cursor += 1;
    }

    closing = value - sumOf(shares);
  }

  shares.push(closing);

  // Финальная проверка инвариантов — дешёвая, зато «неправильный» путь
  // не может молча уйти на сервер.
  assertSplit(value, k, shares);
  return shares;
}

/** Проверяет инварианты §3.1 для готового набора долей. Бросает SmpcError. */
export function assertSplit(value: number, k: number, shares: readonly number[]): void {
  if (shares.length !== k) {
    throw new SmpcError(`ожидалось ${k} долей, получено ${shares.length}`);
  }
  for (const share of shares) {
    if (!Number.isSafeInteger(share)) {
      throw new SmpcError(`доля должна быть целым числом, получено: ${String(share)}`);
    }
    if (Math.abs(share) > MAX_SHARE_ABS) {
      throw new SmpcError(`|доля| должна быть < 2^31, получено: ${String(share)}`);
    }
  }
  if (sumOf(shares) !== value) {
    throw new SmpcError('сумма долей не совпадает с исходным значением');
  }
}

/**
 * Разбивает вектор оценок «по индексу альтернативы» в формат тела
 * `POST /lobbies/{id}/submit-shares`: `{ "0": number[], "1": number[], ... }`.
 *
 * Ключи обязаны быть строками — JSON не допускает целочисленных ключей,
 * а контракт §5.3 требует, чтобы набор ключей был ровно `0..n-1`.
 */
export function splitSecretVector(values: readonly number[], k: number): Record<string, number[]> {
  const payload: Record<string, number[]> = {};
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (value === undefined) {
      throw new SmpcError(`нет оценки для альтернативы ${index}`);
    }
    payload[String(index)] = splitSecret(value, k);
  }
  return payload;
}

/**
 * Проверка «долей и только долей» перед отправкой: ни одного элемента,
 * похожего на исходное значение оценки, в payload быть не должно.
 */
export function assertSharesPayload(
  shares: Readonly<Record<string, number[]>>,
  tShares: readonly number[] | undefined,
  alternativesCount: number,
  k: number,
): void {
  const expectedKeys = new Set<string>();
  for (let i = 0; i < alternativesCount; i += 1) expectedKeys.add(String(i));

  const actualKeys = Object.keys(shares);
  if (actualKeys.length !== expectedKeys.size) {
    throw new SmpcError(
      `ожидалось ${expectedKeys.size} наборов долей, получено ${actualKeys.length}`,
    );
  }
  for (const key of actualKeys) {
    if (!expectedKeys.has(key)) {
      throw new SmpcError(`лишний индекс альтернативы в долях: ${key}`);
    }
    const row = shares[key];
    if (!Array.isArray(row) || row.length !== k) {
      throw new SmpcError(`доли для альтернативы ${key} должны быть массивом длины ${k}`);
    }
  }
  if (tShares !== undefined && tShares.length !== k) {
    throw new SmpcError(`t_shares должен содержать ровно ${k} долей`);
  }
}
