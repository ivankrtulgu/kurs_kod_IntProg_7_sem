/**
 * Ключи слота эксперта: IndexedDB вместо памяти вкладки.
 *
 * ## Зачем это нужно
 *
 * Приватный ключ создаётся с `extractable = false`, поэтому его нельзя ни
 * прочитать, ни сериализовать в строку. Раньше он жил ТОЛЬКО в памяти модуля, и
 * это ломало обычные действия:
 *
 *   * перезагрузка страницы → ключ исчезал, новый открытый ключ не совпадал с
 *     серверным, и слот запирался навсегда под экраном «ключ потерян»;
 *   * выход и вход в тот же аккаунт → то же самое;
 *   * вторая вкладка на то же лобби → ещё одна пара ключей, тот же тупик.
 *
 * Безнадёжность была в том, что ключ публикуется при ОТКРЫТИИ страницы, а
 * отправлять оценку можно только после того, как опубликованы ключи всех
 * участников. Сменить ключ задним числом нельзя: под прежним уже зашифрованы
 * чужие доли, и они осиротеют.
 *
 * ## Почему IndexedDB, а не localStorage
 *
 * В localStorage кладутся только строки и числа. Объект `CryptoKey` туда не
 * записывается: JSON превращает его в мусор. IndexedDB умеет хранить объекты как
 * есть, через structured clone, и это штатный путь для ключей WebCrypto.
 *
 * Приватность при этом не страдает: ключ остаётся `extractable = false`, то есть
 * прочитать его не может никто — ни страница, ни её скрипты, ни панель
 * разработчика. Его можно только ИСПОЛЬЗОВАТЬ: хранить и применять — можно,
 * извлечь — нельзя.
 *
 * ## Разделение по аккаунтам
 *
 * Запись лежит под ключом `<userId>:<lobbyId>`, поэтому чужие ключи не видны
 * никогда. Побочный плюс: смена аккаунта больше не требует ничего стирать — у
 * первого человека ключи остаются на месте, и вернувшись под своим именем, он
 * продолжит сессию, а не начнёт заново.
 *
 * ## Почему это не полноценная защита
 *
 * `extractable = false` защищает от ЧТЕНИЯ, но не от кода, который уже
 * исполняется на странице: он может пользоваться ключом, пока вкладка открыта.
 * Это ограничение WebCrypto в целом, и от него не защищает ни IndexedDB, ни
 * что-либо ещё — только HTTPS и отсутствие посторонних скриптов.
 */

import { create } from 'zustand';

import { generateExpertKeyPair } from '../smpc/crypto';
import type { ShareBlob, TieShareBlob } from '../types';

/** Пара ключей слота. `publicKey` уходит на сервер, `privateKey` — никогда. */
export interface ExpertKey {
  publicKey: string;
  privateKey: CryptoKey;
}

/**
 * Результат фазы 1, который обязан пережить ремонтирование: целочисленные
 * значения уже зашифрованы по чужим слотам, изменять их позже нельзя.
 *
 * Держится только в памяти: конверты после отправки повторять не нужно.
 */
export interface SealedVote {
  mySlot: number;
  /** `keptValues[j] = s_{me,me}[j]` — своя доля по альтернативе j. */
  keptValues: number[];
  /** Своя доля поправки T_k; null, если ничьих в голосе нет. */
  keptT: number | null;
  alternatives: number;
  /** Конверты, отправленные чужим слотам: для повторной отправки тех же байтов. */
  blobs: ShareBlob[];
  tBlobs: TieShareBlob[];
}

// ─────────────────────────────────────────────────────────────────────────────
// IndexedDB
// ─────────────────────────────────────────────────────────────────────────────

const DB_NAME = 'smpc-expert-session';
const DB_VERSION = 1;
const STORE = 'keypairs';

/**
 * Идентификатор текущего пользователя.
 *
 * Ставится из `store/auth`, который импортирует этот модуль, поэтому обратного
 * импорта быть не может — получился бы цикл. Значение просто передаётся сверху,
 * тем же приёмом, что и токен в `api/client`.
 */
