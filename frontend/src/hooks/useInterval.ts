/**
 * Таймер с паузой для опросного fallback: WS — основной канал, HTTP-опрос —
 * страховка на молчание или обрыв сокета.
 *
 * `delayMs === null` выключает таймер целиком, поэтому компонент не обязан
 * разбирать «а надо ли вообще опрашивать» в своей логике: он просто отдаёт
 * `null`, когда ждать нечего.
 *
 * Колбэк хранится в ref, чтобы смена замыкания не перезапускала интервал и не
 * сбрасывала таймер на каждом рендере — иначе опрос счётчиков дёргался бы
 * непрерывным циклом.
 */

import { useEffect, useRef } from 'react';

export function useInterval(callback: () => void, delayMs: number | null): void {
  const saved = useRef(callback);

  useEffect(() => {
    saved.current = callback;
  }, [callback]);

  useEffect(() => {
    if (delayMs === null || delayMs <= 0) return undefined;
    const id = window.setInterval(() => {
      saved.current();
    }, delayMs);
    return () => {
      window.clearInterval(id);
    };
  }, [delayMs]);
}
