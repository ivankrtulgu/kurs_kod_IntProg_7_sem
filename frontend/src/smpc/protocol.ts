/**
 * Протокол конфиденциального голосования: **попарные аддитивные маски**.
 *
 * Модель: `N` экспертов (`N` слотов), `M` альтернатив. Слот `k ∈ [0, N)`
 * назначается участнику при приглашении, стабилен и публичен. Каждый эксперт
 * отправляет серверу **ровно одну строку** — свой вектор оценок, к которому
 * прибавлены маски, — и на этом его участие закончено. Никакого обмена долями,
 * инбокса и второй фазы: эксперт может закрыть вкладку сразу после отправки.
 *
 * ## Почему сумма строк равна сумме голосов
 *
 * Для каждой пары слотов `(i, l)` обе стороны независимо выводят из
 * `ECDH(приватный_i, публичный_l)` **одно и то же** число `m` (см.
 * `crypto.ts::derivePairMask`). Эксперт с младшим слотом прибавляет `+m`, со
 * старшим — `−m`. Вклад пары в сумму по всем слотам равен нулю:
 *
 *     y_{i,j} = v_{i,j} + Σ_{l≠i} s_{i,l}·m_{i,l}(j),   где s = ±1,
 *     Σ_i y_{i,j} = Σ_i v_{i,j} + Σ_{i<l} (m_{i,l}(j) − m_{i,l}(j)) = Σ_i v_{i,j}.
 *
 * Сервер складывает `y` по альтернативам и получает настоящие суммы, не видя ни
 * одной `v_{i,j}`: чтобы снять маску, ему нужен `shared`-секрет пары, которого у
 * него нет. Утечка сходится к сговору `N−1` экспертов — осознанная граница
 * модели, как и раньше.
 *
 * ## Контекст
 *
 * Каждая маска привязана к той же канонической раскладке (`voteContext.ts`), что
 * раньше привязывала шифротекст: `lobby_id`, дайджест альтернатив, дайджест
 * состава, **упорядоченная** пара слотов, индекс альтернативы и вид данных. Слоты
 * пары всегда подаются как `min`/`max`, поэтому обе стороны считают одинаковые
 * байты; сравнение слотов решает только знак. `kind='value'` для оценок,
 * `kind='tie'` для `T_k` и `kind='rank'` для второго канала дают разные маски даже
 * при одном `altIndex`, поэтому поправка и ранги не смешиваются с оценками.
 *
 * `splitSecret` и `SmpcError` живут в `splitSecret.ts` — оттуда же их берут
 * `ranks.ts` и `tieCorrection.ts`. `SmpcError` переэкспортируется, чтобы
 * потребители импортировали весь SMPC-клиент из одного модуля.
 */

import { derivePairMask } from './crypto';
import { SmpcError } from './splitSecret';
import { requireVoteContext, shareContext, type SessionKeys } from './voteContext';

export { SmpcError };

/**
 * Индекс альтернативы для поправки `T_k`: `T_k` не относится ни к одной
 * альтернативе, поэтому занимает фиксированный слот `0`. От оценок его отличает
 * `kind='tie'`, а не индекс: контекст включает оба поля.
 */
export const TIE_ALT_INDEX = 0;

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

export interface BuildMaskedVoteParams {
  /** Вектор оценок эксперта по индексу альтернативы: ранги, баллы или `0/1`. */
  values: readonly number[];
  /**
   * Поправка `T_k` для `ranking_with_ties` и `scores`, иначе `null`. `null` — это
   * «тип голосования не подразумевает поправку», а не «ноль»: при `null` маски
   * поправки не выводятся вовсе, и сервер получит `t_value = null`.
   */
  tieValue: number | null;
  /**
   * Ранговая строка второго канала для `scores`, иначе `null`. Ровно `values`,
   * но с `kind='rank'`: серверу порядок оценок неизвестен, и лишь этот вектор
   * даёт ему W. `null` — «канал не нужен», а не «рангов нет».
   */
  rankValues: readonly number[] | null;
  mySlot: number;
  peers: readonly PeerSlot[];
  myPrivateKey: CryptoKey;
  /**
   * Открытые ключи всех слотов вместе с производным контекстом лобби. Обязателен
   * и не подменяется заглушкой: без него маски нечем привязать, а «какой-нибудь
   * контекст по умолчанию» означал бы маски под несуществующим лобби.
   */
  session: SessionKeys;
}

