/**
 * Криптографическое ядро: round-trip, свежесть nonce, привязка к контексту
 * (лобби / раскладка столбцов / слот / альтернатива / тип данных / состав
 * сессии) и формат конверта на проводе.
 *
 * Главное здесь — анти-повтор. Шифротекст, выпущенный для лобби 42 и раскладки
 * `["A","B","C"]`, обязан умирать, если его предъявить в другом лобби, под другой
 * раскладкой, под чужим `sender_slot` или в другом составе сессии. Иначе сервер
 * переставлял бы доли между слотами и сессиями, а разность двух переставленных
 * долей раскрывала бы оценку.
 *
 * Отдельно проверяется формат конверта: явный байт версии и то, что длина
 * запечатанной доли остаётся в пределах серверного допуска (28…512 байт).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  decodeShare,
  decryptShare,
  deriveContextSalt,
  derivePairMask,
  encodeShare,
  encryptShare,
  generateExpertKeyPair,
  MASK_MODULUS,
  PUBLIC_KEY_WIRE_FORMAT,
} from './crypto';
import { SmpcError } from './splitSecret';
import {
  expertAt,
  generateExpertRing,
  publicKeySet,
  testSession,
  testShareContext,
  TEST_ALTERNATIVES,
  TEST_LOBBY_ID,
  type TestExpert,
} from './testData';
import {
  digestAlternatives,
  digestRoster,
  deriveSessionKeys,
  PROTOCOL_FORMAT_VERSION,
  shareAad,
  type SessionKeys,
  type ShareKind,
} from './voteContext';

afterEach(() => {
  vi.restoreAllMocks();
});

/** base64 → байты без `@types/node` (его в проекте нет). */
function b64Bytes(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
}

/** base64url → байты: алфавит другой, `atob` напрямую такой текст не ест. */
function b64UrlBytes(text: string): Uint8Array<ArrayBuffer> {
  const padded = text.replaceAll('-', '+').replaceAll('_', '/');
  return Uint8Array.from(atob(padded + '='.repeat((4 - (padded.length % 4)) % 4)), (char) =>
    char.charCodeAt(0),
  );
}

/** Импорт публичного ключа обратно в WebCrypto — проверка экспортируемости. */
async function importPublic(publicKey: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('spki', b64UrlBytes(publicKey), { name: 'ECDH', namedCurve: 'P-256' }, true, []);
}

/** Раскладка конверта: `версия(1) ‖ nonce(12) ‖ шифротекст+тег(16)` для 8-байтной доли. */
const BLOB_LENGTH = 1 + 12 + 8 + 16;

/**
 * Запечатать долю под указанным контекстом лобби.
 *
 * `senderSlot` по умолчанию — реальный слот отправителя, `recipientSlot` — слот
 * адресата. Так устроен устаревший конверт `AES-256-GCM` (`encryptShare`); активный
 * протокол масок вместо него использует `derivePairMask`. Переопределение любого из
 * слотов нужно ровно для негативных проверок.
 */
async function seal(
  sender: TestExpert,
  recipient: TestExpert,
  session: SessionKeys,
  share: number,
  overrides: {
    senderSlot?: number;
    recipientSlot?: number;
    altIndex?: number;
    kind?: ShareKind;
  } = {},
): Promise<string> {
  return encryptShare({
    share,
    myPrivateKey: sender.privateKey,
    recipientPublicKey: recipient.publicKey,
    context: testShareContext(session, {
      senderSlot: overrides.senderSlot ?? sender.slotIndex,
      recipientSlot: overrides.recipientSlot ?? recipient.slotIndex,
      altIndex: overrides.altIndex ?? 0,
      kind: overrides.kind ?? 'value',
    }),
  });
}

