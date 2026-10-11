import { afterEach, describe, expect, it, vi } from 'vitest';

import { apiNoContent, apiRequest } from './client';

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