"""GET/POST /friend-requests and the approve / decline / withdraw decisions.

This is the identity check the whole contacts feature rests on: a username is not
identity, so a request exists and only the person being named can turn it into a
contact. The tests below pin who may decide what, because the value of the feature is
entirely in that restriction -- a request anybody could approve for anybody would be
worse than no request at all, because it would look like consent.
"""

from __future__ import annotations

import httpx
import pytest
from asyncpg import Pool

from invitation_support import BOB, CAROL, OWNER, account

pytestmark = pytest.mark.usefixtures("clean_database")


async def test_a_new_inbox_is_empty(client: httpx.AsyncClient) -> None:
    """Both directions start empty; the shape is split so one screen needs one call."""
    headers, _ = await account(client, OWNER)
    response = await client.get("/friend-requests", headers=headers)
    assert response.status_code == 200, response.text
    assert response.json() == {"incoming": [], "outgoing": []}


async def test_a_request_is_addressed_to_the_named_person(
    client: httpx.AsyncClient,
) -> None:
    """Sending resolves the name and puts it in the recipient's inbox, not the sender's."""
    owner_headers, owner_id = await account(client, OWNER)
    bob_headers, bob_id = await account(client, BOB)

    sent = await client.post(
        "/friend-requests", json={"username": BOB}, headers=owner_headers
    )
    assert sent.status_code == 201, sent.text
    assert sent.json()["to_username"] == BOB
    assert sent.json()["to_user_id"] == bob_id
    assert sent.json()["from_user_id"] == owner_id
    assert sent.json()["status"] == "pending"
    assert sent.json()["decided_at"] is None

    owner_view = (await client.get("/friend-requests", headers=owner_headers)).json()
    assert owner_view["outgoing"][0]["to_username"] == BOB
    assert owner_view["incoming"] == []

    bob_view = (await client.get("/friend-requests", headers=bob_headers)).json()
    assert bob_view["incoming"][0]["from_username"] == OWNER
    assert bob_view["outgoing"] == []


async def test_a_request_can_be_addressed_by_id_too(client: httpx.AsyncClient) -> None:
    """Same resolution, both names. Either field lands in the same place."""
    owner_headers, _ = await account(client, OWNER)
    bob_headers, _bob_id = await account(client, BOB)

    sent = await client.post(
        "/friend-requests", json={"user_id": _bob_id}, headers=owner_headers
    )
    assert sent.status_code == 201, sent.text
    assert sent.json()["to_username"] == BOB


async def test_a_request_needs_exactly_one_target(client: httpx.AsyncClient) -> None:
    """Naming nobody is refused, and so is naming two people at once.

    "Nobody" would look like a successful send of nothing; "both" is a contradiction,
    and silently preferring one field would leave the caller believing the other was
    used.
    """
    owner_headers, _ = await account(client, OWNER)
    _bob_headers, bob_id = await account(client, BOB)

    neither = await client.post("/friend-requests", json={}, headers=owner_headers)
    assert neither.status_code == 400, neither.text
    assert "неясно, кому писать" in neither.text

    both = await client.post(
        "/friend-requests",
        json={"user_id": bob_id, "username": BOB},
        headers=owner_headers,
    )
    assert both.status_code == 400, both.text
    assert "а не оба" in both.text


async def test_an_unknown_target_is_refused_by_name(client: httpx.AsyncClient) -> None:
    """A name nobody holds creates nothing -- this is the whole point of a request.

    There is no user directory in this system (there cannot be one without leaking who
    is registered), so an unmatched name is the normal case for a typo, not a rare
    edge: it is reported, never invented.
    """
    owner_headers, _ = await account(client, OWNER)

    by_name = await client.post(
        "/friend-requests", json={"username": "nobody_here"}, headers=owner_headers
    )
    assert by_name.status_code == 400, by_name.text
    assert "unknown usernames" in by_name.json()["detail"]
    assert "nobody_here" in by_name.json()["detail"]

    by_id = await client.post(
        "/friend-requests", json={"user_id": 999_999}, headers=owner_headers
    )
    assert by_id.status_code == 400, by_id.text
    assert "unknown user ids" in by_id.json()["detail"]


async def test_you_cannot_write_to_yourself(client: httpx.AsyncClient) -> None:
    """A self-request is meaningless: the invite form already knows your own id."""
    headers, owner_id = await account(client, OWNER)

    by_id = await client.post("/friend-requests", json={"user_id": owner_id}, headers=headers)
    assert by_id.status_code == 400, by_id.text
    assert "yourself" in by_id.json()["detail"]

    by_name = await client.post("/friend-requests", json={"username": OWNER}, headers=headers)
    assert by_name.status_code == 400, by_name.text


