/**
 * Строгие примитивы для разбора `unknown` из HTTP-ответов.
 *
 * Задача набора — не «упасть, если поле неожиданное», а наоборот: показать точное
 * место расхождения с контрактом. Поэтому каждый примитив принимает `context`
 * (эндпоинт) и ключ, а ошибка перечисляет, что именно пришло.
 *
 * `any` здесь и во всём наборе не используется: единственный вход — `unknown`.
 */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return `array(${value.length})`;
  if (typeof value === 'object') return 'object';
  if (typeof value === 'string') return `string(${value.length})`;
  return `${typeof value}(${String(value)})`;
}

function fail(context: string, key: string, expected: string, got: unknown): never {
  throw new Error(`[${context}] поле «${key}»: ожидалось ${expected}, получено ${describe(got)}`);
}

export function requireRecord(value: unknown, context: string): Record<string, unknown> {
  if (!isRecord(value)) fail(context, '<root>', 'object', value);
  return value;
}

/** Массив на верхнем уровне ответа (`List[...]` в контракте). */
export function requireList(value: unknown, context: string): unknown[] {
  if (!Array.isArray(value)) fail(context, '<root>', 'array', value);
  return value;
}

export function requireArray(
  source: Record<string, unknown>,
  key: string,
  context: string,
): unknown[] {
  const value = source[key];
  if (!Array.isArray(value)) fail(context, key, 'array', value);
  return value;
}

export function requireString(
  source: Record<string, unknown>,
  key: string,
  context: string,
): string {
  const value = source[key];
  if (typeof value !== 'string') fail(context, key, 'string', value);
  return value;
}

export function requireNumber(
  source: Record<string, unknown>,
  key: string,
  context: string,
): number {
  const value = source[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(context, key, 'number', value);
  return value;
}

export function requireInteger(
  source: Record<string, unknown>,
  key: string,
  context: string,
): number {
  const value = requireNumber(source, key, context);
  if (!Number.isInteger(value)) fail(context, key, 'integer', value);
  return value;
}

export function requireBoolean(
  source: Record<string, unknown>,
  key: string,
  context: string,
): boolean {
  const value = source[key];
  if (typeof value !== 'boolean') fail(context, key, 'boolean', value);
  return value;
}

/** `string | null` — например `joined_at`, `completed_at`, `borda`. */
export function requireNullableString(
  source: Record<string, unknown>,
  key: string,
  context: string,
): string | null {
  const value = source[key];
  if (value === null) return null;
  if (typeof value !== 'string') fail(context, key, 'string|null', value);
  return value;
}

/** `number | null` — например `concordance_w`, `tie_correction_sum`. */
export function requireNullableNumber(
  source: Record<string, unknown>,
  key: string,
  context: string,
): number | null {
  const value = source[key];
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(context, key, 'number|null', value);
  return value;
}

/**
 * `integer | null` — например `my_slot`.
 *
 * Отдельная функция, а не `requireNullableNumber`: номер слота это не «число»,
 * а идентификатор. `my_slot: 1.5` прошёл бы числовую проверку и сломал бы
 * адресацию конвертов, поэтому целочисленность проверяется здесь же.
 */
export function requireNullableInteger(
  source: Record<string, unknown>,
  key: string,
  context: string,
): number | null {
  const value = source[key];
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    fail(context, key, 'integer|null', value);
  }
  return value;
}

export function requireStringArray(
  source: Record<string, unknown>,
  key: string,
  context: string,
): string[] {
  return requireArray(source, key, context).map((item, index) => {
    if (typeof item !== 'string') fail(context, `${key}[${index}]`, 'string', item);
    return item;
  });
}

/** `dict[str, int]` — так отдаёт `totals`/`borda_scores`, ключ = индекс альтернативы. */
export function parseIntMap(value: unknown, context: string): Record<string, number> {
  if (!isRecord(value)) fail(context, '<root>', 'object<string,int>', value);
  const out: Record<string, number> = {};
  for (const [entryKey, entryValue] of Object.entries(value)) {
    if (typeof entryValue !== 'number' || !Number.isInteger(entryValue)) {
      fail(context, `["${entryKey}"]`, 'integer', entryValue);
    }
    out[entryKey] = entryValue;
  }
  return out;
}

export function requireIntMap(
  source: Record<string, unknown>,
  key: string,
  context: string,
): Record<string, number> {
  return parseIntMap(source[key], `${context}.${key}`);
}

/** `dict[str, list[int]]` — тело `POST /submit-shares`. */
export function requireShareMap(
  source: Record<string, unknown>,
  key: string,
  context: string,
): Record<string, number[]> {
  const raw = source[key];
  if (!isRecord(raw)) fail(context, key, 'object<string,int[]>', raw);
  const out: Record<string, number[]> = {};
  for (const [entryKey, entryValue] of Object.entries(raw)) {
    if (!Array.isArray(entryValue)) fail(context, `${key}["${entryKey}"]`, 'array', entryValue);
    out[entryKey] = entryValue.map((share, index) => {
      if (typeof share !== 'number' || !Number.isInteger(share)) {
        fail(context, `${key}["${entryKey}"][${index}]`, 'integer', share);
      }
      return share;
    });
  }
  return out;
}

/**
 * Точное совпадение набора ключей. Это главный инструмент приватности:
 * лишний ключ в ответе — уже утечка, поэтому сравниваем множества, а не
 * «проверяем, что нужное поле есть».
 */
export function expectExactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
  context: string,
): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  const missing = wanted.filter((key) => !actual.includes(key));
  const extra = actual.filter((key) => !wanted.includes(key));
  if (missing.length === 0 && extra.length === 0) return;
  throw new Error(
    `[${context}] набор ключей не совпал: лишние [${extra.join(', ')}], ` +
      `отсутствующие [${missing.join(', ')}]`,
  );
}

export function expectExactArrayKeys(
  items: readonly unknown[],
  expected: readonly string[],
  context: string,
): void {
  items.forEach((item, index) => {
    if (!isRecord(item)) {
      throw new Error(`[${context}] элемент ${index}: ожидался object, получено ${describe(item)}`);
    }
    expectExactKeys(item, expected, `${context}[${index}]`);
  });
}

/** Плоский поиск всех строковых значений — для проверок «персональных данных нет». */
export function collectStrings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(collectStrings);
  if (isRecord(value)) return Object.values(value).flatMap(collectStrings);
  return [];
}

/** Ровно одно вхождение подстроки в плоском наборе строк. */
export function countOccurrences(haystack: readonly string[], needle: string): number {
  return haystack.reduce((total, item) => (item.includes(needle) ? total + 1 : total), 0);
}
