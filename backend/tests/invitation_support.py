"""Shared helpers for the invitation tests.

Not a test module: it holds no test functions, only the account, lobby and token
plumbing that ``test_invitations`` (POST /lobbies) and ``test_invite_route``
(POST /lobbies/{id}/invite and /join) both need. The fixtures themselves stay in
``conftest``, so there is still exactly one fixture stack.
"""

from __future__ import annotations

import httpx
from asyncpg import Pool

PASSWORD = "correct-horse-9"

#: Fixed names: ``clean_database`` empties every table between tests, so the
#: literal usernames from the reported smoke test can be used verbatim.
OWNER = "owner_alice"
BOB = "bob_expert"
CAROL = "carol_expert"
STRANGER = "out_alice"


async def account(client: httpx.AsyncClient, username: str) -> tuple[dict[str, str], int]:
    """Register the account (201, or 400 if the name is taken) and log in."""
    created = await client.post(
        "/auth/register", json={"username": username, "password": PASSWORD}
    )
    assert created.status_code in (201, 400), created.text
    response = await client.post(
        "/auth/login", json={"username": username, "password": PASSWORD}
    )
    assert response.status_code == 200, response.text
    headers = {"Authorization": f"Bearer {response.json()['access_token']}"}
    me = await client.get("/auth/me", headers=headers)
    assert me.status_code == 200, me.text
    return headers, int(me.json()["id"])


def body(invited: list[str], **overrides: object) -> dict[str, object]:
    """Тело ``POST /lobbies``. Пустой ``invited`` не отправляется вовсе.

    Так тест может приглашать по ID или выдать универсальную ссылку, не подставляя
    фиктивный ник: пустой список — это ровно то, что отвергает модель
    («пригласите хотя бы одного»), и он мешал бы тестировать другие пути.
    """
    payload: dict[str, object] = {
        "title": "Invitation path",
        "voting_type": "ranking",
        "alternatives": ["A", "B", "C"],
        "experts_required": 3,
    }
    if invited:
        payload["invited_usernames"] = invited
    payload.update(overrides)
    return payload


async def create(
    client: httpx.AsyncClient, headers: dict[str, str], invited: list[str]
) -> httpx.Response:
    return await client.post("/lobbies", json=body(invited), headers=headers)


async def lobby(
    client: httpx.AsyncClient,
    headers: dict[str, str],
    invited: list[str],
    **overrides: object,
) -> dict[str, object]:
    response = await client.post(
        "/lobbies", json=body(invited, **overrides), headers=headers
    )
    assert response.status_code == 201, response.text
    created: dict[str, object] = response.json()
    return created


def token(detail: dict[str, object], username: str) -> str:
    invitations = detail["invitations"]
    assert isinstance(invitations, list)
    return str(
        next(
            entry["invite_token"]
            for entry in invitations
            if entry["username"] == username
        )
    )


async def join(
    client: httpx.AsyncClient, headers: dict[str, str], detail: dict[str, object], username: str
) -> httpx.Response:
    return await client.post(
        f"/lobbies/{detail['id']}/join",
        params={"token": token(detail, username)},
        headers=headers,
    )


async def participants(raw_pool: Pool, lobby_id: int) -> list[int | None]:
    """User ids of the roster in insertion order; ``None`` for an unclaimed open slot.

    ``None`` is a real roster value, not an omission: a link issued with no
    addressee is a row whose ``user_id`` is still NULL until somebody claims it,
    and ``int(None)`` here would mask that distinction as a TypeError.
    """
    async with raw_pool.acquire() as connection:
        rows = await connection.fetch(
            "SELECT user_id FROM lobby_participants WHERE lobby_id = $1 ORDER BY id",
            lobby_id,
        )
    return [None if row["user_id"] is None else int(row["user_id"]) for row in rows]