async def test_only_the_recipient_may_approve(client: httpx.AsyncClient) -> None:
    """The sender approving their own request would make the whole check theatre."""
    owner_headers, _ = await account(client, OWNER)
    bob_headers, _bob_id = await account(client, BOB)
    stranger_headers, _ = await account(client, CAROL)

    sent = await client.post(
        "/friend-requests", json={"username": BOB}, headers=owner_headers
    )
    request_id = int(sent.json()["id"])

    for headers in (owner_headers, stranger_headers):
        response = await client.post(f"/friend-requests/{request_id}/approve", headers=headers)
        assert response.status_code == 403, response.text
        assert "recipient" in response.json()["detail"]

    # Nothing was created by the refused attempts.
    assert (await client.get("/contacts", headers=owner_headers)).json() == []
    assert (await client.get("/contacts", headers=bob_headers)).json() == []


async def test_only_the_sender_may_withdraw(client: httpx.AsyncClient) -> None:
    """Withdrawing is the sender's power; the recipient has decline instead."""
    owner_headers, _ = await account(client, OWNER)
    bob_headers, _bob_id = await account(client, BOB)

    sent = await client.post(
        "/friend-requests", json={"username": BOB}, headers=owner_headers
    )
    request_id = int(sent.json()["id"])

    refused = await client.delete(f"/friend-requests/{request_id}", headers=bob_headers)
    assert refused.status_code == 403, refused.text

    allowed = await client.delete(f"/friend-requests/{request_id}", headers=owner_headers)
    assert allowed.status_code == 204, allowed.text
    assert (await client.get("/friend-requests", headers=bob_headers)).json()["incoming"] == []


async def test_approval_is_mutual_and_removes_the_request(
    client: httpx.AsyncClient,
) -> None:
    """The decided request disappears from both lists: it became a contact instead."""
    owner_headers, owner_id = await account(client, OWNER)
    bob_headers, bob_id = await account(client, BOB)

    sent = await client.post(
        "/friend-requests", json={"username": BOB}, headers=owner_headers
    )
    request_id = int(sent.json()["id"])

    approved = await client.post(
        f"/friend-requests/{request_id}/approve", headers=bob_headers
    )
    assert approved.status_code == 200, approved.text
    assert approved.json() == {"incoming": [], "outgoing": []}

    for headers in (owner_headers, bob_headers):
        assert (await client.get("/friend-requests", headers=headers)).json() == {
            "incoming": [],
            "outgoing": [],
        }

    assert [item["id"] for item in (await client.get("/contacts", headers=owner_headers)).json()] == [bob_id]
    assert [item["id"] for item in (await client.get("/contacts", headers=bob_headers)).json()] == [owner_id]


async def test_a_decided_request_cannot_be_decided_again(
    client: httpx.AsyncClient,
) -> None:
    """A second click is a 409, not a silent no-op -- and creates no second contact."""
    owner_headers, _ = await account(client, OWNER)
    bob_headers, _bob_id = await account(client, BOB)

    sent = await client.post(
        "/friend-requests", json={"username": BOB}, headers=owner_headers
    )
    request_id = int(sent.json()["id"])
    await client.post(f"/friend-requests/{request_id}/approve", headers=bob_headers)

    again = await client.post(f"/friend-requests/{request_id}/approve", headers=bob_headers)
    assert again.status_code == 409, again.text
    assert "already approved" in again.json()["detail"]

    assert len((await client.get("/contacts", headers=owner_headers)).json()) == 1


async def test_a_decline_is_not_a_ban(client: httpx.AsyncClient) -> None:
    """Declining creates no contact, and the sender may ask again afterwards.

    Nothing here blocks a later fresh request, which is why the pending-only unique
    index does not cover decided rows.
    """
    owner_headers, _ = await account(client, OWNER)
    bob_headers, _bob_id = await account(client, BOB)

    sent = await client.post(
        "/friend-requests", json={"username": BOB}, headers=owner_headers
    )
    request_id = int(sent.json()["id"])
    declined = await client.post(
        f"/friend-requests/{request_id}/decline", headers=bob_headers
    )
    assert declined.status_code == 200, declined.text
    assert (await client.get("/contacts", headers=owner_headers)).json() == []

    again = await client.post(
        "/friend-requests", json={"username": BOB}, headers=owner_headers
    )
    assert again.status_code == 201, again.text
    assert int(again.json()["id"]) != request_id


