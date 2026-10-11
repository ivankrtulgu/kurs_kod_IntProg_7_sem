"""Results: the computation trigger (section 5.3) plus /results and /audit.

The input to every computation here is ``slot_aggregates`` -- one plaintext row
per slot, each written by the expert who decrypted that slot's inbox. There is no
table of shares to read and no ``alternative_index`` row to attribute, so a
partially-knowledgeable server has nothing to leak even with full SQL access.
"""

from __future__ import annotations

import logging
from typing import Annotated, Any, Final

import asyncpg
from fastapi import APIRouter, Depends, HTTPException, status

from app.auth.deps import (
    CurrentUser,
    LobbyAccess,
    get_current_user,
    require_lobby_viewer,
    require_owner_of_lobby,
)
from app.database import get_pool
from app.models.results import RankingItem, Results
from app.models.shares import AuditRecord
from app.services.aggregation import (
    TotalsInvariantError,
    borda_scores,
    build_ranking,
    direction_for,
    has_ties,
    is_ranking,
    kendall_w,
    methods_for,
    validate_totals,
)
from app.services.aggregation_store import (
    aggregate_tie_correction,
    aggregate_totals,
    load_slot_aggregates,
    stored_tie_correction_sum,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/lobbies", tags=["results"])

#: Опубликованный итог не может быть невозможным: это 422, а не 409. Разделение
#: осмысленное — 409 означает «сессию невозможно завершить» (не хватает
#: опубликованных A_k, лобби не завершено, результат не вычислен), а 422 означает
#: «присланные доли отвергнуты как арифметически невозможные». Первое — про
#: состояние протокола, второе — про содержимое присланного.
IMPOSSIBLE_TOTALS: Final[int] = status.HTTP_422_UNPROCESSABLE_CONTENT
#: Два префикса, а не один: «невозможно» и «нечем проверить» — разные диагнозы, и
#: сваливать их в одну формулировку значило бы обвинить эксперта в поломке его
#: лобби. Оба называют причину, не называя ничьих данных.
_REFUSAL_PREFIXES: Final[dict[str, str]] = {
    "impossible": "published aggregates are arithmetically impossible: ",
    "unverifiable": "published aggregates cannot be verified: ",
}
RESULTS_NOT_COMPUTED_SUFFIX: Final[str] = "the results were not computed"

_PARTICIPANT_COUNT_SQL = (
    "SELECT COUNT(*) FROM lobby_participants WHERE lobby_id = $1 AND token_used"
)
_STORED_RESULTS_SQL = """
SELECT totals, borda_scores, concordance_w, ranking, computed_at
  FROM lobby_results
 WHERE lobby_id = $1
"""
_AUDIT_SQL = """
SELECT a.action, u.username, a.created_at
  FROM audit_log a
  JOIN users u ON u.id = a.user_id
 WHERE a.lobby_id = $1
 ORDER BY a.created_at, a.id
"""
_UPSERT_RESULTS_SQL = """
INSERT INTO lobby_results (lobby_id, totals, borda_scores, concordance_w, ranking)
VALUES ($1, $2, $3, $4, $5)
ON CONFLICT (lobby_id) DO UPDATE SET
    totals        = EXCLUDED.totals,
    borda_scores  = EXCLUDED.borda_scores,
    concordance_w = EXCLUDED.concordance_w,
    ranking       = EXCLUDED.ranking,
    computed_at   = NOW()
"""
_COMPLETE_LOBBY_SQL = (
    "UPDATE lobbies SET status = 'completed', completed_at = NOW()"
    " WHERE id = $1 AND status = 'active'"
)


def _refuse_impossible_totals(
    totals: list[int],
    voting_type: str,
    experts_count: int,
    alternatives_count: int,
    score_min: int | None,
    score_max: int | None,
    lobby_id: int,
) -> None:
    """Отказать в завершении сессии, если итоговые суммы не могут быть верными.

    ВЫБОР ПОВЕДЕНИЯ ПРИ НАРУШЕНИИ: ничего не сохранять, а не сохранить
    «помеченным как негодный». Причина — транзакция вызывающего кода: отказ,
    поднятый здесь, откатывает и вставку последнего ``A_k``, и запись в
    ``lobby_results``, и флаг ``status = 'completed'``. Лобби навсегда остаётся
    ``active``, а ``GET /results`` по-прежнему отвечает 409 — то есть
    «результата нет» остаётся единственным возможным ответом.
    Альтернатива была бы «сохранить с флагом негодности», но она потребовала бы
    новой колонки и нового состояния в контракте ``/results``, а взамен оставила
    бы в базе ровно то самое неверное число, ради предотвращения которого проверка
    и затевана. Тихий сломанный итог хуже явного отказа, поэтому — отказ.

    СООБЩЕНИЕ НИЧЕГО НЕ ВЫДАЁТ О ВКЛАДЕ. В провод уходит только имя нарушенного
    инварианта и требуемое значение, выведенное из N и M, — оба общедоступны.
    Ни наблюдённая сумма, ни отдельные ``A_k``, ни оценки экспертов не
    возвращаются: в лог их кладёт сам сервер, у которого они и так есть.

    Оба вида отказа несут один и тот же HTTP-код и одну отмену записи, но
    различаются формулировкой (``exc.kind``): «арифметически невозможно» — это
    сработавшая защита от плохого клиента, «нечем проверить» — поломка данных на
    стороне сервера, и называть её виной эксперта нельзя.
    """
    try:
        validate_totals(
            totals,
            voting_type,
            experts_count,
            alternatives_count,
            score_min=score_min,
            score_max=score_max,
        )
    except TotalsInvariantError as exc:
        # Наблюдённые значения остаются в серверном логе: сервер и так их знает,
        # а без них диагностика «какой слот прислал ерунду» была бы невозможна.
        logger.warning(
            "lobby %s: refusing to complete, invariant %s violated (%s kind) "
            "(voting_type=%s, N=%s, M=%s, observed totals=%s)",
            lobby_id,
            exc.invariant,
            exc.kind,
            voting_type,
            experts_count,
            alternatives_count,
            totals,
        )
        raise HTTPException(
            status_code=IMPOSSIBLE_TOTALS,
            detail=(
                f"{_REFUSAL_PREFIXES[exc.kind]}{exc}; {RESULTS_NOT_COMPUTED_SUFFIX}"
            ),
        ) from exc


async def compute_and_store_results(
    conn: asyncpg.Connection, lobby: asyncpg.Record
) -> None:
    """Fold every published per-slot aggregate into the frozen outcome.

    Runs inside the caller's transaction, so the results row and the completion
    flag become visible together -- a client can never read ``status =
    'completed'`` and then 409 on a missing results row.

    Only sums of sums are added here. Each ``A_k`` was decrypted by slot k alone,
    and this process holds no private key, so ``totals`` is computable while every
    individual ``v_{i,j}`` stays unrecoverable.

    The totals are checked against the invariant of the voting type BEFORE
    anything is written. See ``validate_totals`` for why that check is possible
    at all and, more importantly, for what it does not prove.
    """
    lobby_id = int(lobby["id"])
    voting_type = str(lobby["voting_type"])
    alternatives: list[str] = list(lobby["alternatives"])
    alternatives_count = len(alternatives)
    experts_count = int(lobby["experts_required"])
    aggregates = await load_slot_aggregates(conn, lobby_id, alternatives_count)
    if len(aggregates) != experts_count:
        # The caller only calls this once every slot published, so a mismatch means
        # the roster changed underneath a live lobby. Refusing here is what keeps a
        # group of fewer than N experts from producing a plausible-looking W.
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"expected {experts_count} published aggregates, found {len(aggregates)}",
        )

    totals = aggregate_totals(aggregates, alternatives_count)
    _refuse_impossible_totals(
        totals,
        voting_type=voting_type,
        experts_count=experts_count,
        alternatives_count=alternatives_count,
        score_min=lobby["score_min"],
        score_max=lobby["score_max"],
        lobby_id=lobby_id,
    )
    # T_k is only meaningful where ties exist; for the other three voting types the
    # stored column is NULL and the correction is exactly zero.
    #
    # The guard is `has_ties`, not `is_ranking`: both are about Kendall W, but
    # only `ranking_with_ties` has a T_k. Guarding on `is_ranking` sent every
    # plain `ranking` lobby into the tie summation, where its lawful NULL
    # aggregates raised "t_aggregate is null" and the lobby could never be
    # scored. Note the ternary is gone entirely -- `aggregate_tie_correction`
    # now takes `needs_ties` and decides for itself, so a non-null aggregate
    # where none is expected is still refused instead of being ignored.
    tie_correction_sum = aggregate_tie_correction(
        aggregates, needs_ties=has_ties(voting_type)
    )

    borda = (
        borda_scores(totals, experts_count, alternatives_count)
        if is_ranking(voting_type)
        else None
    )
    concordance_w = (
        kendall_w(totals, experts_count, alternatives_count, tie_correction_sum)
        if is_ranking(voting_type)
        else None
    )
    ranking = build_ranking(totals, borda, direction_for(voting_type))

    await conn.execute(
        _UPSERT_RESULTS_SQL,
        lobby_id,
        {str(index): total for index, total in enumerate(totals)},
        None if borda is None else {str(index): value for index, value in enumerate(borda)},
        concordance_w,
        ranking,
    )
    await conn.execute(_COMPLETE_LOBBY_SQL, lobby_id)


