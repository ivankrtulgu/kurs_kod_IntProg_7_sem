/**
 * Секретное состояние эксперта, которое **никогда** не покидает память вкладки.
 *
 * Здесь лежат ровно две **секретные** вещи, без которых протокол не работает:
 *
 *  1. Пара ключей ECDH слота. Приватный ключ создан с `extractable = false`,
 *     поэтому его нельзя ни сериализовать, ни отдать в `localStorage`: после
 *     перезагрузки страницы он исчезает безвозвратно, и это не баг, а условие
 *     задачи «индивидуальные оценки физически отсутствуют в БД».
 *  2. Собственные доли `s_{me,me}` по каждой альтернати и по поправке T_k —
 *     те самые доли, которые при запечатывании ушли в `keptShare` и на сервер
 *     не отправлялись. Без них фаза 2 не сойдётся: `A_k = Σ_i s_{i,k}`.
 *
 * Всё прочее в сторе — служебное: отметка `published` (сумма столбца этого слота
 * уже опубликована) и полёты генерации ключа. Цифр оценок в них нет, поэтому
 * «ровно две секретные вещи» выше — про тайники, а не про все поля состояния.
 *
 * Zustand выбран без `persist`: любой middleware хранилища здесь означал бы
 * либо приватный ключ на диске, либо переживание перезагрузки, что в обоих
 * случаях ломает модель угроз. Вместо этого состояние живёт в замыкании модуля
 * и переживает только перемонтирование компонентов внутри одной вкладки —
 * этого достаточно, чтобы двойной mount в StrictMode не сменил ключ.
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
 * Здесь же лежат сами конверты. Это нужно не для удобства, а для корректности
 * повтора: если POST оборвался, повторять отправку нужно **тех же самых байтов**.
 * Перезапечатывание дало бы другое разбиение секрета, и при уже частично
 * записанном на сервере наборе мой `A_k` сложился бы из долей разных разбиений.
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
   * Стереть ВСЁ разом — обязательно при смене аккаунта.
   *
   * Состояние живёт в замыкании модуля и переживает logout, потому что страница
   * не перезагружается. Из-за этого ключ первого аккаунта оставался в памяти и
   * подставлялся второму: `ensureKey` отдавал его как «свой», сервер видел на
   * слоте чужой открытый ключ и отвечал отказом, а человек получал экран «ключ
   * потерян» вместо обычного голосования.
   *
   * Это не только неудобство: приватный ключ одного аккаунта оказывался в
   * контексте сессии другого. Смена личности обязана обнулять и его.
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

    const pending = generateExpertKeyPair()
      .then((pair) => {
        set((state) => ({ keys: { ...state.keys, [lobbyId]: pair } }));
        return pair;
      })
      .finally(() => {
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
   * либо упрётся в серверный барьер, либо задвоит сумму столбца. Отметка живёт в
   * том же замыкании модуля, что и `generating`, поэтому двойной эффект в
   * StrictMode и перемонтирование видят один и тот же факт: уже опубликовано.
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
      // защита от второй генерации для того же слота. Забросив его здесь, мы бы вернули
      // ровно тот баг, о котором предупреждает комментарий выше в `ensureKey`.
      return { keys, sealed, published };
    });
  },
}));
