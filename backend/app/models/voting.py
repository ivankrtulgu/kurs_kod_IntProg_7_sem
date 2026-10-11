"""Pydantic v2 schemas for the voting endpoints.

The request body carries nothing but shares: the raw rank, score or choice never
leaves the browser, so there is intentionally no field for it here.
"""

from __future__ import annotations

from pydantic import BaseModel, Field, StrictInt

from app.models.lobbies import LobbyStatus


class SubmitSharesRequest(BaseModel):
    """``shares`` maps alternative_index (as a JSON object key) to its K shares."""

    shares: dict[str, list[StrictInt]] = Field(min_length=1)
    t_shares: list[StrictInt] | None = None


class SubmitSharesResponse(BaseModel):
    submitted: bool
    submitted_count: int
    required: int
    status: LobbyStatus
    completed: bool


class LobbyStateEvent(BaseModel):
    type: str
    lobby_id: int
    status: LobbyStatus
    joined_count: int
    submitted_count: int
    experts_required: int


class VotesUpdatedEvent(BaseModel):
    type: str
    submitted_count: int
    required: int
    status: LobbyStatus
    completed: bool


class SocketErrorEvent(BaseModel):
    type: str
    message: str


__all__ = [
    "LobbyStateEvent",
    "SocketErrorEvent",
    "SubmitSharesRequest",
    "SubmitSharesResponse",
    "VotesUpdatedEvent",
]
