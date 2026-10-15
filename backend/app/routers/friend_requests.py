"""Friend requests: the address book may only be filled by the person being named.

Why a request and not a direct save
-----------------------------------
Invitations go out by ``users.id`` (§5.2), because ``Alice`` and ``alice`` are two
strings while the person is one. But an id is useful only once you already know it,
and you learn it at registration with no way to look it up afterwards. So a book
filled by typing names cannot be filled at all -- and worse, a name proves nothing:
anyone may register any unused username, so ``Иван`` may be someone else entirely and a
typo reaches nobody.

The only real identity check available in this system is the one the subject performs:
he sees the request and confirms he is the one being written to. Until then there is no
contact and therefore no quick invitation. ``PUT /contacts`` is deliberately absent --
with it present, the approval step would be decorative, because anyone could add
anyone straight into their own book.

Approval is **mutual**: the addressee ends up with the requester in their own book
too, which is what "friend" means here and what makes the feature symmetric to use.
"""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Response, status

from app.auth.deps import CurrentUser, get_current_user
from app.database import fetchrow, get_pool, record_audit
from app.models.friend_requests import (
    FriendRequestCreate,
    FriendRequestView,
    FriendRequestsView,
)
from app.services.invitees import resolve_invitees, resolve_user_ids

router = APIRouter(prefix="/friend-requests", tags=["friend requests"])

_PENDING_INBOX_SQL = """
SELECT r.id, r.from_user_id, fu.username AS from_username,
       r.to_user_id, tu.username AS to_username,
       r.status, r.created_at, r.decided_at, r.label
  FROM friend_requests r
  JOIN users fu ON fu.id = r.from_user_id
  JOIN users tu ON tu.id = r.to_user_id
 WHERE r.to_user_id = $1 AND r.status = 'pending'
 ORDER BY r.created_at, r.id
"""
_PENDING_OUTBOX_SQL = """
SELECT r.id, r.from_user_id, fu.username AS from_username,
       r.to_user_id, tu.username AS to_username,
       r.status, r.created_at, r.decided_at, r.label
  FROM friend_requests r
  JOIN users fu ON fu.id = r.from_user_id
  JOIN users tu ON tu.id = r.to_user_id
 WHERE r.from_user_id = $1 AND r.status = 'pending'
 ORDER BY r.created_at, r.id
"""
_USERNAME_SQL = "SELECT username FROM users WHERE id = $1"
_REQUEST_BY_ID_SQL = """
SELECT id, from_user_id, to_user_id, status, created_at, decided_at, label
  FROM friend_requests
 WHERE id = $1
"""
#: Reverse direction, used to refuse a cross-request with a useful message instead of
#: letting the partial unique index fire later and surface as a bare 409.
_PENDING_BETWEEN_SQL = """
SELECT id, from_user_id, to_user_id
  FROM friend_requests
 WHERE status = 'pending'
   AND ((from_user_id = $1 AND to_user_id = $2) OR (from_user_id = $2 AND to_user_id = $1))
"""
_ALREADY_CONTACT_SQL = """
SELECT 1 FROM contacts
 WHERE (owner_id = $1 AND contact_id = $2) OR (owner_id = $2 AND contact_id = $1)
 LIMIT 1
"""
_INSERT_REQUEST_SQL = """
INSERT INTO friend_requests (from_user_id, to_user_id, label)
VALUES ($1, $2, $3)
RETURNING id, status, created_at, decided_at, label
"""
_DECIDE_REQUEST_SQL = """
UPDATE friend_requests
   SET status = $2, decided_at = NOW()
 WHERE id = $1 AND status = 'pending'
RETURNING id, status, created_at, decided_at
"""
#: Mutual: the addressee gets the requester, and the requester already has them.
#: The sender's ``label`` rides along onto the sender's own row only -- it is their
#: private note, and putting it on the recipient's row would publish it to someone who
#: never wrote it. Approval is the one moment a contact can arrive already named,
#: because there is no direct save endpoint to attach a note through.
_INSERT_BOTH_CONTACTS_SQL = """
INSERT INTO contacts (owner_id, contact_id, label)
VALUES ($1, $2, $3), ($2, $1, NULL)
ON CONFLICT (owner_id, contact_id) DO NOTHING
"""
_DELETE_REQUEST_SQL = "DELETE FROM friend_requests WHERE id = $1 AND status = 'pending'"


