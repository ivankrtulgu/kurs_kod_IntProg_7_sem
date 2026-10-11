/**
 * Канонический контекст голоса — **единственный** источник правды и для соли
 * HKDF, и для `additionalData` AES-GCM. Две эти вещи обязаны считаться из одних
 * и тех же байтов: если они выводятся из разных строк, они рано или поздно
 * разъедутся, и отказ станет невоспроизводимым.
 *
 * ## Что именно коммитится
 *
 * Контекст привязывает долю к месту, времени-событию и автору:
 *
 *   * `lobby_id` — конверт из лобби 7 не принимается в лобби 9 (межсессионный
 *     replay: без этого поля `A_k` в чужой сессии сходились бы);
 *   * `alternativesDigest` = `SHA-256` от **упорядоченного** списка альтернатив,
 *     поэтому раскладка столбцов `["A","B","C"]` и `["A","B","C","D"]` дают разные
 *     контексты, а перестановка имён — тоже (порядок входит в дайджест);
 *   * `rosterDigest` = `SHA-256` от **отсортированного** набора открытых ключей
 *     слотов: соль не зависит от порядка подключения, но зависит от состава, то
 *     есть конверт из другого набора участников не расшифруется никогда;
 *   * `senderSlot` — слот, чьими руками конверт запечатан. Это то, что сервер
 *     заявляет в поле `sender_slot`, и теперь он больше не может переименовать
 *     отправителя: подмена ломает и соль, и тег AEAD;
 *   * `recipientSlot` — слот-получатель. Формально он уже неявен в паре ECDH
 *     (расшифровать может только владелец приватного ключа слота `k`), но обе
 *     стороны знают его локально, поэтому он остаётся в контексте явно: адресация
 *     проверяется дважды, а не один раз;
 *   * `altIndex` и `kind` — столбец и вид данных (оценка либо поправка `T_k`).
 *
 * ## Почему раскладка бинарная, а не склейка строк
 *
 * Поля имеют **фиксированную ширину** и следуют подряд, поэтому разделитель,
 * который может встретиться внутри данных, не нужен: `lobby_id = 1` и
 * `lobby_id = 12` дают разные байты, и наборы полей не могут «слипнуться».
 * Строка с разделителем `|` здесь была бы уязвима: имя альтернативы вполне может
 * содержать любой символ.
 *
 * ```text
 * 0   17  "smpc-vote-context"   ASCII-метка домена, ровно 17 байт без добивки
 * 17   4  версия формата, u32 BE
 * 21   4  lobby_id,             u32 BE
 * 25  32  SHA-256(упорядоченные альтернативы)
 * 57  32  SHA-256(отсортированный набор открытых ключей)
 * 89   4  sender_slot,          u32 BE
 * 93   4  recipient_slot,       u32 BE
 * 97   4  alt_index,            u32 BE
 * 101  1  kind: 0x01 = value, 0x02 = tie
 * ───────
 * 102 байта всего, ровно CONTEXT_LENGTH
 * ```
 *
 * Метка добивается **только своей длиной**: `LABEL_BYTES` обязан совпадать с
 * `CONTEXT_LABEL.length`, иначе в начало полезет байт паддинга, а версия съедет
 * на единицу. Это проверяется тестом, а не комментарием.
 *
 * ## Что эти привязки НЕ делают (честные границы)
 *
 * Они останавливают **перемещение** и **переименование** шифротекста сервером и
 * приём протухших конвертов. Они не дают:
 *
 *   * серверу **выбросить** свой конверт — такое видно по счётчику в инбоксе,
 *     чинится только провалом сессии, а неверным числом;
 *   * серверу **опубликовать заведомо неверную** `A_k` — коалиция слотов может
 *     дать правдоподобную, но не представительную сумму;
 *   * коалиции из `N−1` экспертов **восстановить** строку оставшегося;
 *   * серверу **не вызвать** `publish-aggregate` вообще — ничем в этом файле его
 *     к вызову принудить нельзя.
 */

import { SmpcError } from './splitSecret';

/** Что именно шифруется: оценка альтернативы либо поправка на неразличимость. */
export type ShareKind = 'value' | 'tie';

/**
 * Версия формата. Одна константа на оба места: она же входит в канонические
 * байты контекста (значит, меняет и соль, и AAD) и стоит первым байтом запечатанного
 * конверта (значит, смена раскладки конверта отвергается громко, а не
 * разбирается как знакомое).
 */
export const PROTOCOL_FORMAT_VERSION = 2;

/**
 * ASCII-метка домена: отличает контекст доли от любых других байтов.
 *
 * `LABEL_BYTES` берётся из её фактической длины, а не задаётся отдельно: разъезд
 * на единицу здесь сдвинул бы версию формата и сломал бы **все** смещения молча,
 * поэтому единственный источник правды — сама строка.
 */
const CONTEXT_LABEL = 'smpc-vote-context';
const LABEL_BYTES = CONTEXT_LABEL.length;

const DIGEST_BYTES = 32;
const HEX_DIGEST_LENGTH = DIGEST_BYTES * 2;

