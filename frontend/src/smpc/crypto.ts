/**
 * Криптографическое ядро SMPC-клиента: ECDH P-256 → HKDF-SHA256 → AES-256-GCM.
 *
 * Инвариант проекта: **исходная оценка не покидает браузер ни в каком виде**, на
 * сервер уходят только зашифрованные доли, и сервер умеет лишь складывать их по
 * столбцам. Доли адресуются не «кому», а **слоту** `k ∈ [0, N)`, назначенному при
 * приглашении: индекс стабилен, публичен и одинаков у всех участников сессии.
 *
 * ## Что именно защищает контекст
 *
 * Ключ для конкретной доли выводится из **двух** независимых компонент:
 *
 *   1. `ECDH(мой приватный, публичный адресата)` — 32 байта, у каждой пары свои;
 *   2. `ShareContext` — канонические байты из `voteContext.ts`. Из них одной
 *      функцией получается и соль HKDF, и `additionalData` AES-GCM, поэтому
 *      разойтись они не могут.
 *
 * `ShareContext` коммитится к `lobby_id`, к дайджесту упорядоченного списка
 * альтернатив, к составу сессии, к слоту **отправителя**, слоту получателя, индексу
 * альтернативы и виду данных. Смысл этого — сделать утверждение «сумма столбца
 * посчитана по правильным долям» проверяемым, а не правдоподобным:
 *
 *   * конверт из лобби 7 не расшифруется в лобби 9 (межсессионный replay);
 *   * конверт под `["A","B","C"]` не расшифруется под `["A","B","C","D"]` и под
 *     переставленным списком (подмена раскладки столбцов);
 *   * сервер не может переименовать `sender_slot`: подмена ломает и соль, и тег, и
 *     конверт отвергается **до** того, как попадёт в `A_k`.
 *
 * Чего привязки **не** делают: они не мешают серверу выбросить свой конверт (видно
 * по счётчику инбокса, но починить нельзя — сессия падает), не мешают коалиции
 * слотов опубликовать заведомо неверную `A_k`, и не восстанавливают строку
 * эксперта, если сговорятся `N−1` участников. Это осознанные границы модели угроз,
 * а не недоработка привязки.
 *
 * ## Формат открытого ключа
 *
 * Публичный ключ ходит по проводу как **SPKI DER в base64url** — стандартная
 * самодостаточная кодировка, где кривая, формат точки и ширины координат описаны
 * внутри. Раньше здесь была некомпрессированная точка SEC1, и её разбор жил в
 * браузере: потребитель обязан был сам знать, что это 65 байт, что первый байт —
 * `0x04`, и что координаты по 32 байта. Собственный разбор удалён целиком.
 * Приватный ключ остаётся `CryptoKey` в памяти и не экспортируется никогда.
 *
 * `Math.random()` здесь недопустим (D7): весь шум — только `crypto.getRandomValues`.
 */

import { SmpcError } from './splitSecret';
import { PROTOCOL_FORMAT_VERSION, shareAad, type ShareContext } from './voteContext';

export type { ShareContext, ShareKind } from './voteContext';

/** Метка формата открытого ключа — для отладки и отчётов, в протокол не входит. */
export const PUBLIC_KEY_WIRE_FORMAT = 'spki-der/base64url';

/** SPKI DER публичного ключа P-256 — ровно 91 байт (26 байт заголовка + 65 точка). */
const SPKI_P256_BYTES = 91;

/** Первый байт DER-последовательности: с ним начинается любой SubjectPublicKeyInfo. */
const DER_SEQUENCE_TAG = 0x30;

/** AES-GCM: 96-битный nonce, 128-битный тег. */
const IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
/** Доля — целое int64 в two's complement, big-endian: ровно 8 байт. */
const SHARE_BYTES = 8;
const INT64_LIMIT = 1n << 63n;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * Раскладка запечатанного конверта:
 *
 * ```text
 * 0   1  версия формата конверта (PROTOCOL_FORMAT_VERSION)
 * 1  12  nonce AES-GCM
 * 13  .. шифротекст + 16-байтовый тег
 * ```
 *
 * Первый байт — это тот самый явный тег версии: конверт, запечатанный старой
 * сборкой, отвергается с понятным сообщением, а не разбирается как знакомый.
 * Он остаётся внутри base64, поэтому серверный контракт поля `ciphertext` не
 * меняется: строка и раньше была base64, длина и сейчас в пределах серверного
 * допуска (37 байт при минимуме 28).
 */
