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
import type { ShareBlob, TieShareBlob, VoteDraft } from '../types';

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
/**
 * Версия обязана расти вместе с составом хранилищ.
 *
 * Здесь была ошибка, из-за которой фаза 2 не возобновлялась после закрытия
 * вкладки: хранилище `sealed` добавили, а версию оставили `1`. У браузера, где
 * база уже создана версией 1, открытие той же версии не запускает
 * `onupgradeneeded`, поэтому `sealed` не появлялось, запись доли молча падала, и
 * лобби навсегда оставалось с полным «3 / 3», но без итога. Ключи при этом
 * переживали перезагрузку — `keypairs` существовало с самого начала.
 *
 * Версия 3 — то же правило и та же цена: добавлено хранилище `drafts`. Оно
 * платформенно независимо от ключей и долей, но правило про версию от этого не
 * мягче: черновик, записанный в базу версии 2, не появился бы у браузера, у
 * которого база уже заложена, и ранжирование «пока остальные не подключились»
 * пришлось бы делать заново.
 */
const DB_VERSION = 3;
const STORE = 'keypairs';
/** Запечатанные доли фазы 1. Отдельное хранилище, потому что структура другая. */
const SEALED_STORE = 'sealed';
/**
 * Черновик оценки, сделанный **до** того, как все участники опубликовали ключи.
 *
 * Шифровать раньше нельзя: каждой доле нужен открытый ключ слота-адресата, а их
 * ещё нет. Но откладывать сам выбор до прихода остальных было бы глупо, поэтому
 * черновик лежит на диске, а запечатывание и отправка досчитываются сами, когда
 * состав закрылся. Человек уходит со страницы независимо от того, пришли ли уже
 * остальные — и ему не нужно никуда возвращаться, чтобы дожать фазу.
 */
const DRAFTS_STORE = 'drafts';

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
      if (!db.objectStoreNames.contains(SEALED_STORE)) db.createObjectStore(SEALED_STORE);
      if (!db.objectStoreNames.contains(DRAFTS_STORE)) db.createObjectStore(DRAFTS_STORE);
      console.info('[сессия] база обновлена до версии', DB_VERSION);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      console.error('[сессия] база не открылась:', request.error);
      reject(request.error ?? new Error('IndexedDB недоступна'));
    };
    request.onblocked = () => {
      // Обновление базы блокируется, если её держит ОТКРЫТАЯ старая вкладка.
      // Это молчаливо ломает сохранение доли — поэтому кричим в консоль.
      console.error('[сессия] ОБНОВЛЕНИЕ БАЗЫ ЗАБЛОКИРОВАНО. Закройте все вкладки приложения.');
      reject(new Error('IndexedDB заблокирована другой вкладкой'));
    };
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

/**
 * Запечатанная доля фазы 1, сохранённая на диск.
 *
 * Зачем: фаза 2 (расшифровка своего ящика и публикация суммы столбца) живёт в
 * браузере эксперта. Закрыл вкладку или переключился на другого пользователя —
 * фаза 2 не выполнилась, и лобби осталось незавершённым навсегда, хотя все трое
 * отправили доли и счётчик показывал «3 / 3».
 *
 * Сохранив долю рядом с парой ключей, вернувшийся эксперт доделает фазу 2 сам:
 * ключ и доля лежат на диске, а приватный ключ остаётся `extractable = false`,
 * то есть читать его по-прежнему нельзя — можно только применить.
 *
 * Что это НЕ решает: если участник не вернётся никогда, его сумму столбца не
 * посчитает никто. Расшифровать его ящик без него не способен и сервер.
 */
async function readSealed(key: string): Promise<SealedVote | undefined> {
  const work = (async (): Promise<SealedVote | undefined> => {
    const db = await openDatabase();
    return new Promise<SealedVote | undefined>((resolve) => {
      const get = db.transaction(SEALED_STORE, 'readonly').objectStore(SEALED_STORE).get(key);
      get.onsuccess = () => resolve(get.result as SealedVote | undefined);
      get.onerror = () => resolve(undefined);
    });
  })().catch(() => undefined);
  return withTimeout(work, undefined);
}

