"""Contacts: the approved address book, used to invite by id quickly (§5.2).

Invitations address a person by ``users.id``, because ``Alice`` and ``alice`` are two
different strings while the person is one, and a retyped username either invites
nobody or, worse, invites the wrong reader. Ids remove that ambiguity but turn the
problem into "where do I know somebody's number from", which is what this router is
for.

There is deliberately **no way to add a contact here**. A contact appears only when
somebody approves a friend request (``/friend-requests``), because a username is not
identity: anybody may register any unused username, so naming someone does not
establish who they are. A create endpoint would make the approval step decorative, so
the write paths are `PATCH` (rename in your own book) and `DELETE` (forget).

Privacy note, because this is a voting system: nothing here touches a vote. The table
holds two ids, a timestamp and a note, is read only by its owner, and is never joined
to shares, aggregates or results. There is no column in it an assessment could be
written to. Deleting a contact removes every trace of it.
"""

from __future__ import annotations

from typing import Annotated

import asyncpg
from fastapi import APIRouter, Depends, HTTPException, Response, status

from app.auth.deps import CurrentUser, get_current_user
from app.database import get_pool
from app.models.contacts import ContactPatch, ContactView

router = APIRouter(prefix="/contacts", tags=["contacts"])

#: Newest first, so the person the caller worked with yesterday is the first chip on
#: screen rather than the one they added first a year ago.
_CONTACTS_SQL = """
SELECT u.id, u.username, c.created_at, c.label
  FROM contacts c
  JOIN users u ON u.id = c.contact_id
 WHERE c.owner_id = $1
 ORDER BY c.created_at DESC, u.id
"""
_CONTACT_BY_ID_SQL = "SELECT id, username FROM users WHERE id = $1"
_UPDATE_LABEL_SQL = """
UPDATE contacts SET label = $3
 WHERE owner_id = $1 AND contact_id = $2
RETURNING created_at, label
"""
#: Forgetting is MUTUAL, exactly like approving. Approval writes both rows, so a
#: one-sided delete would leave the friendship half-alive: the other party would still
#: see you and could still invite you quickly, while you had forgotten them — and any
#: fresh request from you would then be refused with "already in your address book"
#: because the surviving row belongs to them, not you. That state is reachable and was
#: reached; the fix is to drop both rows or neither.
_DELETE_CONTACT_SQL = """
DELETE FROM contacts
 WHERE (owner_id = $1 AND contact_id = $2) OR (owner_id = $2 AND contact_id = $1)
"""


def _view(record: asyncpg.Record, created_at: object, label: object) -> ContactView:
    return ContactView(
        id=int(record["id"]),
        username=str(record["username"]),
        created_at=created_at,  # type: ignore[arg-type]  # asyncpg returns datetime here
        label=None if label is None else str(label),
    )


@router.get("", response_model=list[ContactView])
async def list_contacts(
    user: Annotated[CurrentUser, Depends(get_current_user)],
) -> list[ContactView]:
    """The caller's own address book. Nobody else can read it."""
    rows = await get_pool().fetch(_CONTACTS_SQL, user.id)
    return [
        ContactView(
            id=int(row["id"]),
            username=str(row["username"]),
            created_at=row["created_at"],
            label=None if row["label"] is None else str(row["label"]),
        )
        for row in rows
    ]


@router.patch("/{contact_id}", response_model=ContactView)
async def edit_contact(
    contact_id: int,
    payload: ContactPatch,
    user: Annotated[CurrentUser, Depends(get_current_user)],
) -> ContactView:
    """Rename a contact in the owner's own book, or clear the note with ``null``.

    404 rather than 204 because the caller asked for a value back: "I renamed
    contact 12" with no row to show would leave the UI guessing whether it worked.
    """
    pool = get_pool()
    record = await pool.fetchrow(_CONTACT_BY_ID_SQL, contact_id)
    if record is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"unknown user id: {contact_id} (PATCH /contacts/{{id}})",
        )
    row = await pool.fetchrow(_UPDATE_LABEL_SQL, user.id, contact_id, payload.label)
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="this contact is not in your address book",
        )
    return _view(record, row["created_at"], row["label"])


@router.delete("/{contact_id}", status_code=status.HTTP_204_NO_CONTENT)
async def forget_contact(
    contact_id: int,
    user: Annotated[CurrentUser, Depends(get_current_user)],
) -> Response:
    """Forget a person on both sides. Unknown ids are a 204 too: already correct.

    Both sides are removed because approval was mutual. Deleting only your own row
    would leave the other person able to invite you quickly while you had already
    forgotten them -- and would make your own next request fail with "already in your
    address book", because the row blocking it is theirs.
    """
    await get_pool().execute(_DELETE_CONTACT_SQL, user.id, contact_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


__all__ = ["ContactPatch", "ContactView", "router"]