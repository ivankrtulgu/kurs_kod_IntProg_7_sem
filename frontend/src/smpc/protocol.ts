/**
 * Протокол обмена долями: разбиение секрета на слоты, адресное шифрование,
 * локальная агрегация столбца.
 *
 * Модель: `N` экспертов, `M` альтернатив. Слот `k ∈ [0, N)` назначается
 * участнику при приглашении, стабилен и публичен. Эксперт `i` со значением `v`
 * разбивает его на `N` целочисленных долей, шифрует долю с номером `k` под
 * публичный ключ владельца слота `k` и **никуда не отправляет** долю `i` — она
 * остаётся у него. У владельца слота `k` в итоге оказывается по одной доле от
 * каждого участника, включая его собственную, поэтому
 *
 *     A_k = Σ_{i=0..N-1} s_{i,k},   а значит   Σ_k A_k = Σ_i v_i
 *
 * — ровно та сумма, которую и складывает сервер. Ни одна отдельная `A_k` не
 * раскрывает оценку ни одного эксперта, а исходные оценки физически отсутствуют
 * в базе: там лежат только шифротексты (см. `crypto.ts`).
 *
 * Арифметика разбиения от контекста не зависит: он меняет только то, *как* доля
 * запечатывается, а не *что* в ней лежит. Именно
 * поэтому `Σ_k A_k[j] = Σ_i v_{i,j}` выполняется с той же точностью, что и раньше.
 * Контекст же — единственное, что не даёт серверу переставить или переименовать
 * конверт; см. `voteContext.ts`.
 *
 * `splitSecret` и `SmpcError` живут в `splitSecret.ts` — оттуда же их берут
 * `ranks.ts` и `tieCorrection.ts`. Здесь они переэкспортируются, чтобы весь
 * SMPC-клиент импортировался из одного модуля.
 */

import { encryptShare } from './crypto';
import { SmpcError, splitSecret } from './splitSecret';
import { requireVoteContext, shareContext, type SessionKeys, type ShareKind } from './voteContext';

export { SmpcError, splitSecret };

/**
 * Слот сессии по мнению вызывающего: `publicKey === null`, пока эксперт не
 * опубликовал пару ключей. Токен приглашения привязывает слот к участнику, но
 * не привязывает к криптографии — ключи эксперт генерирует у себя в браузере.
 */
export interface PeerSlot {
  slotIndex: number;
  publicKey: string | null;
  username: string;
}

/** Зашифрованная доля, адресованная конкретному слоту. */
export interface EncryptedShareBlob {
  recipientSlot: number;
  ciphertext: string;
}

export interface BuildEncryptedSharesParams {
  value: number;
  mySlot: number;
  peers: readonly PeerSlot[];
  myPrivateKey: CryptoKey;
  /**
   * Открытые ключи всех слотов вместе с производным контекстом лобби. Обязателен
   * и не подменяется заглушкой: без него соль и AAD нечем вывести, а «какой-нибудь
   * контекст по умолчанию» означал бы шифрование под несуществующим лобби.
   */
  session: SessionKeys;
  altIndex: number;
  kind: ShareKind;
}

export interface BuiltEncryptedShares {
  keptShare: number;
  blobs: EncryptedShareBlob[];
}

/** Доля из разбиения: `noUncheckedIndexedAccess` запрещает молчаливый `undefined`. */
function shareAt(shares: readonly number[], slot: number): number {
  const share = shares[slot];
  if (share === undefined) {
    throw new SmpcError(`в разбиении нет доли для слота ${slot}`);
  }
  return share;
}

function peerPublicKey(peer: PeerSlot): string {
  if (peer.publicKey === null || peer.publicKey.length === 0) {
    throw new SmpcError(
      `эксперт ${peer.username} (слот ${peer.slotIndex}) ещё не опубликовал публичный ключ`,
    );
  }
  return peer.publicKey;
}

/**
 * Проверяет, что слоты — перестановка `0..N-1`, и что `mySlot` в диапазоне.
 * Пропуск слота означал бы, что сумма `Σ_k A_k` разойдётся с `Σ_i v_i`, поэтому
 * это ловится до шифрования, а не после агрегации.
 */