async def test_a_second_request_while_one_is_pending_is_refused(
    client: httpx.AsyncClient,
) -> None:
    """No spamming the same person, and the message says to wait."""
    owner_headers, _ = await account(client, OWNER)
    await account(client, BOB)

    first = await client.post(
        "/friend-requests", json={"username": BOB}, headers=owner_headers
    )
    assert first.status_code == 201

    second = await client.post(
        "/friend-requests", json={"username": BOB}, headers=owner_headers
    )
    assert second.status_code == 409, second.text
    assert "waiting for an answer" in second.json()["detail"]


async def test_a_cross_request_points_at_the_one_to_approve(
    client: httpx.AsyncClient,
) -> None:
    """Both sides writing at once is refused, and the message says which way is pending.

    The request travelling the other way is the recipient's to decide, so the sender
    is told to approve it rather than to send their own duplicate.
    """
    owner_headers, _ = await account(client, OWNER)
    bob_headers, _bob_id = await account(client, BOB)

    await client.post("/friend-requests", json={"username": BOB}, headers=owner_headers)
    cross = await client.post(
        "/friend-requests", json={"username": OWNER}, headers=bob_headers
    )
    assert cross.status_code == 409, cross.text
    assert "already sent you a request" in cross.json()["detail"]


async def test_a_request_to_an_existing_contact_is_refused(
    client: httpx.AsyncClient,
) -> None:
    """Once you are contacts there is nothing to ask for."""
    owner_headers, _ = await account(client, OWNER)
    bob_headers, _bob_id = await account(client, BOB)

    sent = await client.post(
        "/friend-requests", json={"username": BOB}, headers=owner_headers
    )
    await client.post(f"/friend-requests/{int(sent.json()['id'])}/approve", headers=bob_headers)

    again = await client.post(
        "/friend-requests", json={"username": BOB}, headers=owner_headers
    )
    assert again.status_code == 409, again.text
    assert "already in your address book" in again.json()["detail"]


async def test_requests_need_authentication(client: httpx.AsyncClient) -> None:
    """Nobody reads or writes requests anonymously."""
    assert (await client.get("/friend-requests")).status_code == 401
    assert (
        await client.post("/friend-requests", json={"username": BOB})
    ).status_code == 401


async def test_an_unknown_request_id_is_a_404(client: httpx.AsyncClient) -> None:
    headers, _ = await account(client, OWNER)
    assert (await client.post("/friend-requests/999999/approve", headers=headers)).status_code == 404
    assert (await client.post("/friend-requests/999999/decline", headers=headers)).status_code == 404
    assert (await client.delete("/friend-requests/999999", headers=headers)).status_code == 404


async def test_the_table_mentions_nothing_about_votes(
    client: httpx.AsyncClient, raw_pool: Pool
) -> None:
    """A request row is ids, a status and timestamps -- there is no room for a vote.

    Read from the catalog, not from the JSON: the stored row is where a leak would
    have to appear.
    """
    owner_headers, _ = await account(client, OWNER)
    await account(client, BOB)
    await client.post("/friend-requests", json={"username": BOB}, headers=owner_headers)

    async with raw_pool.acquire() as connection:
        columns = await connection.fetch(
            "SELECT column_name FROM information_schema.columns"
            " WHERE table_name = 'friend_requests' ORDER BY column_name",
        )
    names = sorted(str(row["column_name"]) for row in columns)
    assert names == [
        "created_at",
        "decided_at",
        "from_user_id",
        "id",
        "label",
        "status",
        "to_user_id",
    ], names


async def test_the_decision_is_written_to_the_audit_log(
    client: httpx.AsyncClient, raw_pool: Pool
) -> None:
    """Send, approve and decline are auditable: the owner can show who asked whom.

    Useful on a defence run, and it is the only place the two-sided nature of a
    request leaves a trace.
    """
    owner_headers, _ = await account(client, OWNER)
    bob_headers, _bob_id = await account(client, BOB)
    await account(client, CAROL)

    sent = await client.post(
        "/friend-requests", json={"username": BOB}, headers=owner_headers
    )
    await client.post(
        f"/friend-requests/{int(sent.json()['id'])}/approve", headers=bob_headers
    )
    other = await client.post(
        "/friend-requests", json={"username": CAROL}, headers=owner_headers
    )
    await client.post(
        f"/friend-requests/{int(other.json()['id'])}/decline",
        headers=(await account(client, CAROL))[0],
    )

    async with raw_pool.acquire() as connection:
        actions = [
            str(row["action"])
            for row in await connection.fetch(
                "SELECT action FROM audit_log ORDER BY id"
            )
        ]
    assert "friend_request" in actions
    assert "friend_approve" in actions
    assert "friend_decline" in actions