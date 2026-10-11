"""GET/PATCH/DELETE /contacts — the address book, which is approved-only.

The point of these tests is as much what CANNOT happen as what can: there is no
create endpoint, so a contact can only exist because somebody approved a request
(``test_friend_requests.py`` covers that half). A ``PUT`` here would let anyone add
anyone and make the approval step decorative, so its absence is asserted explicitly
rather than merely implied by the route list.
"""

from __future__ import annotations

import httpx
import pytest
from asyncpg import Pool

from invitation_support import BOB, CAROL, OWNER, PASSWORD, account

pytestmark = pytest.mark.usefixtures("clean_database")


async def befriend(
    client: httpx.AsyncClient, sender_headers: dict[str, str], recipient_headers: dict[str, str],
    username: str,
) -> int:
    """Approve a request so that a contact exists, and return the request id used."""
    sent = await client.post(
        "/friend-requests", json={"username": username}, headers=sender_headers
    )
    assert sent.status_code == 201, sent.text
    request_id = int(sent.json()["id"])
    approved = await client.post(
        f"/friend-requests/{request_id}/approve", headers=recipient_headers
    )
    assert approved.status_code == 200, approved.text
    return request_id


async def test_there_is_no_way_to_create_a_contact_directly(
    client: httpx.AsyncClient,
) -> None:
    """`PUT /contacts` must not exist: approval is the only door in.

    Pinned because the endpoint is easy to "helpfully" restore, and the moment it
    exists anyone can put anybody into their own book without that person's consent —
    which is the entire thing the request flow exists to prevent.
    """
    headers, _ = await account(client, OWNER)
    _bob_headers, bob_id = await account(client, BOB)

    response = await client.put(
        "/contacts", json={"user_id": bob_id}, headers=headers
    )
    assert response.status_code == 405, response.text

    listed = await client.get("/contacts", headers=headers)
    assert listed.json() == [], "обход одобрения не должен оставлять следов"


async def test_a_new_book_is_empty(client: httpx.AsyncClient) -> None:
    """Nobody starts with a book: the address book is built by approved requests."""
    headers, _ = await account(client, OWNER)
    response = await client.get("/contacts", headers=headers)
    assert response.status_code == 200, response.text
    assert response.json() == []


async def test_an_approved_request_appears_in_both_books(client: httpx.AsyncClient) -> None:
    """Approval is mutual: each side can invite the other quickly."""
    owner_headers, owner_id = await account(client, OWNER)
    bob_headers, bob_id = await account(client, BOB)

    await befriend(client, owner_headers, bob_headers, BOB)

    owner_book = await client.get("/contacts", headers=owner_headers)
    assert [item["id"] for item in owner_book.json()] == [bob_id]

    bob_book = await client.get("/contacts", headers=bob_headers)
    assert [item["id"] for item in bob_book.json()] == [owner_id], "одобрение взаимно"

    # The id is exactly what §5.2 invites by, so the UI can reuse it as-is.
    assert owner_book.json()[0]["username"] == BOB
    assert owner_book.json()[0]["label"] is None


async def test_a_pending_request_does_not_create_a_contact(
    client: httpx.AsyncClient,
) -> None:
    """Until the other side answers there is nobody to invite quickly."""
    owner_headers, _ = await account(client, OWNER)
    bob_headers, _bob_id = await account(client, BOB)

    sent = await client.post(
        "/friend-requests", json={"username": BOB}, headers=owner_headers
    )
    assert sent.status_code == 201, sent.text

    assert (await client.get("/contacts", headers=owner_headers)).json() == []
    assert (await client.get("/contacts", headers=bob_headers)).json() == []


async def test_a_declined_request_does_not_create_a_contact(
    client: httpx.AsyncClient,
) -> None:
    """Declining is a decision, not a soft no: no contact appears either."""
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
    assert (await client.get("/contacts", headers=bob_headers)).json() == []


