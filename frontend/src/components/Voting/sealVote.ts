/**
 * §5.3, фаза 1: превращение черновика в зашифрованные конверты.
 *
 * Порядок здесь нельзя переставлять, потому что поправка T_k (§4.3) обязана
 * считаться по **итоговым целым** рангам, а не по полуцелым средним рангам, которые
 * отдал компонент ввода:
 *
 *   1. восстановить группы неразличимых альтернатив из вектора рангов;
 *   2. `integerizeTieRanks` (§4.5, Largest-Remainder) — целые ранги `1…M`;
 *   3. `tieCorrection` по тем же целым рангам — единственный источник T_k;
 *   4. запечатать **этот** вектор, а не исходный черновик.
 *
 * Вектор `values`, который уходит в разбиение на доли, и вектор, по которому
 * посчитан T_k, — один и тот же массив `sealed`. Иначе Σ T_k в W не сошлась бы
 * с тем, что реально прислали эксперты.
 *
 * Ничего из этого не покидает браузер: наружу уходят только `blobs` (шифротексты
 * чужим слотам) и `sealed` в память вкладки — своя доля `s_{me,me}` по каждому
 * столбцу, без которой фаза 2 не сойдётся.
 *
 * Каждый конверт запечатывается под контекст конкретной доли: свой слот —
 * отправитель, чужой — получатель, плюс индекс альтернативы и вид данных. Поэтому
 * подпись сервера `sender_slot` в посте больше ни на что не влияет, а переставленный
 * конверт не расшифруется (см. `smpc/voteContext.ts`).
 */

import { integerizeTieRanks, type TieGroups } from '../../smpc/ranks';
import { buildEncryptedShares, SmpcError, type PeerSlot } from '../../smpc/protocol';
import { tieCorrection } from '../../smpc/tieCorrection';
import type { SessionKeys } from '../../smpc/voteContext';
import type { SealedVote } from '../../store/expertSession';
import type { ShareBlob, TieShareBlob, VoteDraft } from '../../types';

/**
 * Для T_k используется alt_index 0: сервер хранит доли поправки отдельным
 * списком `t_shares` и индекс альтернативы в ней не хранит, а поле
 * `alt_index` в `smpc` нужно лишь для уникальности контекста шифрования.
 * Все доли T_k у одного эксперта делят один контекст, как и при `alt_index = 0`.
 * Различает их не `alt_index`, а байт `kind` в каноническом контексте, поэтому
 * конверт значения и конверт поправки не путаются даже при равном индексе.
 */
const TIE_ALT_INDEX = 0;

export interface SealVoteParams {
  draft: VoteDraft;
  /** `true` только для `ranking_with_ties`: только там нужны группы и T_k. */
  withTies: boolean;
  mySlot: number;
  peers: readonly PeerSlot[];
  /**
   * Ключи всех слотов вместе с контекстом лобби. Тип обязан быть `SessionKeys`:
   * голый массив ключей не даёт ни `lobby_id`, ни списка альтернатив, то есть ровно
   * тех данных, которые защищают от переноса конверта в чужое лобби и от подмены
   * раскладки столбцов.
   */
  allPublicKeys: SessionKeys;
  privateKey: CryptoKey;
}

export interface SealedVoteResult {
  /** Ровно `M·(N−1)` конвертов: `M·(N−1)`, доли в свой слот не уходят. */
  blobs: ShareBlob[];
  /** Ровно `N−1` конвертов поправки; пустой массив, если ничьих не было. */
  tBlobs: TieShareBlob[];
  /** Итоговые целые значения и своя доля по каждому столбцу. */
  sealed: SealedVote;
  /** Число неразличимых групп > 1 — только для показа в интерфейсе. */
  hasTies: boolean;
}