@router.get("/{lobby_id}/results", response_model=Results)
async def get_results(
    lobby_id: int,
    user: Annotated[CurrentUser, Depends(get_current_user)],
    access: Annotated[LobbyAccess, Depends(require_lobby_viewer)],
) -> Results:
    """The frozen outcome. Cached in lobby_results -- never recomputed per request."""
    if access.lobby["status"] != "completed":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="results are available only after the lobby is completed",
        )
    pool = get_pool()
    stored = await pool.fetchrow(_STORED_RESULTS_SQL, lobby_id)
    if stored is None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail="results have not been computed yet"
        )
    alternatives: list[str] = list(access.lobby["alternatives"])
    voting_type = str(access.lobby["voting_type"])
    # `has_ties`, not `is_ranking`, for the same reason as the write path above.
    # Today `stored_tie_correction_sum` survives a plain `ranking` lobby only by
    # accident: SQL SUM over an all-NULL column yields NULL and the helper maps
    # that to 0. That is a coincidence of the storage layer, not a contract, and
    # it would break the moment the column stopped being summed in SQL.
    tie_correction_sum = (
        await stored_tie_correction_sum(pool, lobby_id) if has_ties(voting_type) else 0
    )
    participant_count = await pool.fetchval(_PARTICIPANT_COUNT_SQL, lobby_id)
    return Results(
        lobby_id=lobby_id,
        voting_type=access.lobby["voting_type"],
        direction=direction_for(voting_type),
        alternatives=alternatives,
        totals=_as_int_map(stored["totals"]),
        borda_scores=_as_int_map(stored["borda_scores"]),
        concordance_w=stored["concordance_w"],
        methods=methods_for(voting_type),
        tie_correction_sum=tie_correction_sum,
        ranking=_with_names(stored["ranking"], alternatives),
        participant_count=int(participant_count or 0),
        computed_at=stored["computed_at"],
    )


