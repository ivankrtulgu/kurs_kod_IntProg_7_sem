"""Двухфазный релей целиком, по настоящему: криптография, HTTP и база.

Каждый тест здесь прогоняет реальный сценарий браузера — фаза 0 (ключи), фаза 1
(зашифрованные доли), фаза 2 (суммы A_k) — на настоящем PostgreSQL, и ни один
эксперт ни разу не отдаёт серверу открытую оценку. Криптография берётся из
`smpc_client`, то есть это копия браузерного ядра, а не ослабленный двойник.

Разделение на три группы соответствует трём разным утверждениям:

* счастливые пути (`ranking`, `ranking_with_ties`) — что итог равен сумме оценок;
* барьеры и конфликты — что сервер отказывает там, где протокол не позволяет;
* приватность — что в базе лежит ровно то, что отправили, и не больше.

Последняя группа важнее прочих: остальное можно проверить, пересчитав руками, а
здесь важно, что утверждение «индивидуальные оценки не восстановить из БД»
опирается на содержимое таблицы, а не на слово «мы их не храним».
"""

from __future__ import annotations

import asyncpg
import httpx
import pytest

from app.services.aggregation import largest_remainder_ranks
from relay_flow import RelaySession
from smpc_solver import totals_of

#: Три слота: `MIN_EXPERTS = 3` в `app/models/lobbies.py` не даёт проверить меньше,
#: а на трёх слотах различие «остаток = чужая оценка» и «остаток = сумма двух»
#: становится наблюдаемым, что и доказывает границу модели.
EXPERTS = 3
ALTERNATIVES = ["A", "B", "C"]


async def session(
    client: httpx.AsyncClient,
    unique: str,
    *,
    voting_type: str = "ranking",
    experts_required: int = EXPERTS,
    alternatives: list[str] | None = None,
    extra_invitees: int = 0,
    only_join: int | None = None,
) -> RelaySession:
    """Готовое лобби с вошедшими экспертами, но ещё без опубликованных ключей."""
    relay = RelaySession(client, unique)
    await relay.create(
        voting_type=voting_type,
        alternatives=alternatives or ALTERNATIVES,
        experts_required=experts_required,
        extra_invitees=extra_invitees,
        only_join=only_join,
    )
    return relay


# --------------------------------------------------------------------------- #
# Счастливые пути: итог равен сумме оценок
# --------------------------------------------------------------------------- #


async def test_ranking_totals_equal_the_sum_of_plaintext_ranks(
    client: httpx.AsyncClient, unique: str, clean_database: None
) -> None:
    """Главное равенство проекта, прогнанное сквозь HTTP и криптографию.

    Ранги малы (1..3), поэтому их суммы узнаваемы, а шифротексты — 68-байтные
    строки base64: если бы хоть одна доля не сошлась, итог разошёлся бы на
    порядок величины, и «маленькая ошибка» была бы невозможна незаметной.
    """
    relay = await session(client, unique)
    values = [[1, 2, 3], [2, 3, 1], [3, 1, 2]]
    artifacts = await relay.run(values)

    expected = [sum(values[expert][alt] for expert in range(EXPERTS)) for alt in range(3)]
    assert artifacts.totals == expected == [6, 6, 6]
    assert totals_of(artifacts.aggregates) == expected


async def test_ranking_order_follows_the_total_rank(
    client: httpx.AsyncClient, unique: str, clean_database: None
) -> None:
    """Меньше сумма рангов — лучше: при равном числе голосов порядок задаётся итогом."""
    relay = await session(client, unique)
    # Каждая строка — перестановка 1..3, то есть честное строгое ранжирование.
    # Итоги: B = 4, A = 6, C = 8, поэтому порядок однозначен.
    values = [[1, 2, 3], [2, 1, 3], [3, 1, 2]]
    artifacts = await relay.run(values)

    assert artifacts.totals == [6, 4, 8]
    ranking = artifacts.results["ranking"]
    assert isinstance(ranking, list)
    by_index = {item["index"]: item for item in ranking}
    assert by_index[1]["position"] == 1  # B: сумма рангов 4
    assert by_index[0]["position"] == 2  # A: 6
    assert by_index[2]["position"] == 3  # C: 8


