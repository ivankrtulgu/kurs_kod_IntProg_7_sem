"""Каталог слотов: `GET /lobbies/{id}/crypto/peers` и `POST` того же пути.

Коллекция ``/crypto/peers`` — это фаза 0 протокола, и она же единственное место,
где expert публикует свой открытый ключ. Два маршрута живут в одном модуле
намеренно: ответ на них один и тот же (``PeerList``), и клиент после публикации
ключа не должен делать второй запрос, чтобы понять, что получилось.

Приватный ключ наружу не уходит и поля для него здесь нет: сервер хранит только
SEC1-точку, которой адресуют конверты, и не имеет ни одной пары, которой можно
было бы их открыть.

Маршрут вынесен из ``app.routers.shares`` без изменения пути, метода и модели
ответа: переносить его нужно было, чтобы файл релея не рос двумя независимыми
правками сразу, а схема ``PeerList`` осталась ровно такой же, только с
аддитивными полями ``roster_closed`` / ``roster_ready_count``.
"""

from __future__ import annotations

from typing import Annotated, Final

import asyncpg
from fastapi import APIRouter, Depends, HTTPException, status

from app.auth.deps import (
    CurrentUser,
    LobbyAccess,
    get_current_user,
    require_participant,
)
from app.database import get_pool
from app.models.shares import PeerList, PeerSlot, PublishPeerKeyRequest
from app.services.barriers import load_roster_state
from app.services.slots import (
    NoSlotAssigned,
    PublicKeyError,
    caller_slot,
    normalize_public_key,
    peer_slots,
)

router = APIRouter(prefix="/lobbies", tags=["crypto"])

_KEY_ALREADY_BOUND: Final[str] = (
    "a different public key is already published for this slot; the envelopes sent "
    "under the previous key can no longer be opened"
)
_ACTIVE_ONLY: Final[str] = "lobby is already completed"

#: Ключ слота читается и пишется по строке состава, а не по полю тела запроса.
#: Слот решает, чей это ящик и какая сумма за ним стоит, поэтому клиент, способный
#: назвать свой слот, смог бы отвечать за другого эксперта.
_OWN_KEY_SQL: Final[str] = """
SELECT public_key
  FROM lobby_participants
 WHERE lobby_id = $1 AND user_id = $2
"""
#: FOR UPDATE: две вкладки одного эксперта публикуют ключ одновременно, и без
#: блокировки строки «проверил, что пусто» + «записал» допускает выигрыш второго
#: запроса -- тогда конверты, ушедшие под прежним ключом, остались бы
#: неоткрываемыми. Повторная публикация того же ключа идемпотентна, потому что
#: StrictMode монтирует эффект дважды.
_OWN_KEY_FOR_UPDATE_SQL: Final[str] = _OWN_KEY_SQL + " FOR UPDATE"
_BIND_KEY_SQL: Final[str] = """
UPDATE lobby_participants
   SET public_key = $3
 WHERE lobby_id = $1 AND user_id = $2 AND slot_index IS NOT NULL
"""
_AUDIT_SQL: Final[str] = (
    "INSERT INTO audit_log (user_id, lobby_id, action) VALUES ($1, $2, $3)"
)


def _shape_error(message: str) -> HTTPException:
    """A payload that does not match the protocol is a client error, not a 500."""
    return HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=message)


def _state_conflict(message: str) -> HTTPException:
    """A well-formed request refused because of where the protocol currently is."""
    return HTTPException(status_code=status.HTTP_409_CONFLICT, detail=message)


async def _my_slot(
    runner: asyncpg.Pool | asyncpg.Connection, lobby_id: int, user_id: int
) -> int:
    """The caller's own slot, translated into the HTTP contract's 403.

    Always the roster's own answer and never a request field, and the underlying
    ``caller_slot`` additionally re-checks ``token_used``, so a redeemed token is
    the only thing that ever unlocks a slot -- see ``app.services.slots``.
    """
    try:
        return await caller_slot(runner, lobby_id, user_id)
    except NoSlotAssigned as exc:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=exc.detail) from exc