/** Расшифровать под указанным контекстом сессии. */
async function open(
  recipient: TestExpert,
  sender: TestExpert,
  session: SessionKeys,
  ciphertext: string,
  overrides: {
    senderSlot?: number;
    recipientSlot?: number;
    altIndex?: number;
    kind?: ShareKind;
  } = {},
): Promise<number> {
  return decryptShare({
    ciphertext,
    myPrivateKey: recipient.privateKey,
    senderPublicKey: sender.publicKey,
    context: testShareContext(session, {
      senderSlot: overrides.senderSlot ?? sender.slotIndex,
      recipientSlot: overrides.recipientSlot ?? recipient.slotIndex,
      altIndex: overrides.altIndex ?? 0,
      kind: overrides.kind ?? 'value',
    }),
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Ключи
// ─────────────────────────────────────────────────────────────────────────────

describe('generateExpertKeyPair', () => {
  it('отдаёт SPKI DER публичного ключа P-256 в base64url', async () => {
    const { publicKey } = await generateExpertKeyPair();
    const bytes = b64UrlBytes(publicKey);
    expect(PUBLIC_KEY_WIRE_FORMAT).toBe('spki-der/base64url');
    // SPKI P-256 — это 26 байт заголовка SubjectPublicKeyInfo + 65 байт точки,
    // обёрнутые в DER-последовательность с префиксом длины.
    expect(bytes).toHaveLength(91);
    expect(bytes[0]).toBe(0x30);
    // Ни `+`, ни `/`, ни `=` в строке быть не должно: такой алфавит безопасен в URL.
    expect(publicKey).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(publicKey).not.toContain('=');
  });

  it('приватный ключ неизвлекаем, публичный — экспортируем', async () => {
    const { publicKey, privateKey } = await generateExpertKeyPair();
    expect(privateKey.extractable).toBe(false);
    expect(privateKey.algorithm.name).toBe('ECDH');
    expect(privateKey.usages).toEqual(['deriveBits']);
    // Публичный ключ пары всегда exportable, даже когда приватный — нет, и
    // экспортируется он ровно теми же байтами SPKI, что ушли на сервер.
    const spki = await crypto.subtle.exportKey('spki', await importPublic(publicKey));
    expect(new Uint8Array(spki)).toEqual(b64UrlBytes(publicKey));
    // А вот `raw` для того же публичного ключа отдаёт некомпрессированную точку
    // SEC1 — 65 байт. Именно поэтому формат на проводе зафиксирован как SPKI:
    // браузер умеет отдать и то, и другое, и «какой именно формат» должно быть
    // записано в коде, а не выведено из того, что вернул браузер.
    const raw = await crypto.subtle.exportKey('raw', await importPublic(publicKey));
    expect(new Uint8Array(raw)).toHaveLength(65);
    expect(new Uint8Array(raw)[0]).toBe(0x04);
    expect(b64UrlBytes(publicKey)).toHaveLength(91);
    // Приватный ключ не экспортируется ни в одном формате — это то, ради чего
    // пара создаётся с `extractable = false`.
    await expect(crypto.subtle.exportKey('pkcs8', privateKey)).rejects.toThrow();
    await expect(crypto.subtle.exportKey('jwk', privateKey)).rejects.toThrow();
  });

  it('каждый вызов даёт независимую пару ключей', async () => {
    const first = await generateExpertKeyPair();
    const second = await generateExpertKeyPair();
    expect(first.publicKey).not.toBe(second.publicKey);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Round-trip
// ─────────────────────────────────────────────────────────────────────────────

describe('encryptShare → decryptShare', () => {
  it('проводит положительные, отрицательные и нулевые доли без потерь', async () => {
    const ring = await generateExpertRing(3);
    const vote = await testSession(ring);
    const sender = expertAt(ring, 0);
    const recipient = expertAt(ring, 1);
    for (const share of [0, 1, -1, 20, -20, 123_456_789, -987_654_321, 2 ** 31 - 1, -(2 ** 31) + 1]) {
      const ciphertext = await seal(sender, recipient, vote, share);
      expect(await open(recipient, sender, vote, ciphertext)).toBe(share);
    }
  });

  it('доли вида kind = "tie" шифруются тем же путём', async () => {
    const ring = await generateExpertRing(2);
    const vote = await testSession(ring);
    const first = expertAt(ring, 0);
    const second = expertAt(ring, 1);
    const ciphertext = await seal(first, second, vote, -42, { kind: 'tie' });
    expect(await open(second, first, vote, ciphertext, { kind: 'tie' })).toBe(-42);
  });

  it('шифротекст в base64: 1 байт версии + 12 байт nonce + 8 байт доли + 16 байт тега', async () => {
    const ring = await generateExpertRing(2);
    const vote = await testSession(ring);
    const ciphertext = await seal(expertAt(ring, 0), expertAt(ring, 1), vote, 5);
    const bytes = b64Bytes(ciphertext);
    expect(bytes).toHaveLength(BLOB_LENGTH);
    expect(bytes[0]).toBe(PROTOCOL_FORMAT_VERSION);
  });

  it('две отправки одной доли под одним ключом дают разный шифротекст (свежий nonce)', async () => {
    const ring = await generateExpertRing(2);
    const vote = await testSession(ring);
    const sender = expertAt(ring, 0);
    const recipient = expertAt(ring, 1);
    const first = await seal(sender, recipient, vote, 99);
    const second = await seal(sender, recipient, vote, 99);
    expect(first).not.toBe(second);
    // Версия формата фиксирована, а nonce обязан отличаться.
    expect(b64Bytes(first)[0]).toBe(b64Bytes(second)[0]);
    expect(b64Bytes(first).subarray(1, 13)).not.toEqual(b64Bytes(second).subarray(1, 13));
    expect(await open(recipient, sender, vote, first)).toBe(99);
    expect(await open(recipient, sender, vote, second)).toBe(99);
  });

  it('не трогает Math.random: весь шум — из crypto.getRandomValues', async () => {
    const mathRandom = vi.spyOn(Math, 'random').mockImplementation(() => {
      throw new Error('Math.random() недопустим в SMPC-ядре (D7)');
    });
    const getRandomValues = vi.spyOn(globalThis.crypto, 'getRandomValues');
    try {
      const ring = await generateExpertRing(2);
      const vote = await testSession(ring);
      const sender = expertAt(ring, 0);
      const recipient = expertAt(ring, 1);
      const ciphertext = await seal(sender, recipient, vote, 7);
      expect(await open(recipient, sender, vote, ciphertext)).toBe(7);
      expect(getRandomValues).toHaveBeenCalled();
    } finally {
      mathRandom.mockRestore();
      getRandomValues.mockRestore();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Три атаки, ради которых контекст и добавлен
// ─────────────────────────────────────────────────────────────────────────────

describe('привязка шифротекста к сессии (три атаки на перемещение)', () => {
  it('отвергает шифротекст, запечатанный для другого лобби (межсессионный replay)', async () => {
    const ring = await generateExpertRing(3);
    const mine = await testSession(ring, { lobbyId: TEST_LOBBY_ID });
    const neighbour = await testSession(ring, { lobbyId: TEST_LOBBY_ID + 1 });
    const sender = expertAt(ring, 0);
    const recipient = expertAt(ring, 1);

    // Ровно тот же ECDH, тот же состав слотов, та же раскладка, те же слоты —
    // отличается один `lobby_id`.
    const ciphertext = await seal(sender, recipient, mine, 2468);
    expect(await open(recipient, sender, mine, ciphertext)).toBe(2468);
    await expect(open(recipient, sender, neighbour, ciphertext)).rejects.toThrow(SmpcError);
    // И наоборот: конверт чужого лобби не открывается в моём.
    const foreign = await seal(sender, recipient, neighbour, 2468);
    await expect(open(recipient, sender, mine, foreign)).rejects.toThrow(SmpcError);
  });

  it('отвергает шифротекст, запечатанный под другим списком альтернатив (подмена раскладки столбцов)', async () => {
    const ring = await generateExpertRing(3);
    const three = await testSession(ring, { alternatives: TEST_ALTERNATIVES });
    const four = await testSession(ring, { alternatives: [...TEST_ALTERNATIVES, 'D'] });
    const reordered = await testSession(ring, { alternatives: ['B', 'A', 'C'] });
    const sender = expertAt(ring, 0);
    const recipient = expertAt(ring, 1);

    const ciphertext = await seal(sender, recipient, three, 1357, { altIndex: 2 });
    expect(await open(recipient, sender, three, ciphertext, { altIndex: 2 })).toBe(1357);
    // Добавление четвёртой альтернативы: та же «доля B», но раскладка столбцов уже
    // другая, и сумма столбца перестала бы означать то же самое.
    await expect(open(recipient, sender, four, ciphertext, { altIndex: 2 })).rejects.toThrow(
      SmpcError,
    );
    // Перестановка имён: порядок альтернатив входит в дайджест, поэтому «B» из
    // столбца 0 больше не расшифруется как «B» из столбца 2.
    await expect(open(recipient, sender, reordered, ciphertext, { altIndex: 0 })).rejects.toThrow(
      SmpcError,
    );
  });

  it('отвергает шифротекст, переадресованный сервером под чужим sender_slot (спуфинг слота)', async () => {
    const ring = await generateExpertRing(3);
    const vote = await testSession(ring);
    const sender = expertAt(ring, 0);
    const recipient = expertAt(ring, 1);

    // Ключ ECDH здесь намеренно остаётся настоящим: так проверяется именно
    // привязка AAD к заявленному отправителю, а не различие ключей.
    const ciphertext = await seal(sender, recipient, vote, 8642, { senderSlot: 0 });
    expect(await open(recipient, sender, vote, ciphertext, { senderSlot: 0 })).toBe(8642);
    // Сервер переписал `sender_slot` на чужой: контекст, соль и AAD другие.
    await expect(open(recipient, sender, vote, ciphertext, { senderSlot: 2 })).rejects.toThrow(
      SmpcError,
    );
    // То же, если сервер соврал и наоборот — назвал себя отправителем чужой доли
    // вместо моей: мой слот в AAD один, чужой в подписи другой.
    await expect(open(recipient, sender, vote, ciphertext, { senderSlot: recipient.slotIndex })).rejects.toThrow(
      SmpcError,
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Привязка к адресации доли
// ─────────────────────────────────────────────────────────────────────────────

describe('привязка шифротекста к адресации доли', () => {
  it('адресат слота 1 открывает именно слот 1, но не слоты 0 и 2', async () => {
    const ring = await generateExpertRing(3);
    const vote = await testSession(ring);
    const sender = expertAt(ring, 0);
    const recipient = expertAt(ring, 1);
    const forSlot1 = await seal(sender, recipient, vote, 500, { recipientSlot: 1 });
    expect(await open(recipient, sender, vote, forSlot1, { recipientSlot: 1 })).toBe(500);
    await expect(open(recipient, sender, vote, forSlot1, { recipientSlot: 0 })).rejects.toThrow(
      SmpcError,
    );
    await expect(open(recipient, sender, vote, forSlot1, { recipientSlot: 2 })).rejects.toThrow(
      SmpcError,
    );
  });

  it('доля, выпущенная для слота 0, не открывается владельцем слота 2', async () => {
    const ring = await generateExpertRing(3);
    const vote = await testSession(ring);
    const sender = expertAt(ring, 0);
    const rightful = expertAt(ring, 0);
    const other = expertAt(ring, 2);
    const forSlot0 = await seal(sender, rightful, vote, 1_000_000, { recipientSlot: 0 });
    expect(await open(rightful, sender, vote, forSlot0, { recipientSlot: 0 })).toBe(1_000_000);
    // Тот же автор, та же пара — не спасает: ECDH даёт другой общий секрет.
    await expect(open(other, sender, vote, forSlot0, { recipientSlot: 0 })).rejects.toThrow(SmpcError);
  });

  it('не расшифровывается при подмене индекса альтернативы', async () => {
    const ring = await generateExpertRing(2);
    const vote = await testSession(ring);
    const sender = expertAt(ring, 0);
    const recipient = expertAt(ring, 1);
    const forAlt2 = await seal(sender, recipient, vote, 77, { altIndex: 2 });
    expect(await open(recipient, sender, vote, forAlt2, { altIndex: 2 })).toBe(77);
    await expect(open(recipient, sender, vote, forAlt2, { altIndex: 0 })).rejects.toThrow(SmpcError);
    await expect(open(recipient, sender, vote, forAlt2, { altIndex: 3 })).rejects.toThrow(SmpcError);
  });

  it('не расшифровывается при подмене kind: value ≠ tie', async () => {
    const ring = await generateExpertRing(2);
    const vote = await testSession(ring);
    const sender = expertAt(ring, 0);
    const recipient = expertAt(ring, 1);
    const asValue = await seal(sender, recipient, vote, 31, { kind: 'value' });
    expect(asValue).not.toBe(await seal(sender, recipient, vote, 31, { kind: 'tie' }));
    await expect(open(recipient, sender, vote, asValue, { kind: 'tie' })).rejects.toThrow(SmpcError);
    // Конверт поправки нельзя выдать за конверт значения даже при том же alt_index.
    const asTie = await seal(sender, recipient, vote, 0, { altIndex: 0, kind: 'tie' });
    await expect(open(recipient, sender, vote, asTie, { altIndex: 0, kind: 'value' })).rejects.toThrow(
      SmpcError,
    );
  });

  it('не расшифровывается при подмене байта шифротекста', async () => {
    const ring = await generateExpertRing(2);
    const vote = await testSession(ring);
    const sender = expertAt(ring, 0);
    const recipient = expertAt(ring, 1);
    const bytes = b64Bytes(await seal(sender, recipient, vote, 63));
    bytes[20] = (bytes[20] ?? 0) ^ 0x01;
    const tampered = btoa(String.fromCharCode(...bytes));
    await expect(open(recipient, sender, vote, tampered)).rejects.toThrow(SmpcError);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Привязка к составу сессии
// ─────────────────────────────────────────────────────────────────────────────

describe('привязка к набору публичных ключей сессии', () => {
  it('соль не зависит от порядка ключей, но зависит от состава', async () => {
    const ring = await generateExpertRing(3);
    const outsider = expertAt(await generateExpertRing(1), 0);
    const base = publicKeySet(ring);
    const before = [...base];
    const vote = await testSession(ring);
    const context = testShareContext(vote, { senderSlot: 0, recipientSlot: 1, altIndex: 0 });

    const saltA = await deriveContextSalt(context);
    const reversed = await deriveSessionKeys({
      lobbyId: TEST_LOBBY_ID,
      alternatives: TEST_ALTERNATIVES,
      publicKeys: [...base].reverse(),
    });
    const saltB = await deriveContextSalt(
      testShareContext(reversed, { senderSlot: 0, recipientSlot: 1, altIndex: 0 }),
    );
    const wider = await deriveSessionKeys({
      lobbyId: TEST_LOBBY_ID,
      alternatives: TEST_ALTERNATIVES,
      publicKeys: [...base, outsider.publicKey],
    });
    const saltC = await deriveContextSalt(
      testShareContext(wider, { senderSlot: 0, recipientSlot: 1, altIndex: 0 }),
    );

    expect(saltA).toHaveLength(32);
    expect([...saltA]).toEqual([...saltB]);
    expect([...saltA]).not.toEqual([...saltC]);
    expect(base).toEqual(before); // сортировка не мутирует вход вызывающего
    // Сигнатура совместима с `Uint8Array` из контракта (§ проверяется компиляцией).
    const asContractType: Uint8Array = saltA;
    expect(asContractType).toBeInstanceOf(Uint8Array);
  });

  it('соль — это ровно SHA-256 от тех же канонических байтов, что уходят в AAD', async () => {
    const ring = await generateExpertRing(2);
    const vote = await testSession(ring);
    const context = testShareContext(vote, { senderSlot: 0, recipientSlot: 1, altIndex: 3 });
    const salt = await deriveContextSalt(context);
    const expected = new Uint8Array(await crypto.subtle.digest('SHA-256', shareAad(context)));
    expect([...salt]).toEqual([...expected]);
  });

  it('пустой набор ключей отвергается: контекст определить нельзя', async () => {
    await expect(digestRoster([])).rejects.toThrow(SmpcError);
    await expect(
      deriveSessionKeys({ lobbyId: 1, alternatives: TEST_ALTERNATIVES, publicKeys: [] }),
    ).rejects.toThrow(SmpcError);
    await expect(digestAlternatives([])).rejects.toThrow(SmpcError);
  });

  it('шифротекст под набором S1 не расшифровывается под другим набором S2', async () => {
    const ring = await generateExpertRing(3);
    const outsider = expertAt(await generateExpertRing(1), 0);
    const sender = expertAt(ring, 0);
    const recipient = expertAt(ring, 1);
    const s1 = publicKeySet(ring);
    const s2 = [...s1, outsider.publicKey];
    const inS1 = await testSession(ring);
    const inS2 = await deriveSessionKeys({
      lobbyId: TEST_LOBBY_ID,
      alternatives: TEST_ALTERNATIVES,
      publicKeys: s2,
    });
    const truncated = await deriveSessionKeys({
      lobbyId: TEST_LOBBY_ID,
      alternatives: TEST_ALTERNATIVES,
      publicKeys: s1.slice(0, 2),
    });

    const ciphertext = await seal(sender, recipient, inS1, 4242);
    expect(await open(recipient, sender, inS1, ciphertext)).toBe(4242);
    // Тот же ECDH, те же слоты, те же альтернативы — отличается только состав.
    await expect(open(recipient, sender, inS2, ciphertext)).rejects.toThrow(SmpcError);
    await expect(open(recipient, sender, truncated, ciphertext)).rejects.toThrow(SmpcError);
  });

  it('доля, выпущенная вне сессии, не открывается внутри неё', async () => {
    const ring = await generateExpertRing(2);
    const outsiders = await generateExpertRing(2);
    const inside = await testSession(ring);
    const outside = await testSession(outsiders);
    const foreign = await seal(expertAt(outsiders, 0), expertAt(outsiders, 1), outside, 5);
    await expect(
      open(expertAt(ring, 1), expertAt(outsiders, 0), inside, foreign),
    ).rejects.toThrow(SmpcError);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Формат конверта: версия и AAD
// ─────────────────────────────────────────────────────────────────────────────

describe('версия формата конверта', () => {
  it('первый байт конверта — версия формата, дальше nonce и тело', async () => {
    const ring = await generateExpertRing(2);
    const vote = await testSession(ring);
    const bytes = b64Bytes(await seal(expertAt(ring, 0), expertAt(ring, 1), vote, 11));
    expect(bytes[0]).toBe(PROTOCOL_FORMAT_VERSION);
    expect(bytes).toHaveLength(BLOB_LENGTH);
  });

  it('отвергает конверт с чужой версией формата', async () => {
    const ring = await generateExpertRing(2);
    const vote = await testSession(ring);
    const sender = expertAt(ring, 0);
    const recipient = expertAt(ring, 1);
    const bytes = b64Bytes(await seal(sender, recipient, vote, 12));
    for (const version of [0, 1, PROTOCOL_FORMAT_VERSION + 1, 255]) {
      const mutated = bytes.slice();
      mutated[0] = version;
      await expect(
        open(recipient, sender, vote, btoa(String.fromCharCode(...mutated))),
      ).rejects.toThrow(SmpcError);
    }
  });

  it('длина конверта укладывается в серверный допуск 28…512 байт', async () => {
    const ring = await generateExpertRing(2);
    const vote = await testSession(ring);
    const bytes = b64Bytes(await seal(expertAt(ring, 0), expertAt(ring, 1), vote, 1));
    expect(bytes.byteLength).toBeGreaterThanOrEqual(28);
    expect(bytes.byteLength).toBeLessThanOrEqual(512);
  });

  it('AAD каждый раз новая копия: правка буфера не влияет на следующий вызов', async () => {
    const ring = await generateExpertRing(2);
    const vote = await testSession(ring);
    const context = testShareContext(vote, { senderSlot: 0, recipientSlot: 1, altIndex: 0 });
    const first = shareAad(context);
    const second = shareAad(context);
    expect(first).not.toBe(second);
    expect([...first]).toEqual([...second]);
    // WebCrypto не копирует additionalData, поэтому копирование обязано быть на
    // нашей стороне: затираем первый буфер и проверяем, что второй не пострадал.
    first.fill(0);
    expect([...shareAad(context)]).toEqual([...second]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Кодек доли и некорректный вход
// ─────────────────────────────────────────────────────────────────────────────

describe('кодек доли: 8 байт big-endian two\'s complement', () => {
  it('проводит отрицательные значения и границы int32 без потерь', () => {
    for (const share of [0, 1, -1, 255, -255, 2 ** 31 - 1, -(2 ** 31)]) {
      const encoded = encodeShare(share);
      expect(encoded).toHaveLength(8);
      expect(decodeShare(encoded)).toBe(share);
    }
  });

  it('старший байт минуса равен 0xff — знак действительно старший', () => {
    expect(encodeShare(-1)[0]).toBe(0xff);
    expect(encodeShare(0)[0]).toBe(0x00);
    expect(encodeShare(1)[7]).toBe(0x01);
  });

  it('отвергает полезную нагрузку не из 8 байт', () => {
    for (const length of [0, 4, 7, 9, 16]) {
      expect(() => decodeShare(new Uint8Array(length))).toThrow(SmpcError);
    }
  });

  it('отвергает нецелые доли', () => {
    for (const share of [1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => encodeShare(share)).toThrow(SmpcError);
    }
  });
});

describe('некорректный ввод шифротекста и ключей', () => {
  it('ловит битый base64, короткий шифротекст и негодный публичный ключ', async () => {
    const ring = await generateExpertRing(2);
    const vote = await testSession(ring);
    const sender = expertAt(ring, 0);
    const recipient = expertAt(ring, 1);
    await expect(open(recipient, sender, vote, 'не-base64!!')).rejects.toThrow(SmpcError);
    // 7 байт — короче, чем версия с nonce и тегом.
    await expect(open(recipient, sender, vote, 'AAAAAAAAAA')).rejects.toThrow(SmpcError);
    // 'AAA' — валидный base64url, но не SPKI P-256.
    await expect(seal(sender, { ...recipient, publicKey: 'AAA' }, vote, 1)).rejects.toThrow(SmpcError);
    // 65 байт некомпрессированной точки SEC1 больше не принимаются: 91 байт не
    // получится, а base64url этой длины — не то, что импортируется.
    const rawPoint = btoa(String.fromCharCode(4, ...new Uint8Array(64))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
    await expect(seal(sender, { ...recipient, publicKey: rawPoint }, vote, 1)).rejects.toThrow(SmpcError);
  });

  it('ловит неположительные индексы слота и альтернативы', async () => {
    const ring = await generateExpertRing(2);
    const vote = await testSession(ring);
    const sender = expertAt(ring, 0);
    const recipient = expertAt(ring, 1);
    await expect(seal(sender, recipient, vote, 1, { recipientSlot: -1 })).rejects.toThrow(SmpcError);
    await expect(seal(sender, recipient, vote, 1, { altIndex: 1.5 })).rejects.toThrow(SmpcError);
    await expect(seal(sender, recipient, vote, 0.5)).rejects.toThrow(SmpcError);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Попарная аддитивная маска
// ─────────────────────────────────────────────────────────────────────────────

describe('derivePairMask — симметричная маска пары', () => {
  it('обе стороны пары выводят одно и то же число при упорядоченных слотах', async () => {
    const ring = await generateExpertRing(3);
    const vote = await testSession(ring);
    const first = expertAt(ring, 0);
    const second = expertAt(ring, 2);
    // Контекст пары всегда подаётся как min/max, поэтому обе стороны считают одни
    // и те же байты HKDF; сравнение слотов решает только знак, а не саму маску.
    const context = testShareContext(vote, {
      senderSlot: Math.min(first.slotIndex, second.slotIndex),
      recipientSlot: Math.max(first.slotIndex, second.slotIndex),
      altIndex: 1,
      kind: 'value',
    });
    const fromFirst = await derivePairMask({
      myPrivateKey: first.privateKey,
      peerPublicKey: second.publicKey,
      context,
    });
    const fromSecond = await derivePairMask({
      myPrivateKey: second.privateKey,
      peerPublicKey: first.publicKey,
      context,
    });
    expect(fromSecond).toBe(fromFirst);
    expect(fromFirst).toBeGreaterThanOrEqual(0);
    expect(fromFirst).toBeLessThan(MASK_MODULUS);
  });

  it('маска детерминирована: повтор даёт то же число', async () => {
    const ring = await generateExpertRing(2);
    const vote = await testSession(ring);
    const first = expertAt(ring, 0);
    const second = expertAt(ring, 1);
    const context = testShareContext(vote, { senderSlot: 0, recipientSlot: 1, altIndex: 0 });
    const once = await derivePairMask({
      myPrivateKey: first.privateKey,
      peerPublicKey: second.publicKey,
      context,
    });
    const twice = await derivePairMask({
      myPrivateKey: first.privateKey,
      peerPublicKey: second.publicKey,
      context,
    });
    expect(twice).toBe(once);
  });

  it('маска меняется при смене индекса альтернативы или вида данных', async () => {
    const ring = await generateExpertRing(2);
    const vote = await testSession(ring);
    const first = expertAt(ring, 0);
    const second = expertAt(ring, 1);
    const at = (altIndex: number, kind: ShareKind): Promise<number> =>
      derivePairMask({
        myPrivateKey: first.privateKey,
        peerPublicKey: second.publicKey,
        context: testShareContext(vote, { senderSlot: 0, recipientSlot: 1, altIndex, kind }),
      });
    const alt0 = await at(0, 'value');
    const alt1 = await at(1, 'value');
    const tie = await at(0, 'tie');
    expect(alt1).not.toBe(alt0);
    expect(tie).not.toBe(alt0);
  });

  it('маска меняется при смене лобби, раскладки или состава', async () => {
    const ring = await generateExpertRing(2);
    const first = expertAt(ring, 0);
    const second = expertAt(ring, 1);
    const maskIn = (session: SessionKeys): Promise<number> =>
      derivePairMask({
        myPrivateKey: first.privateKey,
        peerPublicKey: second.publicKey,
        context: testShareContext(session, { senderSlot: 0, recipientSlot: 1, altIndex: 0 }),
      });
    const base = await maskIn(await testSession(ring));
    const otherLobby = await maskIn(await testSession(ring, { lobbyId: TEST_LOBBY_ID + 1 }));
    const otherLayout = await maskIn(
      await testSession(ring, { alternatives: [...TEST_ALTERNATIVES, 'D'] }),
    );
    expect(otherLobby).not.toBe(base);
    expect(otherLayout).not.toBe(base);
  });
});
