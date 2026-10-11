"""Lobby routes: create, list, detail, invite, join (contract section 5.2)."""

from __future__ import annotations

from typing import Annotated

import asyncpg
from fastapi import APIRouter, Depends, HTTPException, Query, status

from app.auth.deps import (
    CurrentUser,
    LobbyAccess,
    get_current_user,
    load_lobby_access,
    require_lobby_viewer,
    require_owner_of_lobby,
)
from app.database import get_pool
from app.models.lobbies import (
    Invitation,
    InvitationCreate,
    JoinResult,
    LobbyCreate,
    LobbyDetail,
    LobbySummary,
)
from app.services.invitees import (
    ALREADY_INVITED,
    PARTICIPANT_UNIQUE_CONSTRAINT,
    existing_invitee_ids,
    resolve_invitees,
)
from app.services.invitations import generate_invite_token
from app.services.lobby_state import load_counts, lobby_state_event, manager
from app.services.slots import (
    SLOT_UNIQUE_CONSTRAINT,
    PublicKeyError,
    next_slot_index,
    normalize_public_key,
)

router = APIRouter(prefix="/lobbies", tags=["lobbies"])

_LIST_SQL = """
SELECT l.id, l.owner_id, l.title, l.voting_type, l.status, l.experts_required,
       l.alternatives, l.created_at, l.completed_at,
       (SELECT COUNT(*) FROM lobby_participants p
         WHERE p.lobby_id = l.id AND p.token_used) AS joined_count,
       (SELECT COUNT(DISTINCT s.sender_slot) FROM share_blobs s
         WHERE s.lobby_id = l.id) AS submitted_count,
       EXISTS (SELECT 1 FROM share_blobs s
                 JOIN lobby_participants sp
                   ON sp.lobby_id = s.lobby_id AND sp.slot_index = s.sender_slot
                WHERE s.lobby_id = l.id AND sp.user_id = $1) AS has_voted
  FROM lobbies l
 WHERE l.owner_id = $1
    OR EXISTS (SELECT 1 FROM lobby_participants p
                WHERE p.lobby_id = l.id AND p.user_id = $1 AND p.token_used)
 ORDER BY l.created_at DESC, l.id DESC
"""
_INVITATIONS_SQL = """
SELECT p.user_id, u.username, p.invite_token, p.token_used, p.joined_at
  FROM lobby_participants p
  JOIN users u ON u.id = p.user_id
 WHERE p.lobby_id = $1
 ORDER BY p.id
"""
_JOIN_SELECT_SQL = """
SELECT id, lobby_id, user_id, token_used
  FROM lobby_participants
 WHERE invite_token = $1 AND lobby_id = $2
"""
_INSERT_PARTICIPANT_SQL = """
INSERT INTO lobby_participants (lobby_id, user_id, invite_token, slot_index)
VALUES ($1, $2, $3, $4)
"""
_JOIN_PUBLISH_KEY_SQL = """
UPDATE lobby_participants SET token_used = TRUE, joined_at = NOW(), public_key = $2
 WHERE id = $1
"""


def _next_slots(first: int | None, count: int, experts_required: int) -> list[int | None]:
    """Slots for one invite batch: ascending from ``first``, NULL past the roster.

    NULL is the standby case, not an error: an owner may invite more usernames
    than ``experts_required`` and the surplus simply holds no slot, is absent from
    the key directory, and can never submit -- which is exactly the "extra invitees
    are standby" rule in the contract.
    """
    if first is None:
        return [None] * count
    return [
        slot if slot is not None and slot < experts_required else None
        for slot in range(first, first + count)
    ]



def _summary(lobby: asyncpg.Record, user_id: int) -> LobbySummary:
    return LobbySummary(
        id=lobby["id"],
        owner_id=lobby["owner_id"],
        title=lobby["title"],
        voting_type=lobby["voting_type"],
        status=lobby["status"],
        experts_required=lobby["experts_required"],
        alternatives_count=len(lobby["alternatives"]),
        joined_count=lobby["joined_count"],
        submitted_count=lobby["submitted_count"],
        created_at=lobby["created_at"],
        completed_at=lobby["completed_at"],
        is_owner=lobby["owner_id"] == user_id,
        has_voted=bool(lobby["has_voted"]),
    )