/**
 * Группы неразличимых альтернатив восстанавливаются из равенства рангов:
 * компонент ввода отдаёт средний ранг группы одинаковым для всех её членов,
 * поэтому разбиение на группы восстанавливается однозначно, даже если члены
 * группы не соседствуют по индексу альтернативы. Порядок групп — по возрастанию
 * среднего ранга, то есть в порядке занятых мест, как и ждёт `integerizeTieRanks`.
 */
export function groupsFromValues(values: readonly number[]): TieGroups {
  const byRank = new Map<number, number[]>();
  for (let index = 0; index < values.length; index += 1) {
    const rank = values[index];
    if (rank === undefined || !Number.isFinite(rank)) {
      throw new SmpcError(`в черновике нет ранга для альтернативы ${index}`);
    }
    const group = byRank.get(rank);
    if (group === undefined) byRank.set(rank, [index]);
    else group.push(index);
  }
  return [...byRank.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, members]) => members);
}

/** Целые значения, которые реально уйдут в разбиение на доли. */
export function finalValues(draft: VoteDraft, withTies: boolean): number[] {
  if (!withTies) return [...draft.values];
  const groups = groupsFromValues(draft.values);
  return integerizeTieRanks(draft.values.length, groups);
}

export async function sealVote(params: SealVoteParams): Promise<SealedVoteResult> {
  const values = finalValues(params.draft, params.withTies);
  if (values.length === 0) {
    throw new SmpcError('пустой вектор оценок: нечего запечатывать');
  }

  const hasTies = params.withTies && new Set(values).size !== values.length;
  const tValue = params.withTies ? tieCorrection(values) : 0;

  const blobs: ShareBlob[] = [];
  const keptValues: number[] = [];

  for (let altIndex = 0; altIndex < values.length; altIndex += 1) {
    const value = values[altIndex];
    if (value === undefined) {
      throw new SmpcError(`в векторе оценок нет альтернативы ${altIndex}`);
    }
    const built = await buildEncryptedShares({
      value,
      mySlot: params.mySlot,
      peers: params.peers,
      myPrivateKey: params.privateKey,
      session: params.allPublicKeys,
      altIndex,
      kind: 'value',
    });
    keptValues.push(built.keptShare);
    for (const blob of built.blobs) {
      blobs.push({
        alt_index: altIndex,
        recipient_slot: blob.recipientSlot,
        ciphertext: blob.ciphertext,
      });
    }
  }

  // T_k едет отдельным конвертом, но с тем же разбиением секрета, что и значения:
  // иначе сервер сложил бы несопоставимые наборы долей.
  const builtTie = await buildEncryptedShares({
    value: tValue,
    mySlot: params.mySlot,
    peers: params.peers,
    myPrivateKey: params.privateKey,
    session: params.allPublicKeys,
    altIndex: TIE_ALT_INDEX,
    kind: 'tie',
  });

  // Конверты T_k собираются один раз и кладутся и в результат, и в `sealed`:
  // это буквально один и тот же массив, поэтому повторная отправка после
  // сорванного POST уходит теми же байтами, что и первая.
  const tBlobs: TieShareBlob[] = params.withTies
    ? builtTie.blobs.map((blob) => ({
        recipient_slot: blob.recipientSlot,
        ciphertext: blob.ciphertext,
      }))
    : [];

  /**
   * Конверты лежат в `sealed` не для удобства, а для корректности повтора.
   * Запомнить их нужно **до** POST: перезапечатывание дало бы другое разбиение
   * секрета, и при уже частично записанном на сервере наборе мой `A_k` сложился
   * бы из долей разных разбиений. Повтор обязан отправлять `sealed.blobs` и
   * `sealed.tBlobs` как есть — без перешифрования.
   */
  const sealed: SealedVote = {
    mySlot: params.mySlot,
    keptValues,
    keptT: params.withTies ? builtTie.keptShare : null,
    alternatives: values.length,
    blobs,
    tBlobs,
  };

  return { blobs, tBlobs, sealed, hasTies };
}
