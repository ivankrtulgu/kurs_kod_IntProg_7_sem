import { create } from 'zustand';

import { describeError, ApiError } from '../api/client';
import { listLobbies, getLobby } from '../api/lobbies';
import type { LobbyDetail, LobbySummary } from '../types';

export interface AccessError {
  status: number;
  message: string;
}

export interface LobbiesState {
  lobbies: LobbySummary[];
  listLoading: boolean;
  listError: string | null;

  current: LobbyDetail | null;
  currentLoading: boolean;
  /** 403/404 при загрузке лобби — рендерим аккуратный экран отказа, а не краш. */
  accessError: AccessError | null;

  fetchLobbies(): Promise<void>;
  fetchLobby(lobbyId: number): Promise<void>;
  setCurrent(lobby: LobbyDetail | null): void;
  /**
   * Стереть список лобби при смене аккаунта.
   *
   * Отдельный метод, а не общий `reset()`, потому что `reset()` обнуляет ещё и
   * `currentLoading`. Он звонится из подписки на смену пользователя, то есть
   * может сработать уже после того, как страница голосования начала грузить
   * лобби: флаг становился `false` при `current === null`, и страница навсегда
   * оставалась на скелетоне, не доходя ни до формы, ни до отказа.
   *
   * Здесь трогается ТОЛЬКО список — он всё равно перезапрашивается при монтировании
   * страницы лобби.
   */
  clearList(): void;
  reset(): void;
}

export const useLobbiesStore = create<LobbiesState>()((set) => ({
  lobbies: [],
  listLoading: false,
  listError: null,

  current: null,
  currentLoading: false,
  accessError: null,

  async fetchLobbies() {
    set({ listLoading: true, listError: null });
    try {
      const lobbies = await listLobbies();
      set({ lobbies, listLoading: false, listError: null });
    } catch (error) {
      set({ lobbies: [], listLoading: false, listError: describeError(error) });
    }
  },

  async fetchLobby(lobbyId) {
    set({ currentLoading: true, accessError: null });
    try {
      const lobby = await getLobby(lobbyId);
      set({ current: lobby, currentLoading: false, accessError: null });
    } catch (error) {
      const status = error instanceof ApiError ? error.status : -1;
      set({
        current: null,
        currentLoading: false,
        accessError: { status, message: describeError(error) },
      });
    }
  },

  setCurrent(lobby) {
    set({ current: lobby, currentLoading: false, accessError: null });
  },

  clearList() {
    set({ lobbies: [], listLoading: false, listError: null });
  },

  reset() {
    set({
      lobbies: [],
      listLoading: false,
      listError: null,
      current: null,
      currentLoading: false,
      accessError: null,
    });
  },
}));
