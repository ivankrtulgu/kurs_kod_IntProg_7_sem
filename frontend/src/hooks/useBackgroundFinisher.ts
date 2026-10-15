/**
 * Фоновое дожатие незавершённых голосований — «зайти раз, проголосовать, выйти».
 *
 * Монтируется один раз на приложение (`AppShell`), поэтому работает на ЛЮБОМ
 * маршруте, а не только на странице голосования. Это и есть смысл: эксперт ушёл
 * на список лобби или перезагрузил вкладку — работа всё равно доедет.
 *
 * ## Почему страница, а не Service Worker
 *
 * Service Worker не переживает закрытие браузера, а собственных «пробуждений» без
 * push-канала у него нет: на `localhost` сеть всегда доступна, поэтому `sync`,
 * `periodicsync` и `message` не дают ни одного события, которого не дал бы обычный
 * таймер страницы. Значит, SW не добавил бы ни одного шанса на дожатие, зато
 * добавил бы риск: апгрейд версии IndexedDB из воркера ломает миграции, которые
 * принадлежат страницам. Итог: максимум возможного здесь — страница, которая
 * дожимает при следующей загрузке ЛЮБОГО маршрута в том же профиле.
 *
 * ## Два прохода за одну вкладку
 *
 * Проход идёт за ВСЕ аккаунты, которыми в этом браузере логинились, а не только за
 * текущий. Первый проход — за того, кто вошёл сейчас (`listPendingLobbies`), второй
 * — за остальных (`listPendingWork` + токены из `store/accountVault`). Так эксперт,
 * проголосовавший тремя аккаунтами подряд, не застревает на «1 / 3»: последний
 * вошедший отправляет строки и за первых двух. См. `finishLobbyForAccount`.
 *
 * ## Триггеры
 *
 * Первый проход — сразу при монтировании (холодный старт, перезагрузка). Дальше —
 * возврат вкладки в видимость, фокус окна, `pageshow` (восстановление из bfcache),
 * явный «пинок» из `utils/finishBus` (когда состав слотов только что закрылся) и
 * таймер на случай, пока вкладка просто открыта. Все они ведут в одну функцию, а
 * она идемпотентна, поэтому дубли безвредны.
 *
 * ## Почему Web Locks
 *
 * Две вкладки на одну и ту же пару (аккаунт, лобби) запечатали бы строку дважды —
 * это разные попарные маски, и сумма по слотам не сошлась бы. Замок
 * `smpc-finisher:<userId>:<id>` сериализует проходы и внутри вкладки, и между
 * вкладками одного origin; `sealOnce` добавляет вторую, независимую линию защиты.
 * Если Web Locks недоступны, работа всё равно идёт — просто без кросс-вкладочной
 * сериализации (её по-прежнему держит `sealOnce` внутри вкладки).
 */

import { useEffect } from 'react';

import { finishLobby, finishLobbyForAccount } from '../components/Voting/finishLobby';
import { listVaultedAccounts } from '../store/accountVault';
import { useAuthStore } from '../store/auth';
import { listPendingLobbies, listPendingWork } from '../store/expertSession';
import { onFinisherNudge } from '../utils/finishBus';

/** Пока вкладка открыта, проверяем лобби не чаще раза в 20 секунд. */
const RUN_EVERY_MS = 20000;

/**
 * Выполнить работу под кросс-вкладочным замком пары «аккаунт + лобби». Если замков
 * нет — без них: корректность внутри вкладки всё равно обеспечена `sealOnce`.
 */
async function withLobbyLock<T>(key: string, work: () => Promise<T>): Promise<T | undefined> {
  const locks: LockManager | undefined = navigator.locks;
  if (locks === undefined) return work();
  return locks.request(`smpc-finisher:${key}`, work);
}

export function useBackgroundFinisher(): void {
  const token = useAuthStore((state) => state.token);
  const userId = useAuthStore((state) => state.user?.id ?? null);

  useEffect(() => {
    if (token === null) return undefined;
    let stopped = false;
    let running = false;

    /** Дожать всё, что осталось за текущего пользователя. */
    const flushOwn = async (): Promise<void> => {
      const ids = await listPendingLobbies();
      for (const lobbyId of ids) {
        if (stopped) return;
        await withLobbyLock(`${String(userId)}:${String(lobbyId)}`, () =>
          finishLobby(lobbyId),
        );
      }
    };

    /**
     * Дожать всё, что осталось за ОСТАЛЬНЫЕ аккаунты браузера.
     *
     * Токены берутся из хранилища, работа — из диска. Аккаунты, которых нет в
     * хранилище (например, база очищена вручную), молча пропускаются: без токена
     * строку в слот не поставить.
     */
    const flushOthers = async (): Promise<void> => {
      if (userId === null) return;
      const accounts = await listVaultedAccounts();
      const tokens = new Map<number, string>();
      for (const account of accounts) {
        if (account.userId !== userId) tokens.set(account.userId, account.token);
      }
      if (tokens.size === 0) return;

      const pending = await listPendingWork();
      for (const work of pending) {
        if (stopped) return;
        if (work.userId === userId) continue;
        const accountToken = tokens.get(work.userId);
        if (accountToken === undefined) continue;
        await withLobbyLock(`${String(work.userId)}:${String(work.lobbyId)}`, () =>
          finishLobbyForAccount(work.userId, accountToken, work.lobbyId),
        );
      }
    };

    const run = async (): Promise<void> => {
      if (running || stopped) return;
      running = true;
      try {
        await flushOwn();
        if (!stopped) await flushOthers();
      } finally {
        running = false;
      }
    };

    void run();

    // Постоянное хранилище: без него браузер вправе вычистить IndexedDB (а с ней —
    // ключ и долю) под давлением места, и дожатие станет невозможным.
    const storage: StorageManager | undefined = navigator.storage;
    if (storage !== undefined && typeof storage.persist === 'function') {
      void storage.persist().catch(() => undefined);
    }

    const onVisible = (): void => {
      if (document.visibilityState === 'visible') void run();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    window.addEventListener('pageshow', onVisible);
    const offNudge = onFinisherNudge(() => {
      void run();
    });
    const timer = window.setInterval(onVisible, RUN_EVERY_MS);

    return () => {
      stopped = true;
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
      window.removeEventListener('pageshow', onVisible);
      offNudge();
      window.clearInterval(timer);
    };
  }, [token, userId]);
}