async function writeSealed(key: string, value: SealedVote): Promise<void> {
  const work = (async (): Promise<void> => {
    const db = await openDatabase();
    if (!db.objectStoreNames.contains(SEALED_STORE)) {
      console.error(`[сессия] хранилища «${SEALED_STORE}» нет в базе — доля НЕ сохранена`);
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const put = db.transaction(SEALED_STORE, 'readwrite').objectStore(SEALED_STORE).put(value, key);
      put.onsuccess = () => {
        console.info(`[сессия] доля сохранена: ${key}`);
        resolve();
      };
      put.onerror = () => reject(put.error ?? new Error('запись доли не удалась'));
    });
  })().catch((error: unknown) => {
    console.error(`[сессия] доля НЕ сохранена (${key}):`, error);
  });
  await withTimeout(work, undefined);
}

async function deleteSealed(key: string): Promise<void> {
  const work = (async (): Promise<void> => {
    const db = await openDatabase();
    await new Promise<void>((resolve) => {
      const del = db.transaction(SEALED_STORE, 'readwrite').objectStore(SEALED_STORE).delete(key);
      del.onsuccess = () => resolve();
      del.onerror = () => resolve();
    });
  })().catch(() => undefined);
  await withTimeout(work, undefined);
}

/**
 * Черновик оценки на диске.
 *
 * Это не «свёрнутая форма», а условие, при котором голосование можно начать, пока
 * остальные ещё не зашли. Единственное отличие от `sealed`: черновик ни на что
 * не давит и его можно заменить — он зашифруется в доли только один раз, когда
 * появятся ключи всех слотов, и будет удалён сразу после успешной отправки.
 */
async function readDraft(key: string): Promise<VoteDraft | undefined> {
  const work = (async (): Promise<VoteDraft | undefined> => {
    const db = await openDatabase();
    if (!db.objectStoreNames.contains(DRAFTS_STORE)) return undefined;
    return new Promise<VoteDraft | undefined>((resolve) => {
      const get = db.transaction(DRAFTS_STORE, 'readonly').objectStore(DRAFTS_STORE).get(key);
      get.onsuccess = () => resolve(get.result as VoteDraft | undefined);
      get.onerror = () => resolve(undefined);
    });
  })().catch(() => undefined);
  return withTimeout(work, undefined);
}

async function writeDraft(key: string, value: VoteDraft): Promise<void> {
  const work = (async (): Promise<void> => {
    const db = await openDatabase();
    if (!db.objectStoreNames.contains(DRAFTS_STORE)) {
      console.error(`[сессия] хранилища «${DRAFTS_STORE}» нет в базе — черновик НЕ сохранён`);
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const put = db.transaction(DRAFTS_STORE, 'readwrite').objectStore(DRAFTS_STORE).put(value, key);
      put.onsuccess = () => {
        console.info(`[сессия] черновик сохранён: ${key}`);
        resolve();
      };
      put.onerror = () => reject(put.error ?? new Error('запись черновика не удалась'));
    });
  })().catch((error: unknown) => {
    console.error(`[сессия] черновик НЕ сохранён (${key}):`, error);
  });
  await withTimeout(work, undefined);
}

/**
 * Стереть черновик **после** того, как оценка ушла на сервер.
 *
 * Пустой досрочный возврат закрывает реальную дыру: черновик остался бы на диске
 * и при следующем заходе «подсказал бы» старую оценку уже принявшему голос
 * эксперту, заменив ему запись, которую поменять нельзя.
 */
async function deleteDraft(key: string): Promise<void> {
  const work = (async (): Promise<void> => {
    const db = await openDatabase();
    if (!db.objectStoreNames.contains(DRAFTS_STORE)) return;
    await new Promise<void>((resolve) => {
      const del = db.transaction(DRAFTS_STORE, 'readwrite').objectStore(DRAFTS_STORE).delete(key);
      del.onsuccess = () => resolve();
      del.onerror = () => resolve();
    });
  })().catch(() => undefined);
  await withTimeout(work, undefined);
}

