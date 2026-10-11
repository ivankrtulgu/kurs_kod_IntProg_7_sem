"""Pydantic v2 schemas for friend requests (contract §5.2, friend requests).

A request exists because a username is not identity: anybody may register any unused
username, so naming someone does not establish who they are — only the person can.
That makes the request, not the contact row, the thing the owner creates.
"""

from __future__ import annotations

from datetime import datetime
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from app.models.contacts import Label
from app.models.lobbies import Username

RequestStatus = Literal["pending", "approved", "declined"]


class FriendRequestView(BaseModel):
    """One request, with both usernames resolved server-side.

    ``status`` is included even though the UI only ever lists pending ones: it is the
    value the ``CHECK`` constraint in ``005_friend_requests.sql`` maintains, and a
    response that omitted it would hide whether a decision was recorded.

    ``label`` comes back too, so the sender can see the note they attached still
    pending rather than only learning it landed after the approval.
    """

    id: int
    from_user_id: int
    from_username: str
    to_user_id: int
    to_username: str
    status: RequestStatus
    created_at: datetime
    decided_at: datetime | None
    label: str | None = None


class FriendRequestCreate(BaseModel):
    """Who to write to, named the way the caller knows them.

    Same rule as ``ContactSave``: exactly one of the two, because a request naming
    nobody is a client that forgot to send the field, and naming both is a
    contradiction whose resolution would silently drop one of them.

    ``label`` is the sender's own note ("это Иван из логистики"). It rides along with
    the request so the contact arrives already named on approval -- with the direct
    save endpoint gone, there would otherwise be no moment at which to attach it.
    """

    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    user_id: int | None = Field(default=None, ge=1)
    username: Username | None = None
    label: Label | None = None

    @model_validator(mode="after")
    def _exactly_one_target(self) -> FriendRequestCreate:
        if self.user_id is None and self.username is None:
            raise ValueError(
                "укажите user_id или username: без обоих неясно, кому писать"
            )
        if self.user_id is not None and self.username is not None:
            raise ValueError("укажите либо user_id, либо username, а не оба сразу")
        return self


class FriendRequestsView(BaseModel):
    """The caller's inbox and outbox, so one request suffices for the whole screen."""

    incoming: Annotated[list[FriendRequestView], Field(max_length=100)]
    outgoing: Annotated[list[FriendRequestView], Field(max_length=100)]


__all__ = [
    "FriendRequestCreate",
    "FriendRequestView",
    "FriendRequestsView",
    "RequestStatus",
]