async def test_a_label_can_be_edited_and_cleared(client: httpx.AsyncClient) -> None:
    """PATCH renames in place; ``null`` restores the plain username.

    Clearing has to be distinguishable from "field omitted", so the label is a
    nullable field rather than an empty string that means "no name at all".
    """
    owner_headers, _ = await account(client, OWNER)
    bob_headers, bob_id = await account(client, BOB)
    await befriend(client, owner_headers, bob_headers, BOB)

    renamed = await client.patch(
        f"/contacts/{bob_id}", json={"label": "Иван (босс)"}, headers=owner_headers
    )
    assert renamed.status_code == 200, renamed.text
    assert renamed.json()["label"] == "Иван (босс)"
    assert renamed.json()["username"] == BOB, "ник аккаунта не меняется"

    cleared = await client.patch(
        f"/contacts/{bob_id}", json={"label": None}, headers=owner_headers
    )
    assert cleared.status_code == 200, cleared.text
    assert cleared.json()["label"] is None


async def test_the_senders_note_is_private(client: httpx.AsyncClient) -> None:
    """A label written by the sender is theirs; the recipient must not see it.

    The note is about the person being added, so showing it to that person would leak
    the sender's private bookkeeping — " Иван (не отвечает)" is exactly the sort of
    thing that must not appear on the recipient's screen.
    """
    owner_headers, _ = await account(client, OWNER)
    bob_headers, _bob_id = await account(client, BOB)

    sent = await client.post(
        "/friend-requests",
        json={"username": BOB, "label": "звонить только в аварийной"},
        headers=owner_headers,
    )
    request_id = int(sent.json()["id"])
    assert sent.json()["label"] == "звонить только в аварийной"

    approved = await client.post(
        f"/friend-requests/{request_id}/approve", headers=bob_headers
    )
    assert approved.status_code == 200, approved.text

    owner_book = await client.get("/contacts", headers=owner_headers)
    assert owner_book.json()[0]["label"] == "звонить только в аварийной"

    bob_book = await client.get("/contacts", headers=bob_headers)
    assert bob_book.json()[0]["label"] is None, "чужая заметка не должна показываться"


async def test_editing_someone_who_is_not_a_contact_is_a_404(
    client: httpx.AsyncClient,
) -> None:
    """404, not 204: the caller asked for a value back and there is none to show."""
    headers, _ = await account(client, OWNER)
    _bob_headers, bob_id = await account(client, BOB)

    response = await client.patch(
        f"/contacts/{bob_id}", json={"label": "Иван"}, headers=headers
    )
    assert response.status_code == 404, response.text

    unknown = await client.patch(
        "/contacts/999999", json={"label": "Иван"}, headers=headers
    )
    assert unknown.status_code == 404, unknown.text


async def test_an_absurdly_long_label_is_refused(client: httpx.AsyncClient) -> None:
    """A label is a name, not a document. The cap mirrors `users.username`."""
    owner_headers, _ = await account(client, OWNER)
    bob_headers, bob_id = await account(client, BOB)
    await befriend(client, owner_headers, bob_headers, BOB)

    too_long = await client.patch(
        f"/contacts/{bob_id}", json={"label": "И" * 65}, headers=owner_headers
    )
    assert too_long.status_code == 400, too_long.text

    at_limit = await client.patch(
        f"/contacts/{bob_id}", json={"label": "И" * 64}, headers=owner_headers
    )
    assert at_limit.status_code == 200, at_limit.text


async def test_the_book_is_private_to_its_owner(client: httpx.AsyncClient) -> None:
    """Another account cannot read the book, and its labels stay theirs."""
    owner_headers, _ = await account(client, OWNER)
    bob_headers, bob_id = await account(client, BOB)
    _carol_headers, carol_id = await account(client, CAROL)

    await befriend(client, owner_headers, bob_headers, BOB)
    await client.patch(
        f"/contacts/{bob_id}", json={"label": "мой внутренний ник"}, headers=owner_headers
    )

    # Bob has the owner (approval was mutual) but not Carol: an empty book for the
    # people he never asked would be a bug, so compare against what he really has.
    bob_book = await client.get("/contacts", headers=bob_headers)
    assert carol_id not in {item["id"] for item in bob_book.json()}
    assert all(item["label"] is None for item in bob_book.json()), "чужие заметки не видны"

    assert (await client.get("/contacts")).status_code == 401