async def test_ties_produce_the_expected_correction_sum(
    client: httpx.AsyncClient, unique: str, clean_database: None
) -> None:
    """Поправка T_k едет отдельным конвертом и в сумме даёт Σ_k T_k, нужный для W.

    Значения согласованы с поправками, а не взяты произвольно: у экспертов 0 и 1
    альтернативы A и B неразличимы (стандартизованные ранги 1.5, 1.5, 3), что даёт
    T_k = (2³ − 2) + (1³ − 1) = 6, а у эксперта 2 ранги строгие, поэтому T_k = 0.
    """
    relay = await session(client, unique, voting_type="ranking_with_ties")
    # Эксперты 0 и 1 считают альтернативы A и B неразличимыми. Компонент ввода
    # отдаёт стандартизованные средние ранги 1.5, 1.5, 3, а протокол целочислит
    # их до перестановки 1..M Largest-Remainder'ом -- ровно тем кодом, что стоит в
    # клиенте. Поэтому в сеть уходит ПЕРЕСТАНОВКА, а не повторы: сама ничья
    # передаётся не рангами, а поправкой T_k, и сумма рангов остаётся 6.
    #
    # Прежняя версия теста слала [1, 1, 2] -- не перестановку, и не то, что может
    # произвести клиент. Сервер был прав, отвергая такой итог: сумма 14 при
    # требуемых 18 означает потерянную или задвоенную долю, а не «ничьи».
    tied = largest_remainder_ranks([1.5, 1.5, 3.0])
    strict = largest_remainder_ranks([1.0, 2.0, 3.0])
    values = [tied, tied, strict]
    tie_corrections = [6, 6, 0]
    # Ожидание суммы берётся из тех же данных, что и проверка: 3 эксперта по 6.
    assert [sum(row) for row in values] == [6, 6, 6]
    artifacts = await relay.run(values, tie_corrections)

    assert artifacts.tie_sum == sum(tie_corrections) == 12
    assert len(artifacts.tie_aggregates) == EXPERTS
    assert sum(value for value in artifacts.tie_aggregates if value is not None) == 12
    expected = [sum(values[expert][alt] for expert in range(EXPERTS)) for alt in range(3)]
    assert artifacts.totals == expected


async def test_aggregates_are_sums_of_shares_not_of_values(
    client: httpx.AsyncClient, unique: str, clean_database: None
) -> None:
    """`A_k` — это частичная сумма ДОЛЕЙ, поэтому она не совпадает ни с чьей оценкой.

    Итог равен сумме оценок, но отдельный `A_k` — нет: это сумма по слотам, а не по
    экспертам. Именно поэтому сервер не может из `A_k` вывести оценку, даже зная всё
    остальное.
    """
    relay = await session(client, unique)
    values = [[1, 2, 3], [2, 3, 1], [3, 1, 2]]
    artifacts = await relay.run(values)

    published = [row[0] for row in artifacts.aggregates]
    expert_zero = values[0][0]
    assert expert_zero not in published
    assert sum(published) == sum(values[i][0] for i in range(EXPERTS))


# --------------------------------------------------------------------------- #
# Барьеры и конфликты
# --------------------------------------------------------------------------- #


async def test_phase_one_is_locked_until_the_roster_is_closed(
    client: httpx.AsyncClient, unique: str, clean_database: None
) -> None:
    """Соль KDF выводится из набора ключей, поэтому фаза 1 не может начаться раньше.

    Иначе эксперт заморозил бы соль, которой у остальных нет, и конверты не
    открылись бы НИКОГДА — а отказ выглядел бы как ошибка криптографии.
    """
    relay = await session(client, unique)
    body, _ = await relay.seal_body(relay.ring[0], [1, 2, 3])
    response = await relay.post_shares(relay.ring[0], body)

    assert response.status_code == 409
    assert "roster is closed" in response.json()["detail"]