async def _resolve(payload: FriendRequestCreate, caller_id: int) -> int:
    """Turn whichever field the caller filled into one id, reusing the invite resolvers.

    Sharing the resolvers with ``/contacts`` and ``/invite`` keeps one wording for "no
    such user" everywhere; a typo reported differently depending on the screen it was
    typed on is worse than any single wording.
    """
    pool = get_pool()
    if payload.user_id is not None:
        by_id = await resolve_user_ids(pool, [payload.user_id])
        return next(iter(by_id), payload.user_id)
    assert payload.username is not None  # guaranteed by the model validator
    by_name = await resolve_invitees(pool, [payload.username], caller_id)
    found = by_name.get(payload.username)
    if found is None:  # pragma: no cover - resolve_invitees raises instead
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"unknown username: {payload.username}",
        )
    return found


def _view(row: object, context: str) -> FriendRequestView:
    """Build the view from a row that carries both usernames (``_PENDING_*_SQL``)."""
    return FriendRequestView.model_validate(dict(row), context=context)


@router.get("", response_model=FriendRequestsView)
async def list_requests(
    user: Annotated[CurrentUser, Depends(get_current_user)],
) -> FriendRequestsView:
    """Pending requests, split by direction.

    Decided rows are omitted on purpose: an approval is visible because the contact
    appeared, a decline because the request went away. Keeping history would add a
    screen nobody reads.
    """
    pool = get_pool()
    incoming = await pool.fetch(_PENDING_INBOX_SQL, user.id)
    outgoing = await pool.fetch(_PENDING_OUTBOX_SQL, user.id)
    return FriendRequestsView(
        incoming=[_view(row, "incoming") for row in incoming],
        outgoing=[_view(row, "outgoing") for row in outgoing],
    )


@router.post("", response_model=FriendRequestView, status_code=status.HTTP_201_CREATED)
async def create_request(
    payload: FriendRequestCreate,
    user: Annotated[CurrentUser, Depends(get_current_user)],
) -> FriendRequestView:
    """Ask someone to confirm they are the one being added.

    409 covers every "this pair is already in some state" case, and the messages name
    which state it is: already contacts, or a request still waiting in one direction or
    the other. A cross-request (A→B while B→A is pending) is refused here rather than
    by the unique index, so the caller learns what to wait for.
    """
    target_id = await _resolve(payload, user.id)
    if target_id == user.id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="you cannot send a friend request to yourself",
        )
    pool = get_pool()
    if await pool.fetchval(_ALREADY_CONTACT_SQL, user.id, target_id) is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="this person is already in your address book (both ways)",
        )
    existing = await pool.fetchrow(_PENDING_BETWEEN_SQL, user.id, target_id)
    if existing is not None:
        # A request travelling the other way is the addressee's to decide, not the
        # sender's to duplicate -- so it is reported as "they already asked you".
        reverse = int(existing["from_user_id"]) == target_id
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=(
                "this person already sent you a request — approve it in your contacts"
                if reverse
                else "a request to this person is already waiting for an answer"
            ),
        )
    row = await pool.fetchrow(_INSERT_REQUEST_SQL, user.id, target_id, payload.label)
    assert row is not None
    await record_audit("friend_request", user_id=user.id)
    # The response repeats the resolved target so the UI can render the row without a
    # second lookup. `username` is taken from the resolver when the caller gave a name,
    # and read back only when they gave an id -- not fetched twice for either path.
    if payload.username is not None:
        to_username = payload.username
    else:
        to_username = str(await pool.fetchval(_USERNAME_SQL, target_id))
    from_username = str(await pool.fetchval(_USERNAME_SQL, user.id))
    return FriendRequestView(
        id=int(row["id"]),
        from_user_id=user.id,
        from_username=from_username,
        to_user_id=target_id,
        to_username=to_username,
        status="pending",
        created_at=row["created_at"],
        decided_at=None,
        label=None if row["label"] is None else str(row["label"]),
    )


