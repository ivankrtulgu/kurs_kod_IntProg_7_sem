"""Lobby routes: create, list, detail, invite, join (contract section 5.2)."""

from __future__ import annotations

from typing import Annotated

import asyncpg
from fastapi import APIRouter, Depends, HTTPException, Query, Response, status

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
    reject_duplicate_invitees,
    resolve_invitees,
    resolve_user_ids,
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
SELECT l.id, l.owner_id, l.title, l.description, l.voting_type, l.status, l.experts_required,
       l.alternatives, l.share_results, l.created_at, l.completed_at,
       (SELECT COUNT(*) FROM lobby_participants p
         WHERE p.lobby_id = l.id AND p.token_used) AS joined_count,
       (SELECT COUNT(DISTINCT s.slot_index) FROM masked_shares s
         WHERE s.lobby_id = l.id) AS submitted_count,
       EXISTS (SELECT 1 FROM masked_shares s
                 JOIN lobby_participants sp
                   ON sp.lobby_id = s.lobby_id AND sp.slot_index = s.slot_index
                WHERE s.lobby_id = l.id AND sp.user_id = $1) AS has_voted,
       -- Слот вызывающего в ЭТОМ лобби: `null`, если его нет в списке приглашённых.
       -- Поле добавлено вместе с правом владельца участвовать: раньше страница
       -- голосования отказывала владельцу безусловно, и отличить «владелец, который
       -- пригласил себя» от «владельца, которого не пригласили» было нечем.
       (SELECT p.slot_index FROM lobby_participants p
         WHERE p.lobby_id = l.id AND p.user_id = $1) AS my_slot,
       -- Приглашение, ещё не принятое. Именно его не хватало: строка выше есть
       -- уже и у принятого, и у непринятого приглашения, а `token_used` в условии
       -- выборки отсекал непринятых, и приглашённый видел пустой список.
       (SELECT p.invite_token FROM lobby_participants p
         WHERE p.lobby_id = l.id AND p.user_id = $1 AND NOT p.token_used) AS my_invite_token,
       EXISTS (SELECT 1 FROM lobby_participants p
                WHERE p.lobby_id = l.id AND p.user_id = $1 AND p.token_used) AS my_joined
  FROM lobbies l
 WHERE l.owner_id = $1
    OR EXISTS (SELECT 1 FROM lobby_participants p
                WHERE p.lobby_id = l.id AND p.user_id = $1)
 ORDER BY l.created_at DESC, l.id DESC
