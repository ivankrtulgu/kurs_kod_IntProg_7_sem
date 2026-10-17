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
 * Для `scores` шагов два: вектором, который маскируется под `kind='value'`, остаются
 * сами ОЦЕНКИ (они и есть голос), но из них же выводится ВТОРОЙ вектор — порядок,
 * который эти оценки задают (равные оценки = ничья, §4.5). Этот порядок маскируется
 * под `kind='rank'` и идёт отдельной строкой: серверу ранги неизвестны, и только
 * они дают ему W. T_k для `scores` считается именно по РАНГАМ, а не по оценкам —
 * они входят в знаменатель W.
 *
 * Вектор, по которому маскируются оценки, и вектор, по которому посчитан T_k,
 * обязаны согласоваться: иначе Σ T_k в W не сошлась бы с тем, что реально прислали
 * эксперты.
 *
 * Ничего из этого не покидает браузер: наружу уходит только замаскированная
 * строка `y_i` — суммы, из которых попарные маски сокращаются при сложении по
 * слотам. Снять маски не может ни сервер, ни другой эксперт: они выведены из
 * ECDH-секретов пар (см. `smpc/protocol.ts`).
 */

import { inducedRanksFromScores, integerizeTieRanks, type TieGroups } from '../../smpc/ranks';
import { buildMaskedVote, SmpcError, type PeerSlot } from '../../smpc/protocol';
import { tieCorrection } from '../../smpc/tieCorrection';
import type { SessionKeys } from '../../smpc/voteContext';
import type { SealedVote } from '../../store/expertSession';
import type { VoteDraft, VotingType } from '../../types';

export interface SealVoteParams {
  draft: VoteDraft;
  /**
   * Тип лобби. Он, а не булев флаг, решает три независимых вопроса: нужны ли
   * группы и Largest-Remainder (`ranking_with_ties`), нужна ли поправка T_k
   * (`ranking_with_ties` и `scores`) и нужен ли второй ранговый канал (только
   * `scores`). Сводить три разных решения к одному флагу было бы источником
   * молчаливых расхождений с сервером.
   */
  votingType: VotingType;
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
export function finalValues(draft: VoteDraft, votingType: VotingType): number[] {
  if (votingType === 'ranking_with_ties') {
    return integerizeTieRanks(draft.values.length, groupsFromValues(draft.values));
  }
  return [...draft.values];
}

export async function sealVote(params: SealVoteParams): Promise<SealedVoteResult> {
  const values = finalValues(params.draft, params.votingType);
  if (values.length === 0) {
    throw new SmpcError('пустой вектор оценок: нечего замаскировать');
  }

  // Ранговый канал нужен только `scores`: у него на сервере нет ни одной
  // ранжировки, и W неоткуда взять. Ранги выводятся из тех же оценок и
  // маскируются отдельным видом данных, чтобы не смешаться с ними.
  let rankValues: number[] | null = null;
  if (params.votingType === 'scores') {
    rankValues = inducedRanksFromScores(values.length, values);
  }

  const carriesTie = params.votingType === 'ranking_with_ties' || params.votingType === 'scores';
  // T_k считается по вектору, который реально уходит: для `scores` это ранги
  // второго канала, потому что именно они входят в знаменатель W.
  const tieSource = rankValues ?? values;
  const tieValue = carriesTie ? tieCorrection(tieSource) : null;

  const hasTies = params.votingType === 'ranking_with_ties' && new Set(values).size !== values.length;

  const built = await buildMaskedVote({
    values,
    tieValue,
    rankValues,
    mySlot: params.mySlot,
    peers: params.peers,
    myPrivateKey: params.privateKey,
    session: params.allPublicKeys,
  });

  const sealed: SealedVote = {
    mySlot: params.mySlot,
    maskedValues: built.maskedValues,
    maskedTie: built.maskedTie,
    maskedRanks: built.maskedRanks,
    alternatives: values.length,
  };

  return { sealed, hasTies };
}