function assertSlotLayout(peers: readonly PeerSlot[], mySlot: number): void {
  const slotCount = peers.length;
  if (!Number.isInteger(mySlot) || mySlot < 0 || mySlot >= slotCount) {
    throw new SmpcError(`слот отправителя вне диапазона [0, ${slotCount}): ${String(mySlot)}`);
  }
  const seen = new Set<number>();
  for (const peer of peers) {
    if (!Number.isInteger(peer.slotIndex) || peer.slotIndex < 0 || peer.slotIndex >= slotCount) {
      throw new SmpcError(
        `индекс слота вне диапазона [0, ${slotCount}): ${String(peer.slotIndex)} (${peer.username})`,
      );
    }
    if (seen.has(peer.slotIndex)) {
      throw new SmpcError(`слот ${peer.slotIndex} назначен двум экспертам одновременно`);
    }
    seen.add(peer.slotIndex);
  }
  if (seen.size !== slotCount) {
    const missing: number[] = [];
    for (let slot = 0; slot < slotCount; slot += 1) {
      if (!seen.has(slot)) missing.push(slot);
    }
    throw new SmpcError(`в наборе слотов отсутствуют: ${missing.join(', ')}`);
  }
}

/**
 * Разбить `value` на слоты и зашифровать по доле каждому слоту, кроме своего.
 *
 * Порядок входа не важен: `peers` сортируется по `slotIndex`, поэтому номера
 * в `blobs` идут по возрастанию и воспроизводимы. Доля `shares[mySlot]`
 * возвращается в `keptShare` и на сервер не уходит.
 *
 * Каждый конверт получает **свой** контекст: `senderSlot` — это всегда мой слот, а
 * `recipientSlot` — адресат. Именно поэтому сервер, переставив конверт в чужой
 * инбокс или подписав его чужим `sender_slot`, получит на расшифровке другой
 * контекст, другое AAD и отказ по тегу.
 */
export async function buildEncryptedShares(
  params: BuildEncryptedSharesParams,
): Promise<BuiltEncryptedShares> {
  const peers = [...params.peers].sort((a, b) => a.slotIndex - b.slotIndex);
  assertSlotLayout(peers, params.mySlot);
  const vote = requireVoteContext(params.session);

  const shares = splitSecret(params.value, peers.length);
  const blobs: EncryptedShareBlob[] = [];
  for (const peer of peers) {
    if (peer.slotIndex === params.mySlot) continue;
    blobs.push({
      recipientSlot: peer.slotIndex,
      ciphertext: await encryptShare({
        share: shareAt(shares, peer.slotIndex),
        myPrivateKey: params.myPrivateKey,
        recipientPublicKey: peerPublicKey(peer),
        context: shareContext(vote, {
          senderSlot: params.mySlot,
          recipientSlot: peer.slotIndex,
          altIndex: params.altIndex,
          kind: params.kind,
        }),
      }),
    });
  }
  return { keptShare: shareAt(shares, params.mySlot), blobs };
}

/**
 * Агрегация столбца слота: своя неотправленная доля плюс все полученные.
 *
 * Это `A_k = Σ_i s_{i,k}`. Проверка целочисленности — не формальность: сервер
 * складывает такие числа, и дробь означала бы, что где-то разъехался формат
 * доли (или под неверным слотом пришла чужая).
 */
export function slotAggregate(receivedShares: readonly number[], ownKeptShare: number): number {
  let total = ownKeptShare;
  for (let index = 0; index < receivedShares.length; index += 1) {
    const share = receivedShares[index];
    if (share === undefined || !Number.isSafeInteger(share)) {
      throw new SmpcError(
        `доля, полученная для слота №${index}, не целая: ${String(share)}`,
      );
    }
    total += share;
  }
  if (!Number.isSafeInteger(total)) {
    throw new SmpcError('сумма долей столбца вышла за точный целочисленный диапазон JS');
  }
  return total;
}
