import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  apiNoContent,
  apiRequest,
  setTokenProvider,
  setUnauthorizedHandler,
} from './client';

/**
 * The `204` / `null` collision.
 *
 * `readBody` answers `null` for an empty body, and `useMutation.run` uses that same
 * `null` to mean "the call failed". So an endpoint declared `Promise<void>` made a
 * successful delete indistinguishable from a failed one, and the UI checked
 * `run(...) !== null` before refetching — a condition that was never true. The
 * symptom was concrete: deleting a contact left it on screen until the page was
 * reloaded.
 *
 * These tests pin the reason `apiNoContent` exists, so the distinction cannot be
 * quietly collapsed back into one value.
 */
afterEach(() => {
  vi.unstubAllGlobals();
  setTokenProvider(() => null);
  setUnauthorizedHandler(() => undefined);
});

function stubFetch(status: number, body = ''): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(body === '' ? null : body, { status })),
  );
}

describe('apiRequest with an empty body', () => {
  it('resolves to null on 204', async () => {
    // This is the trap, pinned: `null` here is exactly what `run` reports on failure.
    stubFetch(204);
    await expect(apiRequest('/contacts/7', { method: 'DELETE' })).resolves.toBeNull();
  });

  it('resolves to null on 200 with an empty body too', async () => {
    // Not only 204: any empty successful body lands on `null`, so the collision is a
    // property of the shape rather than of one status code.
    stubFetch(200);
    await expect(apiRequest('/anything')).resolves.toBeNull();
  });
});

describe('apiNoContent', () => {
  it('resolves to true on 204, so success is distinguishable from failure', async () => {
    stubFetch(204);
    await expect(apiNoContent('/contacts/7')).resolves.toBe(true);
  });

  it('still throws on an error response', async () => {
    // The point of the sentinel would be lost if it swallowed failures: a failed
    // delete must not look like a successful one and trigger a refetch.
    stubFetch(409, JSON.stringify({ detail: 'already gone' }));
    await expect(apiNoContent('/contacts/7')).rejects.toThrow();
  });

  it('sends DELETE regardless of the options passed in', async () => {
    stubFetch(204);
    await apiNoContent('/friend-requests/3', { method: 'POST' });
    const [, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe('DELETE');
  });
});

/**
 * `auth` — запрос от имени конкретного аккаунта, а не «того, кто сейчас вошёл».
 *
 * Это опора фонового дозавершителя: он отправляет строку за аккаунт, который не
 * активен, и берёт токен из хранилища, а не из текущей сессии. Два свойства здесь
 * обязательны: токен подставляется ИМЕННО из `auth`, и 401 такого запроса НЕ
 * роняет открытую сессию (иначе устаревший чужой токен выкинул бы человека из его
 * собственной вкладки).
 */
describe('apiRequest with explicit auth', () => {
  it('uses the explicit token instead of the session token', async () => {
    setTokenProvider(() => 'session-token');
    stubFetch(200, '{}');
    await apiRequest('/lobbies/1', { auth: { token: 'stored-token' } });
    const [, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(init.headers).toMatchObject({ Authorization: 'Bearer stored-token' });
  });

  it('does NOT reset the session when an explicit-auth request gets a 401', async () => {
    const onUnauthorized = vi.fn();
    setUnauthorizedHandler(onUnauthorized);
    stubFetch(401, JSON.stringify({ detail: 'token expired' }));
    await expect(
      apiRequest('/lobbies/1', { auth: { token: 'stale-token' } }),
    ).rejects.toThrow();
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it('still resets the session on a 401 for a normal session request', async () => {
    const onUnauthorized = vi.fn();
    setUnauthorizedHandler(onUnauthorized);
    stubFetch(401, JSON.stringify({ detail: 'token expired' }));
    await expect(apiRequest('/lobbies/1')).rejects.toThrow();
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });
});