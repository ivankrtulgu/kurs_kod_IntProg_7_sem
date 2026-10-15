"""The completion race between simultaneous masked submissions.

Found by clicking through a real browser, not by a test: three experts submit at
almost the same moment, and each checked "has every slot submitted?" inside its own
transaction — so each saw only the rows committed before it started. All three saw a
partial set, so NOBODY computed the results: every masked row sat in ``masked_shares``,
the lobby stayed ``active`` forever, and ``GET /results`` answered 409 indefinitely.

The fix re-checks after the submitting transaction commits, under a row lock on the
lobby. These tests pin both halves: the race reproduces, and a lobby whose last row
arrives late still finishes — while a genuinely incomplete set stays open.
"""

from __future__ import annotations

import asyncio

import httpx
import pytest
from asyncpg import Pool

from relay_flow import RelaySession

pytestmark = pytest.mark.usefixtures("clean_database")

#: `ranking` over three alternatives: every expert ranks all three, so every slot has a
#: non-trivial row and the invariant check in §4.4 is genuinely exercised. Ranks are
#: 1-indexed permutations, so each expert's vector sums to 6 and the three together to
#: 18 — the invariant `validate_totals` refuses to complete without.
VALUES = [
    [1, 2, 3],
    [2, 3, 1],
    [1, 3, 2],
]


async def _ready_to_submit(
    client: httpx.AsyncClient, unique: str
) -> tuple[RelaySession, list[dict[str, object]]]:
    """A lobby with the roster closed, plus the masked body each slot should submit.

    Building the bodies is separated from sending them on purpose: the helper masks
    every slot's vector, but the HTTP calls are left to the caller so the test controls
    their interleaving.
    """
    session = RelaySession(client, unique)
    await session.create()
    await session.publish_keys()
    bodies: list[dict[str, object]] = []
    for expert, values in zip(session.ring, VALUES, strict=True):
        body, _state = await session.masked_body(expert, values)
        bodies.append(body)
    return session, bodies


async def test_simultaneous_submissions_still_finish_the_lobby(
    client: httpx.AsyncClient, unique: str
) -> None:
    """All three rows go out concurrently; the session must still close.

    ``asyncio.gather`` reproduces the real interleaving: each request commits its own
    row, and without the post-commit re-check every one of them can finish having seen
    only a partial set.
    """
    session, bodies = await _ready_to_submit(client, unique)

    responses = await asyncio.gather(
        *(
            client.post(
                f"/lobbies/{session.lobby_id}/submit-shares",
                json=bodies[expert.slot],
                headers=session.expert_headers[expert.slot],
            )
            for expert in session.ring
        ),
        return_exceptions=True,
    )
    codes = [getattr(r, "status_code", f"ошибка {r}") for r in responses]
    assert all(code == 200 for code in codes), codes

    results = await client.get(
        f"/lobbies/{session.lobby_id}/results", headers=session.owner_headers
    )
    assert results.status_code == 200, (
        f"/results отвечает {results.status_code}, хотя все строки отправлены. "
        "Это гонка завершения: каждая отправка видела неполный набор."
    )
    assert results.json()["participant_count"] == 3


async def test_sequential_submissions_still_finish_the_lobby(
    client: httpx.AsyncClient, unique: str
) -> None:
    """The re-check is an addition, not a replacement: the plain order keeps working."""
    session, bodies = await _ready_to_submit(client, unique)

    for expert in session.ring:
        response = await client.post(
            f"/lobbies/{session.lobby_id}/submit-shares",
            json=bodies[expert.slot],
            headers=session.expert_headers[expert.slot],
        )
        assert response.status_code == 200, response.text

    results = await client.get(
        f"/lobbies/{session.lobby_id}/results", headers=session.owner_headers
    )
    assert results.status_code == 200, results.text


async def test_an_incomplete_set_stays_open(
    client: httpx.AsyncClient, unique: str, raw_pool: Pool
) -> None:
    """The re-check must not paper over a partial set: two of three stays open.

    Guards the fix against becoming worse than the bug — a finalizer that treated a
    partial set as complete would publish plausible-looking results for a group that
    never finished, which is exactly what the §4.4 invariants exist to prevent.
    """
    session, bodies = await _ready_to_submit(client, unique)

    for expert in session.ring[:2]:
        response = await client.post(
            f"/lobbies/{session.lobby_id}/submit-shares",
            json=bodies[expert.slot],
            headers=session.expert_headers[expert.slot],
        )
        assert response.status_code == 200, response.text

    results = await client.get(
        f"/lobbies/{session.lobby_id}/results", headers=session.owner_headers
    )
    assert results.status_code == 409, results.text
    async with raw_pool.acquire() as connection:
        assert (
            await connection.fetchval("SELECT status FROM lobbies WHERE id = $1", session.lobby_id)
            == "active"
        )
        assert (
            await connection.fetchval(
                "SELECT COUNT(*) FROM lobby_results WHERE lobby_id = $1", session.lobby_id
            )
            == 0
        )
