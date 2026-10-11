"""The completion race between simultaneous `A_k` publications.

Found by clicking through a real browser, not by a test: three experts publish their
slot aggregate at almost the same moment (phase 2 starts off each expert's own poll),
and each checked "has every slot published?" inside its own transaction — so each saw
only the rows committed before it started. All three saw a partial set, so NOBODY
computed the results: every ``A_k`` sat in ``slot_aggregates``, the lobby stayed
``active`` forever, and ``GET /results`` answered 409 indefinitely.

The fix re-checks after the publishing transaction commits, under a row lock on the
lobby. These tests pin both halves: the race reproduces, and a lobby whose last
aggregate arrives late still finishes — while a genuinely incomplete set stays open.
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


async def _ready_to_publish(client: httpx.AsyncClient, unique: str) -> tuple[RelaySession, list[list[int]]]:
    """A lobby with phase 1 complete, plus the ``A_k`` row each slot should publish.

    Publishing is separated from computing on purpose: the helper decrypts every inbox
    and builds the rows, but the HTTP calls are left to the caller so the test controls
    their interleaving.
    """
    session = RelaySession(client, unique)
    await session.create()
    await session.publish_keys()
    sealed = await session.submit_phase_one(VALUES)
    aggregates, _ties = await session.aggregates_for(sealed)
    return session, aggregates


async def test_simultaneous_publications_still_finish_the_lobby(
    client: httpx.AsyncClient, unique: str
) -> None:
    """All three `A_k` go out concurrently; the session must still close.

    ``asyncio.gather`` reproduces the real interleaving: each request commits its own
    aggregate, and without the post-commit re-check every one of them can finish having
    seen only a partial set.
    """
    session, aggregates = await _ready_to_publish(client, unique)

    responses = await asyncio.gather(
        *(
            client.post(
                f"/lobbies/{session.lobby_id}/publish-aggregate",
                json={"alt_aggregates": aggregates[expert.slot]},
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
        f"/results отвечает {results.status_code}, хотя все A_k опубликованы. "
        "Это гонка завершения: каждая публикация видела неполный набор."
    )
    assert results.json()["participant_count"] == 3


async def test_sequential_publications_still_finish_the_lobby(
    client: httpx.AsyncClient, unique: str
) -> None:
    """The re-check is an addition, not a replacement: the plain order keeps working."""
    session, aggregates = await _ready_to_publish(client, unique)

    for expert in session.ring:
        response = await client.post(
            f"/lobbies/{session.lobby_id}/publish-aggregate",
            json={"alt_aggregates": aggregates[expert.slot]},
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
    session, aggregates = await _ready_to_publish(client, unique)

    for expert in session.ring[:2]:
        response = await client.post(
            f"/lobbies/{session.lobby_id}/publish-aggregate",
            json={"alt_aggregates": aggregates[expert.slot]},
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