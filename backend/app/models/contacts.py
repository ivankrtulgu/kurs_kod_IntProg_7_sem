"""Pydantic v2 schemas for the personal address book (contract §5.2, contacts).

Deliberately tiny: a contact is a resolved user id, the name to show next to it, and
an optional private note the owner wrote about that person. Nothing here is ever
exposed during a vote, and no assessment can be attached to a contact, because the
table stores two ids, a timestamp and a label -- no vote column exists to attach one
to.

The label exists because invitations go out by id (§5.2): "12, 13, 14" is unambiguous
but unreadable. The label makes the owner's own book readable without changing the
account's username, which is shared with everybody else.
"""

from __future__ import annotations

from datetime import datetime
from typing import Annotated, Final

from pydantic import BaseModel, ConfigDict, Field

#: Mirrors `contacts_label_length` in `004_contact_labels.sql`: a label is a name,
#: not a document. The same number is repeated in the SQL because a CHECK constraint
#: cannot import Python, so the two must be changed together.
MAX_LABEL_LENGTH: Final[int] = 64

Label = Annotated[str, Field(min_length=1, max_length=MAX_LABEL_LENGTH)]


class ContactView(BaseModel):
    """One saved person. ``id`` is exactly what §5.2 invites by."""

    id: int
    username: str
    created_at: datetime
    #: Owner's private note, or ``None`` when they wrote none. Never sent to anyone
    #: else and never used as an invitation target.
    label: str | None = None


class ContactPatch(BaseModel):
    """Body of ``PATCH /contacts/{id}``: rename a contact in the owner's own book.

    ``label: null`` clears the note and restores the username as the displayed name;
    that is a real operation rather than a no-op, so it needs the nullable field to
    be distinguishable from "field absent", which Pydantic gives for free.

    There is deliberately no create schema: a contact appears only when somebody
    approves a friend request. A ``ContactSave`` would let anyone add anyone straight
    into their own book, and the approval step would be decorative.
    """

    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    label: Label | None = None


__all__ = [
    "MAX_LABEL_LENGTH",
    "ContactPatch",
    "ContactView",
    "Label",
]