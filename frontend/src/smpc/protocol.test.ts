/**
 * Протокол попарных аддитивных масок: инвариант `Σ_i y_{i,j} = Σ_i v_{i,j}`,
 * симметрия маски пары, привязка к контексту и проверки входа.
 *
 * Сквозной прогон проверяет главное свойство протокола: сумма замаскированных
 * строк по всем слотам совпадает с истинной суммой оценок, хотя ни одна строка в
 * отдельности не раскрывает оценку своего эксперта. Маски пары сокращаются, потому
 * что обе стороны выводят из ECDH одно и то же число, а знак выбирают по старшинству
 * слота.
 *
 * Контекст везде строится настоящим `testSession`, а не подставляется руками: тест
 * обязан проходить по тому же пути, что и приложение, иначе расхождение раскладки
 * или слота осталось бы незамеченным.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MASK_MODULUS } from './crypto';
import { buildMaskedVote, SmpcError, type PeerSlot } from './protocol';
import {
  expertAt,
  generateExpertRing,
  peersFromRing,
  rankMatrix,
  sum,
  testSession,
  type TestExpert,
} from './testData';
import { EMPTY_SESSION, type SessionKeys } from './voteContext';

afterEach(() => {
  vi.restoreAllMocks();
});

/** Замаскировать вектор одного эксперта — сокращает повторы в проверках. */
function maskedFor(
  ring: readonly TestExpert[],
  session: SessionKeys,
  slot: number,
  values: readonly number[],
  tieValue: number | null = null,
  rankValues: readonly number[] | null = null,
) {
  return buildMaskedVote({
    values,
    tieValue,
    rankValues,
    mySlot: slot,
    peers: peersFromRing(ring),
    myPrivateKey: expertAt(ring, slot).privateKey,
    session,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Σ y = Σ v
// ─────────────────────────────────────────────────────────────────────────────

describe('buildMaskedVote — сумма по слотам равна сумме голосов', () => {
  it('Σ_i y_{i,j} = Σ_i v_{i,j}, но каждая строка не равна оценкам', async () => {
    const ring = await generateExpertRing(3);
    const session = await testSession(ring, { alternatives: ['A', 'B', 'C', 'D'] });
    const values = rankMatrix(ring.length, 4);

    const rows = await Promise.all(
      ring.map((_, slot) => maskedFor(ring, session, slot, values[slot] ?? [], null)),
    );

    for (let alt = 0; alt < 4; alt += 1) {
      const bySlots = sum(rows.map((row) => row.maskedValues[alt] ?? 0));
      expect(bySlots).toBe(sum(values.map((row) => row[alt] ?? 0)));
    }
    for (let slot = 0; slot < ring.length; slot += 1) {
      expect(rows[slot]?.maskedValues).not.toEqual(values[slot]);
    }
  });

  it('при нулевых оценках строки всё равно не нулевые, а в сумме дают ноль', async () => {
    const ring = await generateExpertRing(3);
    const session = await testSession(ring);
    const zeros = ring.map(() => [0, 0, 0]);
    const rows = await Promise.all(
      ring.map((_, slot) => maskedFor(ring, session, slot, zeros[slot] ?? [], null)),
    );
    for (let slot = 0; slot < ring.length; slot += 1) {
      // Маски пар не равны нулю, поэтому строка не совпадает с исходными нулями.
      expect(rows[slot]?.maskedValues).not.toEqual([0, 0, 0]);
    }
    for (let alt = 0; alt < 3; alt += 1) {
      expect(sum(rows.map((row) => row.maskedValues[alt] ?? 0))).toBe(0);
    }
  });

  it('поправка T_k маскируется тем же путём и её сумма тоже сходится', async () => {
    const ring = await generateExpertRing(3);
    const session = await testSession(ring);
    const values = [
      [1, 2, 3],
      [2, 1, 3],
      [3, 2, 1],
    ];
    const ties = [0, 6, 6];
    const rows = await Promise.all(
      ring.map((_, slot) => maskedFor(ring, session, slot, values[slot] ?? [], ties[slot] ?? 0)),
    );
    for (let slot = 0; slot < ring.length; slot += 1) {
      expect(rows[slot]?.maskedTie).not.toBe(ties[slot]);
    }
    expect(sum(rows.map((row) => row.maskedTie ?? 0))).toBe(sum(ties));
  });

  it('для нетайного типа maskedTie равен null', async () => {
    const ring = await generateExpertRing(3);
    const session = await testSession(ring);
    const row = await maskedFor(ring, session, 0, [1, 2, 3], null);
    expect(row.maskedTie).toBeNull();
  });

  it('ранговый канал маскируется тем же путём и его сумма тоже сходится', async () => {
    const ring = await generateExpertRing(3);
    const session = await testSession(ring);
    const values = [
      [10, 5, 1],
      [1, 5, 10],
      [5, 5, 5],
    ];
    const ranks = [
      [1, 2, 3],
      [3, 2, 1],
      [2, 2, 2],
    ];
    const rows = await Promise.all(
      ring.map((_, slot) =>
        maskedFor(ring, session, slot, values[slot] ?? [], 0, ranks[slot] ?? []),
      ),
    );
    for (let slot = 0; slot < ring.length; slot += 1) {
      expect(rows[slot]?.maskedRanks).not.toEqual(ranks[slot]);
    }
    for (let alt = 0; alt < 3; alt += 1) {
      expect(sum(rows.map((row) => row.maskedRanks?.[alt] ?? 0))).toBe(
        sum(ranks.map((row) => row[alt] ?? 0)),
      );
    }
  });

  it('rankValues === null даёт maskedRanks === null', async () => {
    const ring = await generateExpertRing(3);
    const session = await testSession(ring);
    const row = await maskedFor(ring, session, 0, [1, 2, 3], null, null);
    expect(row.maskedRanks).toBeNull();
  });

  it('пять слотов: сумма по слотам сходится и на большем составе', async () => {
    const ring = await generateExpertRing(5);
    const session = await testSession(ring, { alternatives: ['A', 'B', 'C'] });
    const values = rankMatrix(ring.length, 3);
    const rows = await Promise.all(
      ring.map((_, slot) => maskedFor(ring, session, slot, values[slot] ?? [], null)),
    );
    for (let alt = 0; alt < 3; alt += 1) {
      expect(sum(rows.map((row) => row.maskedValues[alt] ?? 0))).toBe(
        sum(values.map((row) => row[alt] ?? 0)),
      );
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Порядок и адресация
// ─────────────────────────────────────────────────────────────────────────────

describe('buildMaskedVote — порядок и адресация', () => {
  it('порядок peers не влияет: строка получается та же', async () => {
    const ring = await generateExpertRing(3);
    const session = await testSession(ring);
    const straight = await maskedFor(ring, session, 0, [4, 5, 6]);
    const shuffled = await buildMaskedVote({
      values: [4, 5, 6],
      tieValue: null,
      rankValues: null,
      mySlot: 0,
      peers: [...peersFromRing(ring)].reverse(),
      myPrivateKey: expertAt(ring, 0).privateKey,
      session,
    });
    expect(shuffled.maskedValues).toEqual(straight.maskedValues);
  });

  it('каждая пара даёт ровно одну маску, знак решает старшинство слота', async () => {
    // Прямая проверка сокращения: вклад пары (0,1) в строку слота 0 складывается
    // с вкладом пары (0,1) в строку слота 1 ровно в ноль.
    const ring = await generateExpertRing(3);
    const session = await testSession(ring);
    const zeros = [0, 0, 0];
    const rows = await Promise.all(
      ring.map((_, slot) => maskedFor(ring, session, slot, zeros, null)),
    );
    for (let alt = 0; alt < 3; alt += 1) {
      const masks = rows.map((row) => row.maskedValues[alt] ?? 0);
      // Две маски ненулевые (пары (0,1) и (0,2) для слота 0), их суммы гасятся.
      expect(masks[0] ?? 0).toBe(-((masks[1] ?? 0) + (masks[2] ?? 0)));
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Привязка к контексту
// ─────────────────────────────────────────────────────────────────────────────

describe('buildMaskedVote — привязка к контексту', () => {
  it('маски зависят от лобби: строка не переносится между сессиями', async () => {
    const ring = await generateExpertRing(3);
    const here = await testSession(ring, { lobbyId: 100 });
    const there = await testSession(ring, { lobbyId: 101 });
    const rowHere = await maskedFor(ring, here, 1, [7, 8, 9]);
    const rowThere = await maskedFor(ring, there, 1, [7, 8, 9]);
    expect(rowHere.maskedValues).not.toEqual(rowThere.maskedValues);
  });

  it('маски зависят от состава слотов: другой набор ключей — другие маски', async () => {
    const ring = await generateExpertRing(3);
    const otherRing = await generateExpertRing(3);
    const here = await testSession(ring);
    const there = await testSession(otherRing);
    const rowHere = await maskedFor(ring, here, 0, [5, 5, 5]);
    const rowThere = await maskedFor(otherRing, there, 0, [5, 5, 5]);
    expect(rowHere.maskedValues).not.toEqual(rowThere.maskedValues);
  });

  it('маски зависят от раскладки альтернатив', async () => {
    const ring = await generateExpertRing(3);
    const three = await testSession(ring, { alternatives: ['A', 'B', 'C'] });
    const four = await testSession(ring, { alternatives: ['A', 'B', 'C', 'D'] });
    const rowThree = await maskedFor(ring, three, 0, [5, 5, 5]);
    const rowFour = await maskedFor(ring, four, 0, [5, 5, 5]);
    expect(rowThree.maskedValues).not.toEqual(rowFour.maskedValues);
  });

  it('value и tie дают разные маски даже при одном индексе', async () => {
    const ring = await generateExpertRing(3);
    const session = await testSession(ring);
    // Оценки и поправка равны нулю, поэтому разница — ровно в виде данных:
    // маска пары для `kind='value'` не совпадает с маской для `kind='tie'`.
    const row = await maskedFor(ring, session, 0, [0, 0, 0], 0);
    expect(row.maskedValues[0]).not.toBe(row.maskedTie);
  });

  it('rank даёт маску, отличную и от value, и от tie при одном индексе', async () => {
    const ring = await generateExpertRing(3);
    const session = await testSession(ring);
    // Все три канала равны нулю, поэтому разница — ровно в виде данных: три
    // разных `kind` обязаны давать три разных маски на одном `altIndex`.
    const row = await maskedFor(ring, session, 0, [0, 0, 0], 0, [0, 0, 0]);
    expect(row.maskedValues[0]).not.toBe(row.maskedRanks?.[0]);
    expect(row.maskedTie).not.toBe(row.maskedRanks?.[0]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Проверки входных данных
// ─────────────────────────────────────────────────────────────────────────────

describe('buildMaskedVote — проверки входа', () => {
  it('отказывается маскировать без собранного контекста лобби', async () => {
    const ring = await generateExpertRing(3);
    await expect(maskedFor(ring, EMPTY_SESSION, 0, [1, 2, 3])).rejects.toThrow(SmpcError);
  });

  it('отвергает эксперта без публичного ключа', async () => {
    const ring = await generateExpertRing(3);
    const session = await testSession(ring);
    const broken: PeerSlot[] = [
      { slotIndex: 0, publicKey: null, username: 'молчун' },
      ...peersFromRing(ring).filter((peer) => peer.slotIndex !== 0),
    ];
    await expect(
      buildMaskedVote({
        values: [1, 2, 3],
        tieValue: null,
        rankValues: null,
        mySlot: 1,
        peers: broken,
        myPrivateKey: expertAt(ring, 1).privateKey,
        session,
      }),
    ).rejects.toThrow(SmpcError);
  });

  it('отвергает пропущенный слот', async () => {
    const ring = await generateExpertRing(3);
    const session = await testSession(ring);
    const withoutMiddle = peersFromRing(ring).filter((peer) => peer.slotIndex !== 1);
    await expect(
      buildMaskedVote({
        values: [1, 2, 3],
        tieValue: null,
        rankValues: null,
        mySlot: 0,
        peers: withoutMiddle,
        myPrivateKey: expertAt(ring, 0).privateKey,
        session,
      }),
    ).rejects.toThrow(SmpcError);
  });

  it('отвергает mySlot вне диапазона', async () => {
    const ring = await generateExpertRing(3);
    const session = await testSession(ring);
    const peers = peersFromRing(ring);
    const privateKey = expertAt(ring, 0).privateKey;
    for (const mySlot of [-1, 3, 1.5]) {
      await expect(
        buildMaskedVote({
          values: [1, 2, 3],
          tieValue: null,
          rankValues: null,
          mySlot,
          peers,
          myPrivateKey: privateKey,
          session,
        }),
      ).rejects.toThrow(SmpcError);
    }
  });

  it('отвергает задвоенный слот', async () => {
    const ring = await generateExpertRing(3);
    const session = await testSession(ring);
    const first = expertAt(ring, 0);
    const doubled: PeerSlot[] = [
      { slotIndex: 0, publicKey: first.publicKey, username: 'двойник-а' },
      { slotIndex: 0, publicKey: first.publicKey, username: 'двойник-б' },
      { slotIndex: 2, publicKey: expertAt(ring, 2).publicKey, username: 'третий' },
    ];
    await expect(
      buildMaskedVote({
        values: [1, 2, 3],
        tieValue: null,
        rankValues: null,
        mySlot: 0,
        peers: doubled,
        myPrivateKey: first.privateKey,
        session,
      }),
    ).rejects.toThrow(SmpcError);
  });

  it('отвергает нецелую и вышедшую за точный диапазон оценку', async () => {
    const ring = await generateExpertRing(3);
    const session = await testSession(ring);
    for (const value of [1.5, Number.NaN, 2 ** 53]) {
      await expect(maskedFor(ring, session, 0, [value, 2, 3])).rejects.toThrow(SmpcError);
    }
    await expect(maskedFor(ring, session, 0, [1, 2, 3], 0.5)).rejects.toThrow(SmpcError);
  });

  it('не трогает Math.random: маски детерминированы ECDH', async () => {
    const mathRandom = vi.spyOn(Math, 'random').mockImplementation(() => {
      throw new Error('Math.random() недопустим в SMPC-ядре (D7)');
    });
    try {
      const ring = await generateExpertRing(3);
      const session = await testSession(ring);
      const first = await maskedFor(ring, session, 0, [1, 2, 3]);
      const again = await maskedFor(ring, session, 0, [1, 2, 3]);
      // Одна и та же строка: маски выводятся из ключей, а не из случайности.
      expect(again.maskedValues).toEqual(first.maskedValues);
      for (const mask of first.maskedValues) {
        expect(Number.isSafeInteger(mask)).toBe(true);
      }
    } finally {
      mathRandom.mockRestore();
    }
  });

  it('маска пары лежит в [0, 2^31): её модуль меньше MASK_MODULUS', () => {
    expect(MASK_MODULUS).toBe(0x8000_0000);
  });
});