async def _detail(lobby: asyncpg.Record, access: LobbyAccess, user_id: int) -> LobbyDetail:
    invitations: list[Invitation] = []
    if access.is_owner:
        # Contract 5.2: invitation tokens exist only in the owner projection and are
        # dropped here, not merely hidden by the UI.
        rows = await get_pool().fetch(_INVITATIONS_SQL, lobby["id"])
        invitations = [
            Invitation(
                username=row["username"],
                invite_token=row["invite_token"],
                token_used=row["token_used"],
                joined_at=row["joined_at"],
            )
            for row in rows
        ]
    return LobbyDetail(
        **_summary(lobby, user_id).model_dump(),
        description=lobby["description"],
        alternatives=list(lobby["alternatives"]),
        score_min=lobby["score_min"],
        score_max=lobby["score_max"],
        invitations=invitations,
    )


@router.post("", response_model=LobbyDetail, status_code=status.HTTP_201_CREATED)
async def create_lobby(
    payload: LobbyCreate, user: Annotated[CurrentUser, Depends(get_current_user)]
) -> LobbyDetail:
    """Create a lobby, its alternative list and one invitation token per expert."""
    pool = get_pool()
    score_min, score_max = payload.resolved_score_range()
    invitees = await resolve_invitees(pool, payload.invited_usernames, user.id)
    async with pool.acquire() as conn, conn.transaction():
        lobby = await conn.fetchrow(
            """
            INSERT INTO lobbies (owner_id, title, description, voting_type, alternatives,
                                 experts_required, score_min, score_max)
            VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)
            RETURNING *
            """,
            user.id,
            payload.title,
            payload.description,
            payload.voting_type,
            list(payload.alternatives),
            payload.experts_required,
            score_min,
            score_max,
        )
        for username, slot in zip(
            payload.invited_usernames,
            _next_slots(
                await next_slot_index(conn, int(lobby["id"]), payload.experts_required),
                len(payload.invited_usernames),
                payload.experts_required,
            ),
            strict=True,
        ):
            await conn.execute(
                _INSERT_PARTICIPANT_SQL,
                lobby["id"],
                invitees[username],
                generate_invite_token(),
                slot,
            )
        await conn.execute(
            "INSERT INTO audit_log (user_id, lobby_id, action) VALUES ($1, $2, 'create_lobby')",
            user.id,
            lobby["id"],
        )
    # Re-read through the shared projection: the response needs the computed
    # joined/submitted counters, which INSERT ... RETURNING cannot provide.
    created = await load_lobby_access(int(lobby["id"]), user)
    return await _detail(created.lobby, created, user.id)


@router.get("", response_model=list[LobbySummary])
async def list_lobbies(
    user: Annotated[CurrentUser, Depends(get_current_user)],
) -> list[LobbySummary]:
    """Every lobby the caller owns or has joined as an expert."""
    rows = await get_pool().fetch(_LIST_SQL, user.id)
    return [_summary(row, user.id) for row in rows]


@router.get("/{lobby_id}", response_model=LobbyDetail)
async def get_lobby(
    lobby_id: int,
    user: Annotated[CurrentUser, Depends(get_current_user)],
    access: Annotated[LobbyAccess, Depends(require_lobby_viewer)],
) -> LobbyDetail:
    """Lobby details, owner or participant only."""
    return await _detail(access.lobby, access, user.id)


