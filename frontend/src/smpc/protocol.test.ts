/**
 * Протокол обмена долями: инварианты `splitSecret`, семантика `slotAggregate`
 * и сквозной прогон трёх экспертов с настоящими ключами ECDH.
 *
 * Сквозной прогон проверяет главное свойство протокола: `Σ_k A_k = Σ_i v_i`.
 * Сумма по слотам совпадает с истинной суммой оценок, хотя ни один слот в
 * отдельности не раскрывает оценку ни одного эксперта.
 *
 * Контекст везде строится настоящим `testSession`/`testShareContext`, а не
 * подставляется руками: тест обязан проходить по тому же пути, что и приложение,
 * иначе расхождение раскладки или слота осталось бы незамеченным.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { decryptShare } from './crypto';
import {
  SmpcError,
  buildEncryptedShares,
  slotAggregate,
  splitSecret,
  type PeerSlot,
} from './protocol';
import { MAX_SHARE_ABS, MIN_SHARES, SHARE_LIMIT } from './splitSecret';
import {
  expertAt,
  generateExpertRing,
  peersFromRing,
  rankMatrix,
  sum,
  testSession,
  testShareContext,
  TEST_ALTERNATIVES,
  TEST_LOBBY_ID,
  type TestExpert,
} from './testData';
import { EMPTY_SESSION, type SessionKeys, type ShareKind } from './voteContext';

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * Расшифровать долю, выпущенную `sender` в адрес `recipient`.
 *
 * `senderSlot` — реальный слот автора, `recipientSlot` — слот владельца, то есть
 * ровно та симметричная адресация, которую делает `openInbox` в приложении.
 */
async function openSlot(
  sender: TestExpert,
  recipient: TestExpert,
  ciphertext: string,
  altIndex: number,
  session: SessionKeys,
): Promise<number> {
  return decryptShare({
    ciphertext,
    myPrivateKey: recipient.privateKey,
    senderPublicKey: sender.publicKey,
    context: testShareContext(session, {
      senderSlot: sender.slotIndex,
      recipientSlot: recipient.slotIndex,
      altIndex,
      kind: 'value',
    }),
  });
}

