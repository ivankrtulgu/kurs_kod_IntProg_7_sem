/**
 * Каноническая раскладка контекста доли: `voteContext.ts` — это место, где
 * решается, чем именно конверт обязан совпадать со своим окружением. Ошибка в
 * одном байте здесь не «сдвинет на единицу», а незаметно отключит привязку целиком,
 * поэтому раскладка проверяется по смещениям побайтно, а не «на глаз».
 *
 * Отдельно проверяется инъективность дайджестов: без префиксов длины
 * `["ab","c"]` и `["a","bc"]` дали бы одинаковые байты, и две разные сессии
 * считались бы одной.
 */
import { describe, expect, it } from 'vitest';

import { SmpcError } from './splitSecret';
import {
  CONTEXT_LENGTH,
  describeContext,
  digestAlternatives,
  digestRoster,
  deriveSessionKeys,
  EMPTY_SESSION,
  PROTOCOL_FORMAT_VERSION,
  requireVoteContext,
  shareAad,
  shareContext,
  type ShareContext,
  type VoteContext,
} from './voteContext';

const VOTE: VoteContext = {
  lobbyId: 7,
  alternativesDigest: 'a'.repeat(64),
  rosterDigest: 'b'.repeat(64),
};

/**
 * Контекст доли из двух независимых частей: поля лобби и адресация доли.
 * Подменять нужно любую из них по отдельности, поэтому разведены явно — иначе
 * `lobbyId` ушёл бы в адресацию и молча потерялся бы.
 */
function contextWith(voteOverrides: Partial<VoteContext> = {}, addressing: Partial<ShareContext> = {}): ShareContext {
  return shareContext({ ...VOTE, ...voteOverrides }, {
    senderSlot: 1,
    recipientSlot: 2,
    altIndex: 3,
    kind: 'value',
    ...addressing,
  });
}

/** Байты канонической раскладки — ровно то, что уходит и в соль, и в AAD. */
function canonical(context: ShareContext): Uint8Array<ArrayBuffer> {
  return shareAad(context);
}

// ─────────────────────────────────────────────────────────────────────────────
// Смещения и длина
// ─────────────────────────────────────────────────────────────────────────────

