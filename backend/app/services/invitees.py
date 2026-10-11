"""The invitation domain rules: who may be invited to a lobby.

Split out of the router because this is a rule, not transport: ``POST /lobbies``
and ``POST /lobbies/{id}/invite`` must agree on it exactly, and a future reader
should not have to hold both call sites in their head to reason about the
self-invite guard below.
"""

from __future__ import annotations

from collections.abc import Mapping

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
    """Сопоставить приглашённые ники с id, отвергнув несуществующих.

    Владелец лобби теперь **может быть участником**: раньше он считался
    непригласимым, что отнимало у него право голоса в собственном голосовании
    без всякой причины, связанной с защитой. Ниже показано, что сам протокол
    относится к владельцу ровно так же, как к любому другому участнику: у него
    своя пара ключей, свой слот, своя удержанная доля, и обезличивание его оценки
    ничем не отличается.

    ``_INVITEE_IDS_SQL`` совпадает по ``username = ANY($1) OR id = $2`` — ветка
    ``OR id = $2`` затаскивает строку владельца в выборку всегда, даже когда его
    не звали. Это нужно для проверки «владелец уже в списке» в одном запросе.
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
    return {name: uid for name, uid in by_username.items() if name in requested}


async def resolve_user_ids(
    pool: asyncpg.Pool, user_ids: list[int]
) -> dict[int, str]:
    """Сопоставить ID пользователей с никами, отвергнув несуществующих.

    Основной путь приглашения. ID однозначен, в отличие от ника: `Alice` и
    `alice` — разные строки, и опечатка в нике превращается в «неизвестный
    пользователь» вместо приглашения не тому человеку.
    """
    if not user_ids:
        return {}
    rows = await pool.fetch("SELECT id, username FROM users WHERE id = ANY($1::int[])", user_ids)
    found = {int(row["id"]): str(row["username"]) for row in rows}
    missing = [uid for uid in user_ids if uid not in found]
    if missing:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"unknown user ids: {', '.join(str(uid) for uid in missing)}",
        )
    return found


def reject_duplicate_invitees(invitees: Mapping[str, int]) -> None:
    """Refuse a request that invites one person twice under two different keys.

    ``invited_user_ids`` and ``invited_usernames`` are separate fields on purpose
    (§5.2), and nothing stops the caller from naming the same person in both:
    ``{"user_ids": [7], "usernames": ["alice"]}`` where alice *is* 7. The keys do
    not collide -- ``#7`` and ``alice`` are distinct strings -- so the duplicate
    survives every dictionary check and only ``UNIQUE(lobby_id, user_id)`` catches
    it, at INSERT time.

    That would surface as a raw ``UniqueViolationError`` and therefore a **500**,
    on a request whose only defect the caller can see and fix in their own input.
    Refusing it by name up front is both honest and actionable: 400 says "this is
    your mistake", 500 says "the server broke".

    The same person also cannot already be on the roster -- but that is a
    different condition and gets its own message (409) from the caller's
    ``existing_invitee_ids`` read, which looks at the database rather than at the
    request.
    """
    by_id: dict[int, str] = {}
    for key, user_id in invitees.items():
        first = by_id.get(user_id)
        if first is not None:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=(
                    f"{first} and {key} refer to the same user (id {user_id}): "
                    "invite this person once, by id or by username"
                ),
            )
        by_id[user_id] = key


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
    "reject_duplicate_invitees",
    "resolve_invitees",
    "resolve_user_ids",
]
