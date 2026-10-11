/**
 * Секунд, прошедших с отметки времени, — «живой» счётчик для экрана ожидания.
 *
 * Пока отметка не задана, таймер не крутится вовсе (`delayMs === null` выключает
 * `useInterval` целиком) и ответ равен нулю. Компонент не обязан знать, откуда
 * взялось время ожидания, — он просто спрашивает «сколько уже прошло».
 */
import { useState } from 'react';

import { useInterval } from './useInterval';

const TICK_MS = 1000;

export function useElapsedSeconds(since: number | null): number {
  const [now, setNow] = useState(() => Date.now());

  useInterval(() => setNow(Date.now()), since === null ? null : TICK_MS);

  if (since === null) return 0;
  return Math.max(0, Math.floor((now - since) / 1000));
}
