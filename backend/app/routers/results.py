"""Results: the computation trigger (section 5.3) plus /results and /audit.

The input to every computation here is ``masked_shares`` -- one row per slot, each
an expert's own vector with pairwise masks added. There is no table of unmasked
shares to read and no ``alternative_index`` row to attribute, so a
partially-knowledgeable server has nothing to leak even with full SQL access. The
masks cancel in the sum, so ``sum_i y_i = sum_i v_i`` exactly.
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
    carries_tie_correction,
    direction_for,
    is_ranking,
    kendall_w,
    methods_for,
    unscaled_rank_totals,
    uses_rank_channel,
    validate_totals,
)
from app.services.aggregation_store import (
    load_masked_shares,
    masked_rank_totals,
    masked_tie_correction,
    masked_totals,
    stored_tie_correction_sum,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/lobbies", tags=["results"])

#: Опубликованный итог не может быть невозможным: это 422, а не 409. Разделение
#: осмысленное — 409 означает «сессию невозможно завершить» (не хватает
#: замаскированных строк, лобби не завершено, результат не вычислен), а 422 означает
#: «присланные значения отвергнуты как арифметически невозможные». Первое — про
#: состояние протокола, второе — про содержимое присланного.
IMPOSSIBLE_TOTALS: Final[int] = status.HTTP_422_UNPROCESSABLE_CONTENT
#: Два префикса, а не один: «невозможно» и «нечем проверить» — разные диагнозы, и
#: сваливать их в одну формулировку значило бы обвинить эксперта в поломке его
#: лобби. Оба называют причину, не называя ничьих данных.
_REFUSAL_PREFIXES: Final[dict[str, str]] = {
    "impossible": "the submitted masked values are arithmetically impossible: ",
    "unverifiable": "the submitted masked values cannot be verified: ",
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
    """Fold every slot's masked row into the frozen outcome.

    Runs inside the caller's transaction, so the results row and the completion
    flag become visible together -- a client can never read ``status =
    'completed'`` and then 409 on a missing results row.

    Only sums of masked rows are added here. Each row's masks were derived from
    ECDH secrets this process cannot compute, so ``totals`` is computable while
    every individual ``v_{i,j}`` stays unrecoverable.

    The totals are checked against the invariant of the voting type BEFORE
    anything is written. See ``validate_totals`` for why that check is possible
    at all and, more importantly, for what it does not prove.
    """
    lobby_id = int(lobby["id"])
    voting_type = str(lobby["voting_type"])
    alternatives: list[str] = list(lobby["alternatives"])
    alternatives_count = len(alternatives)
    experts_count = int(lobby["experts_required"])
    shares = await load_masked_shares(conn, lobby_id, alternatives_count)
    if len(shares) != experts_count:
        # The caller only calls this once every slot submitted, so a mismatch means
        # the roster changed underneath a live lobby. Refusing here is what keeps a
        # group of fewer than N experts from producing a plausible-looking W.
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"expected {experts_count} submitted rows, found {len(shares)}",
        )

    raw_totals = masked_totals(shares, alternatives_count)
    _refuse_impossible_totals(
        raw_totals,
        voting_type=voting_type,
        experts_count=experts_count,
        alternatives_count=alternatives_count,
        score_min=lobby["score_min"],
        score_max=lobby["score_max"],
        lobby_id=lobby_id,
    )
    # Проверка выше работает в масштабе провода: у `ranking_with_ties` суммы
    # удвоены клиентом (см. TIE_RANK_SCALE), и инвариант ожидает удвоенную
    # величину. Публикуются же настоящие средние ранги, поэтому масштаб снимается
    # здесь и только здесь: Borda и W обязаны видеть те же числа, что и читатель.
    totals = unscaled_rank_totals(raw_totals, voting_type)
    # T_k is meaningful where ties exist: `ranking_with_ties` (from its own
    # ranking vector) and `scores` (from the ranking its scores imply). Both carry
    # a masked correction; the other two types store NULL and the sum is exactly 0.
    #
    # The guard is `carries_tie_correction`, not `is_ranking`: both are about
    # Kendall W, but not every ranking type has a T_k. `masked_tie_correction`
    # takes `needs_ties` and decides for itself, so a non-null correction where
    # none is expected is still refused instead of being ignored.
    tie_correction_sum = masked_tie_correction(
        shares, needs_ties=carries_tie_correction(voting_type)
    )

    borda = (
        borda_scores(totals, experts_count, alternatives_count)
        if is_ranking(voting_type)
        else None
    )
    # W is read off RANK sums. For `ranking*` those are the `totals` themselves;
    # for `scores` they come from the second masked channel, which each client
    # filled with the ranking its own scores imply. No other type has a ranking to
    # correlate orderings over.
    w_totals: list[float] | None
    if is_ranking(voting_type):
        w_totals = totals
    elif uses_rank_channel(voting_type):
        raw_rank_totals = masked_rank_totals(
            shares, alternatives_count, needs_rank_channel=True
        )
        # The same rank-sum invariant a ranking lobby is held to: every expert's
        # induced vector adds up to M(M+1)/2. A channel that violates it is
        # corrupt (or was built wrong), and publishing a W from it would be a lie,
        # so it is refused exactly like an impossible score/rank total.
        _refuse_impossible_totals(
            raw_rank_totals,
            voting_type="ranking",
            experts_count=experts_count,
            alternatives_count=alternatives_count,
            score_min=None,
            score_max=None,
            lobby_id=lobby_id,
        )
        w_totals = unscaled_rank_totals(raw_rank_totals, voting_type="ranking")
    else:
        w_totals = None
    concordance_w = (
        kendall_w(w_totals, experts_count, alternatives_count, tie_correction_sum)
        if w_totals is not None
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
    # Владелец может скрыть итоги от участников: эксперт получает 403, а факт
    # завершения всё равно остаётся общедоступным (стадии по WebSocket не меняются).
    if not access.is_owner and not access.lobby["share_results"]:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="the owner has hidden the results from participants",
        )
    pool = get_pool()
    stored = await pool.fetchrow(_STORED_RESULTS_SQL, lobby_id)
    if stored is None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail="results have not been computed yet"
        )
    alternatives: list[str] = list(access.lobby["alternatives"])
    voting_type = str(access.lobby["voting_type"])
    # `carries_tie_correction`, not `is_ranking`, for the same reason as the write
    # path above: `ranking_with_ties` and `scores` both carry a T_k, `ranking` and
    # `single_choice` do not. Today `stored_tie_correction_sum` would survive a
    # `ranking` lobby only by accident -- SQL SUM over an all-NULL column yields
    # NULL and the helper maps that to 0. That is a coincidence of the storage
    # layer, not a contract, so the guard stays explicit.
    tie_correction_sum = (
        await stored_tie_correction_sum(pool, lobby_id)
        if carries_tie_correction(voting_type)
        else 0
    )
    participant_count = await pool.fetchval(_PARTICIPANT_COUNT_SQL, lobby_id)
    return Results(
        lobby_id=lobby_id,
        voting_type=access.lobby["voting_type"],
        direction=direction_for(voting_type),
        alternatives=alternatives,
        totals=_as_number_map(stored["totals"]),
        borda_scores=_as_number_map(stored["borda_scores"]),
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


def _as_number_map(raw: Any) -> dict[str, float] | None:
    """JSONB object keyed by alternative_index (see section 2 key-naming rule).

    Values may be half-integer for ``ranking_with_ties`` (a pair tied on places
    2-3 leaves 5.5), so they are kept as floats; integral ones are converted to
    ``int`` only to keep the JSON free of a pointless ``.0``.
    """
    if raw is None:
        return None
    return {str(key): _number(value) for key, value in raw.items()}


def _number(value: Any) -> float:
    """Число из JSONB: ``5`` остаётся ``5``, ``5.5`` — остаётся ``5.5``."""
    number = float(value)
    return int(number) if number.is_integer() else number


def _with_names(raw: list[dict[str, Any]], alternatives: list[str]) -> list[RankingItem]:
    """Attach the alternative label to each stored ranking row."""
    return [
        RankingItem(
            index=int(item["index"]),
            name=alternatives[int(item["index"])],
            total=_number(item["total"]),
            borda=None if item["borda"] is None else _number(item["borda"]),
            position=int(item["position"]),
        )
        for item in raw
    ]
