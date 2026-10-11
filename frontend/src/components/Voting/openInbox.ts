/**
 * §5.3, фаза 2: расшифровка инбокса и локальная агрегация столбца.
 *
 * Инбокс содержит ровно `N−1` конвертов на альтернативу — по одному от каждого
 * слота, кроме моего, — и `N−1` конвертов поправки T_k. Вместе с сохранённой при
 * запечатывании долей `s_{me,me}` это ровно все N долей, поэтому сумма столбца
 * `A_k = Σ_i s_{i,k}` сходится, и `Σ_k A_k = Σ_i v_i` даёт на сервере ту же сумму,
 * что и при обычном голосовании, но без единой исходной оценки.
 *
 * Что этот модуль принципиально **не** делает: не сравнивает доли, не ищет
 * «похожие», не печатает промежуточные значения. `A_k[j]` — сумма случайных
 * величин, о значении оценки не говорящая ничего, поэтому выводить её в UI
 * можно только после успешной публикации. Ошибка расшифровки намеренно
 * превращается в один общий текст без указания причины: иначе она сама станет
 * оракулом для подбора шифротекста.
 *
 * ## Откуда берётся контекст при расшифровке
 *
 * Контекст доли восстанавливается из **заявленного сервером** `sender_slot` и
 * **локально известного** своего слота. Это ключевая строка защиты от спуфинга:
 * сервер может объявить чужой `sender_slot`, но тогда ECDH даст общий секрет с тем
 * чужим ключом, а канонические байты будут описывать другого отправителя — соль и
 * AAD не совпадут, тег не пройдёт, и конверт будет отвергнут до попадания в `A_k`.
 *
 * Раньше здесь в соль уходил сам `share.sender_slot`, а получателем считался он же:
 * при `mySlot ≠ sender_slot` фаза 2 не сошлась бы вообще. Теперь адресация
 * симметрична фазе 1: отправитель — мой слот при запечатывании, получатель — слот
 * адресата.
 */

import { decryptShare } from '../../smpc/crypto';
import { SmpcError, slotAggregate, type PeerSlot } from '../../smpc/protocol';
import { requireVoteContext, shareContext, type SessionKeys } from '../../smpc/voteContext';
import type { SealedVote } from '../../store/expertSession';
import type { ShareInbox } from '../../types';

/** `alt_index`, под которым лежит доля T_k — тот же, что и при запечатывании. */
const TIE_ALT_INDEX = 0;

export interface OpenInboxParams {
  inbox: ShareInbox;
  sealed: SealedVote;
  /** Слоты сессии: нужен публичный ключ отправителя для `decryptShare`. */
  peers: readonly PeerSlot[];
  /** Ключи всех слотов вместе с контекстом лобби: тот же, что при запечатывании. */
  allPublicKeys: SessionKeys;
  privateKey: CryptoKey;
  onProgress?: (done: number, total: number) => void;
}

export interface OpenInboxResult {
  /** `A_k[j]` по каждой альтернативе: публикуется открытым текстом. */
  altAggregates: number[];
  /** `A_k` поправки T_k; null, если ничьих не было. */
  tAggregate: number | null;
}

function senderKey(peers: readonly PeerSlot[], slot: number): string {
  const peer = peers.find((candidate) => candidate.slotIndex === slot);
  if (peer === undefined || peer.publicKey === null || peer.publicKey === '') {
    throw new SmpcError(`нет публичного ключа слота ${slot}: расшифровать его доли нечем`);
  }
  return peer.publicKey;
}

/** Конверты одного столбца: `N−1` долей, ни одной своей. */
function receivedCount(inbox: ShareInbox, sealed: SealedVote, expectedShares: number): number {
  const expected = expectedShares > 0 ? expectedShares : inbox.expected.shares;
  const perAlternative = Math.floor(expected / Math.max(sealed.alternatives, 1));
  if (perAlternative <= 0) {
    throw new SmpcError('ожидаемое число конвертов не делится на число альтернатив');
  }
  return perAlternative;
}

export async function openInbox(params: OpenInboxParams): Promise<OpenInboxResult> {
  const { inbox, sealed, peers, allPublicKeys, privateKey } = params;
  const vote = requireVoteContext(allPublicKeys);
  const perAlternative = receivedCount(inbox, sealed, inbox.expected.shares);
  const senderCount = peers.length - 1;

  if (inbox.shares.length !== perAlternative * sealed.alternatives) {
    throw new SmpcError(
      `в инбоксе ${inbox.shares.length} конвертов вместо ${perAlternative * sealed.alternatives}: барьер ещё не полный`,
    );
  }

  const total = inbox.shares.length + inbox.t_shares.length;
  let done = 0;
  const report = (): void => {
    done += 1;
    params.onProgress?.(done, total);
  };

  const altAggregates: number[] = [];
  for (let altIndex = 0; altIndex < sealed.alternatives; altIndex += 1) {
    const kept = sealed.keptValues[altIndex];
    if (kept === undefined) {
      throw new SmpcError(`не сохранена своя доля по альтернативе ${altIndex}: голос не запечатывался`);
    }
    const received: number[] = [];
    for (const share of inbox.shares) {
      if (share.alt_index !== altIndex) continue;
      received.push(
        await decryptShare({
          ciphertext: share.ciphertext,
          myPrivateKey: privateKey,
          senderPublicKey: senderKey(peers, share.sender_slot),
          context: shareContext(vote, {
            senderSlot: share.sender_slot,
            recipientSlot: sealed.mySlot,
            altIndex,
            kind: 'value',
          }),
        }),
      );
      report();
    }
    if (received.length !== perAlternative) {
      throw new SmpcError(
        `по альтернативе ${altIndex} пришло ${received.length} долей вместо ${perAlternative}`,
      );
    }
    altAggregates.push(slotAggregate(received, kept));
  }

  let tAggregate: number | null = null;
  if (sealed.keptT !== null) {
    const expectedT = inbox.expected.t_shares > 0 ? inbox.expected.t_shares : senderCount;
    if (inbox.t_shares.length !== expectedT) {
      throw new SmpcError(
        `в инбоксе ${inbox.t_shares.length} долей T_k вместо ${expectedT}: поправка не сойдётся`,
      );
    }
    const received: number[] = [];
    for (const share of inbox.t_shares) {
      received.push(
        await decryptShare({
          ciphertext: share.ciphertext,
          myPrivateKey: privateKey,
          senderPublicKey: senderKey(peers, share.sender_slot),
          context: shareContext(vote, {
            senderSlot: share.sender_slot,
            recipientSlot: sealed.mySlot,
            altIndex: TIE_ALT_INDEX,
            kind: 'tie',
          }),
        }),
      );
      report();
    }
    tAggregate = slotAggregate(received, sealed.keptT);
  }

  return { altAggregates, tAggregate };
}
