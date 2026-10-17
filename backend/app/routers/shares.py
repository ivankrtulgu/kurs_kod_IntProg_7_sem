"""The secure-aggregation relay: masked submission and automatic finalization.

The key directory is not here: ``GET``/``POST /lobbies/{id}/crypto/peers`` live in
:mod:`app.routers.crypto_peers`, together with the key-publication call, so the
whole phase 0 of the protocol -- who the group is, whether it is complete, and
the ``roster_closed`` verdict a submission is gated on -- lives in one module.

Route order matters. ``POST /lobbies/{lobby_id}/submit-shares`` is defined here
and not in ``app.routers.voting``, which does not declare it at all. Starlette
resolves by registration order, so this router is mounted after ``voting`` in
``app.main.create_app``; the point of that ordering is only that neither router
claims the path twice.

There is no inbox and no phase 2. An expert submits exactly once, and the server
finalizes the moment every slot has done so -- so nobody has to keep a tab open
or come back.
"""

from __future__ import annotations

import logging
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
from app.models.shares import SubmitSharesRequest, SubmitSharesResponse
from app.routers.results import compute_and_store_results
from app.services.aggregation_store import (
    every_slot_submitted,
    insert_masked_share,
    submitted_slot_indices,
)
from app.services.aggregation import carries_tie_correction, uses_rank_channel
from app.services.barriers import load_roster_state
from app.services.lobby_state import (
    load_counts,
    load_submitted_slots,
    manager,
    shares_locked_event,
    votes_updated_event,
)
from app.services.slots import NoSlotAssigned, caller_slot
from app.services.smpc import ShareValidationError, stage_masked_vote

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/lobbies", tags=["shares"])

UNPROCESSABLE: Final[int] = status.HTTP_422_UNPROCESSABLE_CONTENT
ALREADY_SUBMITTED: Final[str] = "this expert has already submitted their masked shares"
#: Барьер состава, а не барьер отправки: ждём не доли, а появление открытого ключа
#: у каждого слота, потому что попарные маски выводятся именно из этого набора.
#: Сообщение намеренно называет оба числа -- эксперту, который упёрся в отказ,
#: нужно видеть, кого именно он ждёт, а не только факт отказа.
ROSTER_NOT_CLOSED: Final[str] = (
    "submission is locked until the roster is closed: {ready} of {required} experts "
    "have published their slot public key, so the masks are not well-defined yet"
)
#: Отдельная формулировка для лобби, которому владелец недодал слотов: ждать
#: тут нечего, состав не закроется никогда, и эксперту нужно сказать об этом
#: прямо, а не отправлять в бесконечный опрос.
ROSTER_UNDERSTAFFED: Final[str] = (
    "submission is locked: only {slots} of {required} slots are staffed, so this lobby "
    "can never close its roster; the owner must invite more experts"
)

#: The write-once guard, identified by TABLE rather than by constraint name. An
#: insert that trips it is a protocol event (a resubmission), so it is translated
#: into 409 instead of escaping as a 500. `table_name` is exact, stable, and
#: immune to the PostgreSQL identifier truncation that made an earlier,
#: `constraint_name`-based comparison silently dead code.
_MASKED_TABLE: Final[str] = "masked_shares"

_AUDIT_SQL: Final[str] = (
    "INSERT INTO audit_log (user_id, lobby_id, action) VALUES ($1, $2, $3)"
)


def _shape_error(message: str) -> HTTPException:
    """A payload that does not match the protocol is a client error, not a 500."""
    return HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=message)


def _state_conflict(message: str) -> HTTPException:
    """A well-formed request refused because of where the protocol currently is."""
    return HTTPException(status_code=status.HTTP_409_CONFLICT, detail=message)


async def _require_my_slot(
    runner: asyncpg.Pool | asyncpg.Connection, lobby_id: int, user_id: int
) -> int:
    """The caller's slot, translated into the HTTP contract's 403.

    The slot is always resolved from the roster row this server itself wrote when
    the invitation token was redeemed, never from a request field. A slot decides
    which row a submission is filed under, so a client able to name its own slot
    could overwrite or impersonate another expert. ``require_participant`` has
    already proved the caller is a joined participant; this narrows that
    to "and holds a slot at all", which is exactly what a standby invitee (NULL
    slot) is not.
    """
    try:
        return await caller_slot(runner, lobby_id, user_id)
    except NoSlotAssigned as exc:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=exc.detail) from exc


