/**
 * §5.3 — превращение черновика в одну замаскированную строку.
 *
 * Порядок здесь нельзя переставлять, потому что поправка T_k (§4.3) обязана
 * считаться по **итоговым целым** рангам, а не по полуцелым средним рангам, которые
 * отдал компонент ввода:
 *
 *   1. восстановить группы неразличимых альтернатив из вектора рангов;
 *   2. `integerizeTieRanks` (§4.5, Largest-Remainder) — целые ранги `1…M`;
 *   3. `tieCorrection` по тем же целым рангам — единственный источник T_k;
 *   4. замаскировать **этот** вектор, а не исходный черновик.
 *
 * Вектор `values`, по которому выводятся маски оценок, и вектор, по которому
 * посчитан T_k, — один и тот же массив. Иначе Σ T_k в W не сошлась бы с тем, что
 * реально прислали эксперты.
 *
 * Ничего из этого не покидает браузер: наружу уходит только замаскированная
 * строка `y_i` — суммы, из которых попарные маски сокращаются при сложении по
 * слотам. Снять маски не может ни сервер, ни другой эксперт: они выведены из
 * ECDH-секретов пар (см. `smpc/protocol.ts`).
 */

import { integerizeTieRanks, type TieGroups } from '../../smpc/ranks';
import { buildMaskedVote, SmpcError, type PeerSlot } from '../../smpc/protocol';
import { tieCorrection } from '../../smpc/tieCorrection';
import type { SessionKeys } from '../../smpc/voteContext';
import type { SealedVote } from '../../store/expertSession';
import type { VoteDraft } from '../../types';

export interface SealVoteParams {
  draft: VoteDraft;
  /** `true` только для `ranking_with_ties`: только там нужны группы и T_k. */
  withTies: boolean;
  mySlot: number;
  peers: readonly PeerSlot[];
  /**
   * Ключи всех слотов вместе с контекстом лобби. Тип обязан быть `SessionKeys`:
   * голый массив ключей не даёт ни `lobby_id`, ни списка альтернатив, то есть ровно
   * тех данных, которые защищают от переноса строки в чужое лобби и от подмены
   * раскладки столбцов.
   */
  allPublicKeys: SessionKeys;
  privateKey: CryptoKey;
}

export interface SealedVoteResult {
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

/** Целые значения, по которым считаются и T_k, и маски оценок. */
export function finalValues(draft: VoteDraft, withTies: boolean): number[] {
  if (!withTies) return [...draft.values];
  const groups = groupsFromValues(draft.values);
  return integerizeTieRanks(draft.values.length, groups);
}

export async function sealVote(params: SealVoteParams): Promise<SealedVoteResult> {
  const values = finalValues(params.draft, params.withTies);
  if (values.length === 0) {
    throw new SmpcError('пустой вектор оценок: нечего замаскировать');
  }

  const hasTies = params.withTies && new Set(values).size !== values.length;
  // T_k едет в одной строке с оценками, но под своим видом данных (`kind='tie'`),
  // поэтому его маски не смешиваются с масками оценок даже при равном индексе.
  const tieValue = params.withTies ? tieCorrection(values) : null;

  const built = await buildMaskedVote({
    values,
    tieValue,
    mySlot: params.mySlot,
    peers: params.peers,
    myPrivateKey: params.privateKey,
    session: params.allPublicKeys,
  });

  const sealed: SealedVote = {
    mySlot: params.mySlot,
    maskedValues: built.maskedValues,
    maskedTie: built.maskedTie,
    alternatives: values.length,
  };

  return { sealed, hasTies };
}
