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


async def test_the_owner_can_invite_themselves(client: httpx.AsyncClient) -> None:
    """Владелец вправе быть участником собственного голосования.

    Раньше это отвергалось с 400 «own lobby». Запрет не имел отношения к защите:
    протокол обращается с владельцем так же, как с любым участником — своя пара
    ключей, свой слот, своя удержанная доля, — и обезличивание его оценки ничем не
    отличается от обезличивания чужой. Отнимать у него право голоса в собственном
    лобби было произвольным ограничением.
    """
    owner_headers, owner = await account(client, OWNER)
    await account(client, BOB)

    response = await create(client, owner_headers, [BOB, OWNER])
    assert response.status_code == 201, response.text
    detail = response.json()

    # Владелец получает такой же слот, как и любой другой приглашённый.
    assert detail["my_slot"] is not None, "у владельца должен быть свой слот"
    assert detail["is_owner"] is True

    invitations = {item["username"]: item for item in detail["invitations"]}
    assert set(invitations) == {BOB, OWNER}
    # Приглашение владельцу — такое же одноразовое, как и остальным.
    assert invitations[OWNER]["invite_token"]
    assert invitations[OWNER]["token_used"] is False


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


# --------------------------------------------------------------------------- #
# Inviting by ID and issuing links with no addressee, at creation time
# --------------------------------------------------------------------------- #


async def test_a_lobby_can_be_created_by_inviting_ids(
    client: httpx.AsyncClient, raw_pool: Pool
) -> None:
    """Создание лобби по ID — тот же путь, что и приглашение в уже готовый.

    Проверяем не только ответ, но и то, что строка в БД получила того же человека,
    что и приглашение по нику: иначе «приглашение по ID» было бы отдельной,
    нигде не используемой веткой кода.
    """
    owner_headers, _ = await account(client, OWNER)
    _bob_headers, bob_id = await account(client, BOB)
    _carol_headers, carol_id = await account(client, CAROL)

    response = await client.post(
        "/lobbies",
        json=body([], invited_user_ids=[bob_id, carol_id]),
        headers=owner_headers,
    )
    assert response.status_code == 201, response.text
    detail = response.json()

    assert {item["username"] for item in detail["invitations"]} == {BOB, CAROL}
    assert all(item["open_slot"] is False for item in detail["invitations"])
    assert await participants(raw_pool, int(detail["id"])) == [bob_id, carol_id]


async def test_a_lobby_can_be_created_with_links_that_have_no_addressee(
    client: httpx.AsyncClient, raw_pool: Pool
) -> None:
    """Лобби, в который можно войти вообще без списка имён.

    Владелец не знает, кто придёт, — поэтому в списке приглашений эти слоты
    помечены, а не потеряны вместе с `users` (у них нет ни одного).
    """
    owner_headers, owner_id = await account(client, OWNER)

    response = await client.post(
        "/lobbies", json=body([], open_links=3), headers=owner_headers
    )
    assert response.status_code == 201, response.text
    detail = response.json()

    invitations = detail["invitations"]
    assert len(invitations) == 3
    assert {item["username"] for item in invitations} == {None}
    assert all(item["open_slot"] is True for item in invitations)
    assert len({item["invite_token"] for item in invitations}) == 3

    # Владелец не записан участником: он сам не приглашал себя, а слоты без
    # адресата лежат в БД с `user_id IS NULL` — их и видит этот список.
    assert detail["my_slot"] is None
    assert await participants(raw_pool, int(detail["id"])) == [None, None, None]


async def test_ids_nicknames_and_open_links_can_be_mixed_on_creation(
    client: httpx.AsyncClient, raw_pool: Pool
) -> None:
    """Все три способа приглашения смешиваются одним запросом.

    Смешивание — обычное дело, а не крайний случай: владелец знает двоих по нику,
    третьего — по ID, а четвёртое место оставляет «на любого». Слоты при этом не
    пересекаются, иначе два человека получили бы один и тот же номер, а номер
    слота — это адрес для шифрования.
    """
    owner_headers, _ = await account(client, OWNER)
    _bob_headers, bob_id = await account(client, BOB)
    _carol_headers, carol_id = await account(client, CAROL)

    response = await client.post(
        "/lobbies",
        json=body([BOB], invited_user_ids=[carol_id], open_links=1),
        headers=owner_headers,
    )
    assert response.status_code == 201, response.text
    invitations = response.json()["invitations"]

    assert len({item["invite_token"] for item in invitations}) == 3
    open_slots = [item for item in invitations if item["open_slot"]]
    named = [item for item in invitations if not item["open_slot"]]
    assert len(open_slots) == 1
    assert {item["username"] for item in named} == {BOB, CAROL}
    # Безымянный слот вставлен первым, поэтому он и в БД первый: `None` в списке
    # участников — это не потерянная строка, а ещё не занятая ссылка.
    assert await participants(raw_pool, int(response.json()["id"])) == [
        None,
        bob_id,
        carol_id,
    ]


