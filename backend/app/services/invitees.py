"""The invitation domain rules: who may be invited to a lobby.

Split out of the router because this is a rule, not transport: ``POST /lobbies``
and ``POST /lobbies/{id}/invite`` must agree on it exactly, and a future reader
should not have to hold both call sites in their head to reason about the
self-invite guard below.
"""

from __future__ import annotations

import asyncpg
from fastapi import HTTPException, status

#: PostgreSQL's own name for ``UNIQUE(lobby_id, user_id)`` on lobby_participants.
#: Matching on it keeps an unrelated unique violation (a colliding invite token)
#: surfacing as a 500 instead of being mislabelled as a duplicate invitee.
PARTICIPANT_UNIQUE_CONSTRAINT = "lobby_participants_lobby_id_user_id_key"
ALREADY_INVITED = "one or more users are already invited to this lobby"

_INVITEE_IDS_SQL = """
SELECT id, username
  FROM users
 WHERE username = ANY($1::text[]) OR id = $2
"""
EXISTING_INVITEES_SQL = """
SELECT user_id FROM lobby_participants
 WHERE lobby_id = $1 AND user_id = ANY($2::int[])
"""


async def resolve_invitees(
    pool: asyncpg.Pool, usernames: list[str], owner_id: int
) -> dict[str, int]:
    """Map invited usernames to user ids, rejecting unknown users and the owner.

    ``_INVITEE_IDS_SQL`` deliberately matches ``username = ANY($1) OR id = $2``:
    the ``OR id = $2`` clause drags the owner's row into the result set even when
    the owner was not asked for, which is what lets the self-invite guard be
    decided from one query instead of a second round trip.

    That is exactly why the guard tests membership in ``requested`` rather than
    merely finding the owner in ``by_username``: ``by_username`` *always* contains
    the owner, so its presence proves nothing. Only ``owner_username in requested``
    separates a genuine self-invite (a 400) from a legitimate invite of somebody
    else -- which also carries the owner row along. Do not weaken this to
    ``if owner_username is not None``: that rejects every invitation, and the 400
    it raises names the wrong cause, because the invitee is not the owner at all.
    """
    requested = set(usernames)
    rows = await pool.fetch(_INVITEE_IDS_SQL, usernames, owner_id)
    by_username = {str(row["username"]): int(row["id"]) for row in rows}
    missing = [name for name in usernames if name not in by_username]
    if missing:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"unknown usernames: {', '.join(missing)}",
        )
    owner_username = next(
        (name for name, uid in by_username.items() if uid == owner_id), None
    )
    if owner_username is not None and owner_username in requested:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="the lobby owner cannot be invited to their own lobby",
        )
    return {name: uid for name, uid in by_username.items() if name in requested}


async def existing_invitee_ids(
    pool: asyncpg.Pool, lobby_id: int, user_ids: list[int]
) -> set[int]:
    """Accounts of ``user_ids`` that already have a row in this lobby's roster.

    A read, not a lock: the UNIQUE(lobby_id, user_id) constraint is what actually
    makes concurrent invites safe, so callers must also translate a
    ``UniqueViolationError`` on that constraint into a 409.
    """
    rows = await pool.fetch(EXISTING_INVITEES_SQL, lobby_id, user_ids)
    return {int(row["user_id"]) for row in rows}


__all__ = [
    "ALREADY_INVITED",
    "EXISTING_INVITEES_SQL",
    "PARTICIPANT_UNIQUE_CONSTRAINT",
    "existing_invitee_ids",
    "resolve_invitees",
]