let sessionUserId: number | null = null;

export function setSessionUserId(userId: number | null): void {
  sessionUserId = userId;
}

/**
 * Идентификатор записи. Аккаунт входит в ключ намеренно: ключи разных людей не
 * должны пересекаться даже на одном устройстве.
 *
 * Без известного пользователя возвращается `null`, и тогда работает только память —
 * то есть поведение не хуже прежнего, просто без переживания перезагрузки.
 */
function recordKey(lobbyId: number): string | null {
  if (sessionUserId === null) return null;
  return `${String(sessionUserId)}:${String(lobbyId)}`;
}

/**
 * Потолок ожидания хранилища.
 *
 * Запрос в IndexedDB способен не завершиться НИ успехом, НИ ошибкой — например,
 * если вкладку в этот момент переводят в фон или блокируют. Тогда промис выше
 * не сработает никогда, `ensureKey` не вернётся, и страница голосования навсегда
 * останется на скелонете. Поэтому любое ожидание ограничено по времени: не
 * дождались — работаем как раньше, только в памяти.
 */
const STORE_TIMEOUT_MS = 3000;

function withTimeout<T>(work: Promise<T>, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const finish = (value: T) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const timer = window.setTimeout(() => finish(fallback), STORE_TIMEOUT_MS);
    work.then(
      (value) => {
        window.clearTimeout(timer);
        finish(value);
      },
      () => {
        window.clearTimeout(timer);
        finish(fallback);
      },
    );
  });
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB недоступна'));
    request.onblocked = () => reject(new Error('IndexedDB заблокирована другой вкладкой'));
  });
}

async function readStored(key: string): Promise<ExpertKey | undefined> {
  // Таймаут оборачивает ВСЮ операцию, включая `openDatabase`: открытие базы тоже
  // умеет не завершиться (например, её держит другая вкладка), и ограничение
  // только на запрос оставило бы именно эту точку способной зависнуть навсегда.
  const work = (async (): Promise<ExpertKey | undefined> => {
    const db = await openDatabase();
    return new Promise<ExpertKey | undefined>((resolve) => {
      const get = db.transaction(STORE, 'readonly').objectStore(STORE).get(key);
      get.onsuccess = () => resolve(get.result as ExpertKey | undefined);
      get.onerror = () => resolve(undefined);
    });
  })().catch(() => undefined);
  return withTimeout(work, undefined);
}

async function writeStored(key: string, value: ExpertKey): Promise<void> {
  const work = (async (): Promise<void> => {
    const db = await openDatabase();
    await new Promise<void>((resolve) => {
      const put = db.transaction(STORE, 'readwrite').objectStore(STORE).put(value, key);
      put.onsuccess = () => resolve();
      put.onerror = () => resolve();
    });
  })().catch(() => undefined);
  await withTimeout(work, undefined);
}

async function deleteStored(key: string): Promise<void> {
  const work = (async (): Promise<void> => {
    const db = await openDatabase();
    await new Promise<void>((resolve) => {
      const del = db.transaction(STORE, 'readwrite').objectStore(STORE).delete(key);
      del.onsuccess = () => resolve();
      del.onerror = () => resolve();
    });
  })().catch(() => undefined);
  await withTimeout(work, undefined);
}

export interface ExpertSessionState {
  keys: Record<number, ExpertKey>;
  sealed: Record<number, SealedVote>;
  /** Слоты, чья сумма столбца уже опубликована в этой вкладке. */
  published: Record<number, true>;
  /** Полёты `generateExpertKeyPair`, чтобы параллельные вызовы не разошлись. */
  generating: Record<number, Promise<ExpertKey>>;
  ensureKey(lobbyId: number): Promise<ExpertKey>;
  peekKey(lobbyId: number): ExpertKey | undefined;
  rememberSealed(lobbyId: number, sealed: SealedVote): void;
  peekSealed(lobbyId: number): SealedVote | undefined;
  markPublished(lobbyId: number): void;
  peekPublished(lobbyId: number): boolean;
  forget(lobbyId: number): void;
  /**
   * Стереть ТОЛЬКО память вкладки.
   *
   * Записи в IndexedDB не трогаются: они принадлежат конкретному аккаунту, и их
   * стирание означало бы, что человек вернётся под своим же именем — и снова
   * упрётся в «ключ потерян».
   */
  clearAll(): void;
}

