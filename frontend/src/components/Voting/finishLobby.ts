/**
 * Фоновое дожатие одного лобби: довести незавершённую работу эксперта до итога
 * без его участия и без страницы голосования.
 *
 * ## Зачем это нужно
 *
 * Двухфазный протокол оставляет два хвоста, которые человек не обязан помнить.
 * Первый: он сделал выбор, пока ключей ещё не было (черновик лежит на диске).
 * Второй: он отправил фазу 1, но ушёл раньше, чем состав закрылся, поэтому его
 * сумма столбца `A_k` не опубликована. И то, и другое — работа ЕГО браузера:
 * расшифровать его ящик и сложить столбец не может ни сервер, ни организатор.
 *
 * Этот модуль и делает эту работу, когда она станет возможной: «зайти один раз,
 * проголосовать, выйти и не вспоминать».
 *
 * ## Что он НЕ может
 *
 * При полностью закрытом браузере код исполниться не может ничем: без push-канала
 * (а его на `localhost` без интернета нет) страница не просыпается. Честный предел:
 * дожатие происходит при следующей загрузке **любого** маршрута приложения в том же
 * профиле — вкладка, перезагрузка, возврат на список лобби. До этого момента доля
 * просто лежит на диске.
 *
 * ## Почему идемпотентность здесь не украшение
 *
 * Модуль вызывается из нескольких независимых мест (экран голосования, дозавершитель,
 * повторные тики таймера), поэтому каждый шаг обязан быть безвредным при повторе:
 *
 *   * запечатывание — через `sealOnce`, единое на слот (см. `store/expertSession`);
 *   * `submit-shares` — повтор уходит теми же байтами, 409 значит «уже принято»;
 *   * `publish-aggregate` — 409 значит «слот уже опубликован», отметка ставится.
 *
 * Ни один исход не считается ошибкой, кроме настоящего сетевого сбоя: фон не имеет
 * права показывать человеку то, о чём человек не просил.
 */

import { ApiError } from '../../api/client';
import { getLobby } from '../../api/lobbies';
import {
  fetchPeerList,
  fetchShareInbox,
  publishAggregate,
  publishPeerKey,
  submitShares,
} from '../../api/voting';
import { toPeerSlot, withOwnKey } from '../../hooks/usePeers';
import type { PeerSlot } from '../../smpc/protocol';
import { deriveSessionKeys } from '../../smpc/voteContext';
import { useExpertSession } from '../../store/expertSession';
import type { PeerList } from '../../types';
import { openInbox } from './openInbox';
import { phaseOneBody } from './phaseFlow';
import { sealVote } from './sealVote';

/** Чем закончилась попытка. Нужен вызывающему только для журнала и тестов. */
export type FinishOutcome =
  | 'nothing'
  | 'waiting'
  | 'phase1'
  | 'published'
  | 'conflict'
  | 'error';

/**
 * Дожать одно лобби. Возвращает исход, но никогда не бросает: фоновый проход не
 * должен падать из-за одного лобби, к которому нет доступа.
 */
export async function finishLobby(lobbyId: number): Promise<FinishOutcome> {
  const session = useExpertSession.getState();

  const storedSealed = await session.restoreSealed(lobbyId);
  // Черновик поднимается, только если фазы 1 ещё нет: она уже содержит всю
  // информацию, а черновик уже не нужен.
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
  // или сервер держит наш же ключ; при чужом ключе и уже отправленных конвертах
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
      if (draft === undefined) throw new Error('нечего запечатывать: черновик и доля отсутствуют');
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

  // Фаза 1. Повтор безвреден: 409 значит «эти же конверты уже приняты».
  try {
    await submitShares(lobbyId, phaseOneBody(sealed, withTies));
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 409) return 'error';
  }
  await session.dropDraft(lobbyId);

  if (session.peekPublished(lobbyId)) return 'published';

  try {
    const inbox = await fetchShareInbox(lobbyId);
    if (!inbox.locked) return 'phase1';
    const opened = await openInbox({
      inbox,
      sealed,
      peers,
      allPublicKeys,
      privateKey: key.privateKey,
    });
    await publishAggregate(lobbyId, {
      alt_aggregates: opened.altAggregates,
      t_aggregate: opened.tAggregate,
    });
    session.markPublished(lobbyId);
    return 'published';
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) {
      session.markPublished(lobbyId);
      return 'published';
    }
    // Расшифровки ещё не сходятся или сеть моргнула — повторим при следующем тике.
    return 'phase1';
  }
}
