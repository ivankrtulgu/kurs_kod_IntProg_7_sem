/**
 * Фоновое дожатие одного лобби: довести незавершённую работу эксперта до отправки
 * без его участия и без страницы голосования.
 *
 * ## Зачем это нужно
 *
 * Голосование состоит из одного шага — замаскированной строки, — но его можно
 * сделать, только когда ключи опубликованы **всеми** слотами (маски выводятся из
 * пар ключей). Если эксперт выбрал оценку, пока ключей ещё не было (черновик лежит
 * на диске), или запечатал строку, но POST не долетел, дослать это обязан ЕГО
 * браузер: без приватного ключа маски пары не выведет никто.
 *
 * Этот модуль и делает эту работу, когда она станет возможной: «зайти один раз,
 * проголосовать, выйти и не вспоминать».
 *
 * ## Что он НЕ может
 *
 * При полностью закрытом браузере код исполниться не может ничем: без push-канала
 * (а его на `localhost` без интернета нет) страница не просыпается. Честный предел:
 * дожатие происходит при следующей загрузке **любого** маршрута приложения в том же
 * профиле — вкладка, перезагрузка, возврат на список лобби. До этого момента строка
 * просто лежит на диске.
 *
 * ## Почему идемпотентность здесь не украшение
 *
 * Модуль вызывается из нескольких независимых мест (экран голосования, дозавершитель,
 * повторные тики таймера), поэтому каждый шаг обязан быть безвредным при повторе:
 *
 *   * сборка — через `sealOnce`, единое на слот (см. `store/expertSession`);
 *   * `submit-shares` — повтор уходит теми же байтами, 409 значит «уже принято».
 *
 * Ни один исход не считается ошибкой, кроме настоящего сетевого сбоя: фон не имеет
 * права показывать человеку то, о чём человек не просил.
 */

import { ApiError } from '../../api/client';
import { getLobby } from '../../api/lobbies';
import { fetchPeerList, publishPeerKey, submitShares } from '../../api/voting';
import { toPeerSlot, withOwnKey } from '../../hooks/usePeers';
import type { PeerSlot } from '../../smpc/protocol';
import { deriveSessionKeys } from '../../smpc/voteContext';
import { useExpertSession } from '../../store/expertSession';
import type { PeerList } from '../../types';
import { phaseOneBody } from './phaseFlow';
import { sealVote } from './sealVote';

/** Чем закончилась попытка. Нужен вызывающему только для журнала и тестов. */
export type FinishOutcome =
  | 'nothing'
  | 'waiting'
  | 'submitted'
  | 'conflict'
  | 'error';

/**
 * Дожать одно лобби. Возвращает исход, но никогда не бросает: фоновый проход не
 * должен падать из-за одного лобби, к которому нет доступа.
 */
export async function finishLobby(lobbyId: number): Promise<FinishOutcome> {
  const session = useExpertSession.getState();

  const storedSealed = await session.restoreSealed(lobbyId);
  // Черновик поднимается, только если строки ещё нет: она уже содержит всё нужное.
  const draft = storedSealed === undefined ? await session.restoreDraft(lobbyId) : undefined;
  if (storedSealed === undefined && draft === undefined) return 'nothing';
  if (draft !== undefined && !draft.complete) return 'nothing';

  let lobby;
  try {
    lobby = await getLobby(lobbyId);
  } catch {
    // Нет доступа или лобби удалено — для фона это «нечего делать».
    return 'error';
  }
  if (lobby.status !== 'active') return 'nothing';

  const key = await session.ensureKey(lobbyId);
  const fetched = await fetchPeerList(lobbyId);
  const mine = fetched.slots.find((slot) => slot.slot_index === fetched.my_slot);
  if (mine === undefined) return 'error';

  // Та же логика, что и на экране голосования: публикуем свой ключ, если слот пуст
  // или сервер держит наш же ключ; при чужом ключе и уже отправленных строках
  // сервер ответит 409 — это необратимый конфликт.
  let list: PeerList;
  if (mine.public_key === key.publicKey) {
    list = fetched;
  } else {
    try {
      list = await publishPeerKey(lobbyId, { public_key: key.publicKey });
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) return 'conflict';
      return 'error';
    }
  }
  list = withOwnKey(list, fetched.my_slot, key.publicKey);

  // Маски выводятся из ключей ВСЕХ слотов: пока хоть один не опубликован, строка
  // у остальных не сойдётся. Ждём состав — это не ошибка, а «повторим при тике».
  const peers: PeerSlot[] = list.slots.map(toPeerSlot);
  if (peers.some((peer) => peer.publicKey === null)) return 'waiting';

  const allPublicKeys = await deriveSessionKeys({
    lobbyId,
    alternatives: lobby.alternatives,
    publicKeys: peers.map((peer) => peer.publicKey ?? ''),
  });
  const withTies = lobby.voting_type === 'ranking_with_ties';

  const sealed =
    storedSealed ??
    (await session.sealOnce(lobbyId, async () => {
      if (draft === undefined) throw new Error('нечего замаскировать: черновик и строка отсутствуют');
      const built = await sealVote({
        draft,
        withTies,
        mySlot: fetched.my_slot,
        peers,
        allPublicKeys,
        privateKey: key.privateKey,
      });
      return built.sealed;
    }));

  // Повтор безвреден: 409 значит «эта же строка уже принята».
  try {
    await submitShares(lobbyId, phaseOneBody(sealed, withTies));
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 409) return 'error';
  }
  await session.dropDraft(lobbyId);
  return 'submitted';
}
