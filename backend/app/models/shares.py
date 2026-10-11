"""Pydantic v2 schemas for the encrypted share relay.

Nothing here describes an assessment. A request may only carry ciphertext blobs
(base64 of ``iv(12) || ciphertext+tag``) or the plaintext *sums* a slot computes
after decrypting its own inbox -- never a rank, a score or a vote.
"""

from __future__ import annotations

from datetime import datetime
from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field, StrictInt, field_validator

from app.models.lobbies import LobbyStatus

#: Wire-size ceiling for one base64 blob. The true bound lives in
#: ``app.services.smpc.MAX_CIPHERTEXT_BASE64``; this is only the first line of
#: defence, so a malformed oversized body is refused while it is being parsed and
#: never reaches the service layer. At N = 20, M = 20 a full submission is
#: 380 blobs, i.e. about 0.5 MB, so the whole request stays well under 1 MB.
Ciphertext = Annotated[str, Field(min_length=1, max_length=1024)]


class ShareBlob(BaseModel):
    """One encrypted additive share, addressed to a single recipient slot.

    ``alt_index`` is required and non-null here rather than optional-and-checked-
    later: Pydantic rejecting it produces one precise 400 from the shared
    validation handler, instead of a second copy of the same rule in the router.
    """

    model_config = ConfigDict(extra="forbid")

    alt_index: StrictInt
    recipient_slot: StrictInt
    ciphertext: Ciphertext


class TieShareBlob(BaseModel):
    """One encrypted share of the tie correction T_k.

    The tie correction belongs to no alternative, so ``alt_index`` is accepted only
    as an explicit ``null`` -- which is how a client that fills every blob from one
    template will encode "no alternative" -- and any real value is refused as a
    shape violation rather than silently stored as NULL. ``extra="forbid"`` then
    closes the same hole for any *other* unexpected field: a blob this server does
    not understand is a blob it would store without validating.
    """

    model_config = ConfigDict(extra="forbid")

    recipient_slot: StrictInt
    ciphertext: Ciphertext
    alt_index: StrictInt | None = None

    @field_validator("alt_index")
    @classmethod
    def _must_be_null(cls, value: int | None) -> None:
        if value is not None:
            raise ValueError("t_shares[].alt_index must be null: a tie is not an alternative")
        return None


class SubmitSharesRequest(BaseModel):
    """Phase 1: every share of one expert, already sealed for its recipient.

    The caller's own slot is absent by construction: the browser keeps
    ``s_{i,i}`` locally, so the server is never even a holder of it.
    """

    model_config = ConfigDict(str_strip_whitespace=True)

    shares: list[ShareBlob] = Field(min_length=0, max_length=9900)
    t_shares: list[TieShareBlob] | None = None


class SubmitSharesResponse(BaseModel):
    """Progress only -- phase 1 never echoes anything back."""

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
    """The public key directory every expert needs before phase 1 can start.

    ``roster_closed`` and ``roster_ready_count`` are ADDITIVE: the three original
    fields keep their names and types, so a client written against the old
    response keeps working unchanged. They exist because the KDF salt is derived
    from this very set of keys -- an expert that starts sealing shares while the
    set is still growing freezes a salt its peers will never use, and the failure
    surfaces as unopenable ciphertext rather than as an error. The server refuses
    phase 1 until ``roster_closed`` is true; the flag is what lets a browser show
    "waiting for peers" instead of guessing.
    """

    experts_required: int
    my_slot: int
    slots: list[PeerSlot]
    roster_closed: bool
    roster_ready_count: int


class InboxShare(BaseModel):
    sender_slot: int
    alt_index: int
    ciphertext: str


class InboxTieShare(BaseModel):
    sender_slot: int
    ciphertext: str


class InboxExpectation(BaseModel):
    """How many blobs the caller should be holding once the barrier is reached."""

    shares: int
    t_shares: int


class ShareInbox(BaseModel):
    """Everything addressed to the caller's own slot, plus the barrier flag."""

    locked: bool
    expected: InboxExpectation
    shares: list[InboxShare]
    t_shares: list[InboxTieShare]


class PublishAggregateRequest(BaseModel):
    """Phase 2: slot k's plaintext sums, published once the barrier is reached."""

    model_config = ConfigDict(allow_inf_nan=False)

    alt_aggregates: list[StrictInt] = Field(min_length=0, max_length=100)
    t_aggregate: StrictInt | None = None


class PublishAggregateResponse(BaseModel):
    """Progress only. A_k is never echoed back."""

    published: bool
    slot_index: int
    published_count: int
    required: int
    status: LobbyStatus
    completed: bool


class AuditRecord(BaseModel):
    """One audit-log row for ``GET /lobbies/{id}/audit``.

    ``action`` is a plain string rather than a closed ``Literal``. The two-phase
    protocol has actions (``publish_aggregate``) that the pre-SMPC schema cannot
    name, and this response model lives in a file outside the SMPC change-set --
    so widening it here is what keeps ``/audit`` from returning a 500 the moment
    a slot completes phase 2. A closed union would also make any future protocol
    step a breaking response change, which is the wrong coupling for a log.
    """

    action: str
    username: str
    created_at: datetime


__all__ = [
    "AuditRecord",
    "Ciphertext",
    "InboxExpectation",
    "InboxShare",
    "InboxTieShare",
    "PeerList",
    "PeerSlot",
    "PublishAggregateRequest",
    "PublishAggregateResponse",
    "PublishPeerKeyRequest",
    "ShareBlob",
    "ShareInbox",
    "SubmitSharesRequest",
    "SubmitSharesResponse",
    "TieShareBlob",
]
