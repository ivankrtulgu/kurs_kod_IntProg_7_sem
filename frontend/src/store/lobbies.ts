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