"""
#: LEFT JOIN, а не JOIN: у универсального слота `user_id IS NULL`, и INNER JOIN
#: молча выбросил бы его из списка — владелец не увидел бы выданные им ссылки.
#: `open` в ответе отличает «слот без адресата» от приглашения конкретному человеку.
_INVITATIONS_SQL = """
SELECT p.user_id, u.username, p.invite_token, p.token_used, p.joined_at,
       (p.user_id IS NULL) AS open_slot
  FROM lobby_participants p
  LEFT JOIN users u ON u.id = p.user_id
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
#: Универсальная ссылка: слот без адресата (``user_id IS NULL``). Занимает его
#: любой зарегистрировавшийся, открывший ссылку, — в этом и смысл «пригласить не
#: конкретного человека». Колонка ``user_id`` nullable именно ради этого случая.
_INSERT_OPEN_PARTICIPANT_SQL = """
INSERT INTO lobby_participants (lobby_id, user_id, invite_token, slot_index)
VALUES ($1, NULL, $2, $3)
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
        # The list card renders the description, and it was missing here while the
        # frontend type claimed it existed -- so the card read `undefined` and, next to
        # a stale `alternatives` field, took the whole page down. Both ends of a wire
        # field must be stated once and agree; see `LobbySummary` in types/index.ts.
        description=lobby["description"],
        voting_type=lobby["voting_type"],
        status=lobby["status"],
        experts_required=lobby["experts_required"],
        # `alternatives_count`, never `alternatives`: the list must not carry the names,
        # and a caller that expects them gets a compile error instead of a crash.
        alternatives_count=len(lobby["alternatives"]),
        joined_count=lobby["joined_count"],
        submitted_count=lobby["submitted_count"],
        created_at=lobby["created_at"],
        completed_at=lobby["completed_at"],
        is_owner=lobby["owner_id"] == user_id,
        has_voted=bool(lobby["has_voted"]),
        my_slot=None if lobby["my_slot"] is None else int(lobby["my_slot"]),
        # Токен отдаётся ТОЛЬКО приглашённому владельцем по имени или ID и только
        # пока он не активирован: без него приглашение некуда открыть — ссылку
        # пришлось бы добывать у владельца вручную, и приглашение по нику было
        # фактически нерабочим. Выборка ограничена `user_id = <сам caller>`, так
        # что чужие токены в ответе невозможны, а `NOT p.token_used` не даёт
        # повторно выдать уже погашенный.
        invite_token=lobby["my_invite_token"],
        joined=bool(lobby["my_joined"]),
        share_results=bool(lobby["share_results"]),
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
                open_slot=bool(row["open_slot"]),
            )
            for row in rows
        ]
    return LobbyDetail(
        **_summary(lobby, user_id).model_dump(),
        # `description` arrives inside the summary dump -- it is inherited from
        # LobbySummary since the list card renders it. Passing it again here would be
        # a duplicate keyword argument, which is exactly what a redeclared model field
        # invites; the field now has a single owner.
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
    # Тот же разбор трёх способов приглашения, что и у POST /{id}/invite: ID —
    # основной путь, ник — удобный, ссылки без адресата — для «кого угодно».
    by_id = await resolve_user_ids(pool, payload.invited_user_ids)
    by_name = await resolve_invitees(pool, payload.invited_usernames, user.id)
    # Ключ через `#` исключает столкновение, когда в одном запросе смешаны ID и
    # ник: без него `alice` и `#alice` схлопнулись бы в одну запись. Побочный
    # эффект — один человек под двумя ключами (`#7` и `alice`) проходит проверку
    # словаря, поэтому дубликат ловится отдельно, до INSERT: иначе его поймал бы
    # только UNIQUE(lobby_id, user_id) и отдал сырой UniqueViolation наружу, то
    # есть 500 на запросе, чей дефект виден во входных данных.
    invitees = {**by_name, **{f"#{uid}": uid for uid in by_id}}
    reject_duplicate_invitees(invitees)
    async with pool.acquire() as conn, conn.transaction():
        lobby = await conn.fetchrow(
            """
            INSERT INTO lobbies (owner_id, title, description, voting_type, alternatives,
                                 experts_required, score_min, score_max, share_results)
            VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9)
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
            payload.share_results,
        )
        # Сначала безымянные слоты, затем именные: владельцу полезнее получить
        # «место на любого» раньше, чем расходуемое именное (как и в /invite).
        slots = _next_slots(
            await next_slot_index(conn, int(lobby["id"]), payload.experts_required),
            payload.requested_slots,
            payload.experts_required,
        )
        for slot in slots[: payload.open_links]:
            await conn.execute(
                _INSERT_OPEN_PARTICIPANT_SQL,
                lobby["id"],
                generate_invite_token(),
                slot,
            )
        for (user_id, slot) in zip(
            invitees.values(), slots[payload.open_links :], strict=True
        ):
            await conn.execute(
                _INSERT_PARTICIPANT_SQL,
                lobby["id"],
                user_id,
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
    # ID — основной путь, ник — удобный. Оба разрешаются до общего user_id, дальше
    # разницы нет: слот выдаётся одинаково, токен одноразовый.
    by_id = await resolve_user_ids(pool, payload.user_ids)
    by_name = await resolve_invitees(pool, payload.usernames, user.id)
    invitees = {**by_name, **{f"#{uid}": uid for uid in by_id}}
    # Один человек под двумя ключами (`#7` и `alice`) не пересекается как словарь,
    # поэтому поймать его может только этот чек: иначе запрос упал бы сырым
    # UniqueViolation и вернул 500 вместо 400 на опечатке во входных данных.
    reject_duplicate_invitees(invitees)
    if await existing_invitee_ids(pool, lobby_id, list(invitees.values())):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=ALREADY_INVITED,
        )
    try:
        async with pool.acquire() as conn, conn.transaction():
            experts_required = int(access.lobby["experts_required"])
            # Универсальные ссылки занимают слоты первыми: они не привязаны к
            # конкретному человеку, и владельцу полезнее получить «слот на любого»
            # раньше, чем расходуемый именной слот.
            requested = int(payload.slots) + len(invitees)
            slots = _next_slots(
                await next_slot_index(conn, lobby_id, experts_required),
                requested,
                experts_required,
            )
            # Слоты без адресата: user_id = NULL. Такая строка не привязана ни к кому,
            # и её занимает тот, кто первым откроет ссылку под этим слотом.
            for slot in slots[: int(payload.slots)]:
                await conn.execute(
                    _INSERT_OPEN_PARTICIPANT_SQL,
                    lobby_id,
                    generate_invite_token(),
                    slot,
                )
            for (user_id, slot) in zip(
                invitees.values(), slots[int(payload.slots) :], strict=True
            ):
                await conn.execute(
                    _INSERT_PARTICIPANT_SQL,
                    lobby_id,
                    user_id,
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
    # Возвращаем только то, что добавлено этим вызовом: иначе в ответе окажутся
    # приглашения прошлых вызовов, и владелец не отличит новые от старых.
    # `user_id IS NULL` — это и есть новые универсальные слоты, поэтому их нельзя
    # отсечь по user_id, как именные.
    added = await pool.fetch(_INVITATIONS_SQL, lobby_id)
    wanted = set(invitees.values())
    return [
        Invitation(
            username=row["username"],
            invite_token=row["invite_token"],
            token_used=row["token_used"],
            joined_at=row["joined_at"],
            open_slot=bool(row["open_slot"]),
        )
        for row in added
        if bool(row["open_slot"]) or row["user_id"] in wanted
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
        # Строка с `user_id IS NULL` — универсальная ссылка, ещё не занятая
        # никем. Её может активировать любой зарегистрированный: в этом и смысл
        # ссылки «без адресата».
        #
        # Человек, который УЖЕ приглашён именем, не может занять свободный слот
        # иначе: одна и та же учётка получила бы две строки в одном лобби, и
        # `UNIQUE(lobby_id, user_id)` упал бы сырым UniqueViolation наружу — то
        # есть 500 вместо понятного 409. Проверка идёт по всем участникам лобби,
        # а не только по текущему слоту, иначе дубль возник бы на второй ссылке.
        if participant["user_id"] is None:
            if (
                await conn.fetchval(
                    "SELECT 1 FROM lobby_participants"
                    " WHERE lobby_id = $1 AND user_id = $2",
                    lobby_id,
                    user.id,
                )
                is not None
            ):
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=ALREADY_INVITED,
                )
            await conn.execute(
                "UPDATE lobby_participants SET user_id = $2 WHERE id = $1",
                participant["id"],
                user.id,
            )
        elif participant["user_id"] != user.id:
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


_PENDING_INVITE_SQL = """
SELECT p.id, p.invite_token, p.slot_index
  FROM lobby_participants p
 WHERE p.lobby_id = $1 AND p.user_id = $2 AND NOT p.token_used
"""


async def _require_pending_invite(lobby_id: int, user_id: int) -> asyncpg.Record:
    """Строка непринятого приглашения самого вызывающего.

    Отдельная проверка вместо `require_lobby_viewer`: принять или отклонить
    приглашение должен иметь право ровно тот, кого пригласили, а вход в лобби
    ему по определению ещё закрыт.
    """
    row = await get_pool().fetchrow(_PENDING_INVITE_SQL, lobby_id, user_id)
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="no pending invitation for this account",
        )
    return row


