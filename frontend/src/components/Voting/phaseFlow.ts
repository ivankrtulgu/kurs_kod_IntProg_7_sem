/**
 * Трактовка состояния протокола: тело POST фазы 1 и единственный расчёт этапа.
 *
 * Вынесено из `VoteShell`, чтобы правила не разъехались между индикатором
 * (`PhaseTrack`) и телом экрана (`VoteStages`): и то, и другое читает значения
 * отсюда, а не собирает их на месте.
 */

import type { SealedVote } from '../../store/expertSession';
import type { SubmitSharesRequest } from '../../types';
import type { Stage } from './stages';

/**
 * Тело `POST /submit-shares` собирается из **уже запечатанного** голоса. Повтор
 * обязан уйти теми же байтами, поэтому берутся ровно те массивы, что уже лежат в
 * `sealed`, и никакого перешифрования здесь не происходит.
 *
 * `t_shares` для лобби без ничьих уходит как `null`: сервер такое поле отклоняет
 * (`t_shares is not allowed for voting_type=…`), а для ранжирования с ничьями оно
 * обязательно — даже когда при `N = 1` массив пуст.
 */
export function phaseOneBody(sealed: SealedVote, withTies: boolean): SubmitSharesRequest {
  return withTies
    ? { shares: sealed.blobs, t_shares: sealed.tBlobs }
    : { shares: sealed.blobs, t_shares: null };
}

/** Признаки, из которых выводится этап; ни один не выводится из остальных. */
export interface StageFlags {
  /** Голос запечатан в этой вкладке. */
  sealed: boolean;
  /** Сервер подтвердил приём фазы 1. */
  uploaded: boolean;
  /** Барьер достигнут: доли заморожены, инбокс можно читать. */
  barrier: boolean;
  /** Сумма столбца `A_k` уже опубликована. */
  finished: boolean;
}

/**
 * §5.3, единственное место, где состояние превращается в этап.
 *
 * Порядок проверок значим: «фаза 1 не завершена» важнее барьера, потому что до
 * отправки показывать нечего.
 *
 * Этапа, который ждал бы, пока **все участники** подключатся, здесь больше нет:
 * ранжирование доступно сразу, а недостающие ключи — не повод ничего не показывать.
 * Ожидание комплектации выводится внутри экрана оценки, а не заменяет собой экран.
 */
export function resolveStage(flags: StageFlags): Stage {
  if (!flags.sealed || !flags.uploaded) return 'phase1';
  if (flags.finished) return 'done';
  return flags.barrier ? 'phase2' : 'barrier';
}
