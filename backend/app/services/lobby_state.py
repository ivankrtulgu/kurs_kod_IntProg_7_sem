"""WebSocket fan-out, lobby progress state and the phase-1 barrier.

Nothing about individual assessments passes through here. The payload carries
counters and status only, and every counter is derived from the relay's
*existence* -- a row in ``masked_shares`` proves an expert submitted, and its
``values`` column is never selected.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Protocol

import asyncpg
from fastapi import WebSocket, WebSocketDisconnect

logger = logging.getLogger(__name__)


class QueryRunner(Protocol):
    """Anything able to run a single-row query: an asyncpg Pool or Connection."""

    async def fetchrow(self, query: str, *args: object) -> asyncpg.Record | None: ...


class QueryFetcher(Protocol):
    """Anything able to run a multi-row query, e.g. ``asyncpg.Pool.fetch``."""

    async def fetch(self, query: str, *args: object) -> list[asyncpg.Record]: ...


@dataclass(frozen=True, slots=True)
class LobbyCounts:
    lobby_id: int
    status: str
    experts_required: int
    joined_count: int
    submitted_count: int
    submitted_slots: frozenset[int] = frozenset()

    @property
    def completed(self) -> bool:
        return self.status == "completed"

    @property
    def shares_locked(self) -> bool:
        """Submission barrier: every one of the N slots has uploaded its masked row.

        A count alone would be wrong, because a standby invitee (slot NULL) can
        never upload and a slot outside ``[0, N)`` does not exist. Set equality
        against the exact slot roster is the only test that cannot be satisfied by
        the wrong experts, so it is the one the barrier is defined by.
        """
        return self.submitted_slots == frozenset(range(self.experts_required))


_SUBMITTED_SLOTS_SQL = """
SELECT DISTINCT slot_index AS slot
  FROM masked_shares
 WHERE lobby_id = $1
"""
_COUNTS_SQL = """
SELECT l.id,
       l.status,
       l.experts_required,
       (SELECT COUNT(*) FROM lobby_participants p
         WHERE p.lobby_id = l.id AND p.token_used) AS joined_count,
       (SELECT COUNT(DISTINCT s.slot_index) FROM masked_shares s
         WHERE s.lobby_id = l.id) AS submitted_count
  FROM lobbies l
 WHERE l.id = $1
"""


async def load_counts(runner: QueryRunner, lobby_id: int) -> LobbyCounts | None:
    record = await runner.fetchrow(_COUNTS_SQL, lobby_id)
    if record is None:
        return None
    return LobbyCounts(
        lobby_id=lobby_id,
        status=str(record["status"]),
        experts_required=int(record["experts_required"]),
        joined_count=int(record["joined_count"]),
        submitted_count=int(record["submitted_count"]),
        submitted_slots=await load_submitted_slots(runner, lobby_id),
    )


async def load_submitted_slots(runner: QueryFetcher, lobby_id: int) -> frozenset[int]:
    """The slot indices that have submitted their masked row. Values stay in PG."""
    rows = await runner.fetch(_SUBMITTED_SLOTS_SQL, lobby_id)
    return frozenset(int(row["slot"]) for row in rows)


def lobby_state_event(counts: LobbyCounts) -> dict[str, object]:
    return {
        "type": "lobby_state",
        "lobby_id": counts.lobby_id,
        "status": counts.status,
        "joined_count": counts.joined_count,
        "submitted_count": counts.submitted_count,
        "experts_required": counts.experts_required,
    }


def votes_updated_event(counts: LobbyCounts) -> dict[str, object]:
    return {
        "type": "votes_updated",
        "submitted_count": counts.submitted_count,
        "required": counts.experts_required,
        "status": counts.status,
        "completed": counts.completed,
    }


def shares_locked_event(counts: LobbyCounts) -> dict[str, object]:
    """Announce that every slot has submitted, so the server finalizes.

    Counts only. A socket subscriber learns that the group is complete, never
    what anybody voted.
    """
    return {
        "type": "shares_locked",
        "lobby_id": counts.lobby_id,
        "experts_required": counts.experts_required,
        "submitted_count": counts.submitted_count,
    }


class LobbyConnectionManager:
    """Tracks live sockets per lobby so a broadcast reaches every participant."""

    def __init__(self) -> None:
        self._rooms: dict[int, set[WebSocket]] = {}

    async def connect(self, lobby_id: int, websocket: WebSocket) -> None:
        await websocket.accept()
        self._rooms.setdefault(lobby_id, set()).add(websocket)

    def disconnect(self, lobby_id: int, websocket: WebSocket) -> None:
        room = self._rooms.get(lobby_id)
        if room is None:
            return
        room.discard(websocket)
        if not room:
            del self._rooms[lobby_id]

    def connection_count(self, lobby_id: int) -> int:
        return len(self._rooms.get(lobby_id, ()))

    async def broadcast(self, lobby_id: int, payload: dict[str, object]) -> None:
        for websocket in tuple(self._rooms.get(lobby_id, ())):
            try:
                await websocket.send_json(payload)
            except (WebSocketDisconnect, RuntimeError, OSError):
                logger.info("dropping unreachable websocket for lobby %s", lobby_id)
                self.disconnect(lobby_id, websocket)


manager = LobbyConnectionManager()

__all__ = [
    "LobbyConnectionManager",
    "LobbyCounts",
    "QueryFetcher",
    "QueryRunner",
    "load_counts",
    "load_submitted_slots",
    "lobby_state_event",
    "manager",
    "shares_locked_event",
    "votes_updated_event",
]
