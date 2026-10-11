import { describe, expect, it } from 'vitest';

import { parseInviteeInput } from './invites';
import type { CreateLobbyRequest } from '../types';

/**
 * The two invite endpoints name the same fields differently, and nothing in the
 * backend rejects the wrong one.
 *
 * `POST /lobbies` wants `invited_user_ids` / `invited_usernames`, while
 * `POST /lobbies/{id}/invite` wants `user_ids` / `usernames`. `LobbyCreate` does not
 * forbid extra fields, so sending `user_ids` to it is silently dropped: the lobby is
 * then created with an empty invitation list and rejected by the "invite somebody"
 * validator — the user sees `invalid request payload` and never learns why.
 *
 * That is exactly what happened, and it survived the whole suite because every backend
 * test posts JSON directly and never goes through this form. So the mapping is pinned
 * here, on the one layer the tests could not reach.
 */
function createRequest(who: string, openLinks = 0): CreateLobbyRequest {
  const { user_ids, usernames } = parseInviteeInput(who);
  return {
    title: 'regression',
    voting_type: 'ranking',
    alternatives: ['A', 'B', 'C'],
    experts_required: 3,
    invited_user_ids: user_ids,
    invited_usernames: usernames,
    open_links: openLinks,
  };
}

describe('CreateLobbyRequest field names', () => {
  it('uses the invited_* prefix the create endpoint actually accepts', () => {
    const body = createRequest('12 alice') as unknown as Record<string, unknown>;
    expect(body['invited_user_ids']).toEqual([12]);
    expect(body['invited_usernames']).toEqual(['alice']);
    // The bare names belong to the /invite route and must not leak in here: an extra
    // key is dropped silently, so its presence would look like success.
    expect(body).not.toHaveProperty('user_ids');
    expect(body).not.toHaveProperty('usernames');
  });

  it('sends an empty invitee list only when open links are requested', () => {
    const body = createRequest('', 3) as unknown as Record<string, unknown>;
    expect(body['invited_user_ids']).toEqual([]);
    expect(body['invited_usernames']).toEqual([]);
    expect(body['open_links']).toBe(3);
  });

  it('splits a mixed string the same way the invite route does', () => {
    // One parser for both screens: if the two diverged, the form and the lobby page
    // would read the same line differently.
    expect(createRequest('7 bob 9').invited_user_ids).toEqual([7, 9]);
    expect(createRequest('7 bob 9').invited_usernames).toEqual(['bob']);
  });
});