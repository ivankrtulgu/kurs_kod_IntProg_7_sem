"""POST /lobbies/{id}/invite and POST /lobbies/{id}/join.

The second half of the invitation contract: adding experts to an existing lobby,
who may do it, what happens when an account is already on the roster, and the
insert race that ``UNIQUE(lobby_id, user_id)`` settles. The reported
self-invite-400 is covered in ``test_invitations.py``; the same rule is checked
here too, because this route reaches the resolver independently.
"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable
from contextlib import AbstractAsyncContextManager

import asyncpg
import httpx
import pytest
from asyncpg import Pool

from app.services import invitees
from invitation_support import (
    BOB,
    CAROL,
    OWNER,
    STRANGER,
    account,
    join,
    lobby,
    participants,
    token,
)
from relay_flow import RelaySession

pytestmark = pytest.mark.usefixtures("clean_database")

#: Long enough that a slow machine never trips it, short enough to fail fast.
GATE_TIMEOUT_SECONDS = 15.0


# --------------------------------------------------------------------------- #
# Who may invite
# --------------------------------------------------------------------------- #


async def test_only_the_owner_may_invite(client: httpx.AsyncClient) -> None:
    owner_headers, _ = await account(client, OWNER)
    bob_headers, _bob_id = await account(client, BOB)
    stranger_headers, _ = await account(client, STRANGER)
    await account(client, CAROL)
    detail = await lobby(client, owner_headers, [BOB])
    lobby_id = int(detail["id"])
    assert (await join(client, bob_headers, detail, BOB)).status_code == 200

    for headers in (bob_headers, stranger_headers):
        response = await client.post(
            f"/lobbies/{lobby_id}/invite", json={"usernames": [CAROL]}, headers=headers
        )
        assert response.status_code == 403
        assert "owner" in response.json()["detail"]

    missing = await client.post(
        "/lobbies/999999/invite", json={"usernames": [CAROL]}, headers=owner_headers
    )
    assert missing.status_code == 404


async def test_the_owner_is_refused_on_the_invite_route_too(
    client: httpx.AsyncClient,
) -> None:
    """The same guard, through the other code path that reaches resolve_invitees."""
    owner_headers, _ = await account(client, OWNER)
    await account(client, BOB)
    detail = await lobby(client, owner_headers, [BOB])
    response = await client.post(
        f"/lobbies/{detail['id']}/invite",
        json={"usernames": [OWNER]},
        headers=owner_headers,
    )
    assert response.status_code == 400
    assert "own lobby" in response.json()["detail"]


# --------------------------------------------------------------------------- #
# The roster
# --------------------------------------------------------------------------- #


async def test_reinviting_a_participant_conflicts(
    client: httpx.AsyncClient, raw_pool: Pool
) -> None:
    """409 for an account already on the roster, invited or already joined."""
    owner_headers, _ = await account(client, OWNER)
    bob_headers, bob_id = await account(client, BOB)
    await account(client, CAROL)
    detail = await lobby(client, owner_headers, [BOB])
    lobby_id = int(detail["id"])

    async def invite(username: str) -> httpx.Response:
        return await client.post(
            f"/lobbies/{lobby_id}/invite",
            json={"usernames": [username]},
            headers=owner_headers,
        )

    invited = await invite(BOB)
    assert invited.status_code == 409
    assert "already invited" in invited.json()["detail"]
    assert await participants(raw_pool, lobby_id) == [bob_id]

    assert (await join(client, bob_headers, detail, BOB)).status_code == 200
    joined = await invite(BOB)
    assert joined.status_code == 409
    assert await participants(raw_pool, lobby_id) == [bob_id]

    # The conflict is per account, not a lock on the route: a fresh one still goes.
    assert (await invite(CAROL)).status_code == 200
    assert len(await participants(raw_pool, lobby_id)) == 2


async def test_a_completed_lobby_accepts_no_more_invites(
    client: httpx.AsyncClient,
    unique: str,
) -> None:
    """Приглашать в завершённое лобби бессмысленно: A_k уже сведены и переписаны нельзя.

    Раньше лобби завершалось одним POST /submit-shares с открытыми долями. Теперь
    завершение — это фаза 0/1/2 целиком, поэтому доводим до конца настоящую сессию
    из трёх экспертов, а не подставляем устаревшее тело: иначе тест проверял бы
    удалённый протокол и падал бы на разборе payload раньше, чем дойдёт до /invite.
    """
    relay = RelaySession(client, unique)
    await relay.create(voting_type="ranking", experts_required=3)
    await relay.run([[1, 2, 3], [2, 3, 1], [3, 1, 2]])

    # Живой аккаунт, не состоявший в группе: приглашать есть кого, и именно поэтому
    # отказ должен быть свой, а не следствием несуществующего пользователя.
    outsider = f"late{unique}"
    await account(client, outsider)
    response = await client.post(
        f"/lobbies/{relay.lobby_id}/invite",
        json={"usernames": [outsider]},
        headers=relay.owner_headers,
    )
    assert response.status_code == 409
    assert "completed" in response.json()["detail"]


# --------------------------------------------------------------------------- #
# The join matrix
# --------------------------------------------------------------------------- #


async def test_a_token_is_bound_to_its_lobby(client: httpx.AsyncClient) -> None:
    owner_headers, _ = await account(client, OWNER)
    bob_headers, _bob_id = await account(client, BOB)
    first = await lobby(client, owner_headers, [BOB])
    second = await lobby(client, owner_headers, [BOB])
    lobby_id = int(first["id"])

    elsewhere = await client.post(
        f"/lobbies/{second['id']}/join",
        params={"token": token(first, BOB)},
        headers=bob_headers,
    )
    assert elsewhere.status_code == 404

    short = await client.post(
        f"/lobbies/{lobby_id}/join", params={"token": "short"}, headers=bob_headers
    )
    assert short.status_code == 400

    owner_claim = await client.post(
        f"/lobbies/{lobby_id}/join",
        params={"token": token(first, BOB)},
        headers=owner_headers,
    )
    assert owner_claim.status_code == 403


# --------------------------------------------------------------------------- #
# The insert race the UNIQUE constraint settles
# --------------------------------------------------------------------------- #


class _GatedPool:
    """The real pool, with the duplicate pre-check held at a two-party barrier.

    Both invites then read "not on the roster yet" and race into the INSERT, which
    is exactly the window ``UNIQUE(lobby_id, user_id)`` exists to close.
    """

    def __init__(self, inner: Pool, gate: asyncio.Barrier) -> None:
        self._inner = inner
        self._gate = gate

    def fetch(self, query: str, *args: object) -> Awaitable[list[asyncpg.Record]]:
        if query == invitees.EXISTING_INVITEES_SQL:
            return self._hold_at_the_gate()
        return self._inner.fetch(query, *args)

    def acquire(self) -> AbstractAsyncContextManager[asyncpg.Connection]:
        return self._inner.acquire()

    async def _hold_at_the_gate(self) -> list[asyncpg.Record]:
        await asyncio.wait_for(self._gate.wait(), timeout=GATE_TIMEOUT_SECONDS)
        return []


async def test_concurrent_invites_cannot_duplicate_a_participant(
    client: httpx.AsyncClient, raw_pool: Pool, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Two invites for one account: exactly one 200, one 409, one participant row."""
    from app.routers import lobbies

    owner_headers, _ = await account(client, OWNER)
    _bob_headers, bob_id = await account(client, BOB)
    _carol_headers, carol_id = await account(client, CAROL)
    detail = await lobby(client, owner_headers, [BOB])
    lobby_id = int(detail["id"])
    # One gate shared by both requests: a per-call barrier would deadlock.
    gate = asyncio.Barrier(2)
    monkeypatch.setattr(lobbies, "get_pool", lambda: _GatedPool(raw_pool, gate))

    async def invite() -> httpx.Response:
        return await client.post(
            f"/lobbies/{lobby_id}/invite",
            json={"usernames": [CAROL]},
            headers=owner_headers,
        )

    first, second = await asyncio.gather(invite(), invite())
    assert sorted((first.status_code, second.status_code)) == [200, 409]
    conflict = first if first.status_code == 409 else second
    assert "already invited" in conflict.json()["detail"]
    assert await participants(raw_pool, lobby_id) == [bob_id, carol_id]
