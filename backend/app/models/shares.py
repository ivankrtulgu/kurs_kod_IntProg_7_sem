"""Pydantic v2 schemas for the masked secure-aggregation relay.

Nothing here describes an assessment. A request carries only a masked vector --
the expert's own values with pairwise masks added -- and a masked tie
correction. The server cannot unmask either: the masks come from ECDH secrets it
has no key for.
"""

from __future__ import annotations

from datetime import datetime
from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field, StrictInt

from app.models.lobbies import LobbyStatus
from app.services.smpc import MAX_MASKED_ABS

#: One masked cell. The true bound lives in ``app.services.smpc.MAX_MASKED_ABS``;
#: restating it here is the first line of defence, so a malformed body is refused
#: while it is parsed instead of reaching the service layer.
MaskedValue = Annotated[StrictInt, Field(ge=-MAX_MASKED_ABS, le=MAX_MASKED_ABS)]


class SubmitSharesRequest(BaseModel):
    """One expert's masked row: the whole submission, in a single request.

    ``values`` is ``y_i[j]`` for every alternative, already masked. ``t_value`` is
    the masked tie correction and is present for ``ranking_with_ties`` and for
    ``scores`` (whose induced ranking has its own ties); the route answers 422 when
    its presence does not match the voting type.

    ``rank_values`` is the SECOND masked channel and exists only for ``scores``: the
    ranking the expert's scores imply, masked with the same pairwise protocol, from
    which the server derives Kendall W. It is forbidden for every other voting type
    -- ``ranking*`` already carry their ranking in ``values``, and ``single_choice``
    has no meaningful induced ranking to send.
    """

    model_config = ConfigDict(extra="forbid")

    values: list[MaskedValue] = Field(min_length=1, max_length=100)
    t_value: MaskedValue | None = None
    rank_values: list[MaskedValue] | None = None


class SubmitSharesResponse(BaseModel):
    """Progress only -- a submission never echoes anything back."""

    submitted: bool
    submitted_count: int
    required: int
    status: LobbyStatus
    shares_locked: bool


class PeerSlot(BaseModel):
    """One slot of the group. ``public_key`` stays null until the expert joins."""

    slot_index: int
    user_id: int
    username: str
    public_key: str | None


class PublishPeerKeyRequest(BaseModel):
    """Phase 0: the caller's own slot public key.

    Shape only -- the value is a base64 SEC1 P-256 point, so 33 bytes compressed
    or 65 uncompressed, i.e. at most 88 characters; the bound is the first line of
    defence while the body is parsed, and ``app.services.slots.normalize_public_key``
    makes the real check at join time. The private key has no field here at all,
    which is the point: this server never holds one.
    """

    model_config = ConfigDict(str_strip_whitespace=True)

    public_key: Annotated[str, Field(min_length=1, max_length=256)]


class PeerList(BaseModel):
    """The public key directory every expert needs before submitting.

    ``roster_closed`` and ``roster_ready_count`` are ADDITIVE: the three original
    fields keep their names and types, so a client written against the old
    response keeps working unchanged. They exist because the pairwise masks are
    derived from this very set of keys -- an expert that masked its row while the
    set was still growing would derive masks its peers do not share, and the sums
    would not cancel. The server refuses a submission until ``roster_closed`` is
    true; the flag is what lets a browser show "waiting for peers" instead of
    guessing.
    """

    experts_required: int
    my_slot: int
    slots: list[PeerSlot]
    roster_closed: bool
    roster_ready_count: int


class AuditRecord(BaseModel):
    """One audit-log row for ``GET /lobbies/{id}/audit``.

    ``action`` is a plain string rather than a closed ``Literal``. Widening a
    closed union for a protocol change would make any future step a breaking
    response change, which is the wrong coupling for a log.
    """

    action: str
    username: str
    created_at: datetime


__all__ = [
    "AuditRecord",
    "MaskedValue",
    "PeerList",
    "PeerSlot",
    "PublishPeerKeyRequest",
    "SubmitSharesRequest",
    "SubmitSharesResponse",
]