async def test_an_understaffed_roster_is_told_it_will_never_close(
    client: httpx.AsyncClient, unique: str, clean_database: None
) -> None:
    """Два слота из трёх — состав не закроется НИКОГДА, и эксперту это говорят прямо."""
    # Требуем четыре слота, но вошли только два: ждать некого, и это не гонка,
    # а безнадёжная конфигурация, о которой клиенту нужно сказать сразу.
    relay = await session(client, unique, experts_required=4, only_join=2)
    body, _ = await relay.seal_body(relay.ring[0], [1, 2, 3])
    response = await relay.post_shares(relay.ring[0], body)

    assert response.status_code == 409
    detail = response.json()["detail"]
    assert "never close its roster" in detail
    assert "2 of 4 slots are staffed" in detail


async def test_a_second_submission_is_a_conflict(
    client: httpx.AsyncClient, unique: str, clean_database: None
) -> None:
    """Доли пишутся один раз: перезапись изменила бы A_k у получателей навсегда."""
    relay = await session(client, unique)
    await relay.publish_keys()
    body, _ = await relay.seal_body(relay.ring[0], [1, 2, 3])
    first = await relay.post_shares(relay.ring[0], body)
    assert first.status_code == 200

    again = await relay.post_shares(relay.ring[0], body)
    assert again.status_code == 409
    assert "already submitted" in again.json()["detail"]


async def test_phase_two_is_locked_until_every_expert_has_submitted(
    client: httpx.AsyncClient, unique: str, clean_database: None
) -> None:
    """A_k, посчитанная по неполной группе, записалась бы навсегда и тихо исказила итог."""
    relay = await session(client, unique)
    await relay.publish_keys()
    body, _ = await relay.seal_body(relay.ring[0], [1, 2, 3])
    assert (await relay.post_shares(relay.ring[0], body)).status_code == 200

    response = await relay.post_aggregate(relay.ring[0], [1, 2, 3])
    assert response.status_code == 409
    assert "phase 2 is locked until every expert has submitted" in response.json()["detail"]


async def test_a_second_publication_is_a_conflict(
    client: httpx.AsyncClient, unique: str, clean_database: None
) -> None:
    """`slot_aggregates` — таблица «запись один раз»: иначе итог можно было бы подкрутить."""
    relay = await session(client, unique)
    await relay.run([[1, 2, 3], [2, 3, 1], [3, 1, 2]])

    # Лобби уже completed, поэтому первым срабатывает именно статус, а не уникальный
    # индекс: тест фиксирует, что переигрывание невозможно ни на одном из двух уровней.
    response = await relay.post_aggregate(relay.ring[0], [1, 2, 3])
    assert response.status_code == 409
    assert response.json()["detail"] == "lobby is already completed"


async def test_t_shares_are_refused_when_the_lobby_has_no_ties(
    client: httpx.AsyncClient, unique: str, clean_database: None
) -> None:
    """Поправка T_k не имеет смысла вне `ranking_with_ties` и не должна молча храниться."""
    relay = await session(client, unique)
    await relay.publish_keys()
    body, _ = await relay.seal_body(relay.ring[0], [1, 2, 3])
    body["t_shares"] = [
        {"alt_index": None, "recipient_slot": 1, "ciphertext": "A" * 80},
        {"alt_index": None, "recipient_slot": 2, "ciphertext": "A" * 80},
    ]
    response = await relay.post_shares(relay.ring[0], body)

    assert response.status_code == 422
    assert "t_shares is not allowed" in response.json()["detail"]


