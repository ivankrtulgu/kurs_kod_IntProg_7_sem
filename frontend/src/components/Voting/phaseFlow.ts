/**
 * Трактовка состояния протокола: тело POST голоса и единственный расчёт этапа.
 *
 * Вынесено из `VoteShell`, чтобы правила не разъехались между индикатором
 * (`PhaseTrack`) и телом экрана (`VoteStages`): и то, и другое читает значения
 * отсюда, а не собирает их на месте.
 */

import type { SealedVote } from '../../store/expertSession';
import type { SubmitSharesRequest, VotingType } from '../../types';
import type { Stage } from './stages';

/**
 * Тело `POST /submit-shares` собирается из **уже замаскированной** строки. Повтор
 * обязан уйти теми же байтами, поэтому берутся ровно те массивы, что уже лежат в
 * `sealed`, и никакого пересчёта масок здесь не происходит.
 *
 * `t_value` для лобби без ничьих уходит как `null`: сервер такое поле отклоняет,
 * а для ранжирования с ничьями (и для `scores`, чей ранговый канал может содержать
 * ничьи) оно обязательно. `rank_values` заполняется только для `scores` — у него
 * рангов на сервере нет ни у кого, и лишь отсюда берётся W; для остальных типов
 * поле обязано быть null, и сервер отклонит не-null.
 */
export function phaseOneBody(sealed: SealedVote, votingType: VotingType): SubmitSharesRequest {
  const carriesTie = votingType === 'ranking_with_ties' || votingType === 'scores';
  const usesRankChannel = votingType === 'scores';
  return {
    values: sealed.maskedValues,
    t_value: carriesTie ? sealed.maskedTie : null,
    rank_values: usesRankChannel ? sealed.maskedRanks : null,
  };
}

/** Признаки, из которых выводится этап; ни один не выводится из остальных. */
export interface StageFlags {
  /** Строка замаскирована в этой вкладке. */
  sealed: boolean;
  /** Сервер подтвердил приём строки. */
  uploaded: boolean;
  /** Сессия завершена: сервер посчитал итог. */
  completed: boolean;
}

/**
 * §5.3, единственное место, где состояние превращается в этап.
 *
 * Порядок проверок значим: завершённость выше всего (итог показывается даже тем,
 * кто не голосовал), затем «строка не готова или не принята» — показывать барьер
 * до успешного POST было бы не на чем.
 */
export function resolveStage(flags: StageFlags): Stage {
  if (flags.completed) return 'done';
  if (!flags.sealed || !flags.uploaded) return 'phase1';
  return 'submitted';
}