@router.post("/{lobby_id}/invite", response_model=list[Invitation])
async def invite_experts(
    lobby_id: int,
    payload: InvitationCreate,
    user: Annotated[CurrentUser, Depends(get_current_user)],
    access: Annotated[LobbyAccess, Depends(require_owner_of_lobby)],
) -> list[Invitation]:
    """Add more experts to an active lobby; each gets a fresh one-time token.

    409 covers every "this account is already on the roster" case: a completed
    lobby, an account that was already invited (whether or not it has joined yet,
    because the check reads lobby_participants and not ``token_used``), and the
    concurrent-invite race that the UNIQUE constraint settles.
    """
    if access.lobby["status"] != "active":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail="lobby is already completed"
        )
    pool = get_pool()
    invitees = await resolve_invitees(pool, payload.usernames, user.id)
    if await existing_invitee_ids(pool, lobby_id, list(invitees.values())):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=ALREADY_INVITED,
        )
    try:
        async with pool.acquire() as conn, conn.transaction():
            experts_required = int(access.lobby["experts_required"])
            slots = _next_slots(
                await next_slot_index(conn, lobby_id, experts_required),
                len(payload.usernames),
                experts_required,
            )
            for username, slot in zip(payload.usernames, slots, strict=True):
                await conn.execute(
                    _INSERT_PARTICIPANT_SQL,
                    lobby_id,
                    invitees[username],
                    generate_invite_token(),
                    slot,
                )
            await conn.execute(
                "INSERT INTO audit_log (user_id, lobby_id, action) VALUES ($1, $2, 'invite')",
                user.id,
                lobby_id,
            )
    except asyncpg.UniqueViolationError as exc:
        # The pre-check above is a read, so two owners' tabs (or one owner plus a
        # retry) can both see "not invited yet" and race into the insert. The
        # constraint is the real guard, and it turns the loser into the same 409
        # the pre-check would have produced -- mirroring submit_shares, rather
        # than letting a 409-intended path surface as a 500.
        #
        # Two different constraints land here and both mean 409, for two different
        # reasons. UNIQUE(lobby_id, user_id) fires when the same account is invited
        # twice concurrently. The partial unique index on (lobby_id, slot_index)
        # fires when two invite *batches* both read the same "next free slot" before
        # either commits -- which would otherwise hand two experts the same slot
        # number, and since slot numbers are what peers encrypt to, that is a
        # correctness failure and not merely a conflict.
        if exc.constraint_name not in {
            PARTICIPANT_UNIQUE_CONSTRAINT,
            SLOT_UNIQUE_CONSTRAINT,
        }:
            raise
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail=ALREADY_INVITED
        ) from exc
    added = await pool.fetch(_INVITATIONS_SQL, lobby_id)
    return [
        Invitation(
            username=row["username"],
            invite_token=row["invite_token"],
            token_used=row["token_used"],
            joined_at=row["joined_at"],
        )
        for row in added
        if row["user_id"] in set(invitees.values())
    ]


@router.post("/{lobby_id}/join", response_model=JoinResult)
async def join_lobby(
    lobby_id: int,
    user: Annotated[CurrentUser, Depends(get_current_user)],
    token: Annotated[str, Query(min_length=8, max_length=256)],
) -> JoinResult:
    """Activate a one-time invitation token and bind the account to the lobby."""
    pool = get_pool()
    async with pool.acquire() as conn, conn.transaction():
        participant = await conn.fetchrow(_JOIN_SELECT_SQL, token, lobby_id)
        if participant is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND, detail="invitation token is not valid"
            )
        if participant["token_used"]:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT, detail="invitation token was already used"
            )
        if participant["user_id"] != user.id:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="this invitation token belongs to a different account",
            )
        await conn.execute(
            "UPDATE lobby_participants SET token_used = TRUE, joined_at = NOW() WHERE id = $1",
            participant["id"],
        )
        await conn.execute(
            "INSERT INTO audit_log (user_id, lobby_id, action) VALUES ($1, $2, 'join')",
            user.id,
            lobby_id,
        )
        counts = await load_counts(conn, lobby_id)
        if counts is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="lobby not found")
    await manager.broadcast(lobby_id, lobby_state_event(counts))
    return JoinResult(lobby_id=lobby_id, user_id=user.id)