async def test_forgetting_removes_only_that_person(client: httpx.AsyncClient) -> None:
    """Delete removes the address book entry, not the account and not the other row."""
    owner_headers, _ = await account(client, OWNER)
    bob_headers, bob_id = await account(client, BOB)
    carol_headers, carol_id = await account(client, CAROL)

    await befriend(client, owner_headers, bob_headers, BOB)
    await befriend(client, owner_headers, carol_headers, CAROL)

    assert (await client.delete(f"/contacts/{bob_id}", headers=owner_headers)).status_code == 204
    listed = await client.get("/contacts", headers=owner_headers)
    assert [item["id"] for item in listed.json()] == [carol_id]


async def test_forgetting_is_mutual(client: httpx.AsyncClient) -> None:
    """Forgetting drops the friendship on both sides, because approval was mutual.

    Found by clicking through the UI, not by a test: one side deleted the other and the
    survivor still saw them in their book. That half-alive state has two consequences,
    both observed — the survivor could still invite quickly, and the forgetter's next
    request came back "already in your address book" because the row blocking it
    belonged to the other person. Both follow from deleting one row out of two.
    """
    owner_headers, owner_id = await account(client, OWNER)
    bob_headers, bob_id = await account(client, BOB)

    await befriend(client, owner_headers, bob_headers, BOB)

    assert (await client.delete(f"/contacts/{owner_id}", headers=bob_headers)).status_code == 204

    assert (await client.get("/contacts", headers=bob_headers)).json() == []
    assert (await client.get("/contacts", headers=owner_headers)).json() == [], "у другого тоже исчез"

    # И запрос теперь можно отправить заново — раньше он падал в 409.
    again = await client.post(
        "/friend-requests", json={"username": BOB}, headers=owner_headers
    )
    assert again.status_code == 201, again.text


async def test_forgetting_someone_unknown_is_still_204(client: httpx.AsyncClient) -> None:
    """Deleting what is not there is already the state the caller asked for."""
    headers, _ = await account(client, OWNER)
    _bob_headers, bob_id = await account(client, BOB)

    assert (await client.delete(f"/contacts/{bob_id}", headers=headers)).status_code == 204


async def test_the_book_is_ordered_newest_first(client: httpx.AsyncClient) -> None:
    """The person worked with yesterday is the first chip on screen."""
    owner_headers, _ = await account(client, OWNER)
    bob_headers, bob_id = await account(client, BOB)
    carol_headers, carol_id = await account(client, CAROL)

    await befriend(client, owner_headers, bob_headers, BOB)
    await befriend(client, owner_headers, carol_headers, CAROL)

    listed = await client.get("/contacts", headers=owner_headers)
    assert [item["id"] for item in listed.json()] == [carol_id, bob_id]


async def test_the_book_mentions_nothing_about_votes(
    client: httpx.AsyncClient, raw_pool: Pool
) -> None:
    """A contact row holds two ids, a timestamp and a note — and nothing else.

    Read from the catalog rather than from the JSON: the router's response is not
    where a leak would have to appear, the stored row is. If a column carrying an
    assessment is ever added here, this test fails by name.
    """
    owner_headers, _ = await account(client, OWNER)
    bob_headers, bob_id = await account(client, BOB)
    await befriend(client, owner_headers, bob_headers, BOB)

    async with raw_pool.acquire() as connection:
        columns = await connection.fetch(
            "SELECT column_name FROM information_schema.columns"
            " WHERE table_name = 'contacts' ORDER BY column_name",
        )
    names = sorted(str(row["column_name"]) for row in columns)
    assert names == ["contact_id", "created_at", "label", "owner_id"], names


async def test_the_book_cannot_be_used_to_learn_a_password(
    client: httpx.AsyncClient, raw_pool: Pool
) -> None:
    """Saving a contact reveals the username and id, and nothing else.

    The join is on ``users.id``, so the book cannot confirm a password guess: what
    comes back is the public half of the account, not its secret.
    """
    owner_headers, _ = await account(client, OWNER)
    bob_headers, bob_id = await account(client, BOB)
    await befriend(client, owner_headers, bob_headers, BOB)

    listed = (await client.get("/contacts", headers=owner_headers)).json()
    assert set(listed[0]) == {"id", "username", "created_at", "label"}, sorted(listed[0])

    async with raw_pool.acquire() as connection:
        row = await connection.fetchrow("SELECT password_hash FROM users WHERE id = $1", bob_id)
    assert row is not None
    assert PASSWORD not in str(row["password_hash"])