async def test_a_lobby_with_nobody_invited_is_refused(
    client: httpx.AsyncClient, raw_pool: Pool
) -> None:
    """Лобби, в которое невозможно войти, не создаётся.

    Иначе владелец получает пустую сессию, которую нельзя ни закрыть, ни довести
    до результата: барьер состава не набирается никогда.
    """
    owner_headers, _ = await account(client, OWNER)
    await account(client, BOB)

    nobody = await client.post("/lobbies", json=body([]), headers=owner_headers)
    assert nobody.status_code == 400, nobody.text
    # Текст правила живёт в `errors`: общий `detail` у всех ошибок валидации один
    # и остаётся техническим, а объяснение «почему нельзя» адресовано владельцу.
    errors = nobody.json()["errors"]
    assert any("пригласите хотя бы одного" in item["msg"] for item in errors), errors

    async with raw_pool.acquire() as connection:
        assert await connection.fetchval("SELECT COUNT(*) FROM lobbies") == 0


async def test_an_unknown_id_is_rejected_on_creation(
    client: httpx.AsyncClient, raw_pool: Pool
) -> None:
    """Несуществующий ID — тот же 400, что и неизвестный ник, и лобби не остаётся."""
    owner_headers, _ = await account(client, OWNER)
    _bob_headers, bob_id = await account(client, BOB)

    response = await client.post(
        "/lobbies", json=body([], invited_user_ids=[bob_id, 999_999]), headers=owner_headers
    )
    assert response.status_code == 400, response.text
    detail = response.json()["detail"]
    assert "unknown user ids" in detail
    assert "999999" in detail

    async with raw_pool.acquire() as connection:
        assert await connection.fetchval("SELECT COUNT(*) FROM lobbies") == 0


async def test_repeated_ids_are_rejected_on_creation(
    client: httpx.AsyncClient,
) -> None:
    """Повтор одного ID — ошибка ввода, а не «пригласить дважды».

    Тихая дедупликация создала бы лобби с двумя приглашениями одному человеку и
    заставила бы его гадать, какое из них настоящее.
    """
    owner_headers, _ = await account(client, OWNER)
    _bob_headers, bob_id = await account(client, BOB)

    response = await client.post(
        "/lobbies", json=body([], invited_user_ids=[bob_id, bob_id]), headers=owner_headers
    )
    assert response.status_code == 400
    assert "must not repeat" in response.text


async def test_the_same_person_by_id_and_by_nickname_is_refused(
    client: httpx.AsyncClient, raw_pool: Pool
) -> None:
    """Один человек, названный дважды, — 400, а не 500.

    Найдено на живом прогоне, не тестом: `invited_user_ids=[7]` и
    `invited_usernames=["alice"]`, где alice и есть 7, проходят все проверки
    словаря, потому что ключи `#7` и `alice` различны. Дубликат ловил только
    `UNIQUE(lobby_id, user_id)` — уже на INSERT, то есть отдавал сырой
    `UniqueViolationError` наружу, то есть 500.

    500 здесь врёт: запрос не сломан, он просто повторяет одного человека, и
    владелец может это исправить сам. Поэтому повтор отвергается поимённо.
    """
    owner_headers, _ = await account(client, OWNER)
    _bob_headers, bob_id = await account(client, BOB)

    response = await client.post(
        "/lobbies",
        json=body([], invited_user_ids=[bob_id], invited_usernames=[BOB]),
        headers=owner_headers,
    )
    assert response.status_code == 400, response.text
    detail = response.json()["detail"]
    assert BOB in detail and str(bob_id) in detail, detail

    async with raw_pool.acquire() as connection:
        assert await connection.fetchval("SELECT COUNT(*) FROM lobbies") == 0