export interface BuiltMaskedVote {
  /** `y_{i,j}` — оценки плюс маски. Именно этот вектор уходит на сервер. */
  maskedValues: number[];
  /** `y_{i,T}` — поправка плюс маски, либо `null` для нетайных типов. */
  maskedTie: number | null;
  /** `y_{i,rank}` — ранги второго канала плюс маски, либо `null` для не-`scores`. */
  maskedRanks: number[] | null;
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
 * Пропуск слота означал бы, что маски какой-то пары не сократятся, поэтому это
 * ловится до вывода масок, а не после агрегации.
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

function assertSafe(value: number, what: string): number {
  if (!Number.isSafeInteger(value)) {
    throw new SmpcError(`${what} вышло за точный целочисленный диапазон JS: ${String(value)}`);
  }
  return value;
}

/**
 * Замаскировать вектор оценок (и, для тайного типа, поправку `T_k`).
 *
 * Порядок входа не важен: `peers` сортируется по `slotIndex`. Для каждой пары
 * выводятся маски по всем альтернативам плюс, если задано, маска поправки;
 * знак — `+`, когда мой слот младший, иначе `−`.
 *
 * Ничего не возвращается «себе» и ничего не адресуется по сети: результат — это
 * готовая строка для `POST /submit-shares`, которую остаётся только отправить.
 */
export async function buildMaskedVote(
  params: BuildMaskedVoteParams,
): Promise<BuiltMaskedVote> {
  const peers = [...params.peers].sort((a, b) => a.slotIndex - b.slotIndex);
  assertSlotLayout(peers, params.mySlot);
  const vote = requireVoteContext(params.session);

  const maskedValues = params.values.map((value, index) =>
    assertSafe(value, `оценка альтернативы ${index}`),
  );

  let maskedTie: number | null = null;
  if (params.tieValue !== null) {
    maskedTie = assertSafe(params.tieValue, 'поправка на неразличимость');
  }

  const maskedRanks: number[] | null =
    params.rankValues === null
      ? null
      : params.rankValues.map((value, index) =>
          assertSafe(value, `ранг альтернативы ${index} во втором канале`),
        );

  for (const peer of peers) {
    if (peer.slotIndex === params.mySlot) continue;
    const publicKey = peerPublicKey(peer);
    // Слоты пары всегда упорядочены: обе стороны обязаны подать в HKDF одни и те
    // же байты, иначе маски не совпадут. Кто младше — решает знак, не маска.
    const lowSlot = Math.min(params.mySlot, peer.slotIndex);
    const highSlot = Math.max(params.mySlot, peer.slotIndex);
    const sign = params.mySlot < peer.slotIndex ? 1 : -1;

    for (let altIndex = 0; altIndex < maskedValues.length; altIndex += 1) {
      const mask = await derivePairMask({
        myPrivateKey: params.myPrivateKey,
        peerPublicKey: publicKey,
        context: shareContext(vote, {
          senderSlot: lowSlot,
          recipientSlot: highSlot,
          altIndex,
          kind: 'value',
        }),
      });
      maskedValues[altIndex] = (maskedValues[altIndex] ?? 0) + sign * mask;
    }

    if (maskedTie !== null) {
      const tieMask = await derivePairMask({
        myPrivateKey: params.myPrivateKey,
        peerPublicKey: publicKey,
        context: shareContext(vote, {
          senderSlot: lowSlot,
          recipientSlot: highSlot,
          altIndex: TIE_ALT_INDEX,
          kind: 'tie',
        }),
      });
      maskedTie += sign * tieMask;
    }

    if (maskedRanks !== null) {
      for (let altIndex = 0; altIndex < maskedRanks.length; altIndex += 1) {
        const rankMask = await derivePairMask({
          myPrivateKey: params.myPrivateKey,
          peerPublicKey: publicKey,
          context: shareContext(vote, {
            senderSlot: lowSlot,
            recipientSlot: highSlot,
            altIndex,
            kind: 'rank',
          }),
        });
        maskedRanks[altIndex] = (maskedRanks[altIndex] ?? 0) + sign * rankMask;
      }
    }
  }

  for (let index = 0; index < maskedValues.length; index += 1) {
    assertSafe(maskedValues[index] ?? 0, `замаскированная оценка ${index}`);
  }
  if (maskedTie !== null) {
    assertSafe(maskedTie, 'замаскированная поправка');
  }
  if (maskedRanks !== null) {
    for (let index = 0; index < maskedRanks.length; index += 1) {
      assertSafe(maskedRanks[index] ?? 0, `замаскированный ранг ${index}`);
    }
  }
  return { maskedValues, maskedTie, maskedRanks };
}
