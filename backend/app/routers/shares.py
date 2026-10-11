"""The SMPC relay endpoints: phase 1 upload, inbox, phase 2 publish.

The key directory is not here: ``GET``/``POST /lobbies/{id}/crypto/peers`` moved
to :mod:`app.routers.crypto_peers` together with the key-publication call, so the
whole phase 0 of the protocol -- who the group is, whether it is complete, and
the ``roster_closed`` verdict phase 1 is gated on -- lives in one module instead
of being split across two.

Route order matters. ``POST /lobbies/{lobby_id}/submit-shares`` is defined here
and not in ``app.routers.voting``, which no longer declares it at all. Starlette
resolves by registration order, so this router is mounted after ``voting`` in
``app.main.create_app`` -- the point of that ordering is only that neither router
claims the path twice, which is what keeps the ambiguity from ever reaching the
router.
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
from app.models.shares import (
    InboxExpectation,
    InboxShare,
    InboxTieShare,
    PublishAggregateRequest,
    PublishAggregateResponse,
    ShareInbox,
    SubmitSharesRequest,
    SubmitSharesResponse,
)
from app.routers.results import compute_and_store_results
from app.services.aggregation_store import (
    every_slot_published,
    insert_slot_aggregate,
    published_count,
    published_slot_indices,
)
from app.services.barriers import inbox_is_complete, load_inbox_senders, load_roster_state
from app.services.lobby_state import (
    load_counts,
    load_submitted_slots,
    manager,
    shares_locked_event,
    votes_updated_event,
)
from app.services.phase1 import StagedBlob, stage_shares
from app.services.smpc import ShareValidationError
from app.services.slots import NoSlotAssigned, caller_slot

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/lobbies", tags=["shares"])

UNPROCESSABLE: Final[int] = status.HTTP_422_UNPROCESSABLE_CONTENT
ALREADY_SUBMITTED: Final[str] = "this expert has already submitted their encrypted shares"
ALREADY_PUBLISHED: Final[str] = "this slot has already published its aggregate"
BARRIER_NOT_REACHED: Final[str] = (
    "phase 2 is locked until every expert has submitted their encrypted shares"
)
#: Барьер состава, а не барьер фазы 1: ждём не отправку долей, а появление
#: открытого ключа у каждого слота, потому что соль KDF выводится именно из
#: этого набора. Сообщение намеренно называет оба числа -- эксперту, который
#: упёрся в отказ, нужно видеть, кого именно он ждёт, а не только факт отказа.
ROSTER_NOT_CLOSED: Final[str] = (
    "phase 1 is locked until the roster is closed: {ready} of {required} experts "
    "have published their slot public key, so the shared KDF salt is not final yet"
)
#: Отдельная формулировка для лобби, которому владелец недодал слотов: ждать
#: тут нечего, состав не закроется никогда, и эксперту нужно сказать об этом
#: прямо, а не отправлять в бесконечный опрос.
ROSTER_UNDERSTAFFED: Final[str] = (
    "phase 1 is locked: only {slots} of {required} slots are staffed, so this lobby "
    "can never close its roster; the owner must invite more experts"
)
#: Гейт публикации: ``A_k`` — сумма долей, которые слот k расшифровал САМ, и
#: недостающая доля от одного отправителя тихо занижает её настолько, что итог
#: остаётся правдоподобным. Сообщение называет оба счётчика, чтобы клиент мог
#: отличить «ждём ещё одного отправителя» от «слот вовсе не участвует».
INBOX_INCOMPLETE: Final[str] = (
    "phase 2 is locked until this slot holds a share from every other slot: "
    "expected {expected} distinct senders, got {received}"
)
TIED_VOTING_TYPE: Final[str] = "ranking_with_ties"

#: The two write-once guards, identified by TABLE rather than by constraint name.
#: An insert that trips either one is a protocol event (a resubmission), so it is
#: translated into 409 instead of escaping as a 500.
#:
#: Matching on `constraint_name` looked more precise and was actively broken. The
#: migrations declare these keys as anonymous `UNIQUE (...)` table constraints, so
#: the name is whatever PostgreSQL generates -- and that name is neither stable
#: nor even predictable here: the auto-generated name for the blob key is 68
#: characters, over the 63-byte identifier limit, so it cannot survive verbatim,
#: and the name this module used to compare against was a 69-character string the
#: database can never have stored. The comparison therefore never matched, the
#: 409 branch was dead code, and a duplicate submission surfaced as a 500 leaking
#: the raw asyncpg error. `table_name` is exact, stable, and immune to both
#: truncation and a future column rename.
_BLOB_TABLE: Final[str] = "share_blobs"
_AGGREGATE_TABLE: Final[str] = "slot_aggregates"

_INBOX_SQL: Final[str] = """
SELECT sender_slot, alt_index, is_tie, ciphertext
  FROM share_blobs
 WHERE lobby_id = $1 AND recipient_slot = $2
 ORDER BY is_tie, alt_index, sender_slot