const BLOB_VERSION_BYTES = 1;
const MIN_BLOB_BYTES = BLOB_VERSION_BYTES + IV_BYTES + GCM_TAG_BYTES;

/**
 * `globalThis.crypto.subtle` с внятной диагностикой: вне защищённого контекста
 * (http на чужом хосте) падать надо с сообщением, а не с `TypeError`.
 */
function subtle(): SubtleCrypto {
  if (typeof globalThis.crypto?.subtle?.importKey !== 'function') {
    throw new SmpcError('Web Crypto недоступен: требуется защищённый контекст (https или localhost)');
  }
  return globalThis.crypto.subtle;
}

/** Криптостойкие байты. Единственный источник случайности в SMPC-ядре. */
function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  if (typeof globalThis.crypto?.getRandomValues !== 'function') {
    throw new SmpcError('Web Crypto недоступен: требуется защищённый контекст (https или localhost)');
  }
  return globalThis.crypto.getRandomValues(new Uint8Array(length));
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary);
}

function fromBase64(text: string, what: string): Uint8Array<ArrayBuffer> {
  let binary: string;
  try {
    binary = atob(text);
  } catch {
    throw new SmpcError(`${what}: невалидный base64`);
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index) & 0xff;
  }
  return bytes;
}

/**
 * base64url без выравнивания: `+` → `-`, `/` → `_`, `=` отброшены. Для
 * открытого ключа это не удобство, а требование: такой алфавит безопасен в URL,
 * в JSON без экранирования и в любом будущем заголовке, тогда как стандартный
 * base64 требует отдельного кодирования при вставке в любой из них.
 */
function toBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

/** Принимает и с выравниванием, и без — сервер или старый клиент могли прислать и так. */
function fromBase64Url(text: string, what: string): Uint8Array<ArrayBuffer> {
  const trimmed = text.trim();
  if (!/^[A-Za-z0-9\-_]*={0,2}$/.test(trimmed)) {
    throw new SmpcError(`${what}: невалидный base64url`);
  }
  const padded = trimmed.replaceAll('-', '+').replaceAll('_', '/');
  const withPadding = padded + '='.repeat((4 - (padded.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(withPadding);
  } catch {
    throw new SmpcError(`${what}: невалидный base64url`);
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index) & 0xff;
  }
  return bytes;
}

/** Доля → 8 байт big-endian two's complement. */
export function encodeShare(share: number): Uint8Array<ArrayBuffer> {
  if (!Number.isSafeInteger(share)) {
    throw new SmpcError(`доля должна быть целым числом, получено: ${String(share)}`);
  }
  const asBigInt = BigInt(share);
  if (asBigInt >= INT64_LIMIT || asBigInt < -INT64_LIMIT) {
    throw new SmpcError(`доля не помещается в int64: ${String(share)}`);
  }
  const buffer = new ArrayBuffer(SHARE_BYTES);
  new DataView(buffer).setBigInt64(0, asBigInt, false);
  return new Uint8Array(buffer);
}

/** 8 байт big-endian two's complement → доля. Длина ≠ 8 — ошибка формата. */
export function decodeShare(payload: Uint8Array): number {
  if (payload.byteLength !== SHARE_BYTES) {
    throw new SmpcError(
      `доля должна занимать ровно ${SHARE_BYTES} байт, получено: ${payload.byteLength}`,
    );
  }
  const view = new DataView(payload.buffer, payload.byteOffset, SHARE_BYTES);
  const asBigInt = view.getBigInt64(0, false);
  if (asBigInt > MAX_SAFE_BIGINT || asBigInt < -MAX_SAFE_BIGINT) {
    throw new SmpcError('значение доли не помещается в точный целочисленный диапазон JS');
  }
  return Number(asBigInt);
}

/**
 * Пара ключей эксперта. Приватный — **неизвлекаемый** (`extractable = false`):
 * он физически не покидает `CryptoKey` внутри браузера, даже из кода страницы.
 * Публичный при этом экспортируем всегда: по спецификации WebCrypto публичный
 * ключ пары всегда `extractable = true`, флаг относится только к приватному.
 *
 * `publicKey` — SPKI DER в base64url. Длина и первый байт проверяются здесь, на
 * выходе: клиент, который по ошибке отдаст не тот формат, должен упасть сразу, а не
 * после того, как все остальные зашифруют под непонятную точку.
 */
export async function generateExpertKeyPair(): Promise<{ publicKey: string; privateKey: CryptoKey }> {
  const generated = await subtle().generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, [
    'deriveBits',
  ]);
  if (!isKeyPair(generated)) {
    throw new SmpcError('Web Crypto вернул не пару ключей ECDH');
  }
  if (!generated.publicKey.extractable) {
    throw new SmpcError(
      'публичный ключ пары ECDH обязан быть экспортируемым даже при extractable=false у приватного',
    );
  }
  const spki = new Uint8Array(await subtle().exportKey('spki', generated.publicKey));
  if (spki.byteLength !== SPKI_P256_BYTES || spki[0] !== DER_SEQUENCE_TAG) {
    throw new SmpcError(
      `ожидался SPKI DER публичного ключа P-256 (${SPKI_P256_BYTES} байт, начиная с 0x${DER_SEQUENCE_TAG.toString(16)}), получено: ${spki.byteLength} байт`,
    );
  }
  return { publicKey: toBase64Url(spki), privateKey: generated.privateKey };
}

