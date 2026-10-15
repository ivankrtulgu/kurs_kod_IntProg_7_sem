/**
 * Трактовка состояния протокола: тело POST голоса и единственный расчёт этапа.
 *
 * Вынесено из `VoteShell`, чтобы правила не разъехались между индикатором
 * (`PhaseTrack`) и телом экрана (`VoteStages`): и то, и другое читает значения
 * отсюда, а не собирает их на месте.
 */

import type { SealedVote } from '../../store/expertSession';
import type { SubmitSharesRequest } from '../../types';
import type { Stage } from './stages';

/**
 * Тело `POST /submit-shares` собирается из **уже замаскированной** строки. Повтор
 * обязан уйти теми же байтами, поэтому берутся ровно те массивы, что уже лежат в
 * `sealed`, и никакого пересчёта масок здесь не происходит.
 *
 * `t_value` для лобби без ничьих уходит как `null`: сервер такое поле отклоняет,
 * а для ранжирования с ничьями оно обязательно — даже когда при `N = 1` значение
 * всё равно маскируется.
 */
export function phaseOneBody(sealed: SealedVote, withTies: boolean): SubmitSharesRequest {
  return withTies
    ? { values: sealed.maskedValues, t_value: sealed.maskedTie }
    : { values: sealed.maskedValues, t_value: null };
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