async def _directory(
    pool: asyncpg.Pool, lobby_id: int, user_id: int, experts_required: int
) -> PeerList:
    """The directory in slot order, plus the roster-closed verdict.

    Participants only: an expert needs every other slot's key before it can seal a
    single share, and nobody outside the group has any use for the list. A null
    ``public_key`` means that expert has not published its key yet, which is what
    makes "wait for your peers" a client-side decision rather than a server error.
    """
    my_slot = await _my_slot(pool, lobby_id, user_id)
    peers = await peer_slots(pool, lobby_id)
    roster = await load_roster_state(pool, lobby_id, experts_required)
    return PeerList(
        experts_required=experts_required,
        my_slot=my_slot,
        slots=[
            PeerSlot(
                slot_index=peer.slot_index,
                user_id=peer.user_id,
                username=peer.username,
                public_key=peer.public_key,
            )
            for peer in peers
        ],
        roster_closed=roster.closed,
        roster_ready_count=roster.ready_count,
    )


@router.get("/{lobby_id}/crypto/peers", response_model=PeerList)
async def crypto_peers(
    lobby_id: int,
    user: Annotated[CurrentUser, Depends(get_current_user)],
    access: Annotated[LobbyAccess, Depends(require_participant)],
) -> PeerList:
    """The public key directory of the group, in slot order."""
    pool = get_pool()
    return await _directory(pool, lobby_id, user.id, int(access.lobby["experts_required"]))


@router.post("/{lobby_id}/crypto/peers", response_model=PeerList)
async def publish_peer_key(
    lobby_id: int,
    payload: PublishPeerKeyRequest,
    user: Annotated[CurrentUser, Depends(get_current_user)],
    access: Annotated[LobbyAccess, Depends(require_participant)],
) -> PeerList:
    """Publish the caller's own slot public key, then return the whole directory.

    Idempotent for the same key -- a re-mount in React StrictMode republishes it
    and must not fail the session. A *different* key for a slot that already has
    one is refused with 409 rather than overwritten: the private key of the
    previous pair is unrecoverable, so every envelope already sent under it is
    unopenable, and silently replacing the key would destroy the session for
    everyone else instead of naming the dead end.
    """
    if access.lobby["status"] != "active":
        raise _state_conflict(_ACTIVE_ONLY)
    try:
        key = normalize_public_key(payload.public_key)
    except PublicKeyError as exc:
        raise _shape_error(str(exc)) from exc
    if key is None:
        raise _shape_error("public_key must be a non-empty base64 string")
    pool = get_pool()
    async with pool.acquire() as conn, conn.transaction():
        slot_index = await _my_slot(conn, lobby_id, user.id)
        stored = await conn.fetchval(_OWN_KEY_FOR_UPDATE_SQL, lobby_id, user.id)
        if stored is not None and str(stored) != key:
            # Прежний приватный ключ не пережил перезагрузку вкладки, поэтому новый
            # открытый ключ обязательно другой — и раньше это заканчивалось вечным
            # отказом: страница «ключ потерян», кнопка сброса не помогает, потому что
            # серверный ключ всё равно чужой.
            #
            # Подменить ключ МОЖНО ровно тогда, когда под старым никто ничего не
            # зашифровал. Проверяются оба направления:
            #   * ни один конверт не ОТПРАВЛЕН этим слотом — иначе его собственная
            #     отправка останется зашифрованной под прежним ключом;
            #   * ни один конверт не АДРЕСОВАН этому слоту — иначе чужие доли,
            #     зашифрованные под прежним открытым ключом, осиротеют, и
            #     `A_k` участника перестанет сходиться.
            # Проверка только по отправленным (как было раньше) недостаточна: именно
            # второй случай давал `recipient_slot is not one of` при смене ключа.
            touched = await conn.fetchrow(
                "SELECT"
                " EXISTS (SELECT 1 FROM share_blobs"
                "         WHERE lobby_id = $1 AND sender_slot = $2) AS sent,"
                " EXISTS (SELECT 1 FROM share_blobs"
                "         WHERE lobby_id = $1 AND recipient_slot = $2) AS addressed"
                "  FROM lobby_participants WHERE id = ("
                "    SELECT id FROM lobby_participants"
                "     WHERE lobby_id = $1 AND slot_index = $2)",
                lobby_id,
                slot_index,
            )
            if touched is None or bool(touched["sent"]) or bool(touched["addressed"]):
                raise _state_conflict(_KEY_ALREADY_BOUND)
            await conn.execute(_BIND_KEY_SQL, lobby_id, user.id, key)
            await conn.execute(_AUDIT_SQL, user.id, lobby_id, "publish_key")
        if stored is None:
            await conn.execute(_BIND_KEY_SQL, lobby_id, user.id, key)
            await conn.execute(_AUDIT_SQL, user.id, lobby_id, "publish_key")
    return await _directory(pool, lobby_id, user.id, int(access.lobby["experts_required"]))


__all__ = ["router"]
