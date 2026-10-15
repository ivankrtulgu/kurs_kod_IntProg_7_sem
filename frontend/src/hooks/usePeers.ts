/**
 * §5.3, фаза 0: «кто в сессии и у кого уже есть публичный ключ».
 *
 * Замаскировать строку можно только когда известны ключи **всех** N слотов: маски
 * выводятся попарно из этих ключей, и по неполному набору у эксперта получились бы
 * маски, которых нет у остальных, — суммы не сократились бы. Поэтому этот хук —
 * полноценный барьер входа: он генерирует пару ключей слота, публикует открытый
 * ключ и **не отпускает** эксперта к форме, пока не собраны все ключи.
 *
 * Два сигнала, один источник истины. WebSocket подсказывает «перечитай», но
 * данные берутся только из `GET /lobbies/{id}/crypto/peers`: по каналу не едет
 * ни один ключ, поэтому собирать контекст масок из WS-кадра невозможно даже
 * теоретически. Если канал молчит, тот же GET подхватывает опрос.
 *
 * Отдельный случай — расхождение ключей. Если сервер держит для моего слота
 * публичный ключ, отличный от моего текущего, значит строка уже уходила под
 * прежним ключом (или ключ занят другим запуском): приватный предыдущего ключа
 * потерян (перезагрузка вкладки), и маски пары с моим участием больше не
 * выведутся. Молча публиковать новый ключ здесь нельзя — это тихо исказило бы
 * сокращение масок у остальных, — поэтому такое состояние поднимается наружу как
 * `keyConflict`.
 *
 * ## Зачем хук ещё и ходит в `GET /lobbies/{id}`
 *
 * Контекст масок коммитится не только к составу слотов, но и к **упорядоченному**
 * списку альтернатив лобби: иначе строка, замаскированная под `["A","B","C"]`,
 * дала бы не те байты под `["A","B","C","D"]` — это и есть подмена раскладки
 * столбцов. Списка альтернатив в `crypto/peers` нет, поэтому он берётся из деталей
 * лобби и кэшируется на весь mount: альтернативы лобби неизменяемы после создания,
 * а лишние GET в опросе только мешали бы.
 *
 * ## Почему `SessionKeys` пересобирается не на каждый опрос
 *
 * Объект с ключами и контекстом уходит в `finishLobby`, чьи эффекты объявлены
 * зависимыми от `allPublicKeys`. Новый объект на каждый тик опроса означал бы
 * лишние перезапуски, поэтому контекст выводится заново только когда изменился сам
 * состав слотов (сравнение по склеенному списку ключей).
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import { ApiError, describeError } from '../api/client';
import { getLobby } from '../api/lobbies';
import { fetchPeerList, publishPeerKey } from '../api/voting';
import type { PeerSlot } from '../smpc/protocol';
import { deriveSessionKeys, EMPTY_SESSION, type SessionKeys } from '../smpc/voteContext';
import { useExpertSession } from '../store/expertSession';
import type { PeerList, PeerSlotInfo } from '../types';
import { nudgeFinisher } from '../utils/finishBus';
import { useInterval } from './useInterval';

/** Опорос: если WS молчит или не доставлен, список всё равно должен обновляться. */
const POLL_PEERS_MS = 5000;

/** Разделитель склейки ключей: не встречается в base64url, поэтому склейка инъективна. */
const ROSTER_KEY_SEPARATOR = '\n';

interface DerivedSession {
  readonly rosterKey: string;
  readonly session: SessionKeys;
}

interface Snapshot {
  peers: PeerSlot[];
  allPublicKeys: SessionKeys;
  mySlot: number | null;
  missing: PeerSlot[];
  keyConflict: boolean;
  privateKey: CryptoKey | null;
  error: string | null;
  loaded: boolean;
}

const EMPTY: Snapshot = {
  peers: [],
  allPublicKeys: EMPTY_SESSION,
  mySlot: null,
  missing: [],
  keyConflict: false,
  privateKey: null,
  error: null,
  loaded: false,
};