async def _load_pending(request_id: int, *, addressee_only: bool, caller_id: int) -> object:
    """Fetch a request the caller is allowed to decide on, or explain the refusal.

    ``addressee_only`` splits the two powers: only the addressee may approve or
    decline, only the sender may withdraw. Both act on a *pending* row, so a second
    click on an already-decided request is a 409 rather than a silent no-op.
    """
    row = await fetchrow(_REQUEST_BY_ID_SQL, request_id)
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="no such friend request"
        )
    if row["status"] != "pending":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"this request is already {row['status']}",
        )
    allowed_column = "to_user_id" if addressee_only else "from_user_id"
    if int(row[allowed_column]) != caller_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=(
                "only the recipient can decide this request"
                if addressee_only
                else "only the sender can withdraw this request"
            ),
        )
    return row


@router.post("/{request_id}/approve", response_model=FriendRequestsView)
async def approve_request(
    request_id: int,
    user: Annotated[CurrentUser, Depends(get_current_user)],
) -> FriendRequestsView:
    """Approve: both sides get each other in their address books.

    The two contact rows are written together in one transaction. A partial write would
    be worse than useless: the sender would see a contact the recipient cannot invite
    back, and the recipient would see someone who never asked.
    """
    row = await _load_pending(request_id, addressee_only=True, caller_id=user.id)
    pool = get_pool()
    async with pool.acquire() as conn, conn.transaction():
        decided = await conn.fetchrow(_DECIDE_REQUEST_SQL, request_id, "approved")
        if decided is None:  # pragma: no cover - status re-checked above
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT, detail="this request is not pending"
            )
        await conn.execute(
            _INSERT_BOTH_CONTACTS_SQL,
            int(row["from_user_id"]),
            int(row["to_user_id"]),
            None if row["label"] is None else str(row["label"]),
        )
    await record_audit("friend_approve", user_id=user.id)
    incoming = await pool.fetch(_PENDING_INBOX_SQL, user.id)
    outgoing = await pool.fetch(_PENDING_OUTBOX_SQL, user.id)
    return FriendRequestsView(
        incoming=[_view(item, "incoming") for item in incoming],
        outgoing=[_view(item, "outgoing") for item in outgoing],
    )


@router.post("/{request_id}/decline", response_model=FriendRequestsView)
async def decline_request(
    request_id: int,
    user: Annotated[CurrentUser, Depends(get_current_user)],
) -> FriendRequestsView:
    """Decline: no contacts are created, and the sender may ask again later.

    A declined request is not a ban. Nothing here blocks a fresh request, which is why
    the pending-only unique index does not cover decided rows.
    """
    row = await _load_pending(request_id, addressee_only=True, caller_id=user.id)
    pool = get_pool()
    async with pool.acquire() as conn, conn.transaction():
        decided = await conn.fetchrow(_DECIDE_REQUEST_SQL, request_id, "declined")
        if decided is None:  # pragma: no cover - status re-checked above
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT, detail="this request is not pending"
            )
    await record_audit("friend_decline", user_id=user.id)
    assert int(row["id"]) == request_id
    incoming = await pool.fetch(_PENDING_INBOX_SQL, user.id)
    outgoing = await pool.fetch(_PENDING_OUTBOX_SQL, user.id)
    return FriendRequestsView(
        incoming=[_view(item, "incoming") for item in incoming],
        outgoing=[_view(item, "outgoing") for item in outgoing],
    )


@router.delete("/{request_id}", status_code=status.HTTP_204_NO_CONTENT)
async def withdraw_request(
    request_id: int,
    user: Annotated[CurrentUser, Depends(get_current_user)],
) -> Response:
    """Withdraw a request you sent. Decided requests are gone for good, not here."""
    await _load_pending(request_id, addressee_only=False, caller_id=user.id)
    await get_pool().execute(_DELETE_REQUEST_SQL, request_id)
    await record_audit("friend_withdraw", user_id=user.id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)