export interface ExpertSessionState {
  keys: Record<number, ExpertKey>;
  sealed: Record<number, SealedVote>;
  /** Черновики, ждущие ключей всех слотов. `null` не бывает: есть либо пусто. */
  drafts: Record<number, VoteDraft>;
  /** Слоты, чья сумма столбца уже опубликована в этой вкладке. */
  published: Record<number, true>;
  /** Полёты `generateExpertKeyPair`, чтобы параллельные вызовы не разошлись. */
  generating: Record<number, Promise<ExpertKey>>;
  /**
   * Полёты запечатывания. Один и тот же слот может запечатать сразу несколько
   * независимых путей: экран голосования и фоновый дозавершитель. Без единого
   * полёта каждый сделал бы своё разбиение секрета, и `A_k` сошёлся бы из долей
   * РАЗНЫХ разбиений — то есть дал бы неверный итог молча.
   */
  sealing: Record<number, Promise<SealedVote>>;
  ensureKey(lobbyId: number): Promise<ExpertKey>;
  peekKey(lobbyId: number): ExpertKey | undefined;
  /**
   * Запечатать голос ровно один раз на слот, независимо от числа вызывающих.
   *
   * Если доля уже запечатана (память или диск) — возвращается она же, а `factory`
   * не вызывается вовсе. Пока завод в полёте, все последующие вызовы получают его
   * промис. Это и есть гарантия корректности: повторная отправка обязана уйти тем
   * же разбиением секрета, иначе сервер сложит несопоставимые доли.
   *
   * Запись на диск ДОЖИДАЕТСЯ завершения — та же причина, что у `rememberSealed`.
   */
  sealOnce(lobbyId: number, factory: () => Promise<SealedVote>): Promise<SealedVote>;
  /**
   * Возвращает промис, а не «выстрелил и забыл»: доля обязана оказаться на
   * диске ДО ухода со страницы. Иначе переключение аккаунта или закрытие
   * вкладки обрывает запись, и вернувшийся эксперт не может досчитать свой `A_k`
   * — лобби навсегда остаётся с полным «3 / 3» и ответами «1 из 3».
   */
  rememberSealed(lobbyId: number, sealed: SealedVote): Promise<void>;
  peekSealed(lobbyId: number): SealedVote | undefined;
  /** Поднять сохранённую долю с диска — нужно для возобновления фазы 2. */
  restoreSealed(lobbyId: number): Promise<SealedVote | undefined>;
  /**
   * Запомнить черновик и дождаться записи на диске: без ожидания переключение
   * аккаунта обрывает сохранение, и человек вернулся бы в незаполненную форму.
   */
  rememberDraft(lobbyId: number, draft: VoteDraft): Promise<void>;
  peekDraft(lobbyId: number): VoteDraft | undefined;
  restoreDraft(lobbyId: number): Promise<VoteDraft | undefined>;
  /** Стереть черновик после того, как оценка реально ушла на сервер. */
  dropDraft(lobbyId: number): Promise<void>;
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
  drafts: {},
  published: {},
  generating: {},
  sealing: {},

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

  async rememberSealed(lobbyId, sealed) {
    assertLobbyId(lobbyId);
    set((state) => ({ sealed: { ...state.sealed, [lobbyId]: sealed } }));
    // Запись ДОЖИДАЕТСЯ завершения: см. комментарий в интерфейсе.
    const record = recordKey(lobbyId);
    if (record !== null) await writeSealed(record, sealed);
  },

  async restoreSealed(lobbyId) {
    assertLobbyId(lobbyId);
    const present = get().sealed[lobbyId];
    if (present !== undefined) return present;
    const record = recordKey(lobbyId);
    if (record === null) {
      console.warn('[сессия] идентификатор аккаунта неизвестен — доля не поднята');
      return undefined;
    }
    const stored = await readSealed(record);
    if (stored === undefined) {
      console.warn(`[сессия] доли на диске нет: ${record}`);
      return undefined;
    }
    console.info(`[сессия] доля поднята с диска: ${record}`);
    set((state) => ({ sealed: { ...state.sealed, [lobbyId]: stored } }));
    return stored;
  },

  peekSealed(lobbyId) {
    return get().sealed[lobbyId];
  },

  async sealOnce(lobbyId, factory) {
    assertLobbyId(lobbyId);
    const ready = get().sealed[lobbyId];
    if (ready !== undefined) return ready;

    const inflight = get().sealing[lobbyId];
    if (inflight !== undefined) return inflight;

    // Запись фиксируется ДО запуска завода: смена аккаунта в момент запечатывания
    // не должна увести долю в чужую запись — `recordKey` читает текущего пользователя.
    const record = recordKey(lobbyId);
    const pending = (async (): Promise<SealedVote> => {
      const sealed = await factory();
      set((state) => ({ sealed: { ...state.sealed, [lobbyId]: sealed } }));
      if (record !== null) await writeSealed(record, sealed);
      return sealed;
    })().finally(() => {
      set((state) => {
        const sealing = { ...state.sealing };
        delete sealing[lobbyId];
        return { sealing };
      });
    });

    set((state) => ({ sealing: { ...state.sealing, [lobbyId]: pending } }));
    return pending;
  },