@router.post("/{lobby_id}/submit-shares", response_model=SubmitSharesResponse)
async def submit_shares(
    lobby_id: int,
    payload: SubmitSharesRequest,
    user: Annotated[CurrentUser, Depends(get_current_user)],
    access: Annotated[LobbyAccess, Depends(require_participant)],
) -> SubmitSharesResponse:
    """Store one expert's masked row, exactly once, and finalize when it is the last.

    SHAPE ONLY. Every check is about length, type and bound. The server never
    attempts to unmask a cell and holds no key that would let it, so what lands in
    ``masked_shares`` is one row of numbers whose masks were drawn from ECDH
    secrets this process cannot reconstruct.

    The one check that is not about shape is the roster barrier, and it is
    load-bearing: see the comment at the refusal below.
    """
    if access.lobby["status"] != "active":
        raise _state_conflict("lobby is already completed")
    voting_type = str(access.lobby["voting_type"])
    # Two independent gates, not one: a tie correction and a rank channel are
    # different payloads for different reasons. Ties are expected for
    # `ranking_with_ties` AND for `scores` (its induced ranking has its own ties);
    # the rank channel is expected for `scores` alone. Presence is checked here so
    # the mismatch is a 422 about the contract, before any value is parsed.
    needs_ties = carries_tie_correction(voting_type)
    needs_ranks = uses_rank_channel(voting_type)
    if needs_ties and payload.t_value is None:
        raise HTTPException(
            status_code=UNPROCESSABLE,
            detail=f"t_value is required for voting_type={voting_type}",
        )
    if not needs_ties and payload.t_value is not None:
        raise HTTPException(
            status_code=UNPROCESSABLE,
            detail=f"t_value is not allowed for voting_type={voting_type}",
        )
    if needs_ranks and payload.rank_values is None:
        raise HTTPException(
            status_code=UNPROCESSABLE,
            detail=f"rank_values is required for voting_type={voting_type}",
        )
    if not needs_ranks and payload.rank_values is not None:
        raise HTTPException(
            status_code=UNPROCESSABLE,
            detail=f"rank_values is not allowed for voting_type={voting_type}",
        )

    experts_count = int(access.lobby["experts_required"])
    alternatives_count = len(access.lobby["alternatives"])
    pool = get_pool()
    sender_slot = await _require_my_slot(pool, lobby_id, user.id)
    try:
        staged = stage_masked_vote(
            list(payload.values),
            payload.t_value,
            alternatives_count=alternatives_count,
            needs_ties=needs_ties,
            rank_values=payload.rank_values,
            needs_rank_channel=needs_ranks,
        )
    except ShareValidationError as exc:
        raise _shape_error(str(exc)) from exc

    before = await load_submitted_slots(pool, lobby_id)
    try:
        async with pool.acquire() as conn, conn.transaction():
            roster = await load_roster_state(conn, lobby_id, experts_count)
            # БАРЬЕР СОСТАВА. Попарные маски выводятся из набора уже опубликованных
            # открытых ключей, поэтому набор обязан быть окончательным ДО первой
            # ушедшей замаскированной доли. Эксперт, отправивший доли по неполному
            # списку, вывел бы маски, которых нет у остальных: суммы не сократились
            # бы, а итог разошёлся бы с истинным -- и отказ выглядел бы как ошибка
            # криптографии, а не как недособранная группа. Проверка в транзакции, а
            # не по событию WebSocket: событие -- подсказка клиенту, а основание
            # пропустить фазу. Состав только растёт, так что гонка с публикацией
            # последнего ключа разрешается отказом и повтором.
            if not roster.closed:
                if roster.understaffed:
                    raise _state_conflict(
                        ROSTER_UNDERSTAFFED.format(
                            slots=roster.slot_count, required=experts_count
                        )
                    )
                raise _state_conflict(
                    ROSTER_NOT_CLOSED.format(
                        ready=roster.ready_count, required=experts_count
                    )
                )
            await insert_masked_share(
                conn,
                lobby_id,
                sender_slot,
                staged.values,
                staged.t_value,
                staged.rank_values,
            )
            await conn.execute(_AUDIT_SQL, user.id, lobby_id, "submit_shares")
            counts = await load_counts(conn, lobby_id)
            if counts is None:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="lobby not found")
            # Only the submission that actually completes the set opens the barrier,
            # so the event fires exactly once per lobby however many slots land in
            # the same tick.
            opened = counts.shares_locked and sender_slot not in before
    except asyncpg.UniqueViolationError as exc:
        if exc.table_name != _MASKED_TABLE:
            raise
        raise _state_conflict(ALREADY_SUBMITTED) from exc

    # Broadcast only after the commit: nobody may observe uncommitted counters.
    await manager.broadcast(lobby_id, votes_updated_event(counts))
    if opened:
        await manager.broadcast(lobby_id, shares_locked_event(counts))

    # ГОНКА ЗАВЕРШЕНИЯ. Отправки приходят почти одновременно, и каждая проверяет
    # «все ли слоты прислали?» внутри СВОЕЙ транзакции, то есть видит только уже
    # закоммиченные строки. При трёх одновременных отправках ни одна может не
    # увидеть полный набор, и тогда итог не посчитает НИКТО: все строки на месте, а
    # лобби навсегда остаётся `active`. Повтор делается ПОСЛЕ коммита и под
    # блокировкой строки лобби: финализаторы выстраиваются в очередь, и последний
    # из них видит полный набор. Повтор безопасен: итог пишется ON CONFLICT, а сам
    # финализатор завершает сессию, поэтому выигрывает ровно один.
    completed_now = await _finalize_if_complete(pool, lobby_id, experts_count)
    if completed_now:
        refreshed = await load_counts(pool, lobby_id)
        if refreshed is not None:
            # The completion flag changed the lobby status, so the counters have to
            # be re-read or the last submitter would see a finished lobby as active.
            await manager.broadcast(lobby_id, votes_updated_event(refreshed))
            counts = refreshed
    return SubmitSharesResponse(
        submitted=True,
        submitted_count=counts.submitted_count,
        required=counts.experts_required,
        status=counts.status,
        shares_locked=counts.shares_locked,
    )