function isKeyPair(value: CryptoKey | CryptoKeyPair): value is CryptoKeyPair {
  return 'publicKey' in value && 'privateKey' in value;
}

/**
 * Соль KDF: `SHA-256` от **тех же самых** канонических байтов, что уходят в AAD.
 *
 * Отдельной строки «соли» здесь нет намеренно. Раньше соль была
 * `SHA-256(сортированные ключи сессии)`, а AAD — `smpc-v1|slot:…|alt:…`; это были две
 * независимые строки, и ничто не мешало им в какой-то момент разойтись. Теперь обе
 * вещи — две проекции одних и тех же `CONTEXT_LENGTH` байт, поэтому «соль не
 * соответствует AAD» невозможно по построению, а изменение любого поля контекста
 * меняет и ключ, и тег.
 */
export async function deriveContextSalt(context: ShareContext): Promise<Uint8Array<ArrayBuffer>> {
  const digest = await subtle().digest('SHA-256', shareAad(context));
  return new Uint8Array(digest);
}

/**
 * Импорт чужого открытого ключа. Строго SPKI: некомпрессированная точка SEC1
 * больше не принимается ни в каком виде — отдельного разбора точек в проекте не
 * осталось, а «а если вдруг придёт старая точка» означало бы ровно тот рукописный
 * парсер, который здесь убран.
 */
async function importEcdhPublic(encoded: string, what: string): Promise<CryptoKey> {
  const spki = fromBase64Url(encoded, what);
  if (spki.byteLength !== SPKI_P256_BYTES || spki[0] !== DER_SEQUENCE_TAG) {
    throw new SmpcError(
      `${what}: ожидался SPKI DER публичного ключа P-256 (${SPKI_P256_BYTES} байт, base64url), получено ${spki.byteLength} байт`,
    );
  }
  try {
    return await subtle().importKey(
      'spki',
      spki,
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      [],
    );
  } catch {
    throw new SmpcError(`${what}: не удалось импортировать SPKI DER публичного ключа P-256`);
  }
}

/** `ECDH → HKDF-SHA256 → AES-256-GCM`. Один и тот же ключ на encrypt и decrypt. */
async function deriveShareKey(params: {
  peerPublicKey: string;
  context: ShareContext;
  myPrivateKey: CryptoKey;
  peerLabel: string;
}): Promise<CryptoKey> {
  const shared = await subtle().deriveBits(
    { name: 'ECDH', public: await importEcdhPublic(params.peerPublicKey, params.peerLabel) },
    params.myPrivateKey,
  );
  if (shared.byteLength !== 32) {
    throw new SmpcError(`ECDH дал ${shared.byteLength} байт вместо 32: P-256 не сходится`);
  }
  const material = await subtle().importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  // AAD берётся здесь как `info`, а ниже — как `additionalData`: это два РАЗНЫХ
  // вызова `shareAad`, то есть два независимых массива. WebCrypto не копирует
  // additionalData, и если бы один и тот же буфер ушёл в два вызова, правка между
  // ними дала бы расхождение ключа с тегом.
  return subtle().deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: await deriveContextSalt(params.context),
      info: shareAad(params.context),
    },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export interface EncryptShareParams {
  share: number;
  myPrivateKey: CryptoKey;
  recipientPublicKey: string;
  /**
   * Контекст доли. Обязателен на уровне типов и не имеет значения по умолчанию:
   * забытый контекст обязан ломать компиляцию, а не подставлять что-то, что
   * случайно расшифруется.
   */
  context: ShareContext;
}