@router.post("/{lobby_id}/accept-invitation", response_model=JoinResult)
async def accept_invitation(
    lobby_id: int,
    user: Annotated[CurrentUser, Depends(get_current_user)],
) -> JoinResult:
    """Принять приглашение, адресованное текущему аккаунту.

    Токен вызывающему не нужен и не передаётся: сервер находит строку приглашения
    сам. Одноразовость сохраняется — строка помечается `token_used`. Повторный
    вызов (или вызов после входа по ссылке-токену через `POST /join`) непринятой
    строки уже не находит и отдаёт `404`: приглашение принято, принимать больше
    нечего.
    """
    participant = await _require_pending_invite(lobby_id, user.id)
    async with get_pool().acquire() as conn, conn.transaction():
        await conn.execute(
            "UPDATE lobby_participants SET token_used = TRUE, joined_at = NOW()"
            " WHERE id = $1",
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


@router.delete("/{lobby_id}/invitation", status_code=status.HTTP_204_NO_CONTENT)
async def decline_invitation(
    lobby_id: int,
    user: Annotated[CurrentUser, Depends(get_current_user)],
) -> Response:
    """Отклонить приглашение.

    Строка приглашения удаляется целиком: она не давала доступа и не занимала
    место участника, поэтому хранить её после явного отказа незачем. Если позже
    владелец пришлёт приглашение снова, это будет новая строка и новый токен.
    """
    participant = await _require_pending_invite(lobby_id, user.id)
    async with get_pool().acquire() as conn, conn.transaction():
        await conn.execute(
            "DELETE FROM lobby_participants WHERE id = $1", participant["id"]
        )
        await conn.execute(
            "INSERT INTO audit_log (user_id, lobby_id, action)"
            " VALUES ($1, $2, 'decline_invitation')",
            user.id,
            lobby_id,
        )
        counts = await load_counts(conn, lobby_id)
    if counts is not None:
        await manager.broadcast(lobby_id, lobby_state_event(counts))
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.delete("/{lobby_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_lobby(
    lobby_id: int,
    user: Annotated[CurrentUser, Depends(get_current_user)],
) -> Response:
    """Удалить лобби. Только владелец.

    Завершённое лобби удаляется наравне с активным: иначе у владельца нет
    возможности убрать старое голосование, а данные всё равно бесполезны.
    """
    pool = get_pool()
    owner_id = await pool.fetchval("SELECT owner_id FROM lobbies WHERE id = $1", lobby_id)
    if owner_id is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="lobby not found")
    if int(owner_id) != user.id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="only the lobby owner may delete it",
        )
    # Порядок важен: сначала строки, ссылающиеся на лобби, затем само лобби.
    # Универсальные слоты удаляются вместе с остальными — иначе висяли бы строки
    # уже несуществующего голосования.
    async with pool.acquire() as conn, conn.transaction():
        await conn.execute("DELETE FROM lobby_results WHERE lobby_id = $1", lobby_id)
        await conn.execute("DELETE FROM masked_shares WHERE lobby_id = $1", lobby_id)
        await conn.execute("DELETE FROM lobby_participants WHERE lobby_id = $1", lobby_id)
        await conn.execute("DELETE FROM audit_log WHERE lobby_id = $1", lobby_id)
        await conn.execute("DELETE FROM lobbies WHERE id = $1", lobby_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)
