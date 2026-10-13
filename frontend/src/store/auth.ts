import { create } from 'zustand';
import { persist } from 'zustand/middleware';

import { login as loginRequest, me, register as registerRequest } from '../api/auth';
import { describeError, setTokenProvider, setUnauthorizedHandler } from '../api/client';
import { useExpertSession } from './expertSession';
import { useLobbiesStore } from './lobbies';
import type { AuthUser } from '../types';

const USERNAME_MIN = 3;
const USERNAME_MAX = 64;
const PASSWORD_MIN = 6;
const PASSWORD_MAX = 128;

export interface AuthState {
  token: string | null;
  user: AuthUser | null;
  /** Токен из localStorage ещё не проверен запросом `GET /auth/me`. */
  verified: boolean;
  pending: boolean;
  error: string | null;
  login(username: string, password: string): Promise<boolean>;
  register(username: string, password: string): Promise<boolean>;
  logout(): void;
  verify(): Promise<void>;
  clearError(): void;
}

function clearSession(): void {
  useAuthStore.setState({ token: null, user: null, verified: true, error: null });
}

export const useAuthStore = create<AuthState>()(
  persist(
    (set, get) => ({
      token: null,
      user: null,
      verified: false,
      pending: false,
      error: null,

      async login(username, password) {
        set({ pending: true, error: null });
        try {
          const response = await loginRequest({ username: username.trim(), password });
          set({
            token: response.access_token,
            user: response.user,
            verified: true,
            pending: false,
            error: null,
          });
          return true;
        } catch (error) {
          set({ pending: false, error: describeError(error) });
          return false;
        }
      },

      async register(username, password) {
        const name = username.trim();
        if (name.length < USERNAME_MIN || name.length > USERNAME_MAX) {
          set({ error: `Имя пользователя: от ${USERNAME_MIN} до ${USERNAME_MAX} символов` });
          return false;
        }
        if (password.length < PASSWORD_MIN || password.length > PASSWORD_MAX) {
          set({ error: `Пароль: от ${PASSWORD_MIN} до ${PASSWORD_MAX} символов` });
          return false;
        }
        set({ pending: true, error: null });
        try {
          const created = await registerRequest({ username: name, password });
          const response = await loginRequest({ username: name, password });
          set({
            token: response.access_token,
            user: response.user ?? { id: created.id, username: created.username, role: created.role },
            verified: true,
            pending: false,
            error: null,
          });
          return true;
        } catch (error) {
          set({ pending: false, error: describeError(error) });
          return false;
        }
      },

      logout() {
        clearSession();
      },

      async verify() {
        if (get().token === null) {
          set({ verified: true, user: null });
          return;
        }
        if (get().verified) return;
        try {
          const user = await me();
          set({ user, verified: true, error: null });
        } catch (error) {
          // 401 уже сбросил сессию через unauthorizedHandler; иначе — показываем текст.
          if (get().token !== null) set({ error: describeError(error) });
        }
      },

      clearError() {
        set({ error: null });
      },
    }),
    {
      name: 'smpc.auth',
      // `verified` намеренно не сохраняется: после перезагрузки токен
      // проверяется заново, чтобы поймать истёкший JWT.
      partialize: (state) => ({ token: state.token, user: state.user }),
      merge: (persisted, current) => {
        const saved = (persisted ?? {}) as Partial<Pick<AuthState, 'token' | 'user'>>;
        return { ...current, token: saved.token ?? null, user: saved.user ?? null, verified: false };
      },
    },
  ),
);

// Клиент читает токен отсюда, а не из localStorage напрямую: один источник правды.
setTokenProvider(() => useAuthStore.getState().token);
setUnauthorizedHandler(() => {
  if (useAuthStore.getState().token !== null) clearSession();
});

/**
 * Смена личности обнуляет всё, что принадлежало прошлому аккаунту.
 *
 * Подписка, а не правка в `logout`: сменить аккаунт можно и повторным входом
 * (без выхода), и восстановлением сессии из localStorage, и отзывом токена на
 * сервере. Единственная точка, через которую проходит ЛЮБАя смена, — сам факт
 * изменения `user.id`, поэтому ловим именно его.
 *
 * Без этого наблюдался баг: войти под вторым аккаунтом в том же браузере и
 * открыть лобби, где уже был первый, — показывался экран «ключ потерян».
 * Причина в том, что `expertSession` живёт в памяти модуля: приватный ключ
 * ПЕРВОГО аккаунта оставался там и выдавался второму как «свой».
 */
let lastUserId: number | null = useAuthStore.getState().user?.id ?? null;
useAuthStore.subscribe((state) => {
  const nextUserId = state.user?.id ?? null;
  if (nextUserId === lastUserId) return;
  lastUserId = nextUserId;
  useExpertSession.getState().clearAll();
  // Список лобби тоже чужая: показывать его новому человеку до перезагрузки
  // нельзя, иначе новый аккаунт увидит лобби предыдущего. Стирается именно
  // список, а не всё состояние: `reset()` обнулил бы `currentLoading` и оставил
  // страницу голосования навсегда на скелетоне.
  useLobbiesStore.getState().clearList();
});