@router.get("/{lobby_id}/audit", response_model=list[AuditRecord])
async def get_audit(
    lobby_id: int,
    _user: Annotated[CurrentUser, Depends(get_current_user)],
    _access: Annotated[LobbyAccess, Depends(require_owner_of_lobby)],
) -> list[AuditRecord]:
    """Who did what in this lobby. Owner only, by contract section 5.4.

    Note what is *not* here even for the owner: no ciphertext, no aggregate, no
    timestamps per alternative. The log proves who took part, never what they said.
    """
    rows = await get_pool().fetch(_AUDIT_SQL, lobby_id)
    return [
        AuditRecord(
            action=str(row["action"]),
            username=str(row["username"]),
            created_at=row["created_at"],
        )
        for row in rows
    ]


def _as_int_map(raw: Any) -> dict[str, int] | None:
    """JSONB object keyed by alternative_index (see section 2 key-naming rule)."""
    if raw is None:
        return None
    return {str(key): int(value) for key, value in raw.items()}


def _with_names(raw: list[dict[str, Any]], alternatives: list[str]) -> list[RankingItem]:
    """Attach the alternative label to each stored ranking row."""
    return [
        RankingItem(
            index=int(item["index"]),
            name=alternatives[int(item["index"])],
            total=int(item["total"]),
            borda=None if item["borda"] is None else int(item["borda"]),
            position=int(item["position"]),
        )
        for item in raw
    ]
