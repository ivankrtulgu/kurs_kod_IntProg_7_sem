"""Storage of the masked per-slot rows and their completion test.

Kept apart from ``app.routers.shares`` (which owns the HTTP surface) and
``app.routers.results`` (which owns the frozen outcome) so both can share one
definition of "has every slot submitted?" without either importing the other.

A row here is ``y_i`` -- an expert's own vector with its pairwise masks added --
plus the masked tie correction. The server stores it without knowing how much of
it is the expert's and how much is mask, and a single row is meaningless on its
own: only the sum over all slots is.
"""

from __future__ import annotations

from dataclasses import dataclass

import asyncpg

from app.services.smpc import (
    ShareValidationError,
    json_int_list,
    sum_masked_ranks,
    sum_masked_ties,
    sum_masked_values,
)

#: Read in slot order so the aggregation is deterministic. The row order cannot
#: change a sum, but a stable read makes two reads byte-identical.
_ROWS_SQL = """
SELECT slot_index, values, t_value, rank_values
  FROM masked_shares
 WHERE lobby_id = $1
 ORDER BY slot_index
"""
_SUBMITTED_SLOTS_SQL = "SELECT slot_index FROM masked_shares WHERE lobby_id = $1"
_INSERT_SQL = """
INSERT INTO masked_shares (lobby_id, slot_index, values, t_value, rank_values)
VALUES ($1, $2, $3::jsonb, $4, $5::jsonb)
"""
#: ``SUM`` over a ``bigint`` widens to ``numeric`` in PostgreSQL, so asyncpg would
#: hand back a ``Decimal``. The explicit cast keeps the scalar a Python ``int`` and
#: the type assertion below meaningful rather than an accidental rejection.
_TIE_SQL = "SELECT COALESCE(SUM(t_value), 0)::bigint FROM masked_shares WHERE lobby_id = $1"
_COUNT_SQL = "SELECT COUNT(*) FROM masked_shares WHERE lobby_id = $1"


@dataclass(frozen=True, slots=True)
class MaskedShare:
    """One slot's masked row: ``y_i``, its masked tie correction, and (for
    ``scores``) the masked induced ranking that feeds Kendall W."""

    slot_index: int
    values: list[int]
    t_value: int | None
    rank_values: list[int] | None


async def insert_masked_share(
    conn: asyncpg.Connection,
    lobby_id: int,
    slot_index: int,
    values: list[int],
    t_value: int | None,
    rank_values: list[int] | None = None,
) -> None:
    """Persist ``y_i``. The UNIQUE(lobby_id, slot_index) key is the resubmit guard."""
    await conn.execute(
        _INSERT_SQL,
        lobby_id,
        slot_index,
        list(values),
        t_value,
        None if rank_values is None else list(rank_values),
    )


async def load_masked_shares(
    conn: asyncpg.Connection, lobby_id: int, alternatives_count: int
) -> list[MaskedShare]:
    """Every masked row, slot-ordered, with the JSONB re-validated."""
    rows = await conn.fetch(_ROWS_SQL, lobby_id)
    shares: list[MaskedShare] = []
    for row in rows:
        raw_tie = row["t_value"]
        tie = None if raw_tie is None else int(raw_tie)
        raw_ranks = row["rank_values"]
        ranks = (
            None
            if raw_ranks is None
            else json_int_list(raw_ranks, alternatives_count, "rank_values")
        )
        shares.append(
            MaskedShare(
                slot_index=int(row["slot_index"]),
                values=json_int_list(row["values"], alternatives_count, "values"),
                t_value=tie,
                rank_values=ranks,
            )
        )
    return shares


async def submitted_slot_indices(
    conn: asyncpg.Connection, lobby_id: int
) -> frozenset[int]:
    rows = await conn.fetch(_SUBMITTED_SLOTS_SQL, lobby_id)
    return frozenset(int(row["slot_index"]) for row in rows)


def every_slot_submitted(submitted: frozenset[int], experts_count: int) -> bool:
    """Completion test: all N slots, no more and no fewer.

    Set equality rather than a count: a stray row outside ``[0, N)`` must not be
    able to stand in for a missing slot.
    """
    return submitted == frozenset(range(experts_count))


async def submitted_count(conn: asyncpg.Connection, lobby_id: int) -> int:
    value = await conn.fetchval(_COUNT_SQL, lobby_id)
    return int(value or 0)


async def stored_tie_correction_sum(conn: asyncpg.Connection, lobby_id: int) -> int:
    """``sum(T_i)`` as stored.

    ``SUM`` already collapsed the column in SQL, so this only re-asserts the
    integer type: a hand-edited row must not be able to push a string or a float
    into the Kendall W denominator.
    """
    raw = await conn.fetchval(_TIE_SQL, lobby_id)
    if raw is None:
        return 0
    if not isinstance(raw, int) or isinstance(raw, bool):
        raise ShareValidationError("t_value must be an integer")
    return raw


def masked_totals(shares: list[MaskedShare], alternatives_count: int) -> list[int]:
    """``totals[j] = sum_i y_i[j] = sum_i v_i[j]`` -- the public totals.

    SECURITY (the confidentiality claim of the whole design): the masks in every
    row were derived from ECDH secrets the server cannot compute, so it can add
    these numbers up without ever being able to split them back into any expert's
    value ``v_{i,j}`` -- and therefore cannot reconstruct an individual
    submission even in principle.
    """
    return sum_masked_values((share.values for share in shares), alternatives_count)


def masked_tie_correction(shares: list[MaskedShare], *, needs_ties: bool) -> int:
    """``sum(T_i)``, the tie-correction input of Kendall W."""
    return sum_masked_ties((share.t_value for share in shares), needs_ties=needs_ties)


def masked_rank_totals(
    shares: list[MaskedShare], alternatives_count: int, *, needs_rank_channel: bool
) -> list[int]:
    """``R_j = sum_i rank_i[j]`` from the rank channel (``scores`` only).

    The masks cancel exactly as they do for ``values``: the client masked its own
    induced ranking with the same pairwise protocol, so the server can sum the
    channel without ever being able to order a single expert's scores.
    """
    return sum_masked_ranks(
        (share.rank_values for share in shares),
        alternatives_count,
        needs_rank_channel=needs_rank_channel,
    )


__all__ = [
    "MaskedShare",
    "every_slot_submitted",
    "insert_masked_share",
    "load_masked_shares",
    "masked_rank_totals",
    "masked_tie_correction",
    "masked_totals",
    "stored_tie_correction_sum",
    "submitted_count",
    "submitted_slot_indices",
]
