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
 * ## Триггеры
 *
 * Первый проход — сразу при монтировании (холодный старт, перезагрузка). Дальше —
 * возврат вкладки в видимость, фокус окна, `pageshow` (восстановление из bfcache)
 * и таймер на случай, пока вкладка просто открыта. Все они ведут в одну функцию,
 * а она идемпотентна, поэтому дубли безвредны.
 *
 * ## Почему Web Locks
 *
 * Две вкладки одного аккаунта на одну и ту же лобби запечатали бы строку дважды —
 * это разные попарные маски, и сумма по слотам не сошлась бы. Замок
 * `smpc-finisher:<id>` сериализует проходы и внутри вкладки, и между вкладками
 * одного origin; `sealOnce` добавляет вторую, независимую линию защиты. Если Web
 * Locks недоступны, работа всё равно идёт — просто без кросс-вкладочной
 * сериализации (её по-прежнему держит `sealOnce` внутри вкладки).
 */

import { useEffect } from 'react';

import { finishLobby } from '../components/Voting/finishLobby';
import { useAuthStore } from '../store/auth';
import { listPendingLobbies } from '../store/expertSession';

/** Пока вкладка открыта, проверяем лобби не чаще раза в 20 секунд. */
const RUN_EVERY_MS = 20000;

/**
 * Выполнить работу под кросс-вкладочным замком лобби. Если замков нет — без них:
 * корректность внутри вкладки всё равно обеспечена `sealOnce`.
 */
async function withLobbyLock<T>(lobbyId: number, work: () => Promise<T>): Promise<T | undefined> {
  const locks: LockManager | undefined = navigator.locks;
  if (locks === undefined) return work();
  return locks.request(`smpc-finisher:${String(lobbyId)}`, work);
}

export function useBackgroundFinisher(): void {
  const token = useAuthStore((state) => state.token);

  useEffect(() => {
    if (token === null) return undefined;
    let stopped = false;
    let running = false;

    const run = async (): Promise<void> => {
      if (running || stopped) return;
      running = true;
      try {
        const ids = await listPendingLobbies();
        for (const lobbyId of ids) {
          if (stopped) return;
          await withLobbyLock(lobbyId, () => finishLobby(lobbyId));
        }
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
    const timer = window.setInterval(onVisible, RUN_EVERY_MS);

    return () => {
      stopped = true;
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
      window.removeEventListener('pageshow', onVisible);
      window.clearInterval(timer);
    };
  }, [token]);
}
