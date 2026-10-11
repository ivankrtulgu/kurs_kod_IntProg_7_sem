/**
 * Общие генераторы тестовых данных для SMPC-ядра: упорядоченные разбиения
 * множества на непустые группы, сумма массива, кольцо пар ключей ECDH и
 * матрицы целочисленных оценок.
 *
 * Нужны сразу нескольким наборам тестов (исчерпывающий перебор разбиений в
 * `ranks.test.ts` и `tieCorrection.test.ts`, криптографические прогоны в
 * `crypto.test.ts` и `protocol.test.ts`), поэтому лежат здесь. Из кода
 * приложения модуль не импортируется — в сборку не попадает.
 */

import { generateExpertKeyPair } from './crypto';
import type { PeerSlot } from './protocol';
import type { TieGroups } from './ranks';
import {
  deriveSessionKeys,
  requireVoteContext,
  shareContext,
  type SessionKeys,
  type ShareContext,
  type ShareKind,
} from './voteContext';

/** Сумма массива целых. */
export function sum(values: readonly number[]): number {
  return values.reduce((acc, v) => acc + v, 0);
}

/**
 * Все разбиения множества из `n` элементов на упорядоченные непустые группы.
 * Используется для исчерпывающих проверок на малых `n`.
 */
export function setPartitions(n: number): TieGroups[] {
  const result: number[][][] = [];
  const walk = (remaining: number, current: number[][]): void => {
    if (remaining === 0) {
      result.push(current.map((g) => [...g]));
      return;
    }
    for (let size = 1; size <= remaining; size += 1) {
      const group: number[] = [];
      for (let i = 0; i < size; i += 1) group.push(remaining - size + i);
      walk(remaining - size, [...current, group]);
    }
  };
  walk(n, []);
  return result;
}

/** Псевдослучайные упорядоченные разбиения `n` элементов — для `n`, где полный перебор велик. */
export function randomPartitions(n: number, samples: number): TieGroups[] {
  let seed = (n * 2_654_435_761) >>> 0 || 1;
  const next = (): number => {
    seed = (seed * 1_664_525 + 1_013_904_223) >>> 0;
    return seed / 4_294_967_296;
  };
  const out: number[][][] = [];
  for (let s = 0; s < samples; s += 1) {
    const groups: number[][] = [];
    let nextIndex = 0;
    while (nextIndex < n) {
      const size = 1 + Math.floor(next() * Math.min(4, n - nextIndex));
      const group: number[] = [];
      for (let i = 0; i < size; i += 1) group.push(nextIndex + i);
      nextIndex += size;
      groups.push(group);
    }
    out.push(groups);
  }
  return out;
}

/**
 * Некорректная величина, которую §4.3 запрещает: `T_k`, посчитанная по
 * объявленным группам **до** округления §4.5. Живёт только в тестах — чтобы
 * явно показать, чем новая поправка от неё отличается.
 */
export function declaredGroupsCorrection(groups: TieGroups): number {
  let total = 0;
  for (const group of groups) {
    const t = group.length;
    if (t < 2) continue;
    total += t * t * t - t;
  }
  return total;
}

// ─────────────────────────────────────────────────────────────────────────────
// Криптографические прогоны: кольцо экспертов
// ─────────────────────────────────────────────────────────────────────────────

/** Эксперт сессии: слот, имя и собственная пара ключей. */
export interface TestExpert {
  readonly slotIndex: number;
  readonly username: string;
  readonly publicKey: string;
  readonly privateKey: CryptoKey;
}

/**
 * `count` независимых пар ключей ECDH — эмуляция `count` экспертов одной
 * сессии. Ключи настоящие: ECDH, HKDF и AES-GCM работают по-настоящему, тесты
 * проверяют протокол, а не заглушки.
 */
export async function generateExpertRing(count: number): Promise<TestExpert[]> {
  const ring: TestExpert[] = [];
  for (let slotIndex = 0; slotIndex < count; slotIndex += 1) {
    const keyPair = await generateExpertKeyPair();
    ring.push({ slotIndex, username: `expert_${slotIndex}`, ...keyPair });
  }
  return ring;
}

/** Список публичных ключей сессии в порядке слотов — «набор S» для соли. */
export function publicKeySet(ring: readonly TestExpert[]): string[] {
  return ring.map((expert) => expert.publicKey);
}

/**
 * Эксперт по слоту с явной ошибкой вместо `undefined`: `noUncheckedIndexedAccess`
 * не даёт молча разыменовать массив, а тесту нужен конкретный эксперт.
 */
export function expertAt(ring: readonly TestExpert[], slot: number): TestExpert {
  const found = ring[slot];
  if (found === undefined) {
    throw new Error(`в кольце экспертов нет слота ${slot}`);
  }
  return found;
}

/** `ring` в виде слотов, которые понимает `buildEncryptedShares`. */
export function peersFromRing(ring: readonly TestExpert[]): PeerSlot[] {
  return ring.map((expert) => ({
    slotIndex: expert.slotIndex,
    publicKey: expert.publicKey,
    username: expert.username,
  }));
}

// ─────────────────────────────────────────────────────────────────────────────
// Контекст доли: те же конструкторы, что и в приложении
// ─────────────────────────────────────────────────────────────────────────────

/** Лобби и альтернативы по умолчанию. Значения осмысленные, но тесты их не «знают». */
export const TEST_LOBBY_ID = 42;
export const TEST_ALTERNATIVES: readonly string[] = ['A', 'B', 'C'];

/**
 * Сессия для теста: контекст выводится **настоящим** `deriveSessionKeys`, а не
 * подставляется руками. Иначе тест проверял бы не тот код, который работает в
 * приложении, и расхождение раскладки осталось бы незамеченным.
 */
export async function testSession(
  ring: readonly TestExpert[],
  overrides: { lobbyId?: number; alternatives?: readonly string[] } = {},
): Promise<SessionKeys> {
  return deriveSessionKeys({
    lobbyId: overrides.lobbyId ?? TEST_LOBBY_ID,
    alternatives: overrides.alternatives ?? TEST_ALTERNATIVES,
    publicKeys: publicKeySet(ring),
  });
}

/**
 * Контекст доли поверх сессии. `requireVoteContext` используется и здесь: тест
 * обязан ломаться так же, как сломалось бы приложение на неполном составе.
 */
export function testShareContext(
  session: SessionKeys,
  addressing: { senderSlot: number; recipientSlot: number; altIndex: number; kind?: ShareKind },
): ShareContext {
  return shareContext(requireVoteContext(session), {
    senderSlot: addressing.senderSlot,
    recipientSlot: addressing.recipientSlot,
    altIndex: addressing.altIndex,
    kind: addressing.kind ?? 'value',
  });
}

/**
 * Матрица целочисленных оценок `experts × alternatives` — по строке на
 * эксперта, по возрастанию от `1`. Детерминированная (LCG, как в
 * `randomPartitions`): криптографические тесты обязаны воспроизводиться.
 */
export function rankMatrix(experts: number, alternatives: number): number[][] {
  let seed = (experts * 2_246_822_519 + alternatives * 3_266_489_911) >>> 0 || 1;
  const next = (): number => {
    seed = (seed * 1_664_525 + 1_013_904_223) >>> 0;
    return seed / 4_294_967_296;
  };
  const rows: number[][] = [];
  for (let e = 0; e < experts; e += 1) {
    const row: number[] = [];
    for (let a = 0; a < alternatives; a += 1) row.push(1 + Math.floor(next() * alternatives));
    rows.push(row);
  }
  return rows;
}