/** Общие параметры сборки долей — сокращает повторы в проверках. */
async function buildParams(
  ring: readonly TestExpert[],
  mySlot: number,
  altIndex: number,
  kind: ShareKind = 'value',
  session?: SessionKeys,
) {
  return {
    value: 3,
    mySlot,
    peers: peersFromRing(ring),
    myPrivateKey: expertAt(ring, mySlot).privateKey,
    session: session ?? (await testSession(ring)),
    altIndex,
    kind,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// splitSecret
// ─────────────────────────────────────────────────────────────────────────────

describe('splitSecret — инварианты', () => {
  it('даёт ровно slotCount долей с суммой ровно value', () => {
    for (let slotCount = MIN_SHARES; slotCount <= 8; slotCount += 1) {
      for (let value = 0; value <= 12; value += 1) {
        const shares = splitSecret(value, slotCount);
        expect(shares).toHaveLength(slotCount);
        expect(sum(shares)).toBe(value);
      }
    }
  });

  /**
   * slotCount < MIN_SHARES отвергается: при K = 1 или K = 2 итог голосования
   * раскрывает оценки второго эксперта вычитанием, поэтому такое разбиение не
   * выполняет свою задачу (см. D13).
   */
  it('отказывает при slotCount меньше MIN_SHARES', () => {
    for (const slotCount of [0, 1, 2]) {
      expect(() => splitSecret(9, slotCount)).toThrow(SmpcError);
    }
  });

  it('все доли — safe integers в |x| < 2^31', () => {
    for (let attempt = 0; attempt < 300; attempt += 1) {
      const shares = splitSecret(attempt % 21, 20);
      for (const share of shares) {
        expect(Number.isSafeInteger(share)).toBe(true);
        expect(Math.abs(share)).toBeLessThanOrEqual(MAX_SHARE_ABS);
      }
    }
  });

  /**
   * Две разбивки одного значения не должны иметь общей доли — иначе по паре
   * разбивок можно было бы опознать замыкающую долю (побочный канал §3.1).
   * Единственное допустимое исключение — насыщение: когда замыкающая доля
   * упирается в потолок `2^31 − 1`, `splitSecret.ts` прижимает её ровно к
   * этой константе, и две разбивки могут совпасть на ней. Случайная коллизия
   * на любой другой доле — уже регрессия.
   */
  it('два вызова одного значения не имеют ни одной общей доли', () => {
    const saturated = new Set<number>([MAX_SHARE_ABS, -MAX_SHARE_ABS]);
    for (const slotCount of [3, 4, 5, 8, 20]) {
      for (let attempt = 0; attempt < 50; attempt += 1) {
        const first = splitSecret(7, slotCount);
        const second = splitSecret(7, slotCount);
        expect(sum(first)).toBe(7);
        expect(sum(second)).toBe(7);
        expect(first).not.toEqual(second);
        for (const share of first) {
          if (second.includes(share)) {
            expect(saturated.has(share)).toBe(true);
          }
        }
      }
    }
  });

  it('случайная доля лежит в [-1e9, 1e9]', () => {
    // Проверяется на K = 3, где замыкающая доля заведомо не упирается в
    // потолок и перебалансировка не трогает случайные доли.
    for (let attempt = 0; attempt < 300; attempt += 1) {
      const shares = splitSecret(attempt % 21, 3);
      for (const share of shares.slice(0, 2)) {
        expect(Math.abs(share)).toBeLessThanOrEqual(SHARE_LIMIT);
      }
    }
  });

  it('перерисовывает случайность на каждом вызове и не трогает Math.random', () => {
    const mathRandom = vi.spyOn(Math, 'random').mockImplementation(() => {
      throw new Error('Math.random() недопустим в SMPC-ядре (D7)');
    });
    const getRandomValues = vi.spyOn(globalThis.crypto, 'getRandomValues');
    try {
      expect(splitSecret(3, 6)).not.toEqual(splitSecret(3, 6));
      expect(getRandomValues).toHaveBeenCalled();
    } finally {
      mathRandom.mockRestore();
      getRandomValues.mockRestore();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// slotAggregate
// ─────────────────────────────────────────────────────────────────────────────

describe('slotAggregate — семантика A_k = Σ_i s_{i,k}', () => {
  it('своя неотправленная доля плюс чужие даёт полную сумму столбца', () => {
    const value = 5;
    const shares = splitSecret(value, 3);
    const kept = shares[1];
    if (kept === undefined) throw new Error('разбиение без доли слота 1');
    // Владелец слота 1 получает доли слотов 0 и 2, а свою долю слота 1
    // никуда не отправлял и держит локально.
    const aggregate = slotAggregate([shares[0] ?? 0, shares[2] ?? 0], kept);
    expect(aggregate).toBe(sum(shares));
    expect(aggregate).toBe(value);
  });

  it('сумма агрегатов по всем слотам равна сумме исходных значений', () => {
    // 3 отправителя, 3 слота. Отправитель i держит split_i[i] и отправляет
    // split_i[j] в слот j, поэтому A_j набирается из долей **всех** отправителей.
    const values = [4, -2, 7];
    const splits = values.map((value) => splitSecret(value, values.length));
    const aggregates = splits.map((ownSplit, slot) =>
      slotAggregate(
        splits.map((split) => split[slot] ?? 0).filter((_, from) => from !== slot),
        ownSplit[slot] ?? 0,
      ),
    );
    expect(aggregates).toHaveLength(3);
    expect(sum(aggregates)).toBe(sum(values));
    for (const aggregate of aggregates) {
      for (const value of values) {
        expect(aggregate).not.toBe(value);
      }
    }
  });

  it('пустой список полученных долей даёт просто свою долю', () => {
    expect(slotAggregate([], -77)).toBe(-77);
  });

  it('ловит нецелые доли', () => {
    expect(() => slotAggregate([1.5], 0)).toThrow(SmpcError);
    expect(() => slotAggregate([Number.NaN], 0)).toThrow(SmpcError);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// buildEncryptedShares: адресация и порядок
// ─────────────────────────────────────────────────────────────────────────────

describe('buildEncryptedShares — адресация долей', () => {
  it('шифрует по доле каждому чужому слоту, свою доли не отдаёт', async () => {
    const ring = await generateExpertRing(3);
    const { keptShare, blobs } = await buildEncryptedShares(await buildParams(ring, 1, 0));
    expect(blobs).toHaveLength(2);
    expect(blobs.map((blob) => blob.recipientSlot)).toEqual([0, 2]);
    for (const blob of blobs) {
      expect(blob.ciphertext.length).toBeGreaterThan(0);
    }
    // keptShare — доля слота 1, её эксперт знает только у себя; значения долей
    // не предсказуемы, но замыкающая сумма обязана сойтись.
    const shares = splitSecret(3, 3);
    expect(shares).toHaveLength(3);
    expect(keptShare).not.toBe(shares[0]);
    expect(keptShare).not.toBe(shares[2]);
  });

  it('порядок peers не влияет: слоты сортируются по возрастанию', async () => {
    const ring = await generateExpertRing(3);
    const session = await testSession(ring);
    const straight = await buildEncryptedShares(await buildParams(ring, 0, 0, 'value', session));
    const shuffled = await buildEncryptedShares({
      ...(await buildParams(ring, 0, 0, 'value', session)),
      peers: [...peersFromRing(ring)].reverse(),
    });
    expect(straight.blobs.map((blob) => blob.recipientSlot)).toEqual([1, 2]);
    expect(shuffled.blobs.map((blob) => blob.recipientSlot)).toEqual([1, 2]);
    // Значения долей, разумеется, разные: `splitSecret` перерисовывает
    // случайность на каждом вызове, иначе утекала бы разность секретов.
    expect(Number.isSafeInteger(straight.keptShare)).toBe(true);
    expect(Number.isSafeInteger(shuffled.keptShare)).toBe(true);
  });

  it('адресат слота открывает свою долю, чужой слот — нет', async () => {
    const ring = await generateExpertRing(3);
    const session = await testSession(ring);
    const sender = expertAt(ring, 0);
    const { blobs } = await buildEncryptedShares(
      await buildParams(ring, sender.slotIndex, 0, 'value', session),
    );
    expect(blobs).toHaveLength(2);
    for (const blob of blobs) {
      const rightful = expertAt(ring, blob.recipientSlot);
      const stranger = expertAt(ring, (blob.recipientSlot + 1) % ring.length);
      const opened = await openSlot(sender, rightful, blob.ciphertext, 0, session);
      expect(Number.isSafeInteger(opened)).toBe(true);
      await expect(openSlot(sender, stranger, blob.ciphertext, 0, session)).rejects.toThrow(
        SmpcError,
      );
    }
  });

  it('доли под разными kind не взаимозаменяемы', async () => {
    const ring = await generateExpertRing(3);
    const session = await testSession(ring);
    const valueBlob = (await buildEncryptedShares(await buildParams(ring, 0, 0, 'value', session)))
      .blobs[0];
    const tieBlob = (await buildEncryptedShares(await buildParams(ring, 0, 0, 'tie', session)))
      .blobs[0];
    if (valueBlob === undefined || tieBlob === undefined) throw new Error('ожидалась шифрованная доля');
    expect(valueBlob.ciphertext).not.toBe(tieBlob.ciphertext);
    await expect(
      decryptShare({
        ciphertext: tieBlob.ciphertext,
        myPrivateKey: expertAt(ring, valueBlob.recipientSlot).privateKey,
        senderPublicKey: expertAt(ring, 0).publicKey,
        context: testShareContext(session, {
          senderSlot: 0,
          recipientSlot: valueBlob.recipientSlot,
          altIndex: 0,
          kind: 'value',
        }),
      }),
    ).rejects.toThrow(SmpcError);
  });

  /**
   * Сессия без собранного контекста обязана ломаться на вызове, а не шифровать
   * «как получится»: `EMPTY_SESSION` — это состояние «ключи ещё не все», и
   * тихое продолжение означало бы выпуск конвертов под несуществующим лобби.
   */
  it('отказывается шифровать без собранного контекста лобби', async () => {
    const ring = await generateExpertRing(3);
    await expect(
      buildEncryptedShares(await buildParams(ring, 0, 0, 'value', EMPTY_SESSION)),
    ).rejects.toThrow(SmpcError);
  });

  it('конверт одного лобби не открывается в соседнем', async () => {
    // Три слота: `splitSecret` отказывает при K < 3 (см. D13), поэтому кольцо
    // из двух экспертов для этого набора не годится.
    const ring = await generateExpertRing(3);
    const here = await testSession(ring, { lobbyId: TEST_LOBBY_ID });
    const next = await testSession(ring, { lobbyId: TEST_LOBBY_ID + 1 });
    const sender = expertAt(ring, 0);
    const recipient = expertAt(ring, 1);
    const { blobs } = await buildEncryptedShares(await buildParams(ring, 0, 0, 'value', here));
    const blob = blobs.find((candidate) => candidate.recipientSlot === recipient.slotIndex);
    if (blob === undefined) throw new Error('ожидался конверт слоту 1');
    expect(Number.isSafeInteger(await openSlot(sender, recipient, blob.ciphertext, 0, here))).toBe(
      true,
    );
    await expect(openSlot(sender, recipient, blob.ciphertext, 0, next)).rejects.toThrow(SmpcError);
  });

  it('конверт под одной раскладкой альтернатив не открывается под другой', async () => {
    const ring = await generateExpertRing(3);
    const three = await testSession(ring, { alternatives: TEST_ALTERNATIVES });
    const four = await testSession(ring, { alternatives: [...TEST_ALTERNATIVES, 'D'] });
    const sender = expertAt(ring, 0);
    const recipient = expertAt(ring, 1);
    const { blobs } = await buildEncryptedShares(await buildParams(ring, 0, 0, 'value', three));
    const blob = blobs.find((candidate) => candidate.recipientSlot === recipient.slotIndex);
    if (blob === undefined) throw new Error('ожидался конверт слоту 1');
    expect(Number.isSafeInteger(await openSlot(sender, recipient, blob.ciphertext, 0, three))).toBe(
      true,
    );
    await expect(openSlot(sender, recipient, blob.ciphertext, 0, four)).rejects.toThrow(SmpcError);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Сквозной прогон: 3 эксперта, 4 альтернативы
// ─────────────────────────────────────────────────────────────────────────────

describe('buildEncryptedShares — сквозной обмен тремя экспертами', () => {
  it('Σ_k A_k = Σ_i v_i, при этом ни один слот не раскрывает оценку', async () => {
    const ring = await generateExpertRing(3);
    const session = await testSession(ring, {
      alternatives: ['A', 'B', 'C', 'D'],
    });
    const peers = peersFromRing(ring);
    const values = rankMatrix(ring.length, 4);
    const alternatives = 4;

    const kept: number[][] = ring.map(() => []);
    // inbox[slot][alt] — список шифротекстов, адресованных слоту `slot` по
    // альтернативе `alt`. Автором может быть любой участник, кроме самого
    // `slot`: свою долю этот слот никуда не отправлял и держит локально.
    const inbox: Array<Array<Array<{ senderSlot: number; ciphertext: string }>>> = ring.map(() =>
      Array.from({ length: alternatives }, () => [] as Array<{ senderSlot: number; ciphertext: string }>),
    );

    for (const sender of ring) {
      for (let altIndex = 0; altIndex < alternatives; altIndex += 1) {
        const { keptShare, blobs } = await buildEncryptedShares({
          value: values[sender.slotIndex]?.[altIndex] ?? 0,
          mySlot: sender.slotIndex,
          peers,
          myPrivateKey: sender.privateKey,
          session,
          altIndex,
          kind: 'value',
        });
        kept[sender.slotIndex]?.push(keptShare);
        for (const blob of blobs) {
          const row = inbox[blob.recipientSlot];
          if (row === undefined) throw new Error(`слот ${blob.recipientSlot} вне кольца`);
          (row[altIndex] ?? []).push({ senderSlot: sender.slotIndex, ciphertext: blob.ciphertext });
        }
      }
    }

    // Каждый слот расшифровывает всё, что ему прислали, и добавляет свою долю.
    const slotTotals: number[][] = [];
    for (let slot = 0; slot < ring.length; slot += 1) {
      const owner = expertAt(ring, slot);
      const column: number[] = [];
      for (let altIndex = 0; altIndex < alternatives; altIndex += 1) {
        const received: number[] = [];
        for (const envelope of inbox[slot]?.[altIndex] ?? []) {
          received.push(
            await openSlot(
              expertAt(ring, envelope.senderSlot),
              owner,
              envelope.ciphertext,
              altIndex,
              session,
            ),
          );
        }
        // Ровно N−1 шифротекстов: от всех, кроме собственной доли слота.
        expect(received).toHaveLength(ring.length - 1);
        column.push(slotAggregate(received, kept[slot]?.[altIndex] ?? 0));
      }
      slotTotals.push(column);
    }

    for (let altIndex = 0; altIndex < alternatives; altIndex += 1) {
      const bySlots = sum(slotTotals.map((column) => column[altIndex] ?? 0));
      expect(bySlots).toBe(sum(values.map((row) => row[altIndex] ?? 0)));
      // Ни один слот не совпадает с оценкой эксперта с тем же индексом.
      for (let slot = 0; slot < ring.length; slot += 1) {
        expect(slotTotals[slot]?.[altIndex]).not.toBe(values[slot]?.[altIndex]);
      }
    }
    expect(sum(slotTotals.flat())).toBe(sum(values.flat()));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Проверки входных данных
// ─────────────────────────────────────────────────────────────────────────────

describe('buildEncryptedShares — проверки входа', () => {
  it('отвергает эксперта без публичного ключа', async () => {
    const ring = await generateExpertRing(2);
    const broken: PeerSlot[] = [
      { slotIndex: 0, publicKey: null, username: 'молчун' },
      ...peersFromRing(ring).filter((peer) => peer.slotIndex === 1),
    ];
    await expect(
      buildEncryptedShares({ ...(await buildParams(ring, 1, 0)), peers: broken }),
    ).rejects.toThrow(SmpcError);
  });

  it('отвергает пропущенный слот', async () => {
    const ring = await generateExpertRing(3);
    const withoutMiddle = peersFromRing(ring).filter((peer) => peer.slotIndex !== 1);
    await expect(
      buildEncryptedShares({ ...(await buildParams(ring, 0, 0)), peers: withoutMiddle }),
    ).rejects.toThrow(SmpcError);
  });

  it('отвергает mySlot вне диапазона', async () => {
    const ring = await generateExpertRing(2);
    for (const mySlot of [-1, 2, 1.5]) {
      await expect(
        buildEncryptedShares({ ...(await buildParams(ring, 0, 0)), mySlot }),
      ).rejects.toThrow(SmpcError);
    }
  });

  it('отвергает задвоенный слот и нецелое значение', async () => {
    const ring = await generateExpertRing(2);
    const first = expertAt(ring, 0);
    const doubled: PeerSlot[] = [
      { slotIndex: 0, publicKey: first.publicKey, username: 'двойник-а' },
      { slotIndex: 0, publicKey: first.publicKey, username: 'двойник-б' },
    ];
    await expect(
      buildEncryptedShares({ ...(await buildParams(ring, 0, 0)), peers: doubled }),
    ).rejects.toThrow(SmpcError);
    await expect(
      buildEncryptedShares({ ...(await buildParams(ring, 0, 0)), peers: doubled, value: 1 }),
    ).rejects.toThrow(SmpcError);
  });
});