_LOCK_LOBBY_SQL = "SELECT id, status FROM lobbies WHERE id = $1 FOR UPDATE"
#: The projection `compute_and_store_results` reads. Deliberately the same fields the
#: caller already had via `LobbyAccess`, so the numbers checked against the invariant
#: are the lobby's own, not a re-read with different semantics.
_FINALIZE_LOBBY_SQL = """
SELECT id, voting_type, status, experts_required, alternatives, score_min, score_max
  FROM lobbies
 WHERE id = $1
"""


async def _finalize_if_complete(
    pool: asyncpg.Pool, lobby_id: int, experts_count: int
) -> bool:
    """Compute and store results once every slot's masked row is committed.

    Runs after the submitting transaction has committed and takes a row lock on the
    lobby, so concurrent finalizers queue up instead of all reading the same partial
    set. The last one through sees the complete set and finishes the session.

    Returns whether *this* call is the one that closed the lobby, which is what the
    response reports back to the expert who happened to submit last.
    """
    async with pool.acquire() as conn, conn.transaction():
        # FOR UPDATE first: the lock is taken before the set is read, otherwise two
        # finalizers could both read a partial set and then both proceed.
        locked = await conn.fetchrow(_LOCK_LOBBY_SQL, lobby_id)
        if locked is None or locked["status"] == "completed":
            return False
        submitted = await submitted_slot_indices(conn, lobby_id)
        if not every_slot_submitted(submitted, experts_count):
            return False
        lobby = await conn.fetchrow(_FINALIZE_LOBBY_SQL, lobby_id)
        if lobby is None:  # pragma: no cover - the lock just proved the row exists
            return False
        await compute_and_store_results(conn, lobby)
        return True


__all__ = ["router"]
