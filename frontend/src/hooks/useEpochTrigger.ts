/**
 * Одноразовый вызов действия при смене счётчика эпохи.
 *
 * Канал обновлений не передаёт данных — только сигнал «перечитай»:
 * `peers_updated` и `shares_locked` увеличивают свой счётчик, а источником
 * правды остаётся HTTP-эндпоинт. Хук превращает такой сигнал ровно в один вызов
 * `action` и молчит на первом рендере, иначе он сработал бы сам на себя при
 * монтировании.
 *
 * `action` хранится в ref, поэтому его новая идентичность (у `usePeers` `reload`
 * пересоздаётся на каждом рендере) не перезапускает эффект и не превращает
 * счётчик в бесконечный цикл.
 */
import { useEffect, useRef } from 'react';

export function useEpochTrigger(epoch: number, action: () => void): void {
  const saved = useRef(action);
  const seen = useRef<number | null>(null);

  useEffect(() => {
    saved.current = action;
  });

  useEffect(() => {
    if (seen.current === null) {
      seen.current = epoch;
      return;
    }
    if (seen.current === epoch) return;
    seen.current = epoch;
    saved.current();
  }, [epoch]);
}
