"""Storage side of phase 2: the per-slot aggregates and their completion test.

Kept apart from ``app.routers.shares`` (which owns the HTTP surface) and
``app.routers.results`` (which owns the frozen outcome) so both can share one
definition of "has every slot published?" without either importing the other.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Final

import asyncpg

from app.services.smpc import (
    ShareValidationError,
    json_int_list,
    sum_slot_aggregates,
    sum_tie_aggregates,
)

#: Published in slot order so the aggregation is deterministic. The row order
#: cannot change any sum, but a stable read makes two reads byte-identical.
_AGGREGATES_SQL = """
SELECT slot_index, alt_aggregates, t_aggregate
  FROM slot_aggregates
 WHERE lobby_id = $1
 ORDER BY slot_index
"""
_PUBLISHED_SLOTS_SQL = "SELECT slot_index FROM slot_aggregates WHERE lobby_id = $1"
_INSERT_AGGREGATE_SQL = """
INSERT INTO slot_aggregates (lobby_id, slot_index, alt_aggregates, t_aggregate)
VALUES ($1, $2, $3::jsonb, $4)
"""
_TIE_AGGREGATE_SQL = """
SELECT COALESCE(SUM(t_aggregate), 0) FROM slot_aggregates WHERE lobby_id = $1
"""
_PUBLISHED_COUNT_SQL = "SELECT COUNT(*) FROM slot_aggregates WHERE lobby_id = $1"


@dataclass(frozen=True, slots=True)
class SlotAggregate:
    """One slot's published plaintext sums: ``A_k[j]`` and its tie aggregate."""

    slot_index: int
    alt_aggregates: list[int]
    t_aggregate: int | None


async def insert_slot_aggregate(
    conn: asyncpg.Connection,
    lobby_id: int,
    slot_index: int,
    alt_aggregates: list[int],
    t_aggregate: int | None,
) -> None:
    """Persist ``A_k``. The UNIQUE(lobby_id, slot_index) key is the resubmit guard."""
    await conn.execute(
        _INSERT_AGGREGATE_SQL, lobby_id, slot_index, list(alt_aggregates), t_aggregate
    )


async def load_slot_aggregates(
    conn: asyncpg.Connection, lobby_id: int, alternatives_count: int
) -> list[SlotAggregate]:
    """Every published ``A_k``, slot-ordered, with the JSONB re-validated."""
    rows = await conn.fetch(_AGGREGATES_SQL, lobby_id)
    aggregates: list[SlotAggregate] = []
    for row in rows:
        raw_tie: Final[object] = row["t_aggregate"]
        tie = None if raw_tie is None else int(raw_tie)
        aggregates.append(
            SlotAggregate(
                slot_index=int(row["slot_index"]),
                alt_aggregates=json_int_list(
                    row["alt_aggregates"], alternatives_count, "alt_aggregates"
                ),
                t_aggregate=tie,
            )
        )
    return aggregates


async def published_slot_indices(
    conn: asyncpg.Connection, lobby_id: int
) -> frozenset[int]:
    rows = await conn.fetch(_PUBLISHED_SLOTS_SQL, lobby_id)
    return frozenset(int(row["slot_index"]) for row in rows)


def every_slot_published(published: frozenset[int], experts_count: int) -> bool:
    """Completion test for phase 2: all N slots, no more and no fewer.

    Set equality rather than a count, for the same reason as the phase-1 barrier:
    a stray row outside ``[0, N)`` must not be able to stand in for a missing slot.
    """
    return published == frozenset(range(experts_count))


async def published_count(conn: asyncpg.Connection, lobby_id: int) -> int:
    value = await conn.fetchval(_PUBLISHED_COUNT_SQL, lobby_id)
    return int(value or 0)


async def stored_tie_correction_sum(conn: asyncpg.Connection, lobby_id: int) -> int:
    """``sum(T_k)`` as stored.

    ``SUM`` already collapsed the column in SQL, so this only re-asserts the
    integer type: a hand-edited row must not be able to push a string or a float
    into the Kendall W denominator.
    """
    raw = await conn.fetchval(_TIE_AGGREGATE_SQL, lobby_id)
    if raw is None:
        return 0
    if not isinstance(raw, int) or isinstance(raw, bool):
        raise ShareValidationError("t_aggregate must be an integer")
    return raw


def aggregate_totals(
    aggregates: list[SlotAggregate], alternatives_count: int
) -> list[int]:
    """``totals[j] = sum_k A_k[j]`` -- the public totals the ranking is built on.

    SECURITY (the confidentiality claim of the whole design): every term of this
    sum was decrypted by, and only by, the slot that produced it. The server owns
    no private key, so it can add these numbers up without ever being able to
    split them back into any expert's value ``v_{i,j}`` -- and therefore cannot
    reconstruct an individual submission even in principle.
    """
    return sum_slot_aggregates(
        (aggregate.alt_aggregates for aggregate in aggregates), alternatives_count
    )


def aggregate_tie_correction(
    aggregates: list[SlotAggregate], *, needs_ties: bool
) -> int:
    """``sum(T_k)``, the tie-correction input of Kendall W."""
    return sum_tie_aggregates(
        (aggregate.t_aggregate for aggregate in aggregates), needs_ties=needs_ties
    )


__all__ = [
    "SlotAggregate",
    "aggregate_tie_correction",
    "aggregate_totals",
    "every_slot_published",
    "insert_slot_aggregate",
    "load_slot_aggregates",
    "published_count",
    "published_slot_indices",
    "stored_tie_correction_sum",
]
