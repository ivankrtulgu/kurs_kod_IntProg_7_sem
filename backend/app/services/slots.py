"""SMPC slot bookkeeping: who holds which slot, and which keys they published.

Slot indices are handed out at INVITATION time from the order the invited
usernames were supplied, which is what makes them public and stable: an expert
needs to know every other slot number -- and key -- long before anybody votes, so
the number cannot depend on who happens to open the lobby first.

A slot is a roster row with a non-null ``slot_index``. An invitee beyond
``experts_required`` is a standby: ``slot_index`` stays NULL, they are excluded
from the key directory, and they can never encrypt to or be encrypted for.
"""

from __future__ import annotations

import base64
import binascii
from dataclasses import dataclass
from typing import Final

import asyncpg

#: PostgreSQL's own name for ``UNIQUE(lobby_id, slot_index)`` on
#: lobby_participants, used to label the concurrent-invite race as a 409.
SLOT_UNIQUE_CONSTRAINT: Final[str] = "lobby_participants_lobby_id_slot_index_key"

#: SEC1 encodings of a P-256 point: 33 bytes compressed, 65 uncompressed.
_SEC1_POINT_LENGTHS: Final[frozenset[int]] = frozenset({33, 65})
#: 0x02 / 0x03 are compressed odd/even x, 0x04 is uncompressed.
_SEC1_PREFIXES: Final[frozenset[int]] = frozenset({0x02, 0x03, 0x04})

_CALLER_SLOT_SQL = """
SELECT slot_index, token_used
  FROM lobby_participants
 WHERE lobby_id = $1 AND user_id = $2
"""
_PEER_ROWS_SQL = """
SELECT p.slot_index, p.user_id, u.username, p.public_key
  FROM lobby_participants p
  JOIN users u ON u.id = p.user_id
 WHERE p.lobby_id = $1 AND p.slot_index IS NOT NULL
 ORDER BY p.slot_index
"""
_ASSIGNED_SLOT_COUNT_SQL = """
SELECT COUNT(*) AS assigned FROM lobby_participants
 WHERE lobby_id = $1 AND slot_index IS NOT NULL
"""


@dataclass(frozen=True, slots=True)
class SlotPeer:
    """One slot of the group. ``public_key`` is null until that expert joins."""

    slot_index: int
    user_id: int
    username: str
    public_key: str | None


class PublicKeyError(ValueError):
    """A join-time public key is not a base64 SEC1 point this protocol can use."""


def normalize_public_key(raw: object) -> str | None:
    """Validate a join-time ECDH public key and return it, or None if absent.

    An expert's slot peers encrypt to the key published here, so a *wrong* key is
    not a cosmetic problem: the whole group would encrypt shares to a point the
    intended owner cannot derive from, and every sum would silently come out
    short. Refusing at join time -- while the lobby is still open and nothing
    depends on the key yet -- is the only moment this can be a 400 instead of a
    failed vote.

    Shape only: SEC1 P-256 is 33 bytes compressed or 65 bytes uncompressed, so the
    decoded length is pinned to those two. The prefix byte is checked for the
    uncompressed form (0x04) and for the compressed ones (0x02/0x03) purely to
    catch a client that encoded the wrong point type; no curve arithmetic happens
    here, and none is needed -- a point off the curve makes ECDH fail loudly in
    the browser, whereas a wrong *encoding* fails here.
    """
    if raw is None:
        return None
    if not isinstance(raw, str) or not raw.strip():
        raise PublicKeyError("public_key must be a non-empty base64 string")
    encoded = raw.strip()
    try:
        decoded = base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise PublicKeyError("public_key is not valid base64") from exc
    if len(decoded) not in _SEC1_POINT_LENGTHS:
        raise PublicKeyError(
            "public_key must decode to 33 bytes (compressed) or 65 bytes "
            f"(uncompressed) for P-256, got {len(decoded)}"
        )
    if decoded[0] not in _SEC1_PREFIXES:
        raise PublicKeyError(
            f"public_key starts with 0x{decoded[0]:02x}, which is not a valid "
            "SEC1 P-256 point prefix (0x02, 0x03 or 0x04)"
        )
    return encoded


class NoSlotAssigned(ValueError):
    """The account is on the roster but holds no slot, or has not joined yet."""

    def __init__(self, detail: str) -> None:
        super().__init__(detail)
        self.detail = detail


async def caller_slot(
    runner: asyncpg.Pool | asyncpg.Connection, lobby_id: int, user_id: int
) -> int:
    """The slot the server itself recorded for this account in this lobby.

    Always resolved from the roster, never from a request field: a slot decides
    whose mailbox a share is filed under and whose partial aggregate may be
    written, so a client that could name its own slot could answer for another
    expert. ``token_used`` is re-checked here rather than trusted from an earlier
    dependency, so a redeemed token is the only thing that ever unlocks a slot.
    """
    record = await runner.fetchrow(_CALLER_SLOT_SQL, lobby_id, user_id)
    if record is None or not record["token_used"]:
        raise NoSlotAssigned("this account has not joined this lobby")
    slot = record["slot_index"]
    if slot is None:
        raise NoSlotAssigned("no SMPC slot is assigned to this account in this lobby")
    return int(slot)


async def peer_slots(
    runner: asyncpg.Pool | asyncpg.Connection, lobby_id: int
) -> list[SlotPeer]:
    """The key directory in slot order. Standby rows (NULL slot) are excluded."""
    rows = await runner.fetch(_PEER_ROWS_SQL, lobby_id)
    return [
        SlotPeer(
            slot_index=int(row["slot_index"]),
            user_id=int(row["user_id"]),
            username=str(row["username"]),
            public_key=None if row["public_key"] is None else str(row["public_key"]),
        )
        for row in rows
    ]


async def next_slot_index(
    runner: asyncpg.Pool | asyncpg.Connection, lobby_id: int, experts_required: int
) -> int | None:
    """The next free slot, or None when the group is already fully staffed.

    Counted rather than ``MAX(slot_index) + 1`` so a lobby that was migrated from
    the pre-slot schema (every ``slot_index`` NULL) restarts the roster at 0
    instead of handing out slot 1 and leaving 0 permanently unfillable -- which
    would make the barrier unreachable for exactly the lobbies that most need it.
    A NULL return is the standby case: more invitees than experts, no slot to hold.
    """
    if experts_required < 1:
        raise ValueError("experts_required must be >= 1")
    assigned = await runner.fetchval(_ASSIGNED_SLOT_COUNT_SQL, lobby_id)
    slot = int(assigned or 0)
    return slot if slot < experts_required else None


__all__ = [
    "NoSlotAssigned",
    "PublicKeyError",
    "SlotPeer",
    "caller_slot",
    "next_slot_index",
    "normalize_public_key",
    "peer_slots",
]
