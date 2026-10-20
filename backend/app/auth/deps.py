"""FastAPI dependencies for authentication and per-lobby authorisation.

Two rules from contract section 5 are enforced here rather than in each handler:
every route except register/login and the WebSocket needs a bearer token, and a
lobby may only be seen or voted on by its owner or a joined participant.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from typing import Annotated

import asyncpg
from fastapi import Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from app.auth.jwt import InvalidTokenError, decode_access_token
from app.database import get_pool

bearer_scheme = HTTPBearer(auto_error=False, description="JWT access token")

_CREDENTIALS_ERROR = HTTPException(
    status_code=status.HTTP_401_UNAUTHORIZED,
    detail="missing or invalid access token",
    headers={"WWW-Authenticate": "Bearer"},
)


@dataclass(frozen=True, slots=True)
class CurrentUser:
    id: int
    username: str
    role: str
    created_at: datetime


@dataclass(frozen=True, slots=True)
class LobbyAccess:
    """A lobby the caller is allowed to touch, plus the caller's role in it.

    ``is_participant`` folds owner and participant together because most routes
    only need "may this caller see/vote", and the owner always may. ``has_joined``
    keeps the one distinction ``is_participant`` cannot express: the owner counts
    as a participant even before joining, but the protocol's keyed phases (publish
    a public key, submit masked shares) require an actual redeemed slot, which only
    a joined participant has. See ``require_participant``.
    """

    lobby: asyncpg.Record
    is_owner: bool
    is_participant: bool
    #: A redeemed (``token_used``) roster row for the caller — an actual slot holder.
    #: Distinct from ``is_participant`` so the owner's unconditional viewer rights do
    #: not accidentally unlock the keyed phases before they hold a slot.
    has_joined: bool


_USER_SQL = "SELECT id, username, role, created_at FROM users WHERE id = $1"
_LOBBY_SQL = """
SELECT l.id, l.owner_id, l.title, l.description, l.voting_type, l.alternatives,
       l.experts_required, l.status, l.score_min, l.score_max, l.share_results,
       l.created_at, l.completed_at,
       (SELECT COUNT(*) FROM lobby_participants p
         WHERE p.lobby_id = l.id AND p.token_used) AS joined_count,
       (SELECT COUNT(DISTINCT s.user_id) FROM voting_shares s
         WHERE s.lobby_id = l.id) AS submitted_count,
       EXISTS (SELECT 1 FROM voting_shares s
                WHERE s.lobby_id = l.id AND s.user_id = $2) AS has_voted,
       (SELECT p.slot_index FROM lobby_participants p
         WHERE p.lobby_id = l.id AND p.user_id = $2) AS my_slot,
       -- Те же два поля, что и в `_LIST_SQL`: список и детали собираются в один
       -- `_summary`, поэтому набор колонок обязан совпадать, иначе деталь падает
       -- с `KeyError` на отсутствующем ключе.
       (SELECT p.invite_token FROM lobby_participants p
         WHERE p.lobby_id = l.id AND p.user_id = $2 AND NOT p.token_used) AS my_invite_token,
       EXISTS (SELECT 1 FROM lobby_participants p
                WHERE p.lobby_id = l.id AND p.user_id = $2 AND p.token_used) AS my_joined
  FROM lobbies l
 WHERE l.id = $1
"""
_IS_PARTICIPANT_SQL = """
SELECT 1 FROM lobby_participants
 WHERE lobby_id = $1 AND user_id = $2 AND token_used
"""


async def _load_user(user_id: int) -> CurrentUser:
    record = await get_pool().fetchrow(_USER_SQL, user_id)
    if record is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="token refers to a user that no longer exists",
        )
    return CurrentUser(
        id=record["id"],
        username=record["username"],
        role=record["role"],
        created_at=record["created_at"],
    )


async def get_current_user(
    credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(bearer_scheme)],
) -> CurrentUser:
    """Resolve the bearer token into a live user row."""
    if credentials is None or not credentials.credentials:
        raise _CREDENTIALS_ERROR
    try:
        payload = decode_access_token(credentials.credentials)
    except InvalidTokenError as exc:
        raise _CREDENTIALS_ERROR from exc
    return await _load_user(payload.user_id)


async def get_user_from_token(token: str) -> CurrentUser:
    """Token-based authentication for the WebSocket, which cannot send headers."""
    try:
        payload = decode_access_token(token)
    except InvalidTokenError as exc:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED, detail="invalid access token"
        ) from exc
    return await _load_user(payload.user_id)


async def load_lobby_access(lobby_id: int, user: CurrentUser) -> LobbyAccess:
    """Load a lobby and classify the caller as owner / participant / neither."""
    pool = get_pool()
    lobby = await pool.fetchrow(_LOBBY_SQL, lobby_id, user.id)
    if lobby is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="lobby not found")
    is_owner = lobby["owner_id"] == user.id
    participation = await pool.fetchrow(_IS_PARTICIPANT_SQL, lobby_id, user.id)
    return LobbyAccess(
        lobby=lobby,
        is_owner=is_owner,
        is_participant=is_owner or participation is not None,
        has_joined=participation is not None,
    )


async def require_lobby_viewer(
    lobby_id: int,
    user: Annotated[CurrentUser, Depends(get_current_user)],
) -> LobbyAccess:
    """Owner or joined participant."""
    access = await load_lobby_access(lobby_id, user)
    if not access.is_participant:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="only the lobby owner or a joined participant may view it",
        )
    return access


async def require_owner_of_lobby(
    lobby_id: int,
    user: Annotated[CurrentUser, Depends(get_current_user)],
) -> LobbyAccess:
    """Owner only. Used by /invite, /audit and every owner-only projection."""
    access = await load_lobby_access(lobby_id, user)
    if not access.is_owner:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail="only the lobby owner may do this"
        )
    return access


async def require_participant(
    lobby_id: int,
    user: Annotated[CurrentUser, Depends(get_current_user)],
) -> LobbyAccess:
    """A joined slot holder -- owner or not. The owner may vote in their own lobby.

    Gated on ``has_joined`` (a redeemed roster row) rather than on ``is_owner``: the
    owner is not waved through, but a self-invited owner is treated exactly like any
    other expert. That keeps the protocol symmetric -- the owner gets a slot, a key
    pair and a masked row like everyone else -- while still refusing an owner who
    never joined, because such a caller has no slot for its row to be filed under.
    """
    access = await load_lobby_access(lobby_id, user)
    if not access.has_joined:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="only a joined participant may perform this action",
        )
    return access


__all__ = [
    "CurrentUser",
    "LobbyAccess",
    "get_current_user",
    "get_user_from_token",
    "load_lobby_access",
    "require_lobby_viewer",
    "require_owner_of_lobby",
    "require_participant",
]
