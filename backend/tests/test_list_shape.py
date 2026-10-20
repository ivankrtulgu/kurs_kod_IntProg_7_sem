"""The exact shape of `GET /lobbies`, pinned.

This test exists because of a bug that every other test missed. The list endpoint did
not return `alternatives` (only `alternatives_count`) and did not return `description`
at all, while the frontend's `LobbySummary` claimed both existed. `LobbyList` then read
`lobby.alternatives.length` and `truncate(lobby.description, 140)` on `undefined`, so
the page threw `TypeError: Cannot read properties of undefined` and rendered a blank
screen — for every user who had at least one lobby, which is every real user.

Nothing caught it because every backend test asserted behaviour, not the wire shape,
and TypeScript compiled fine against a type that was simply wrong. So the shape is
asserted here, and the card's own field reads are listed as the contract the frontend
depends on.
"""

from __future__ import annotations

import httpx
import pytest

from invitation_support import BOB, CAROL, OWNER, account, lobby

pytestmark = pytest.mark.usefixtures("clean_database")

#: Mirrors `LobbySummary` in backend/app/models/lobbies.py AND the same-named interface
#: in frontend/src/types/index.ts. If either side changes, this fails by name.
EXPECTED_LIST_KEYS = frozenset(
    {
        "id",
        "owner_id",
        "title",
        "description",
        "voting_type",
        "status",
        "experts_required",
        "alternatives_count",
        "joined_count",
        "submitted_count",
        "created_at",
        "completed_at",
        "is_owner",
        "has_voted",
        "my_slot",
        "invite_token",
        "joined",
        "share_results",
    }
)


async def test_the_list_returns_exactly_the_pinned_keys(
    client: httpx.AsyncClient,
) -> None:
    owner_headers, _ = await account(client, OWNER)
    await account(client, BOB)
    detail = await lobby(client, owner_headers, [BOB])
    assert detail["description"] is None or isinstance(detail["description"], str)

    response = await client.get("/lobbies", headers=owner_headers)
    assert response.status_code == 200, response.text
    listed = response.json()
    assert len(listed) == 1
    assert set(listed[0]) == EXPECTED_LIST_KEYS, set(listed[0]) ^ EXPECTED_LIST_KEYS


async def test_description_survives_the_list_round_trip(client: httpx.AsyncClient) -> None:
    """A written description must come back in the list, not only in the detail.

    This is the field the card renders; losing it on the way out is what made
    `truncate` receive `undefined`.
    """
    owner_headers, _ = await account(client, OWNER)
    await account(client, BOB)
    await account(client, CAROL)

    created = await client.post(
        "/lobbies",
        json={
            "title": "Выбор БД",
            "description": "Решаем, чем заменить SQLite",
            "voting_type": "ranking",
            "alternatives": ["Постгрес", "Монгодб", "Sqlite"],
            "experts_required": 3,
            "invited_usernames": [BOB, CAROL],
        },
        headers=owner_headers,
    )
    assert created.status_code == 201, created.text

    listed = (await client.get("/lobbies", headers=owner_headers)).json()
    assert listed[0]["description"] == "Решаем, чем заменить SQLite"
    assert listed[0]["alternatives_count"] == 3
    # The list must NOT carry the alternative names: the card shows a count, and a
    # client expecting names should get a compile error rather than a runtime crash.
    assert "alternatives" not in listed[0]


async def test_the_detail_carries_what_the_list_omits(
    client: httpx.AsyncClient,
) -> None:
    """`alternatives` and the score range are detail-only; both shapes are stated."""
    owner_headers, _ = await account(client, OWNER)
    await account(client, BOB)
    await account(client, CAROL)
    created = await client.post(
        "/lobbies",
        json={
            "title": "Оценки",
            "voting_type": "scores",
            "score_min": 1,
            "score_max": 5,
            "alternatives": ["A", "B", "C"],
            "experts_required": 3,
            "invited_usernames": [BOB, CAROL],
        },
        headers=owner_headers,
    )
    lobby_id = int(created.json()["id"])

    detail = (await client.get(f"/lobbies/{lobby_id}", headers=owner_headers)).json()
    assert detail["alternatives"] == ["A", "B", "C"]
    assert detail["score_min"] == 1
    assert detail["score_max"] == 5

    listed = (await client.get("/lobbies", headers=owner_headers)).json()
    assert "alternatives" not in listed[0]
    assert "score_min" not in listed[0]


