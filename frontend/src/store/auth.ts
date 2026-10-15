import { create } from 'zustand';
import { persist } from 'zustand/middleware';

import { login as loginRequest, me, register as registerRequest } from '../api/auth';
import { describeError, setTokenProvider, setUnauthorizedHandler } from '../api/client';
import { rememberAccountToken } from './accountVault';
import { useExpertSession, setSessionUserId } from './expertSession';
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

/**
 * Отдать токен вошедшего аккаунта в хранилище `store/accountVault`.
 *
 * Зачем: фоновый дозавершитель обязан уметь отправить строку за аккаунт, который
 * прямо сейчас НЕ активен (см. `finishLobbyForAccount`), а для POST нужен его
 * токен. Без этого вкладка с тремя последовательными входами застревала бы на
 * «1 / 3».
 *
 * Best-effort: сохранение вспомогательное, и его сбой не имеет права ломать вход.
 */
function vaultSession(state: Pick<AuthState, 'token' | 'user'>): void {
  if (state.token === null || state.user === null) return;
  void rememberAccountToken({
    userId: state.user.id,
    username: state.user.username,
    token: state.token,
  }).catch(() => undefined);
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
          vaultSession(get());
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
          vaultSession(get());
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
          // Токен мог пережить перезагрузку, а хранилище — нет: досылаем и здесь.
          vaultSession(get());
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
 * Хранилище ключей привязано к аккаунту, поэтому единственное, что нужно делать
 * при смене пользователя, — сообщить новый `user.id`. Записи прежнего человека
 * остаются на месте нетронутыми: вернувшись под своим именем, он продолжит
 * сессию с тем же ключом, а не упрётся в «ключ потерян».
 *
 * Именно это и было источником повторяющихся жалоб. Раньше смена аккаунта
 * стирала ключи, после чего новый ключ не совпадал с уже опубликованным, и
 * страница показывала «ключ потерян» — причём даже когда человек ничего ещё не
 * отправил и подменить ключ было безопасно.
 */
setSessionUserId(useAuthStore.getState().user?.id ?? null);

/**
 * Аккаунт, оживший из localStorage после перезагрузки, тоже должен попасть в
 * хранилище: иначе фон смог бы дожать только за него, но не за тех, кем вошли
 * раньше в этой вкладке. Повторная запись безвредна.
 */
vaultSession(useAuthStore.getState());

/**
 * Подписка вызывается на КАЖДОЕ изменение состояния, а оно меняется часто:
 * `pending`, `error`, `verified` при входе. Поэтому реагировать на все события
 * нельзя — список лобби стирался бы постоянно, и страница то и дело теряла
 * отметки «кто принял приглашение, кто ещё нет». Отслеживается только смена
 * самого `user.id`, то есть настоящая смена человека.
 */
let lastUserId: number | null = useAuthStore.getState().user?.id ?? null;

useAuthStore.subscribe((state) => {
  const nextUserId = state.user?.id ?? null;
  setSessionUserId(nextUserId);
  if (nextUserId === lastUserId) return;
  lastUserId = nextUserId;
  // Кэш в памяти НЕ разделён по аккаунтам, в отличие от IndexedDB: `ensureKey`
  // смотрит сначала в память и отдаёт ключ, кому бы он ни принадлежал. Без
  // очистки человек, вошедший под другим именем, получил бы в руки ключ
  // предыдущего и упёрся в отказ сервера. Записи в IndexedDB при этом остаются:
  // прежний человек вернётся под своим именем и восстановит свою пару оттуда.
  useExpertSession.getState().clearAll();
  // Список лобби принадлежит прежнему человеку: показывать его новому нельзя.
  // Стирается именно список, а не всё состояние: `reset()` обнулил бы
  // `currentLoading` и оставил страницу голосования навсегда на скелетоне.
  useLobbiesStore.getState().clearList();
});
