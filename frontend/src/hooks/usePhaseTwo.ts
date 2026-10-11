/**
 * §5.3, фаза 2: машина состояний «дождаться барьера → расшифровать → суммировать →
 * опубликовать». Вынесена из компонента, потому что это самая длинная по времени
 * и по числу неудачных ветвей часть UX, и держать её рядом с разметкой — значит
 * держать два разных стиля правки в одном файле.
 *
 * Барьер отслеживается двумя независимыми сигналами. Основной — событие
 * `shares_locked` по WebSocket: приходит мгновенно. Подстраховка — `locked` в
 * ответе `GET /lobbies/{id}/shares/inbox`: опрос срабатывает, пока барьер не
 * достигнут, поэтому молчание или обрыв канала не оставляют эксперта без
 * сигнала. Дублирование специальное: обе ветки ведут в одну и ту же функцию, и
 * повторный запуск безвреден, потому что публикация однозначна.
 *
 * Ошибка расшифровки намеренно не разбирается: `SmpcError` отдаётся как есть, без
 * подсказок о том, что именно не сошлось. Иначе текст ошибки стал бы оракулом.
 *
 * `allPublicKeys` — это `SessionKeys`, а не голый массив ключей: контекст лобби
 * обязателен, и `execute` в зависимостях, поэтому `usePeers` переиспользует объект,
 * пока не изменился состав слотов. Иначе фаза 2 перезапускалась бы каждый опрос.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import { ApiError, describeError } from '../api/client';
import { fetchShareInbox, publishAggregate } from '../api/voting';
import type { PeerSlot } from '../smpc/protocol';
import type { SessionKeys } from '../smpc/voteContext';
import type { SealedVote } from '../store/expertSession';
import type { PublishAggregateResponse } from '../types';
import { useInterval } from './useInterval';
import { openInbox } from '../components/Voting/openInbox';

/** Опорос инбокса, пока барьер не достигнут. */
const POLL_INBOX_MS = 4000;

export type Phase2Status = 'waiting' | 'working' | 'published' | 'failed';

export interface UsePhaseTwoParams {
  lobbyId: number;
  /** Фаза 1 завершена в этой вкладке: без своих долей фаза 2 невозможна. */
  sealed: SealedVote | null;
  privateKey: CryptoKey | null;
  peers: readonly PeerSlot[];
  /** Ключи всех слотов вместе с контекстом лобби (см. `smpc/voteContext`). */
  allPublicKeys: SessionKeys;
  /** Подсказка от WS: барьер уже достигнут, ждать опроса не нужно. */
  lockedByEvent: boolean;
}

export interface UsePhaseTwo {
  status: Phase2Status;
  /** Расшифровано конвертов из `total` — живой прогресс расшифровки. */
  done: number;
  total: number;
  error: string | null;
  /** 409: сумма слота уже опубликована (повторная вкладка или двойной клик). */
  conflict: boolean;
  published: PublishAggregateResponse | null;
  retry: () => void;
}

interface Snapshot {
  status: Phase2Status;
  done: number;
  total: number;
  error: string | null;
  conflict: boolean;
  published: PublishAggregateResponse | null;
}

const IDLE: Snapshot = {
  status: 'waiting',
  done: 0,
  total: 0,
  error: null,
  conflict: false,
  published: null,
};

export function usePhaseTwo(params: UsePhaseTwoParams): UsePhaseTwo {
  const [state, setState] = useState<Snapshot>(IDLE);
  const [nonce, setNonce] = useState(0);
  const running = useRef(false);
  const { lobbyId, sealed, privateKey, peers, allPublicKeys, lockedByEvent } = params;
  const armed = sealed !== null && privateKey !== null;

  const execute = useCallback(async () => {
    if (running.current || sealed === null || privateKey === null) return;
    running.current = true;
    setState((previous) => ({ ...previous, error: null, conflict: false }));
    try {
      const inbox = await fetchShareInbox(lobbyId);
      if (!inbox.locked) {
        setState((previous) =>
          previous.status === 'published' ? previous : { ...previous, status: 'waiting' },
        );
        return;
      }

      setState((previous) => ({ ...previous, status: 'working' }));
      const opened = await openInbox({
        inbox,
        sealed,
        peers,
        allPublicKeys,
        privateKey,
        onProgress: (done, total) => setState((previous) => ({ ...previous, done, total })),
      });

      const published = await publishAggregate(lobbyId, {
        alt_aggregates: opened.altAggregates,
        t_aggregate: opened.tAggregate,
      });
      setState((previous) => ({ ...previous, status: 'published', published, error: null }));
    } catch (error) {
      // 409 — не поломка протокола: слот уже опубликовал A_k, повтор не нужен.
      if (error instanceof ApiError && error.status === 409) {
        setState((previous) => ({ ...previous, status: 'failed', conflict: true, error: null }));
        return;
      }
      setState((previous) => ({ ...previous, status: 'failed', error: describeError(error) }));
    } finally {
      running.current = false;
    }
  }, [lobbyId, sealed, privateKey, peers, allPublicKeys]);

  useEffect(() => {
    if (!armed) return;
    void execute();
  }, [armed, execute, nonce]);

  const waiting = armed && state.status === 'waiting';
  useInterval(
    () => {
      void execute();
    },
    waiting && !lockedByEvent ? POLL_INBOX_MS : null,
  );

  return { ...state, retry: () => setNonce((value) => value + 1) };
}
