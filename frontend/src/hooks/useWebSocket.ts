import { useEffect, useMemo, useRef, useState } from 'react';

import type { LobbyProgress, LobbyStatus, WsEvent } from '../types';

const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 15_000;
const MAX_JITTER_RATIO = 0.25;

export interface WebSocketState {
  connected: boolean;
  /** null, пока сервер ещё не прислал `lobby_state`. */
  progress: LobbyProgress | null;
  submittedCount: number | null;
  required: number | null;
  status: LobbyStatus | null;
  completed: boolean;
  error: string | null;
  /** Счётчик попыток переподключения — для честного индикатора в UI. */
  attempts: number;
  /**
   * Растёт на каждом `peers_updated`. Сам состав участников по WS не едет —
   * только сигнал перечитать `GET /crypto/peers`: так соль шифрования никогда
   * не собирается из данных канала, а из единственного источника истины.
   */
  peersEpoch: number;
  /** Барьер достигнут (по событию `shares_locked`). */
  locked: boolean;
  /** Растёт на каждом `shares_locked` — сигнал перестать ждать и читать инбокс. */
  lockedEpoch: number;
}

export interface UseWebSocket extends WebSocketState {
  reconnectNow: () => void;
}

function resolveWsBase(): string {
  const configured = import.meta.env.VITE_WS_BASE_URL;
  if (configured !== undefined && configured !== '') return configured.replace(/\/$/, '');
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function asStatus(value: unknown, fallback: LobbyStatus): LobbyStatus {
  return value === 'active' || value === 'completed' ? value : fallback;
}

/** Разбор события WS без `any`: незнакомые типы отбрасываются. */
export function parseWsEvent(raw: unknown): WsEvent | null {
  if (!isRecord(raw)) return null;
  const type = raw['type'];

  if (type === 'lobby_state') {
    return {
      type: 'lobby_state',
      lobby_id: asNumber(raw['lobby_id'], 0),
      status: asStatus(raw['status'], 'active'),
      joined_count: asNumber(raw['joined_count'], 0),
      submitted_count: asNumber(raw['submitted_count'], 0),
      experts_required: asNumber(raw['experts_required'], 0),
    };
  }

  if (type === 'votes_updated') {
    return {
      type: 'votes_updated',
      submitted_count: asNumber(raw['submitted_count'], 0),
      required: asNumber(raw['required'], 0),
      status: asStatus(raw['status'], 'active'),
      completed: raw['completed'] === true,
    };
  }

  if (type === 'error') {
    const message = raw['message'];
    return { type: 'error', message: typeof message === 'string' ? message : 'Ошибка канала' };
  }

  if (type === 'peers_updated') {
    return {
      type: 'peers_updated',
      joined_count: asNumber(raw['joined_count'], 0),
      published_count: asNumber(raw['published_count'], 0),
      required: asNumber(raw['required'], 0),
    };
  }

  if (type === 'shares_locked') {
    return {
      type: 'shares_locked',
      submitted_count: asNumber(raw['submitted_count'], 0),
      required: asNumber(raw['required'], 0),
      status: asStatus(raw['status'], 'active'),
    };
  }

  return null;
}

/**
 * §5.5 `WS /ws/lobby/{id}?token=<JWT>`.
 *
 * - токен в query-строке (браузерный WebSocket не умеет заголовки);
 * - авто-переподключение с экспоненциальной задержкой и джиттером;
 * - по WS не приходит ни одной оценки — только счётчики и статус.
 */
export function useWebSocket(lobbyId: number | null, token: string | null): UseWebSocket {
  const [connected, setConnected] = useState(false);
  const [progress, setProgress] = useState<LobbyProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempts, setAttempts] = useState(0);
  const [completed, setCompleted] = useState(false);
  const [manualNonce, setManualNonce] = useState(0);
  const [peersEpoch, setPeersEpoch] = useState(0);
  const [locked, setLocked] = useState(false);
  const [lockedEpoch, setLockedEpoch] = useState(0);

  const socketRef = useRef<WebSocket | null>(null);
  const timerRef = useRef<number | null>(null);
  const attemptRef = useRef(0);
  const disposedRef = useRef(false);

  const base = useMemo(resolveWsBase, []);
  const active = lobbyId !== null && token !== null && token !== '';

  useEffect(() => {
    disposedRef.current = false;
    attemptRef.current = 0;

    if (!active || lobbyId === null || token === null) {
      setProgress(null);
      setConnected(false);
      setError(null);
      setPeersEpoch(0);
      setLocked(false);
      setLockedEpoch(0);
      return undefined;
    }

    const url = `${base}/lobby/${lobbyId}?token=${encodeURIComponent(token)}`;

    const clearTimer = (): void => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    const scheduleReconnect = (): void => {
      if (disposedRef.current) return;
      attemptRef.current += 1;
      setAttempts(attemptRef.current);
      const exponential = Math.min(BASE_DELAY_MS * 2 ** (attemptRef.current - 1), MAX_DELAY_MS);
      const jitter = exponential * MAX_JITTER_RATIO * Math.random();
      clearTimer();
      timerRef.current = window.setTimeout(connect, exponential + jitter);
    };

    const handleEvent = (event: WsEvent): void => {
      if (event.type === 'lobby_state') {
        setError(null);
        setProgress({
          status: event.status,
          joined_count: event.joined_count,
          submitted_count: event.submitted_count,
          experts_required: event.experts_required,
        });
        return;
      }
      if (event.type === 'votes_updated') {
        setError(null);
        setCompleted(event.completed);
        setProgress((previous) => ({
          status: event.status,
          joined_count: previous?.joined_count ?? 0,
          submitted_count: event.submitted_count,
          experts_required: event.required,
        }));
        return;
      }
      if (event.type === 'peers_updated') {
        setError(null);
        setPeersEpoch((value) => value + 1);
        return;
      }
      if (event.type === 'shares_locked') {
        setError(null);
        setLocked(true);
        setLockedEpoch((value) => value + 1);
        setProgress((previous) => ({
          status: event.status,
          joined_count: previous?.joined_count ?? 0,
          submitted_count: event.submitted_count,
          experts_required: event.required,
        }));
        return;
      }
      setError(event.message);
    };

    function connect(): void {
      if (disposedRef.current) return;
      let socket: WebSocket;
      try {
        socket = new WebSocket(url);
      } catch {
        setError('Не удалось открыть канал обновлений');
        scheduleReconnect();
        return;
      }
      socketRef.current = socket;

      socket.onopen = () => {
        attemptRef.current = 0;
        setAttempts(0);
        setConnected(true);
        setError(null);
      };

      socket.onmessage = (message: MessageEvent<unknown>) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(String(message.data)) as unknown;
        } catch {
          setError('Канал прислал нечитаемое сообщение');
          return;
        }
        const event = parseWsEvent(parsed);
        if (event !== null) handleEvent(event);
      };

      socket.onerror = () => {
        // Событие close придёт следом и запустит переподключение.
        setConnected(false);
      };

      socket.onclose = () => {
        setConnected(false);
        socketRef.current = null;
        scheduleReconnect();
      };
    }

    connect();

    return () => {
      disposedRef.current = true;
      clearTimer();
      const socket = socketRef.current;
      socketRef.current = null;
      if (socket !== null) {
        socket.onclose = null;
        socket.onerror = null;
        socket.onmessage = null;
        socket.onopen = null;
        socket.close();
      }
    };
  }, [active, base, lobbyId, manualNonce, token]);

  const reconnectNow = (): void => {
    setManualNonce((value) => value + 1);
  };

  return {
    connected,
    progress,
    submittedCount: progress?.submitted_count ?? null,
    required: progress?.experts_required ?? null,
    status: progress?.status ?? null,
    completed,
    error,
    attempts,
    peersEpoch,
    locked,
    lockedEpoch,
    reconnectNow,
  };
}