/** Зашифровать долю `share` адресно в слот получателя контекста. Возвращает base64. */
export async function encryptShare(params: EncryptShareParams): Promise<string> {
  const key = await deriveShareKey({
    peerPublicKey: params.recipientPublicKey,
    context: params.context,
    myPrivateKey: params.myPrivateKey,
    peerLabel: 'публичный ключ получателя',
  });
  const iv = randomBytes(IV_BYTES);
  const sealed = new Uint8Array(
    await subtle().encrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: shareAad(params.context),
        tagLength: 128,
      },
      key,
      encodeShare(params.share),
    ),
  );
  const wire = new Uint8Array(BLOB_VERSION_BYTES + IV_BYTES + sealed.byteLength);
  wire[0] = PROTOCOL_FORMAT_VERSION;
  wire.set(iv, BLOB_VERSION_BYTES);
  wire.set(sealed, BLOB_VERSION_BYTES + IV_BYTES);
  return toBase64(wire);
}

export interface DecryptShareParams {
  ciphertext: string;
  myPrivateKey: CryptoKey;
  senderPublicKey: string;
  /**
   * Контекст доли, **выведенный из значения, заявленного сервером**: `sender_slot`
   * берётся из инбокса, `recipient_slot` — из локального состояния. Если сервер
   * солгал про отправителя, контекст не совпадёт и AEAD отвергнет конверт.
   */
  context: ShareContext;
}

/** Разбор запечатанного конверта с проверкой тега версии. */
function readBlob(ciphertext: string): { iv: Uint8Array<ArrayBuffer>; body: Uint8Array<ArrayBuffer> } {
  const wire = fromBase64(ciphertext, 'шифротекст доли');
  if (wire.length < MIN_BLOB_BYTES) {
    throw new SmpcError(
      `шифротекст слишком короткий: ${wire.length} байт, нужно ≥ ${MIN_BLOB_BYTES}`,
    );
  }
  const version = wire[0];
  if (version !== PROTOCOL_FORMAT_VERSION) {
    // Явный отказ вместо молчаливого разбора: конверт прошлой версии нельзя
    // открывать текущим кодом, и нельзя делать вид, что это тот же формат.
    throw new SmpcError(
      `неизвестная версия формата конверта: ${String(version)}, эта сборка понимает только ${PROTOCOL_FORMAT_VERSION}`,
    );
  }
  return {
    iv: wire.subarray(BLOB_VERSION_BYTES, BLOB_VERSION_BYTES + IV_BYTES),
    body: wire.subarray(BLOB_VERSION_BYTES + IV_BYTES),
  };
}

/**
 * Расшифровать долю по контексту `params.context`.
 *
 * Любое несовпадение (лобби, список альтернатив, состав сессии, слот отправителя,
 * слот получателя, индекс альтернативы, вид данных, подмена байтов) ломает тег
 * AES-GCM и превращается в один общий `SmpcError`: разбирать, что именно не
 * сошлось, нельзя — иначе ошибка сама становится оракулом для перебора.
 */
export async function decryptShare(params: DecryptShareParams): Promise<number> {
  const { iv, body } = readBlob(params.ciphertext);
  const key = await deriveShareKey({
    peerPublicKey: params.senderPublicKey,
    context: params.context,
    myPrivateKey: params.myPrivateKey,
    peerLabel: 'публичный ключ отправителя',
  });
  let opened: ArrayBuffer;
  try {
    opened = await subtle().decrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: shareAad(params.context),
        tagLength: 128,
      },
      key,
      body,
    );
  } catch {
    throw new SmpcError(
      'не удалось расшифровать долю: неверный лобби, список альтернатив, состав сессии, слот отправителя или получателя, индекс альтернативы, вид данных либо подмена шифротекста',
    );
  }
  return decodeShare(new Uint8Array(opened));
}
