import { useCallback, useEffect, useRef, useState } from 'react';

import { describeError } from '../api/client';

export interface AsyncState<T> {
  data: T | null;
  error: string | null;
  loading: boolean;
  reload: () => void;
}

/**
 * Загрузка данных с отменой устаревших ответов: при смене `deps` предыдущий
 * запрос abort-ается, поэтому гонки «старый ответ переписал новый» не бывает.
 */
export function useAsync<T>(fetcher: (signal: AbortSignal) => Promise<T>, deps: readonly unknown[]): AsyncState<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [nonce, setNonce] = useState(0);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setLoading(true);
    setError(null);

    fetcherRef
      .current(controller.signal)
      .then((result) => {
        if (!active) return;
        setData(result);
        setLoading(false);
      })
      .catch((cause: unknown) => {
        if (!active || controller.signal.aborted) return;
        if (cause instanceof DOMException && cause.name === 'AbortError') return;
        setError(describeError(cause));
        setLoading(false);
      });

    return () => {
      active = false;
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, nonce]);

  const reload = useCallback(() => setNonce((value) => value + 1), []);

  return { data, error, loading, reload };
}

export interface MutationState<TArgs extends unknown[], T> {
  run: (...args: TArgs) => Promise<T | null>;
  pending: boolean;
  error: string | null;
  clearError: () => void;
}

/** Разовая мутация: прогресс, текст ошибки, сброс. */
export function useMutation<TArgs extends unknown[], T>(
  mutator: (...args: TArgs) => Promise<T>,
): MutationState<TArgs, T> {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);
  const mutatorRef = useRef(mutator);
  mutatorRef.current = mutator;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const run = useCallback(async (...args: TArgs): Promise<T | null> => {
    setPending(true);
    setError(null);
    try {
      const result = await mutatorRef.current(...args);
      if (mounted.current) setPending(false);
      return result;
    } catch (cause) {
      if (mounted.current) {
        setPending(false);
        setError(describeError(cause));
      }
      return null;
    }
  }, []);

  const clearError = useCallback(() => setError(null), []);

  return { run, pending, error, clearError };
}
