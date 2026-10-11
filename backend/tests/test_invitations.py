"""POST /lobbies: who the owner is allowed to put on the roster.

The reported symptom was a 400 "the lobby owner cannot be invited to their own
lobby" raised for an invite of a *different*, validly registered account. The
tests below pin that exact request down, so the self-invite guard can never start
firing for a legitimate invite of somebody else, and they pin the two ways a
username can legitimately fail to resolve (unknown, wrong case).

The other half of the invitation contract -- POST /lobbies/{id}/invite, the join
matrix and the insert race -- lives in ``test_invite_route.py``. Fixtures and the
shared plumbing come from ``conftest`` and ``invitation_support``.
"""

from __future__ import annotations

import httpx
import pytest
from asyncpg import Pool

from invitation_support import BOB, CAROL, OWNER, account, body, create, participants

pytestmark = pytest.mark.usefixtures("clean_database")


# --------------------------------------------------------------------------- #
# The reported request, verbatim
# --------------------------------------------------------------------------- #


async def test_inviting_only_another_expert_succeeds(
    client: httpx.AsyncClient, raw_pool: Pool
) -> None:
    """POST /lobbies with invited_usernames=[bob_expert] must be a 201.

    This is the exact shape that was reported as a 400. The owner is pulled into
    the invitee query by ``OR id = $2`` but was never requested, so the self-invite
    guard must not fire.
    """
    owner_headers, owner_id = await account(client, OWNER)
    _bob_headers, bob_id = await account(client, BOB)

    response = await create(client, owner_headers, [BOB])
    assert response.status_code == 201, response.text
    created = response.json()
    assert [entry["username"] for entry in created["invitations"]] == [BOB]
    assert created["owner_id"] == owner_id
    assert await participants(raw_pool, int(created["id"])) == [bob_id]
    assert bob_id != owner_id


async def test_inviting_two_experts_succeeds(client: httpx.AsyncClient) -> None:
    owner_headers, _ = await account(client, OWNER)
    await account(client, BOB)
    await account(client, CAROL)

    response = await create(client, owner_headers, [BOB, CAROL])
    assert response.status_code == 201, response.text
    assert [entry["username"] for entry in response.json()["invitations"]] == [BOB, CAROL]


async def test_the_owner_cannot_be_invited(client: httpx.AsyncClient) -> None:
    """The guard that produced the reported message, on its own: still a 400."""
    owner_headers, _ = await account(client, OWNER)
    await account(client, BOB)

    response = await create(client, owner_headers, [BOB, OWNER])
    assert response.status_code == 400
    assert "own lobby" in response.json()["detail"]


async def test_an_unknown_username_is_rejected(client: httpx.AsyncClient) -> None:
    owner_headers, _ = await account(client, OWNER)
    await account(client, BOB)

    response = await create(client, owner_headers, [BOB, "ghost_expert"])
    assert response.status_code == 400
    detail = response.json()["detail"]
    assert "unknown usernames" in detail
    assert "ghost_expert" in detail


# --------------------------------------------------------------------------- #
# Username normalisation
# --------------------------------------------------------------------------- #


async def test_usernames_are_trimmed_and_identity_is_case_sensitive(
    client: httpx.AsyncClient,
) -> None:
    """Whitespace is normalised away; case is part of the identity.

    A padded invite therefore works, and a wrongly cased one is reported as an
    *unknown username* -- never as the misleading "owner cannot be invited" 400.
    """
    owner_headers, _ = await account(client, OWNER)
    await account(client, BOB)

    padded = await client.post(
        "/lobbies", json=body([f"  {BOB}  "]), headers=owner_headers
    )
    assert padded.status_code == 201, padded.text
    assert [entry["username"] for entry in padded.json()["invitations"]] == [BOB]

    miscased = await client.post(
        "/lobbies", json=body([BOB.upper()]), headers=owner_headers
    )
    assert miscased.status_code == 400
    assert "unknown usernames" in miscased.json()["detail"]


async def test_duplicate_usernames_are_rejected_not_deduplicated(
    client: httpx.AsyncClient, raw_pool: Pool
) -> None:
    """Neither the schema nor the application silently collapses duplicates."""
    owner_headers, _ = await account(client, OWNER)
    await account(client, BOB)

    exact = await client.post("/lobbies", json=body([BOB, BOB]), headers=owner_headers)
    assert exact.status_code == 400
    assert exact.json()["detail"] == "invalid request payload"

    miscased = await client.post(
        "/lobbies", json=body([BOB, BOB.upper()]), headers=owner_headers
    )
    assert miscased.status_code == 400

    async with raw_pool.acquire() as connection:
        assert await connection.fetchval("SELECT COUNT(*) FROM lobbies") == 0
