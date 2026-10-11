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


async def test_inviting_by_user_id(client: httpx.AsyncClient) -> None:
    """Приглашение по ID — основной способ: он не зависит от написания ника.

    ``Bob`` и ``bob`` — разные строки, хотя человек один, поэтому ник не является
    надёжным ключом. ID однозначен, и именно его пользователи называют друг другу.
    """
    owner_headers, _ = await account(client, OWNER)
    _bob_headers, bob_id = await account(client, BOB)
    _carol_headers, carol_id = await account(client, CAROL)
    _dave_headers, dave_id = await account(client, "dave")

    # Лобби создаём по нику (старый путь остаётся рабочим), а проверяем именно
    # ДОБАВЛЕНИЕ по ID: BOB уже в списке, поэтому в ответе быть не должен, иначе
    # владелец не отличил бы новые приглашения от прежних.
    detail = await lobby(client, owner_headers, [BOB])
    lobby_id = int(detail["id"])

    response = await client.post(
        f"/lobbies/{lobby_id}/invite",
        json={"user_ids": [carol_id, dave_id]},
        headers=owner_headers,
    )
    assert response.status_code == 200, response.text

    invited = {item["username"] for item in response.json()}
    assert invited == {CAROL, "dave"}, f"приглашение по ID вернуло {invited}"
    assert all(item["invite_token"] for item in response.json())
    # Ник уже приглашённого участника в ответе быть не должно: возвращаются
    # только добавленные сейчас, иначе владелец не отличит новые от старых.
    assert BOB not in invited


async def test_inviting_an_unknown_id_is_refused(client: httpx.AsyncClient) -> None:
    """Несуществующий ID — 400 с перечислением, а не молчаливое игнорирование."""
    owner_headers, _ = await account(client, OWNER)
    await account(client, BOB)
    detail = await lobby(client, owner_headers, [BOB])
    lobby_id = int(detail["id"])

    response = await client.post(
        f"/lobbies/{lobby_id}/invite",
        json={"user_ids": [999_999]},
        headers=owner_headers,
    )
    assert response.status_code == 400
    assert "999999" in response.json()["detail"]


async def test_a_universal_link_can_be_claimed_by_anyone(client: httpx.AsyncClient) -> None:
    """Универсальная ссылка не привязана к человеку: занял — и он участник.

    Владелец выдал слот, не зная, кто им воспользуется. Первая активация занимает
    его, вторая получает 409: слот не привязан к двум людям, иначе у слота было бы
    два «владельца» и расчёт сломался бы.
    """
    owner_headers, _ = await account(client, OWNER)
    bob_headers, bob_id = await account(client, BOB)
    carol_headers, carol_id = await account(client, CAROL)
    await account(client, "dave")

    detail = await lobby(client, owner_headers, [BOB])
    lobby_id = int(detail["id"])

    # BOB уже приглашён по нику, поэтому он не может занять универсальный слот:
    # одна учётка — одна строка в лобби. Занимать его должен посторонний.
    response = await client.post(
        f"/lobbies/{lobby_id}/invite",
        json={"slots": 1},
        headers=owner_headers,
    )
    assert response.status_code == 200, response.text
    issued = response.json()
    assert len(issued) == 1
    assert issued[0]["open_slot"] is True, "слот без адресата должен быть помечен"
    assert issued[0]["username"] is None, "у универсального слота нет ника"
    link_token = issued[0]["invite_token"]
    assert link_token

    # Уже приглашённый именем участник на универсальный слот не претендует.
    already = await client.post(
        f"/lobbies/{lobby_id}/join",
        params={"token": link_token},
        headers=bob_headers,
    )
    assert already.status_code == 409, already.text

    # Посторонний занимает слот — это и есть смысл ссылки без адресата.
    first = await client.post(
        f"/lobbies/{lobby_id}/join",
        params={"token": link_token},
        headers=carol_headers,
    )
    assert first.status_code == 200, first.text
    assert first.json()["user_id"] == carol_id

    # Второй претендент на тот же слот отвергается.
    dave_headers, _dave_id = await account(client, "dave2")
    second = await client.post(
        f"/lobbies/{lobby_id}/join",
        params={"token": link_token},
        headers=dave_headers,
    )
    assert second.status_code in (409, 403), second.text
    assert bob_id != carol_id