export interface UsePeers {
  /** Слоты в форме `smpc/protocol`: ровно то, что ждёт `buildMaskedVote`. */
  peers: PeerSlot[];
  /**
   * Ключи **всех** слотов вместе с контекстом лобби. Пока ключи собраны не все,
   * здесь `EMPTY_SESSION` с `vote === null`, и любая попытка шифрования падает
   * через `requireVoteContext` — молчаливого «контекста по умолчанию» нет.
   */
  allPublicKeys: SessionKeys;
  mySlot: number | null;
  privateKey: CryptoKey | null;
  /** Слоты без публичного ключа — их отображаем поимённо. */
  missing: PeerSlot[];
  /** На сервере лежит чужой ключ моего слота: сессия не завершится. */
  keyConflict: boolean;
  ready: boolean;
  busy: boolean;
  error: string | null;
  reload: () => void;
}

export function toPeerSlot(slot: PeerSlotInfo): PeerSlot {
  return { slotIndex: slot.slot_index, publicKey: slot.public_key, username: slot.username };
}

/** Свой ключ, известный наверняка, подставляется поверх ответа сервера. */
export function withOwnKey(list: PeerList, mySlot: number, publicKey: string): PeerList {
  return {
    ...list,
    slots: list.slots.map((slot) =>
      slot.slot_index === mySlot ? { ...slot, public_key: publicKey } : slot,
    ),
  };
}

/**
 * Контекст лобби выводится заново только при смене состава слотов. Иначе каждый
 * тик опроса ронял бы ссылку на `SessionKeys`, а вызовы, зависящие от
 * `allPublicKeys`, перезапускались бы в цикл.
 */
async function reuseSession(
  cache: DerivedSession | null,
  lobbyId: number,
  alternatives: readonly string[],
  publicKeys: readonly string[],
): Promise<DerivedSession> {
  const rosterKey = `${lobbyId}${ROSTER_KEY_SEPARATOR}${publicKeys.join(ROSTER_KEY_SEPARATOR)}`;
  if (cache !== null && cache.rosterKey === rosterKey) return cache;
  const session = await deriveSessionKeys({ lobbyId, alternatives, publicKeys });
  return { rosterKey, session };
}