describe('каноническая раскладка контекста', () => {
  it('имеет объявленную длину 102 байта', () => {
    expect(CONTEXT_LENGTH).toBe(102);
    expect(canonical(contextWith())).toHaveLength(CONTEXT_LENGTH);
  });

  it('метка домена стоит в начале и занимает ровно свои 17 байт, без добивки нулём', () => {
    const bytes = canonical(contextWith());
    expect(new TextDecoder().decode(bytes.subarray(0, 17))).toBe('smpc-vote-context');
    // Метка кончилась — дальше сразу версия, и она big-endian, поэтому её младший
    // байт лежит на 20, а не на 17. Если бы метку добили нулём до 18, версия
    // съехала бы на единицу и весь контекст молча поехал бы за ней.
    expect(new DataView(bytes.buffer).getUint32(17, false)).toBe(PROTOCOL_FORMAT_VERSION);
    expect([...bytes.subarray(17, 21)]).toEqual([0, 0, 0, PROTOCOL_FORMAT_VERSION]);
  });

  it('все целочисленные поля стоят на своих фиксированных смещениях, big-endian', () => {
    const bytes = canonical(
      contextWith({ lobbyId: 0x0102_0304 }, {
        senderSlot: 0x0a0b_0c0d,
        recipientSlot: 0x1122_3344,
        altIndex: 0x5566_7788,
      }),
    );
    const view = new DataView(bytes.buffer);
    // 17 — метка, дальше всё подряд без разделителей и выравнивания.
    expect(view.getUint32(17, false)).toBe(PROTOCOL_FORMAT_VERSION);
    expect(view.getUint32(21, false)).toBe(0x0102_0304);
    // 25 и 57 — два дайджеста по 32 байта.
    expect([...bytes.subarray(25, 57)]).toEqual([...new Uint8Array(32).fill(0xaa)]);
    expect([...bytes.subarray(57, 89)]).toEqual([...new Uint8Array(32).fill(0xbb)]);
    expect(view.getUint32(89, false)).toBe(0x0a0b_0c0d);
    expect(view.getUint32(93, false)).toBe(0x1122_3344);
    expect(view.getUint32(97, false)).toBe(0x5566_7788);
    expect(bytes[101]).toBe(0x01);
  });

  it('соседние числа в u32 не слипаются: 1 и 12 дают разные байты', () => {
    // Ровно та причина, по которой раскладка бинарная, а не «склейка строк с |».
    const one = canonical(contextWith({ lobbyId: 1 }));
    const twelve = canonical(contextWith({ lobbyId: 12 }));
    expect([...one]).not.toEqual([...twelve]);
    expect(one).toHaveLength(CONTEXT_LENGTH);
    expect(twelve).toHaveLength(CONTEXT_LENGTH);
  });

  it('вид данных кодируется байтом и различает value от tie', () => {
    const value = canonical(contextWith({}, { kind: 'value' }));
    const tie = canonical(contextWith({}, { kind: 'tie' }));
    expect(value[CONTEXT_LENGTH - 1]).toBe(0x01);
    expect(tie[CONTEXT_LENGTH - 1]).toBe(0x02);
    expect([...value]).not.toEqual([...tie]);
  });

  it('каждое поле контекста меняет весь контекст целиком', () => {
    const base = [...canonical(contextWith())];
    const variants: ShareContext[] = [
      contextWith({ lobbyId: 8 }),
      contextWith({}, { senderSlot: 2 }),
      contextWith({}, { recipientSlot: 3 }),
      contextWith({}, { altIndex: 4 }),
      contextWith({}, { kind: 'tie' }),
    ];
    for (const variant of variants) {
      expect([...canonical(variant)]).not.toEqual(base);
      expect(canonical(variant)).toHaveLength(CONTEXT_LENGTH);
    }
    // И дайджесты: подмена альтернатив или состава обязана ломать всё.
    const otherAlternatives = shareContext(
      { ...VOTE, alternativesDigest: 'c'.repeat(64) },
      { senderSlot: 1, recipientSlot: 2, altIndex: 3, kind: 'value' },
    );
    const otherRoster = shareContext(
      { ...VOTE, rosterDigest: 'd'.repeat(64) },
      { senderSlot: 1, recipientSlot: 2, altIndex: 3, kind: 'value' },
    );
    expect([...canonical(otherAlternatives)]).not.toEqual(base);
    expect([...canonical(otherRoster)]).not.toEqual(base);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// AAD: свежая копия
// ─────────────────────────────────────────────────────────────────────────────

describe('AAD', () => {
  it('всегда новая копия: затирание буфера не влияет на следующий вызов', () => {
    const context = contextWith();
    const first = shareAad(context);
    const second = shareAad(context);
    expect(first).not.toBe(second);
    expect([...first]).toEqual([...second]);
    first.fill(0xff);
    expect([...shareAad(context)]).toEqual([...second]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Валидация на входе
// ─────────────────────────────────────────────────────────────────────────────

describe('валидация контекста', () => {
  it('ловит нецелые и отрицательные номера слотов, альтернатив и лобби', () => {
    for (const bad of [-1, 1.5, Number.NaN, 2 ** 32, Number.POSITIVE_INFINITY]) {
      expect(() => contextWith({ lobbyId: bad })).toThrow(SmpcError);
      expect(() => contextWith({}, { senderSlot: bad })).toThrow(SmpcError);
      expect(() => contextWith({}, { recipientSlot: bad })).toThrow(SmpcError);
      expect(() => contextWith({}, { altIndex: bad })).toThrow(SmpcError);
    }
  });

  it('принимает границы u32: 0 и 2^32−1', () => {
    expect(() =>
      contextWith({ lobbyId: 0 }, { senderSlot: 0, recipientSlot: 0, altIndex: 0 }),
    ).not.toThrow();
    expect(() =>
      contextWith({ lobbyId: 2 ** 32 - 1 }, { senderSlot: 2 ** 32 - 1, recipientSlot: 0, altIndex: 0 }),
    ).not.toThrow();
  });

  it('ловит сломанный дайджест: не 64 hex-символа в нижнем регистре', () => {
    const addressing = { senderSlot: 0, recipientSlot: 1, altIndex: 0, kind: 'value' } as const;
    for (const bad of ['', 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'z'.repeat(64)]) {
      expect(() => shareContext({ ...VOTE, alternativesDigest: bad }, addressing)).toThrow(
        SmpcError,
      );
      expect(() => shareContext({ ...VOTE, rosterDigest: bad }, addressing)).toThrow(SmpcError);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Дайджесты
// ─────────────────────────────────────────────────────────────────────────────

describe('дайджесты входа', () => {
  it('учитывают порядок альтернатив: раскладка столбцов входит в контекст', async () => {
    const straight = await digestAlternatives(['A', 'B', 'C']);
    const swapped = await digestAlternatives(['B', 'A', 'C']);
    expect(straight).not.toBe(swapped);
    expect(straight).toMatch(/^[0-9a-f]{64}$/);
  });

  it('не путают разбиение строк: ["ab","c"] ≠ ["a","bc"]', async () => {
    // Наивная склейка дала бы одинаковый вход; префиксы длины — нет.
    expect(await digestAlternatives(['ab', 'c'])).not.toBe(await digestAlternatives(['a', 'bc']));
    expect(await digestAlternatives(['a', ''])).not.toBe(await digestAlternatives(['', 'a']));
  });

  it('не зависят от порядка ключей, но зависят от состава', async () => {
    const keys = ['ключ-0', 'ключ-1', 'ключ-2'];
    const before = [...keys];
    const straight = await digestRoster(keys);
    expect(await digestRoster([...keys].reverse())).toBe(straight);
    expect(keys).toEqual(before); // вход вызывающего не мутируется
    expect(await digestRoster([...keys, 'ключ-3'])).not.toBe(straight);
    expect(await digestRoster(keys.slice(0, 2))).not.toBe(straight);
  });

  it('одинаковые повторы элементов не сливаются: ["a","a"] ≠ ["a"]', async () => {
    expect(await digestAlternatives(['a', 'a'])).not.toBe(await digestAlternatives(['a']));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Сессия
// ─────────────────────────────────────────────────────────────────────────────

describe('сессия и её контекст', () => {
  it('выводит контекст лобби один раз и хранит ключи рядом с ним', async () => {
    const session = await deriveSessionKeys({
      lobbyId: 12,
      alternatives: ['A', 'B'],
      publicKeys: ['k0', 'k1'],
    });
    expect(session.publicKeys).toEqual(['k0', 'k1']);
    expect(session.vote).toEqual({
      lobbyId: 12,
      alternativesDigest: await digestAlternatives(['A', 'B']),
      rosterDigest: await digestRoster(['k0', 'k1']),
    });
  });

  it('пустая сессия не проходит: `requireVoteContext` падает, а не подставляет заглушку', () => {
    expect(EMPTY_SESSION.vote).toBeNull();
    expect(() => requireVoteContext(EMPTY_SESSION)).toThrow(SmpcError);
    expect(requireVoteContext({ publicKeys: ['k'], vote: VOTE })).toBe(VOTE);
  });

  it('describeContext указывает версию, лобби, слоты и вид данных', () => {
    const text = describeContext(contextWith());
    expect(text).toContain(`v${PROTOCOL_FORMAT_VERSION}`);
    expect(text).toContain('lobby=7');
    expect(text).toContain('from=1 to=2');
    expect(text).toContain('alt=3');
    expect(text).toContain('kind=value');
  });
});