async def test_the_list_marks_the_caller_s_own_lobbies(client: httpx.AsyncClient) -> None:
    """`is_owner` and `my_slot` are what split the list into «созданные» и «участвую».

    The split is done on the client from these two fields, so an invited expert who is
    not the owner must be distinguishable from an owner who also took a slot.
    """
    owner_headers, owner_id = await account(client, OWNER)
    bob_headers, bob_id = await account(client, BOB)
    await account(client, CAROL)

    detail = await lobby(client, owner_headers, [BOB, CAROL])
    lobby_id = int(detail["id"])
    token = str(detail["invitations"][0]["invite_token"])
    assert (
        await client.post(
            f"/lobbies/{lobby_id}/join", params={"token": token}, headers=bob_headers
        )
        ).status_code == 200

    owner_view = (await client.get("/lobbies", headers=owner_headers)).json()[0]
    assert owner_view["is_owner"] is True
    assert owner_view["my_slot"] is None, "владелец не приглашал себя"

    bob_view = (await client.get("/lobbies", headers=bob_headers)).json()[0]
    assert bob_view["is_owner"] is False
    assert bob_view["my_slot"] is not None
    assert owner_id != bob_id


async def test_an_invited_expert_can_see_the_lobby_before_joining(
    client: httpx.AsyncClient,
) -> None:
    """Приглашение обязано быть видно ДО входа — иначе его некуда открыть.

    Найдено ручным прогоном: приглашённый по нику не видел лобби вообще
    (в выборке стояло `AND p.token_used`), а прямой заход на `/lobbies/{id}`
    отвечал `403 only the lobby owner or a joined participant may view it`.
    Вместе это означало, что приглашение по нику или ID не работало ни для кого:
    токен можно было узнать только у владельца вручную.

    Здесь закреплено всё нужное для кнопки «Присоединиться»: лобби есть в
    списке, токен выдан именно приглашённому, `joined` ещё `false`, а после
    активации токен исчезает и карточка переезжает в «Участвую».
    """
    owner_headers, _ = await account(client, OWNER)
    bob_headers, bob_id = await account(client, BOB)
    await account(client, CAROL)

    detail = await lobby(client, owner_headers, [BOB, CAROL])
    lobby_id = int(detail["id"])
    bob_token = next(
        str(item["invite_token"])
        for item in detail["invitations"]
        if item["username"] == BOB
    )

    listed = (await client.get("/lobbies", headers=bob_headers)).json()
    assert len(listed) == 1, "приглашённый должен видеть лобби до входа"
    mine = listed[0]
    assert mine["id"] == lobby_id
    assert mine["is_owner"] is False
    assert mine["joined"] is False, "приглашение ещё не принято"
    assert mine["invite_token"] == bob_token, "приглашённый должен получить свой токен"

    # Чужой токен не утекает: у второго эксперта — другой.
    carol_headers, _ = await account(client, CAROL)
    carol_view = (await client.get("/lobbies", headers=carol_headers)).json()[0]
    assert carol_view["invite_token"] != bob_token
    assert bob_id != 0

    # Прямой заход на страницу лобби до входа по-прежнему запрещён: сначала
    # приглашение надо принять. Регрессия именно на это и была.
    refused = await client.get(f"/lobbies/{lobby_id}", headers=bob_headers)
    assert refused.status_code == 403, refused.text

    accepted = await client.post(
        f"/lobbies/{lobby_id}/join", params={"token": bob_token}, headers=bob_headers
    )
    assert accepted.status_code == 200, accepted.text

    after = (await client.get("/lobbies", headers=bob_headers)).json()[0]
    assert after["joined"] is True
    assert after["invite_token"] is None, "погашенный токен больше не выдаётся"


async def test_an_uninvited_user_sees_nothing_of_that_lobby(
    client: httpx.AsyncClient,
) -> None:
    """Чужое лобби в списке не светится — «Приглашения» не превращаются в обход."""
    owner_headers, _ = await account(client, OWNER)
    await account(client, BOB)
    stranger_headers, _ = await account(client, CAROL)

    await lobby(client, owner_headers, [BOB])
    listed = (await client.get("/lobbies", headers=stranger_headers)).json()
    assert listed == [], "посторонний не должен видеть чужие лобби"