export function usePeers(lobbyId: number, enabled: boolean): UsePeers {
  const [state, setState] = useState<Snapshot>(EMPTY);
  const [nonce, setNonce] = useState(0);
  const inFlight = useRef(false);
  // Список альтернатив лобби неизменяем после создания, поэтому кэшируем его на
  // весь mount: `getLobby` в каждом тике опроса не нужен и только шумит в сети.
  //
  // Кэш **обязан** быть помеченным `lobbyId`, а не просто массивом. Хук может
  // остаться смонтированным при смене `lobbyId` (соседнее лобби из списка), и
  // голый массив тогда отдал бы новому лобби дайджест альтернатив старого: соль
  // контекста сошлась бы с чужой, и конверты не расшифровывались бы никогда —
  // молча, без единой ошибки. Записи от разных лобби по этому же признаку не
  // сравниваются никогда.
  const alternatives = useRef<{ lobbyId: number; list: readonly string[] } | null>(null);
  const derived = useRef<DerivedSession | null>(null);

  const load = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      const ensureKey = useExpertSession.getState().ensureKey;
      const cached = alternatives.current?.lobbyId === lobbyId ? alternatives.current.list : null;
      const [key, fetched, lobby] = await Promise.all([
        ensureKey(lobbyId),
        fetchPeerList(lobbyId),
        cached === null ? getLobby(lobbyId) : Promise.resolve(null),
      ]);
      if (lobby !== null) alternatives.current = { lobbyId, list: lobby.alternatives };
      const listOfAlternatives =
        alternatives.current?.lobbyId === lobbyId ? alternatives.current.list : null;
      if (listOfAlternatives === null) {
        throw new Error('список альтернатив лобби не загрузился');
      }

      const mine = fetched.slots.find((slot) => slot.slot_index === fetched.my_slot);
      if (mine === undefined) {
        setState({
          ...EMPTY,
          loaded: true,
          error: `сервер не выдал слот для этого эксперта (ожидался слот ${fetched.my_slot})`,
        });
        return;
      }

      // Ключ на моём слоте уже есть, но не мой. Это нормальный возврат после
      // перезагрузки вкладки или смены аккаунта: приватный ключ не пережил
      // страницу, поэтому новый открытый ключ другой. Раньше здесь сразу
      // ставился `keyConflict`, и человек упирался в экран «ключ потерян» даже
      // тогда, когда ещё НИЧЕГО не отправил и подменить ключ было безопасно.
      //
      // Теперь сначала пробуем опубликовать свой. Сервер откажет (409) ровно
      // тогда, когда под прежним ключом уже есть отправленные или адресованные
      // конверты — то есть когда подмена действительно необратима. Пустой слот
      // (ключа ещё нет) публикуем всегда: адресовать конверт в него было нечем,
      // а без публикации вход на страницу голосования оставлял бы слот пустым
      // и состав «не собирался» никогда.
      let list: PeerList;
      if (mine.public_key === key.publicKey) {
        list = fetched;
      } else {
        try {
          list = await publishPeerKey(lobbyId, { public_key: key.publicKey });
        } catch (error) {
          if (!(error instanceof ApiError) || error.status !== 409) throw error;
          setState({
            peers: fetched.slots.map(toPeerSlot),
            allPublicKeys: EMPTY_SESSION,
            mySlot: fetched.my_slot,
            missing: [],
            keyConflict: true,
            privateKey: key.privateKey,
            loaded: true,
            error: null,
          });
          return;
        }
      }

      list = withOwnKey(list, fetched.my_slot, key.publicKey);

      const peers = list.slots.map(toPeerSlot);
      const missing = peers.filter((peer) => peer.publicKey === null);
      // Контекст лобби выводится только когда ключи собраны все: у неполного состава
      // маски пар вывести не из чего, а кешировать «половинчатую» соль значило бы
      // молча закешировать нерабочее состояние.
      let allPublicKeys = EMPTY_SESSION;
      if (missing.length === 0) {
        const session = await reuseSession(
          derived.current,
          lobbyId,
          listOfAlternatives,
          peers.map((peer) => peer.publicKey ?? ''),
        );
        derived.current = session;
        allPublicKeys = session.session;
      } else {
        derived.current = null;
      }
      setState({
        peers,
        allPublicKeys,
        mySlot: list.my_slot,
        missing,
        keyConflict: false,
        privateKey: key.privateKey,
        loaded: true,
        error: null,
      });
    } catch (error) {
      setState((previous) => ({ ...previous, loaded: true, error: describeError(error) }));
    } finally {
      inFlight.current = false;
    }
  }, [lobbyId]);

  useEffect(() => {
    if (!enabled) {
      setState(EMPTY);
      return;
    }
    void load();
  }, [enabled, load, nonce]);

  const ready = state.loaded && !state.keyConflict && state.missing.length === 0;

  // Состав слотов только что закрылся: у фонового дозавершителя впервые появилась
  // возможность дослать отложенные строки. Будим его сразу, не дожидаясь тика
  // таймера (у «последнего зашедшего» это единственный шанс отправить за других).
  // Работа идемпотентна и идёт под замком, поэтому лишний пинок безвреден.
  useEffect(() => {
    if (ready) nudgeFinisher();
  }, [ready]);

  // Пока ключи не все собраны, GET — единственный источник правды, поэтому
  // опрос не отключаем никогда; `reload` даёт и кнопку «обновить» руками.
  useInterval(
    () => {
      void load();
    },
    enabled && !ready ? POLL_PEERS_MS : null,
  );

  return {
    ...state,
    ready,
    busy: enabled && !state.loaded,
    reload: () => {
      setNonce((value) => value + 1);
    },
  };
}