/** `u32` — верхняя граница, выше которой поле в раскладку не помещается. */
const UINT32_LIMIT = 0x1_0000_0000;

const KIND_CODE: Readonly<Record<ShareKind, number>> = { value: 0x01, tie: 0x02 };

/** Полный размер канонической раскладки в байтах. */
export const CONTEXT_LENGTH = LABEL_BYTES + 4 + 4 + DIGEST_BYTES + DIGEST_BYTES + 4 + 4 + 4 + 1;

const textEncoder = new TextEncoder();

/**
 * Контекст лобби: выводится **один раз на лобби** и дальше прокидывается и в
 * шифрование, и в расшифрование. Объект неизменяемый, поэтому «случайно поправить»
 * его по дороге нельзя.
 */
export interface VoteContext {
  readonly lobbyId: number;
  /** HEX в нижнем регистре, 64 символа: `SHA-256` от упорядоченных альтернатив. */
  readonly alternativesDigest: string;
  /** HEX в нижнем регистре, 64 символа: `SHA-256` от отсортированных ключей слотов. */
  readonly rosterDigest: string;
}

/** Контекст конкретной доли: контекст лобби плюс адресация. */
export interface ShareContext extends VoteContext {
  readonly senderSlot: number;
  readonly recipientSlot: number;
  readonly altIndex: number;
  readonly kind: ShareKind;
}

/**
 * То, что клиент знает о ключах сессии, и производный от них контекст лобби.
 *
 * `vote === null` означает ровно одно: открыты ещё не все ключи слотов. Это
 * **не** значение по умолчанию и не заглушка: `shareContext` принимает
 * `VoteContext`, поэтому `null` нельзя подставить даже на уровне типов, а
 * `requireVoteContext` превращает попытку в громкую ошибку на уровне рантайма.
 */
export interface SessionKeys {
  /** Открытые ключи всех слотов сессии, включая свой. */
  readonly publicKeys: readonly string[];
  readonly vote: VoteContext | null;
}

/** Пустая сессия: ключи ещё не собраны, шифровать и расшифровывать нечем. */
export const EMPTY_SESSION: SessionKeys = { publicKeys: [], vote: null };

function subtle(): SubtleCrypto {
  if (typeof globalThis.crypto?.subtle?.digest !== 'function') {
    throw new SmpcError('Web Crypto недоступен: требуется защищённый контекст (https или localhost)');
  }
  return globalThis.crypto.subtle;
}