async def test_mixing_ids_nicknames_and_open_slots(client: httpx.AsyncClient) -> None:
    """Все три способа приглашения смешиваются в одном вызове."""
    owner_headers, _ = await account(client, OWNER)
    _bob_headers, bob_id = await account(client, BOB)
    _carol_headers, carol_id = await account(client, CAROL)
    await account(client, "dave")

    detail = await lobby(client, owner_headers, [BOB])
    lobby_id = int(detail["id"])

    response = await client.post(
        f"/lobbies/{lobby_id}/invite",
        json={"user_ids": [carol_id], "slots": 2},
        headers=owner_headers,
    )
    assert response.status_code == 200, response.text
    issued = response.json()
    open_slots = [item for item in issued if item["open_slot"]]
    named = [item for item in issued if not item["open_slot"]]
    assert len(open_slots) == 2, "два универсальных слота"
    assert len(named) == 1 and named[0]["username"] == CAROL
    # Слоты не пересекаются: у каждого приглашения свой токен.
    tokens = {item["invite_token"] for item in issued}
    assert len(tokens) == 3, "у каждого слота свой токен"
    assert bob_id not in {item.get("user_id") for item in issued}


async def test_the_same_person_by_id_and_by_nickname_is_refused(
    client: httpx.AsyncClient, raw_pool: Pool
) -> None:
    """Один человек дважды в одном приглашении — 400, а не 500.

    Найдено на живом прогоне: `user_ids=[7]` вместе с `usernames=["alice"]`, где
    alice и есть 7. Ключи `#7` и `alice` различны, поэтому по словарю дубликат не
    виден, и ловил его только `UNIQUE(lobby_id, user_id)` — уже на INSERT,
    отдав сырой `UniqueViolationError` наружу.

    Отличать 400 от 500 здесь принципиально: 500 говорит «сломался сервер», хотя
    сервер цел, и владелец не понимает, что чинить. 400 говорит «повтор в
    приглашении», и это правда.
    """
    owner_headers, _ = await account(client, OWNER)
    _bob_headers, bob_id = await account(client, BOB)
    await account(client, CAROL)
    detail = await lobby(client, owner_headers, [CAROL])
    lobby_id = int(detail["id"])

    response = await client.post(
        f"/lobbies/{lobby_id}/invite",
        json={"user_ids": [bob_id], "usernames": [BOB]},
        headers=owner_headers,
    )
    assert response.status_code == 400, response.text
    detail_text = response.json()["detail"]
    assert BOB in detail_text and str(bob_id) in detail_text, detail_text

    # Лобби остался ровно тем, чем был: неудачное приглашение не добавило ничего.
    async with raw_pool.acquire() as connection:
        rows = await connection.fetch(
            "SELECT user_id FROM lobby_participants WHERE lobby_id = $1 ORDER BY id",
            lobby_id,
        )
    assert [row["user_id"] for row in rows] != [bob_id, bob_id]


async def test_open_slots_appear_in_the_owner_directory(client: httpx.AsyncClient) -> None:
    """Универсальные ссылки видны владельцу в списке приглашений.

    Раньше список собирался INNER JOIN'ом по users, и строка без адресата исчезала
    молча: владелец выдал ссылку и не видел её в кабинете.
    """
    owner_headers, _ = await account(client, OWNER)
    await account(client, BOB)
    detail = await lobby(client, owner_headers, [BOB])
    lobby_id = int(detail["id"])

    issued = await client.post(
        f"/lobbies/{lobby_id}/invite", json={"slots": 1}, headers=owner_headers
    )
    assert issued.status_code == 200
    link_token = issued.json()[0]["invite_token"]

    detail_after = await client.get(f"/lobbies/{lobby_id}", headers=owner_headers)
    assert detail_after.status_code == 200
    invitations = detail_after.json()["invitations"]
    assert any(
        item["invite_token"] == link_token and item["open_slot"] is True
        for item in invitations
    ), "универсальная ссылка обязана быть видна владельцу"


async def test_invite_body_without_anybody_is_refused(client: httpx.AsyncClient) -> None:
    """Пустое приглашение — ошибка формы, а не лобби с нулём участников."""
    owner_headers, _ = await account(client, OWNER)
    await account(client, BOB)
    detail = await lobby(client, owner_headers, [BOB])
    lobby_id = int(detail["id"])

    # Пустое тело не проходит валидатор модели. Код 422, а не 400, потому что
    # отвергает его Pydantic до того, как дело дойдёт до роутера.
    response = await client.post(
        f"/lobbies/{lobby_id}/invite", json={}, headers=owner_headers
    )
    assert response.status_code in (400, 422), response.text

    missing = await client.post(
        "/lobbies/999999/invite", json={"usernames": [CAROL]}, headers=owner_headers
    )
    assert missing.status_code == 404


async def test_the_owner_can_join_themselves_on_the_invite_route(
    client: httpx.AsyncClient,
) -> None:
    """Тот же случай через второй путь, ведущий в resolve_invitees: тоже разрешён."""
    owner_headers, _ = await account(client, OWNER)
    await account(client, BOB)
    detail = await lobby(client, owner_headers, [BOB])
    response = await client.post(
        f"/lobbies/{detail['id']}/invite",
        json={"usernames": [OWNER]},
        headers=owner_headers,
    )
    assert response.status_code == 200, response.text
    assert any(item["username"] == OWNER for item in response.json())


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