async def test_a_tie_blob_must_declare_a_null_alternative(
    client: httpx.AsyncClient, unique: str, clean_database: None
) -> None:
    """Поправка T_k не принадлежит ни одной альтернативе, и это проверяется на разборе.

    `null` — единственное допустимое значение: молча записать его как NULL значило бы
    превратить ошибку клиента в тихо сохранённые данные.

    Код ответа — 400, а не 422: правило живёт в валидаторе `TieShareBlob`, а `main.py`
    по контракту 5.1 отдаёт на любую разборную ошибку 400. 422 остаётся у маршрута
    только за теми проверками, которые он raises сам (например, наличие `t_shares`).
    """
    relay = await session(client, unique, voting_type="ranking_with_ties")
    await relay.publish_keys()
    body, _ = await relay.seal_body(relay.ring[0], [1, 2, 3], tie_correction=0)
    assert body["t_shares"] is not None
    assert all(entry["alt_index"] is None for entry in body["t_shares"])  # type: ignore[union-attr]
    body["t_shares"][0]["alt_index"] = 0  # type: ignore[index]
    response = await relay.post_shares(relay.ring[0], body)

    assert response.status_code == 400, response.text
    assert response.json()["detail"] == "invalid request payload"


async def test_publishing_needs_exactly_one_aggregate_per_alternative(
    client: httpx.AsyncClient, unique: str, clean_database: None
) -> None:
    """Длина `alt_aggregates` обязана совпадать с числом альтернатив, иначе итог сдвинут."""
    relay = await session(client, unique)
    await relay.publish_keys()
    for expert in relay.ring:
        body, _ = await relay.seal_body(expert, [1, 2, 3])
        assert (await relay.post_shares(expert, body)).status_code == 200

    short = await relay.post_aggregate(relay.ring[0], [1, 2])
    assert short.status_code == 400
    assert "exactly 3 entries" in short.json()["detail"]


async def test_a_non_participant_cannot_submit_anything(
    client: httpx.AsyncClient, unique: str, clean_database: None
) -> None:
    """Посторонний не может стать участником, даже зная id лобби и структуру тела."""
    from invitation_support import account

    relay = await session(client, unique)
    await relay.publish_keys()
    stranger_headers, _ = await account(client, f"nosy{unique}")

    body, _ = await relay.seal_body(relay.ring[0], [1, 2, 3])
    response = await client.post(
        f"/lobbies/{relay.lobby_id}/submit-shares", json=body, headers=stranger_headers
    )
    assert response.status_code in (403, 404)


# --------------------------------------------------------------------------- #
# Инбокс: только свой слот, и только по счётчикам
# --------------------------------------------------------------------------- #


async def test_inbox_holds_only_blobs_addressed_to_the_caller(
    client: httpx.AsyncClient, unique: str, clean_database: None
) -> None:
    """Ящик слота k — это ровно M·(N-1) конвертов от всех, кроме k, и никаких чужих."""
    relay = await session(client, unique)
    await relay.publish_keys()
    for expert in relay.ring:
        body, _ = await relay.seal_body(expert, [1, 2, 3])
        assert (await relay.post_shares(expert, body)).status_code == 200

    for expert in relay.ring:
        response = await client.get(
            f"/lobbies/{relay.lobby_id}/shares/inbox",
            headers=relay.expert_headers[expert.slot],
        )
        assert response.status_code == 200
        inbox = response.json()
        assert inbox["locked"] is True
        assert inbox["expected"] == {"shares": 3 * (EXPERTS - 1), "t_shares": 0}
        assert len(inbox["shares"]) == 3 * (EXPERTS - 1)
        assert inbox["t_shares"] == []
        # Никто не прислал конверт самому себе — доли s_{i,i} у отправителей.
        assert expert.slot not in {item["sender_slot"] for item in inbox["shares"]}
        assert {item["sender_slot"] for item in inbox["shares"]} == set(range(EXPERTS)) - {
            expert.slot
        }
        assert {item["alt_index"] for item in inbox["shares"]} == {0, 1, 2}


