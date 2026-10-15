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
 * ## Два лица одной работы
 *
 * Сама работа не зависит от того, ЗА КОГО она делается, поэтому вынесена в
 * `runFinish` с «контекстом»: набором операций с диском и необязательным токеном.
 * Отсюда две тонкие обёртки:
 *
 *   * `finishLobby(id)` — за того, кто сейчас вошёл (память + `sessionUserId`);
 *   * `finishLobbyForAccount(userId, token, id)` — за аккаунт, который прямо
 *     сейчас НЕ активен, но чьи ключ и черновик лежат на диске под его `userId`.
 *
 * Вторая и закрывает главную дыру: эксперт, проголосовавший тремя аккаунтами
 * подряд в одной вкладке, оставляет три черновика, а вошёл в итоге последним — и
 * именно он дожимает остальных, не заставляя заходить под каждым заново.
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

import { ApiError, type RelayAuth } from '../../api/client';
import { getLobby } from '../../api/lobbies';
import { fetchPeerList, publishPeerKey, submitShares } from '../../api/voting';
import { toPeerSlot, withOwnKey } from '../../hooks/usePeers';
import type { PeerSlot } from '../../smpc/protocol';
import { deriveSessionKeys } from '../../smpc/voteContext';
import {
  deleteDraftForUser,
  readDraftForUser,
  readKeyForUser,
  readSealedForUser,
  recordKeyFor,
  useExpertSession,
  writeSealedForUser,
  type ExpertKey,
  type SealedVote,
} from '../../store/expertSession';
import type { PeerList, VoteDraft } from '../../types';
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
 * Операции, которыми `runFinish` пользуется, не зная, за кого работает.
 *
 * `ensureKey` возвращает `undefined`, если ключа у аккаунта на диске нет: тогда
 * дожать нельзя (публиковать новый ключ задним числом небезопасно — под старым,
 * возможно, уже зашифрованы чужие доли), но это НЕ повод падать — просто «нечего
 * делать».
 */
interface FinishContext {
  /** `undefined` — запросы идут от текущей сессии; иначе — от этого токена. */
  auth?: RelayAuth;
  restoreSealed(lobbyId: number): Promise<SealedVote | undefined>;
  restoreDraft(lobbyId: number): Promise<VoteDraft | undefined>;
  ensureKey(lobbyId: number): Promise<ExpertKey | undefined>;
  sealOnce(lobbyId: number, factory: () => Promise<SealedVote>): Promise<SealedVote>;
  dropDraft(lobbyId: number): Promise<void>;
}

/**
 * Ядро дожатия. Возвращает исход, но не бросает через границу: фоновый проход не
 * должен падать из-за одного лобби, к которому нет доступа.
 */
async function runFinish(lobbyId: number, ctx: FinishContext): Promise<FinishOutcome> {
  const storedSealed = await ctx.restoreSealed(lobbyId);
  // Черновик поднимается, только если строки ещё нет: она уже содержит всё нужное.
  const draft = storedSealed === undefined ? await ctx.restoreDraft(lobbyId) : undefined;
  if (storedSealed === undefined && draft === undefined) return 'nothing';
  if (draft !== undefined && !draft.complete) return 'nothing';

  let lobby;
  try {
    lobby = await getLobby(lobbyId, ctx.auth);
  } catch {
    // Нет доступа или лобби удалено — для фона это «нечего делать».
    return 'error';
  }
  if (lobby.status !== 'active') return 'nothing';

  const key = await ctx.ensureKey(lobbyId);
  if (key === undefined) return 'error';
  const fetched = await fetchPeerList(lobbyId, { auth: ctx.auth });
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
      list = await publishPeerKey(lobbyId, { public_key: key.publicKey }, ctx.auth);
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
    (await ctx.sealOnce(lobbyId, async () => {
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
    await submitShares(lobbyId, phaseOneBody(sealed, withTies), ctx.auth);
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 409) return 'error';
  }
  await ctx.dropDraft(lobbyId);
  return 'submitted';
}

/**
 * Дожать одно лобби за ТЕКУЩЕГО пользователя. Возвращает исход, но никогда не
 * бросает.
 */
export async function finishLobby(lobbyId: number): Promise<FinishOutcome> {
  const session = useExpertSession.getState();
  return runFinish(lobbyId, {
    restoreSealed: (id) => session.restoreSealed(id),
    restoreDraft: (id) => session.restoreDraft(id),
    ensureKey: (id) => session.ensureKey(id),
    sealOnce: (id, factory) => session.sealOnce(id, factory),
    dropDraft: (id) => session.dropDraft(id),
  });
}

/**
 * Полёты запечатывания для чужих аккаунтов.
 *
 * У стора `sealOnce` единый полёт живёт в состоянии, подпертом `sessionUserId`, — а
 * он тут как раз не тот, за кого мы работаем. Поэтому у relay-пути собственная
 * карта: два одновременных прохода (таймер и возврат вкладки) обязаны получить один
 * и тот же набор масок, иначе суммы разъедутся молча.
 */
const relaySealing = new Map<string, Promise<SealedVote>>();

function relaySealOnce(
  userId: number,
  lobbyId: number,
  factory: () => Promise<SealedVote>,
): Promise<SealedVote> {
  const record = recordKeyFor(userId, lobbyId);
  const inflight = relaySealing.get(record);
  if (inflight !== undefined) return inflight;
  const pending = (async (): Promise<SealedVote> => {
    const sealed = await factory();
    // Запись дожидается диска: строка, собранная «за того, кто не в сети», обязана
    // пережить закрытие вкладки — иначе слот останется неотданным навсегда.
    await writeSealedForUser(userId, lobbyId, sealed);
    return sealed;
  })().finally(() => {
    relaySealing.delete(record);
  });
  relaySealing.set(record, pending);
  return pending;
}

/**
 * Дожать одно лобби за конкретный аккаунт этого браузера.
 *
 * `token` берётся из `store/accountVault` для того же `userId`. Отправлять от имени
 * аккаунта без его ключа на диске нельзя, поэтому такой случай — просто `error`.
 */
export async function finishLobbyForAccount(
  userId: number,
  token: string,
  lobbyId: number,
): Promise<FinishOutcome> {
  return runFinish(lobbyId, {
    auth: { token },
    restoreSealed: (id) => readSealedForUser(userId, id),
    restoreDraft: (id) => readDraftForUser(userId, id),
    ensureKey: async (id) => readKeyForUser(userId, id),
    sealOnce: (id, factory) => relaySealOnce(userId, id, factory),
    dropDraft: (id) => deleteDraftForUser(userId, id),
  });
}