"""
_INSERT_BLOB_SQL: Final[str] = """
INSERT INTO share_blobs (lobby_id, sender_slot, recipient_slot, alt_index, is_tie, ciphertext)
VALUES ($1, $2, $3, $4, $5, $6)
"""
_AUDIT_SQL: Final[str] = (
    "INSERT INTO audit_log (user_id, lobby_id, action) VALUES ($1, $2, $3)"
)
_LOBBY_STATUS_SQL: Final[str] = "SELECT status FROM lobbies WHERE id = $1"


def _shape_error(message: str) -> HTTPException:
    """A payload that does not match the protocol is a client error, not a 500."""
    return HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=message)


def _state_conflict(message: str) -> HTTPException:
    """A well-formed request refused because of where the protocol currently is."""
    return HTTPException(status_code=status.HTTP_409_CONFLICT, detail=message)


def _is_tie_voting(access: LobbyAccess) -> bool:
    return str(access.lobby["voting_type"]) == TIED_VOTING_TYPE


async def _require_my_slot(
    runner: asyncpg.Pool | asyncpg.Connection, lobby_id: int, user_id: int
) -> int:
    """The caller's slot, translated into the HTTP contract's 403.

    The slot is always resolved from the roster row this server itself wrote when
    the invitation token was redeemed, never from a request field -- a slot
    decides whose mailbox a blob is filed under and which partial aggregate may
    be written, so a client able to name its own slot could answer for another
    expert. ``require_participant`` has already proved the caller is a joined
    non-owner participant; this narrows that to "and holds a slot at all", which
    is exactly what a standby invitee (NULL slot) is not.
    """
    try:
        return await caller_slot(runner, lobby_id, user_id)
    except NoSlotAssigned as exc:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=exc.detail) from exc


async def _insert_blob(
    conn: asyncpg.Connection, lobby_id: int, sender_slot: int, blob: StagedBlob
) -> None:
    await conn.execute(
        _INSERT_BLOB_SQL,
        lobby_id,
        sender_slot,
        blob.recipient_slot,
        blob.alt_index,
        blob.is_tie,
        blob.ciphertext,
    )


@router.post("/{lobby_id}/submit-shares", response_model=SubmitSharesResponse)
async def submit_shares(
    lobby_id: int,
    payload: SubmitSharesRequest,
    user: Annotated[CurrentUser, Depends(get_current_user)],
    access: Annotated[LobbyAccess, Depends(require_participant)],
) -> SubmitSharesResponse:
    """Phase 1: store one expert's sealed shares, exactly once.

    SHAPE ONLY. Every check is about cardinality, indexing and encoding. The
    server never attempts to decrypt a blob and holds no key that would let it, so
    what lands in ``share_blobs`` is ``M * (N - 1)`` opaque strings whose
    plaintexts were addressed to slots this process cannot impersonate.

    The one check that is not about shape is the roster barrier, and it is
    load-bearing: see the comment at the refusal below.
    """
    if access.lobby["status"] != "active":
        raise _state_conflict("lobby is already completed")
    needs_ties = _is_tie_voting(access)
    if needs_ties and payload.t_shares is None:
        raise HTTPException(
            status_code=UNPROCESSABLE, detail=f"t_shares is required for {TIED_VOTING_TYPE}"
        )
    if not needs_ties and payload.t_shares is not None:
        raise HTTPException(
            status_code=UNPROCESSABLE,
            detail=f"t_shares is not allowed for voting_type={access.lobby['voting_type']}",
        )

    experts_count = int(access.lobby["experts_required"])
    alternatives_count = len(access.lobby["alternatives"])
    pool = get_pool()
    sender_slot = await _require_my_slot(pool, lobby_id, user.id)
    try:
        staged = stage_shares(
            [
                (blob.alt_index, blob.recipient_slot, blob.ciphertext)
                for blob in payload.shares
            ],
            [(blob.recipient_slot, blob.ciphertext) for blob in (payload.t_shares or ())],
            alternatives_count=alternatives_count,
            experts_count=experts_count,
            sender_slot=sender_slot,
            needs_ties=needs_ties,
        )
    except ShareValidationError as exc:
        raise _shape_error(str(exc)) from exc

    before = await load_submitted_slots(pool, lobby_id)
    try:
        async with pool.acquire() as conn, conn.transaction():
            roster = await load_roster_state(conn, lobby_id, experts_count)
            # БАРЬЕР СОСТАВА. Соль KDF выводит браузер каждого эксперта из набора
            # уже опубликованных открытых ключей, поэтому набор обязан быть
            # окончательным ДО первого ушедшего шифротекста. Эксперт, отправивший
            # доли по неполному списку, заморозил бы соль, которой у остальных
            # нет: конверты не открылись бы НИКОГДА, и отказ выглядел бы как
            # ошибка криптографии, а не как недособранная группа. Проверка в
            # транзакции, а не по событию WebSocket: событие -- подсказка
            # клиенту, а основание пропустить фазу. Состав только растёт, так
            # что гонка с публикацией последнего ключа разрешается отказом и
            # повтором, а не стартом фазы на неполном наборе.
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
            for blob in staged:
                await _insert_blob(conn, lobby_id, sender_slot, blob)
            await conn.execute(_AUDIT_SQL, user.id, lobby_id, "submit_shares")
            counts = await load_counts(conn, lobby_id)
            if counts is None:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="lobby not found")
            # Only the submission that actually completes the barrier opens it, so
            # the event fires exactly once per lobby however many slots land in the
            # same tick.
            opened = counts.shares_locked and sender_slot not in before
    except asyncpg.UniqueViolationError as exc:
        if exc.table_name != _BLOB_TABLE:
            raise
        raise _state_conflict(ALREADY_SUBMITTED) from exc

    # Broadcast only after the commit: nobody may observe uncommitted counters.
    await manager.broadcast(lobby_id, votes_updated_event(counts))
    if opened:
        await manager.broadcast(lobby_id, shares_locked_event(counts))
    return SubmitSharesResponse(
        submitted=True,
        submitted_count=counts.submitted_count,
        required=counts.experts_required,
        status=counts.status,
        shares_locked=counts.shares_locked,
    )


@router.get("/{lobby_id}/shares/inbox", response_model=ShareInbox)
async def shares_inbox(
    lobby_id: int,
    user: Annotated[CurrentUser, Depends(get_current_user)],
    access: Annotated[LobbyAccess, Depends(require_participant)],
) -> ShareInbox:
    """Every blob addressed to the caller's own slot -- the only slot it can read,
    because the query filters on the roster-derived slot rather than a parameter.

    Safe to poll before the barrier: the response simply holds fewer blobs, and
    ``expected`` says what it will hold once every expert has uploaded, so a
    browser can render progress without a second round trip.
    """
    pool = get_pool()
    my_slot = await _require_my_slot(pool, lobby_id, user.id)
    experts_count = int(access.lobby["experts_required"])
    rows = await pool.fetch(_INBOX_SQL, lobby_id, my_slot)
    submitted = await load_submitted_slots(pool, lobby_id)
    return ShareInbox(
        locked=submitted == frozenset(range(experts_count)),
        expected=InboxExpectation(
            shares=len(access.lobby["alternatives"]) * (experts_count - 1),
            t_shares=(experts_count - 1) if _is_tie_voting(access) else 0,
        ),
        shares=[
            InboxShare(
                sender_slot=int(row["sender_slot"]),
                alt_index=int(row["alt_index"]),
                ciphertext=str(row["ciphertext"]),
            )
            for row in rows
            if not row["is_tie"]
        ],
        t_shares=[
            InboxTieShare(
                sender_slot=int(row["sender_slot"]), ciphertext=str(row["ciphertext"])
            )
            for row in rows
            if row["is_tie"]
        ],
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
    """Compute and store results once every slot's ``A_k`` is committed.

    Runs after the publishing transaction has committed and takes a row lock on the
    lobby, so concurrent finalizers queue up instead of all reading the same partial
    set. The last one through sees the complete set and finishes the session.

    Returns whether *this* call is the one that closed the lobby, which is what the
    response reports back to the expert who happened to publish last.
    """
    async with pool.acquire() as conn, conn.transaction():
        # FOR UPDATE first: the lock is taken before the set is read, otherwise two
        # finalizers could both read a partial set and then both proceed.
        locked = await conn.fetchrow(_LOCK_LOBBY_SQL, lobby_id)
        if locked is None or locked["status"] == "completed":
            return False
        published = await published_slot_indices(conn, lobby_id)
        if not every_slot_published(published, experts_count):
            return False
        lobby = await conn.fetchrow(_FINALIZE_LOBBY_SQL, lobby_id)
        if lobby is None:  # pragma: no cover - the lock just proved the row exists
            return False
        await compute_and_store_results(conn, lobby)
        return True


@router.post("/{lobby_id}/publish-aggregate", response_model=PublishAggregateResponse)
async def publish_aggregate(
    lobby_id: int,
    payload: PublishAggregateRequest,
    user: Annotated[CurrentUser, Depends(get_current_user)],
    access: Annotated[LobbyAccess, Depends(require_participant)],
) -> PublishAggregateResponse:
    """Phase 2: store slot k's plaintext sums, once, and freeze the results.

    Refusing to publish before the barrier is load-bearing rather than cosmetic. A
    slot that summed its inbox early would publish a partial sum of a group that
    is not complete yet, and the server would store it as if it were final -- a
    silently wrong total that no later submission could repair, because
    ``slot_aggregates`` is write-once. The barrier test therefore runs inside the
    same transaction as the insert, so no concurrent phase-1 submission can slip
    between the check and the write.

    The inbox-completeness test that follows is the second, independent half of
    the same argument, and it is the half that survives a relay that loses a
    ciphertext: the barrier above only proves that all N slots *sent*, not that
    this particular slot still *holds* everything they sent.
    """
    if access.lobby["status"] != "active":
        raise _state_conflict("lobby is already completed")
    needs_ties = _is_tie_voting(access)
    if needs_ties and payload.t_aggregate is None:
        raise HTTPException(
            status_code=UNPROCESSABLE, detail=f"t_aggregate is required for {TIED_VOTING_TYPE}"
        )
    if not needs_ties and payload.t_aggregate is not None:
        raise HTTPException(
            status_code=UNPROCESSABLE,
            detail=(
                "t_aggregate is not allowed for "
                f"voting_type={access.lobby['voting_type']}"
            ),
        )
    alternatives_count = len(access.lobby["alternatives"])
    if len(payload.alt_aggregates) != alternatives_count:
        raise _shape_error(
            f"alt_aggregates must hold exactly {alternatives_count} entries, "
            f"got {len(payload.alt_aggregates)}"
        )

    experts_count = int(access.lobby["experts_required"])
    pool = get_pool()
    slot_index = await _require_my_slot(pool, lobby_id, user.id)
    completed_now = False
    try:
        async with pool.acquire() as conn, conn.transaction():
            submitted = await load_submitted_slots(conn, lobby_id)
            if submitted != frozenset(range(experts_count)):
                raise _state_conflict(BARRIER_NOT_REACHED)
            # ГЕЙТ ПУБЛИКАЦИИ. Барьер выше доказывает, что все N слотов ОТПРАВИЛИ
            # доли, но не то, что этот слот всё ещё ВЛАДЕЕТ ими. ``A_k`` -- сумма
            # долей, которые слот k расшифровал сам, поэтому выброшенный конверт
            # тихо занижает её, а вместе с ней и ``sum_k A_k[j]``, которое обязано
            # равняться ``sum_i v_{i,j}``. Ничего downstream этого не заметит:
            # сумма целых чисел не проверяема, итог выглядит правдоподобно, и
            # коэффициент конкордации Кендалла W оказывается посчитан для неверных
            # рангов -- тихо и для всей сессии. Отказ здесь превращает отказ
            # сервера в явный провал сессии: починить выброшенное нельзя, но и
            # сообщить о нём можно.
            senders = await load_inbox_senders(conn, lobby_id, slot_index)
            if not inbox_is_complete(senders, experts_count, slot_index):
                raise _state_conflict(
                    INBOX_INCOMPLETE.format(
                        expected=experts_count - 1, received=len(senders)
                    )
                )
            await insert_slot_aggregate(
                conn,
                lobby_id,
                slot_index,
                list(payload.alt_aggregates),
                payload.t_aggregate,
            )
            await conn.execute(_AUDIT_SQL, user.id, lobby_id, "publish_aggregate")
            published = await published_slot_indices(conn, lobby_id)
            if every_slot_published(published, experts_count):
                await compute_and_store_results(conn, access.lobby)
                completed_now = True
            count = await published_count(conn, lobby_id)
    except asyncpg.UniqueViolationError as exc:
        if exc.table_name != _AGGREGATE_TABLE:
            raise
        raise _state_conflict(ALREADY_PUBLISHED) from exc

    if completed_now:
        # The completion flag changed the lobby status, so the counters have to be
        # re-read or this final publication would report a finished lobby as active.
        counts = await load_counts(pool, lobby_id)
        if counts is not None:
            await manager.broadcast(lobby_id, votes_updated_event(counts))
    else:
        # ГОНКА ЗАВЕРШЕНИЯ. Публикации `A_k` приходят почти одновременно — фаза 2
        # у каждого эксперта стартует по своему опросу, — и каждая проверяет «все ли
        # слоты опубликованы` внутри СВОЕЙ транзакции, то есть видит только уже
        # закоммиченные строки. При трёх одновременных публикациях каждая успевает
        # увидеть неполный набор, и итоги не считает НИКТО: лобби навсегда остаётся
        # `active`, все `A_k` на месте, а `GET /results` отвечает 409. Наблюдалось
        # именно так.
        #
        # Повторная попытка делается ПОСЛЕ коммита и под блокировкой строки лобби:
        # финализаторы выстраиваются в очередь, и последний из них видит полный набор.
        # Повтор безопасен: `lobby_results.lobby_id` UNIQUE, а сама функция
        # завершает сессию, поэтому выигрывает ровно один.
        completed_now = await _finalize_if_complete(pool, lobby_id, experts_count)
        if completed_now:
            counts = await load_counts(pool, lobby_id)
            if counts is not None:
                await manager.broadcast(lobby_id, votes_updated_event(counts))
    status_row = await pool.fetchrow(_LOBBY_STATUS_SQL, lobby_id)
    lobby_status = "active" if status_row is None else str(status_row["status"])
    return PublishAggregateResponse(
        published=True,
        slot_index=slot_index,
        published_count=count,
        required=experts_count,
        status=lobby_status,
        completed=lobby_status == "completed",
    )


__all__ = ["router"]