function toHex(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

const HEX_DIGITS = /^[0-9a-f]*$/;

/** HEX → байты со строгой проверкой: нечётная длина или не-hex — ошибка формата. */
function hexToBytes(hex: string, what: string): Uint8Array<ArrayBuffer> {
  if (hex.length !== HEX_DIGEST_LENGTH || !HEX_DIGITS.test(hex)) {
    throw new SmpcError(
      `${what}: ожидалось ${HEX_DIGEST_LENGTH} hex-символов в нижнем регистре, получено ${hex.length}`,
    );
  }
  const bytes = new Uint8Array(DIGEST_BYTES);
  for (let index = 0; index < DIGEST_BYTES; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

function assertUint32(value: number, what: string): number {
  if (!Number.isInteger(value) || value < 0 || value >= UINT32_LIMIT) {
    throw new SmpcError(`${what} должен быть целым в диапазоне [0, 2^32), получено: ${String(value)}`);
  }
  return value;
}

/**
 * Кодировка с префиксами длины: `u32(count) ‖ (u32(len) ‖ bytes)*`.
 *
 * Именно она делает дайджест **инъективным**: `["ab","c"]` и `["a","bc"]` дают
 * разные байты, хотя наивная склейка дала бы одинаковые. Порядок элементов
 * сохраняется — поэтому перестановка альтернатив меняет дайджест.
 */
function lengthPrefixed(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 4;
  for (const part of parts) total += 4 + part.byteLength;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, parts.length, false);
  let offset = 4;
  for (const part of parts) {
    view.setUint32(offset, part.byteLength, false);
    offset += 4;
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

async function digestHex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await subtle().digest('SHA-256', bytes);
  return toHex(new Uint8Array(digest));
}

/**
 * Дайджест **упорядоченного** списка альтернатив.
 *
 * Порядок входит в значение намеренно: раскладка столбцов — часть смысла конверта,
 * и перестановка имён обязана его ломать. Не криптографический дайджест здесь был бы
 * уязвим (нестойкие `hashCode`/`crc` подбирают коллизией), поэтому только SHA-256.
 */
export async function digestAlternatives(alternatives: readonly string[]): Promise<string> {
  if (alternatives.length === 0) {
    throw new SmpcError('пустой список альтернатив: контекст лобби определить нельзя');
  }
  return digestHex(lengthPrefixed(alternatives.map((name) => textEncoder.encode(name))));
}

/**
 * Дайджест состава сессии: открытые ключи сортируются, поэтому порядок подключения
 * участников на соль не влияет, а сам состав — влияет. Вход вызывающего не
 * мутируется: сортируется копия.
 */
export async function digestRoster(publicKeys: readonly string[]): Promise<string> {
  if (publicKeys.length === 0) {
    throw new SmpcError('набор публичных ключей сессии пуст: контекст лобби определить нельзя');
  }
  const sorted = [...publicKeys].sort();
  return digestHex(lengthPrefixed(sorted.map((key) => textEncoder.encode(key))));
}

/**
 * Единственная точка, где собирается контекст лобби. Вызывается один раз на лобби
 * (`usePeers`) и дальше только читается.
 */
export async function deriveSessionKeys(params: {
  lobbyId: number;
  alternatives: readonly string[];
  publicKeys: readonly string[];
}): Promise<SessionKeys> {
  return {
    publicKeys: [...params.publicKeys],
    vote: {
      lobbyId: assertUint32(params.lobbyId, 'lobby_id'),
      alternativesDigest: await digestAlternatives(params.alternatives),
      rosterDigest: await digestRoster(params.publicKeys),
    },
  };
}

/** Контекст доли. Валидируется на входе, а не «на всякий случай» при разборе. */
export function shareContext(vote: VoteContext, addressing: {
  senderSlot: number;
  recipientSlot: number;
  altIndex: number;
  kind: ShareKind;
}): ShareContext {
  const context: ShareContext = {
    lobbyId: assertUint32(vote.lobbyId, 'lobby_id'),
    alternativesDigest: vote.alternativesDigest,
    rosterDigest: vote.rosterDigest,
    senderSlot: assertUint32(addressing.senderSlot, 'слот отправителя'),
    recipientSlot: assertUint32(addressing.recipientSlot, 'слот получателя'),
    altIndex: assertUint32(addressing.altIndex, 'индекс альтернативы'),
    kind: addressing.kind,
  };
  // Проверка дайджестов здесь, а не при разборе: сломанный контекст обязан падать
  // там, где его собрали, а не через два слоя расшифровки.
  hexToBytes(context.alternativesDigest, 'дайджест альтернатив');
  hexToBytes(context.rosterDigest, 'дайджест состава сессии');
  return context;
}

/**
 * Сессия без собранного контекста — программная ошибка вызывающего, а не «работаем
 * как есть». Значения по умолчанию здесь не существует намеренно.
 */
export function requireVoteContext(session: SessionKeys): VoteContext {
  if (session.vote === null) {
    throw new SmpcError(
      'контекст лобби не собран: открыты ещё не все ключи слотов. Шифровать или расшифровывать без контекста нельзя.',
    );
  }
  return session.vote;
}

function encodeCanonical(context: ShareContext): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(CONTEXT_LENGTH);
  const view = new DataView(bytes.buffer);
  const label = textEncoder.encode(CONTEXT_LABEL);
  let offset = 0;

  if (label.byteLength !== LABEL_BYTES) {
    throw new SmpcError('внутренняя ошибка: длина метки домена разошлась с раскладкой');
  }
  bytes.set(label, offset);
  offset += LABEL_BYTES;
  view.setUint32(offset, PROTOCOL_FORMAT_VERSION, false);
  offset += 4;
  view.setUint32(offset, context.lobbyId, false);
  offset += 4;
  bytes.set(hexToBytes(context.alternativesDigest, 'дайджест альтернатив'), offset);
  offset += DIGEST_BYTES;
  bytes.set(hexToBytes(context.rosterDigest, 'дайджест состава сессии'), offset);
  offset += DIGEST_BYTES;
  view.setUint32(offset, context.senderSlot, false);
  offset += 4;
  view.setUint32(offset, context.recipientSlot, false);
  offset += 4;
  view.setUint32(offset, context.altIndex, false);
  offset += 4;
  bytes[offset] = KIND_CODE[context.kind];
  offset += 1;

  if (offset !== CONTEXT_LENGTH) {
    throw new SmpcError('внутренняя ошибка: раскладка канонического контекста разошлась с объявленной');
  }
  return bytes;
}

/**
 * `additionalData` для AES-GCM — **всегда свежая копия** канонических байтов.
 *
 * WebCrypto не копирует входной буфер: если отдать ему один и тот же `Uint8Array`
 * дважды и между вызовами его кто-то тронет, второй вызов молча запечатается под
 * другие AAD. Здесь копирование не оптимизация, а часть инварианта, поэтому
 * единственный публичный путь к AAD — эта функция, и она ничего не кэширует.
 */
export function shareAad(context: ShareContext): Uint8Array<ArrayBuffer> {
  return encodeCanonical(context).slice();
}

/** Человекочитаемый дамп контекста — для сообщений об ошибках и отладки. */
export function describeContext(context: ShareContext): string {
  return (
    `ctx[v${PROTOCOL_FORMAT_VERSION} lobby=${context.lobbyId}` +
    ` alts=${context.alternativesDigest.slice(0, 8)}…` +
    ` roster=${context.rosterDigest.slice(0, 8)}…` +
    ` from=${context.senderSlot} to=${context.recipientSlot}` +
    ` alt=${context.altIndex} kind=${context.kind}]`
  );
}