  async rememberDraft(lobbyId, draft) {
    assertLobbyId(lobbyId);
    set((state) => ({ drafts: { ...state.drafts, [lobbyId]: draft } }));
    // Запись дожидается диска — та же причина, что и у `rememberSealed`.
    const record = recordKey(lobbyId);
    if (record !== null) await writeDraft(record, draft);
  },

  peekDraft(lobbyId) {
    return get().drafts[lobbyId];
  },

  async restoreDraft(lobbyId) {
    assertLobbyId(lobbyId);
    const present = get().drafts[lobbyId];
    if (present !== undefined) return present;
    const record = recordKey(lobbyId);
    if (record === null) return undefined;
    const stored = await readDraft(record);
    if (stored === undefined) return undefined;
    console.info(`[сессия] черновик поднят с диска: ${record}`);
    set((state) => ({ drafts: { ...state.drafts, [lobbyId]: stored } }));
    return stored;
  },

  async dropDraft(lobbyId) {
    assertLobbyId(lobbyId);
    set((state) => {
      const drafts = { ...state.drafts };
      delete drafts[lobbyId];
      return { drafts };
    });
    const record = recordKey(lobbyId);
    if (record !== null) await deleteDraft(record);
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
    set({ keys: {}, sealed: {}, drafts: {}, published: {}, generating: {}, sealing: {} });
  },

  forget(lobbyId) {
    assertLobbyId(lobbyId);
    // Забыть слот = больше никогда в него не возвращаться, поэтому запись
    // удаляется по-настоящему. Иначе следующий заход подхватил бы тот же ключ,
    // который человек только что счёл потерянным.
    const record = recordKey(lobbyId);
    if (record !== null) {
      void deleteStored(record);
      void deleteSealed(record);
      void deleteDraft(record);
    }
    set((state) => {
      const keys = { ...state.keys };
      const sealed = { ...state.sealed };
      const drafts = { ...state.drafts };
      const published = { ...state.published };
      delete keys[lobbyId];
      delete sealed[lobbyId];
      delete drafts[lobbyId];
      // Отметку фазы 2 сбрасываем обязательно: вернувшись в лобби, эксперт должен
      // заново решить, публиковать ли `A_k`, а не молча унаследовать прошлый ответ.
      delete published[lobbyId];
      // `generating` намеренно не трогаем: пока генерация в полёте, полёт — единственная
      // защита от второй генерации для того же слота.
      return { keys, sealed, drafts, published };
    });
  },
}));

/**
 * Все ключи записей одного хранилища. Нужны ровно затем, чтобы найти лобби, в
 * которых у этого аккаунта осталась незавершённая работа.
 *
 * Ошибка и таймаут одинаково дают пустой список: «не смог прочитать» обязано
 * значить «нечего дожимать», а не «урони фон». Поэтому фон никогда не шумит
 * ошибками в интерфейс.
 */
async function readStoreKeys(store: string): Promise<string[]> {
  const work = (async (): Promise<string[]> => {
    const db = await openDatabase();
    if (!db.objectStoreNames.contains(store)) return [];
    return new Promise<string[]>((resolve) => {
      const request = db.transaction(store, 'readonly').objectStore(store).getAllKeys();
      request.onsuccess = () => resolve(request.result.map((key) => String(key)));
      request.onerror = () => resolve([]);
    });
  })().catch(() => []);
  return withTimeout(work, []);
}

/**
 * Лобби, в которых у текущего аккаунта осталась незавершённая работа: лежит либо
 * черновик, либо запечатанная доля.
 *
 * Это и есть весь «куда смотреть» фонового дозавершителя. Лобби, куда человек ещё
 * не заходил, сюда не попадают вовсе, поэтому ни одного лишнего запроса и ни одной
 * лишней публикации не происходит.
 */
export async function listPendingLobbies(): Promise<number[]> {
  if (sessionUserId === null) return [];
  const prefix = `${String(sessionUserId)}:`;
  const keys = [
    ...(await readStoreKeys(SEALED_STORE)),
    ...(await readStoreKeys(DRAFTS_STORE)),
  ];
  const ids = new Set<number>();
  for (const key of keys) {
    if (!key.startsWith(prefix)) continue;
    const lobbyId = Number(key.slice(prefix.length));
    if (Number.isInteger(lobbyId) && lobbyId >= 0) ids.add(lobbyId);
  }
  return [...ids];
}