async def test_inbox_reports_the_barrier_before_everyone_has_submitted(
    client: httpx.AsyncClient, unique: str, clean_database: None
) -> None:
    """Опрос ящика до барьера безопасен: конвертов меньше, но `expected` уже известен."""
    relay = await session(client, unique)
    await relay.publish_keys()
    body, _ = await relay.seal_body(relay.ring[0], [1, 2, 3])
    assert (await relay.post_shares(relay.ring[0], body)).status_code == 200

    response = await client.get(
        f"/lobbies/{relay.lobby_id}/shares/inbox",
        headers=relay.expert_headers[1],
    )
    assert response.status_code == 200
    inbox = response.json()
    assert inbox["locked"] is False
    assert inbox["expected"]["shares"] == 3 * (EXPERTS - 1)
    # Слот 0 отправил по конверту на каждую из трёх альтернатив именно СЮДА, поэтому
    # в ящике три конверта от одного отправителя, а не один: «по одному на альтернативу».
    assert len(inbox["shares"]) == 3
    assert {item["sender_slot"] for item in inbox["shares"]} == {0}


# --------------------------------------------------------------------------- #
# Итоги и приватность базы
# --------------------------------------------------------------------------- #


async def test_results_are_unavailable_before_the_lobby_completes(
    client: httpx.AsyncClient, unique: str, clean_database: None
) -> None:
    """До последней публикации итога нет: сумма неполной группы — это не результат."""
    relay = await session(client, unique)
    await relay.publish_keys()
    for expert in relay.ring:
        body, _ = await relay.seal_body(expert, [1, 2, 3])
        assert (await relay.post_shares(expert, body)).status_code == 200

    response = await client.get(
        f"/lobbies/{relay.lobby_id}/results", headers=relay.owner_headers
    )
    assert response.status_code == 409
    assert "only after the lobby is completed" in response.json()["detail"]


async def test_the_database_holds_exactly_the_sealed_blobs_and_nothing_else(
    client: httpx.AsyncClient,
    unique: str,
    clean_database: None,
    raw_pool: asyncpg.Pool,
) -> None:
    """Ключевое утверждение контракта §6, проверяемое SQL-запросом, а не словами.

    Три вещи проверяются против эталонного множества шифротекстов, которое тест
    собрал сам на отправке: в `share_blobs` лежит РОВНО отправленное (ничего не
    подмешано и не потеряно), записей ровно M·(N-1)·N (своя доля каждого эксперта
    не едет, иначе она была бы в базе), и ни одна колонка таблицы не содержит
    открытой оценки — потому что колонок для оценки там просто нет.
    """
    relay = await session(client, unique)
    values = [[1, 2, 3], [2, 3, 1], [3, 1, 2]]
    artifacts = await relay.run(values)

    async with raw_pool.acquire() as connection:
        rows = await connection.fetch(
            "SELECT sender_slot, recipient_slot, alt_index, is_tie, ciphertext "
            "FROM share_blobs WHERE lobby_id = $1",
            relay.lobby_id,
        )
        columns = {
            str(row["column_name"])
            for row in await connection.fetch(
                "SELECT column_name FROM information_schema.columns "
                "WHERE table_name = 'share_blobs'"
            )
        }

    # Точное совпадение множеств, а не включение: сервер обязан хранить побайтово то,
    # что получил, и не более того.
    stored = {str(row["ciphertext"]) for row in rows}
    assert stored == artifacts.sent_ciphertexts
    assert len(rows) == 3 * (EXPERTS - 1) * EXPERTS
    assert all(row["is_tie"] is False for row in rows)
    assert columns == {
        "id",
        "lobby_id",
        "sender_slot",
        "recipient_slot",
        "alt_index",
        "is_tie",
        "ciphertext",
        "created_at",
    }

    # Своей доли в базе нет ни у кого: она не уезжала из браузера, поэтому её там
    # не может быть физически, а не «спрятано».
    for expert in relay.ring:
        own = [
            row
            for row in rows
            if row["sender_slot"] == expert.slot and row["recipient_slot"] == expert.slot
        ]
        assert own == []

    # Открытых оценок нет и в slot_aggregates: там только суммы ДОЛЕЙ, которые
    # равны итогу, но не равны ничьей оценке.
    assert totals_of(artifacts.aggregates) == artifacts.totals
    for expert_row in artifacts.aggregates:
        assert expert_row[0] not in values[0]