/** Слот не может быть вне диапазона, но лобби могло закрыться между экранами. */
function assertLobbyId(lobbyId: number): void {
  if (!Number.isInteger(lobbyId) || lobbyId < 0) {
    throw new Error(`некорректный lobby_id в хранилище сессии: ${String(lobbyId)}`);
  }
}

export const useExpertSession = create<ExpertSessionState>()((set, get) => ({
  keys: {},
  sealed: {},
  published: {},
  generating: {},

  async ensureKey(lobbyId) {
    assertLobbyId(lobbyId);
    const ready = get().keys[lobbyId];
    if (ready !== undefined) return ready;

    // Второй вызов (StrictMode, переходы) обязан дождаться той же генерации,
    // иначе на сервер уедут два разных публичных ключа для одного слота.
    const inflight = get().generating[lobbyId];
    if (inflight !== undefined) return inflight;

    const record = recordKey(lobbyId);
    const pending = (async (): Promise<ExpertKey> => {
      // Сначала диск: после перезагрузки вкладки память пуста, но пара там уже
      // лежит. Опубликованный серверу ключ и найденный здесь обязаны совпасть,
      // иначе получился бы ровно тот самый тупик с «ключ потерян».
      if (record !== null) {
        const stored = await readStored(record);
        if (stored !== undefined) {
          set((state) => ({ keys: { ...state.keys, [lobbyId]: stored } }));
          return stored;
        }
      }
      const pair = await generateExpertKeyPair();
      set((state) => ({ keys: { ...state.keys, [lobbyId]: pair } }));
      if (record !== null) await writeStored(record, pair);
      return pair;
    })().finally(() => {
      set((state) => {
        const generating = { ...state.generating };
        delete generating[lobbyId];
        return { generating };
      });
    });

    set((state) => ({ generating: { ...state.generating, [lobbyId]: pending } }));
    return pending;
  },

  peekKey(lobbyId) {
    return get().keys[lobbyId];
  },

  rememberSealed(lobbyId, sealed) {
    assertLobbyId(lobbyId);
    set((state) => ({ sealed: { ...state.sealed, [lobbyId]: sealed } }));
  },

  peekSealed(lobbyId) {
    return get().sealed[lobbyId];
  },

  /**
   * Фаза 2 обязана случиться ровно один раз на слот: повторная публикация `A_k`
   * либо упрётся в серверный барьер, либо задвоит сумму столбца.
   */
  markPublished(lobbyId) {
    assertLobbyId(lobbyId);
    set((state) => ({ published: { ...state.published, [lobbyId]: true } }));
  },

  peekPublished(lobbyId) {
    assertLobbyId(lobbyId);
    return get().published[lobbyId] === true;
  },

  clearAll() {
    set({ keys: {}, sealed: {}, published: {}, generating: {} });
  },

  forget(lobbyId) {
    assertLobbyId(lobbyId);
    // Забыть слот = больше никогда в него не возвращаться, поэтому запись
    // удаляется по-настоящему. Иначе следующий заход подхватил бы тот же ключ,
    // который человек только что счёл потерянным.
    const record = recordKey(lobbyId);
    if (record !== null) void deleteStored(record);
    set((state) => {
      const keys = { ...state.keys };
      const sealed = { ...state.sealed };
      const published = { ...state.published };
      delete keys[lobbyId];
      delete sealed[lobbyId];
      // Отметку фазы 2 сбрасываем обязательно: вернувшись в лобби, эксперт должен
      // заново решить, публиковать ли `A_k`, а не молча унаследовать прошлый ответ.
      delete published[lobbyId];
      // `generating` намеренно не трогаем: пока генерация в полёте, полёт — единственная
      // защита от второй генерации для того же слота.
      return { keys, sealed, published };
    });
  },
}));