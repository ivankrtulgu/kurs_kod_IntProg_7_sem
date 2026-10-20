"""Однофазный релей с попарными масками целиком, по-настоящему: криптография, HTTP, база.

Каждый тест прогоняет реальный сценарий браузера — фаза 0 (ключи) и единственная
фаза отправки замаскированного вектора — на настоящем PostgreSQL, и ни один эксперт
ни разу не отдаёт серверу открытую оценку. Криптография берётся из `smpc_client`,
то есть это копия браузерного ядра, а не ослабленный двойник.

Разделение на три группы соответствует трём разным утверждениям:

* счастливые пути (`ranking`, `ranking_with_ties`) — что сумма зашумлённых строк
  равна сумме исходных оценок (маски сокращаются);
* барьеры и конфликты — что сервер отказывает там, где протокол не позволяет;
* приватность — что в базе лежит ровно присланное, и ни одной колонки с открытой
  оценкой.

Последняя группа важнее прочих: остальное можно проверить, пересчитав руками, а
здесь важно, что утверждение «индивидуальные оценки не восстановить из БД»
опирается на содержимое таблицы, а не на слово «мы их не храним».
"""

from __future__ import annotations

import asyncpg
import httpx

from relay_flow import RelaySession

#: Три слота: `MIN_EXPERTS = 3` в `app/models/lobbies.py` не даёт проверить меньше,
#: а на трёх слотах различие «зашумлённая строка = чужая оценка» и «строка = сумма
#: масок» становится наблюдаемым, что и доказывает границу модели.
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
    owner_slot: int | None = None,
    score_min: int | None = None,
    score_max: int | None = None,
) -> RelaySession:
    """Готовое лобби с вошедшими экспертами, но ещё без опубликованных ключей."""
    relay = RelaySession(client, unique)
    await relay.create(
        voting_type=voting_type,
        alternatives=alternatives or ALTERNATIVES,
        experts_required=experts_required,
        extra_invitees=extra_invitees,
        only_join=only_join,
        owner_slot=owner_slot,
        # Шкала нужна только типу `scores`; для остальных поля не отправляются,
        # иначе строгая схема лобби отвергнет лишний ключ.
        **(
            {"score_min": score_min, "score_max": score_max}
            if score_min is not None and score_max is not None
            else {}
        ),
    )
    return relay


def _column_sums(rows: list[list[int]]) -> list[int]:
    width = len(rows[0])
    return [sum(row[index] for row in rows) for index in range(width)]


# --------------------------------------------------------------------------- #
# Счастливые пути: сумма зашумлённых строк равна сумме оценок
# --------------------------------------------------------------------------- #


async def test_ranking_totals_equal_the_sum_of_plaintext_ranks(
    client: httpx.AsyncClient, unique: str, clean_database: None
) -> None:
    """Главное равенство проекта, прогнанное сквозь HTTP и криптографию.

    Ранги малы (1..3), и хотя каждая зашумлённая строка — огромные числа, их
    сумма обязана совпасть с суммой оценок в точности: маски сокращаются попарно,
    в целых числах. Если бы хоть одна маска не сошлась, итог разошёлся бы на
    порядок величины, и «маленькая ошибка» была бы невозможна незаметной.
    """
    relay = await session(client, unique)
    values = [[1, 2, 3], [2, 3, 1], [3, 1, 2]]
    artifacts = await relay.run(values)

    expected = [sum(values[expert][alt] for expert in range(EXPERTS)) for alt in range(3)]
    assert artifacts.totals == expected == [6, 6, 6]
    assert _column_sums(artifacts.masked_rows) == expected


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
    """Поправка T_k маскируется наравне с оценками и в сумме даёт Σ_k T_k для W.

    Значения согласованы с поправками, а не взяты произвольно: у экспертов 0 и 1
    альтернативы A и B неразличимы (стандартизованные ранги 1.5, 1.5, 3), что даёт
    T_k = (2³ − 2) + (1³ − 1) = 6, а у эксперта 2 ранги строгие, поэтому T_k = 0.
    """
    relay = await session(client, unique, voting_type="ranking_with_ties")
    # Эксперты 0 и 1 считают альтернативы A и B неразличимыми. Компонент ввода
    # отдаёт стандартизованные средние ранги 1.5, 1.5, 3, а протокол передаёт их
    # в масштабе 2 (2·r), потому что доли — целые: в сеть уходит 3, 3, 6, и
    # сумма рангов эксперта равна 2·M(M+1)/2 = 12. Полуцелый ранг 1.5 теперь
    # сохраняется в итоге (сумма на пару будет 5.5/2), а не разводится
    # округлением, поэтому ничья видна и в суммах, и в T_k.
    tied = [3, 3, 6]
    strict = [2, 4, 6]
    values = [tied, tied, strict]
    tie_corrections = [6, 6, 0]
    assert [sum(row) for row in values] == [12, 12, 12]
    artifacts = await relay.run(values, tie_corrections)

    assert artifacts.tie_sum == sum(tie_corrections) == 12
    # Сервер публикует суммы обратно в шкале средних рангов (делит на 2).
    expected = [
        sum(values[expert][alt] for expert in range(EXPERTS)) / 2 for alt in range(3)
    ]
    assert artifacts.totals == expected


async def test_masked_rows_hide_the_plaintext_while_summing_to_it(
    client: httpx.AsyncClient, unique: str, clean_database: None
) -> None:
    """Зашумлённая строка — не оценка, но сумма строк — сумма оценок.

    Именно поэтому сервер не может из отдельной строки вывести оценку, даже зная
    всё остальное: маска каждой пары входит в две строки с противоположными знаками
    и исчезает только при сложении ВСЕХ строк.
    """
    relay = await session(client, unique)
    values = [[1, 2, 3], [2, 3, 1], [3, 1, 2]]
    artifacts = await relay.run(values)

    first_alternative = [row[0] for row in artifacts.masked_rows]
    expert_zero = values[0][0]
    assert expert_zero not in first_alternative
    assert sum(first_alternative) == sum(values[i][0] for i in range(EXPERTS))
    # И ни одна строка не равна соответствующей открытой оценке целиком.
    for position, row in enumerate(artifacts.masked_rows):
        assert list(row) != list(values[position])


# --------------------------------------------------------------------------- #
# Барьеры и конфликты
# --------------------------------------------------------------------------- #


async def test_phase_one_is_locked_until_the_roster_is_closed(
    client: httpx.AsyncClient, unique: str, clean_database: None
) -> None:
    """Маски выводятся из набора ключей, поэтому отправка не может начаться раньше.

    Иначе эксперт вывел бы маски по неполному составу, у остальных они были бы
    другими, и суммы не сократились бы НИКОГДА — а отказ выглядел бы как ошибка
    криптографии.
    """
    relay = await session(client, unique)
    body, _ = await relay.masked_body(relay.ring[0], [1, 2, 3])
    response = await relay.post_shares(relay.ring[0], body)

    assert response.status_code == 409
    assert "roster is closed" in response.json()["detail"]


async def test_an_understaffed_roster_is_told_it_will_never_close(
    client: httpx.AsyncClient, unique: str, clean_database: None
) -> None:
    """Два слота из четырёх — состав не закроется НИКОГДА, и эксперту это говорят прямо."""
    # Требуем четыре слота, но вошли только два: ждать некого, и это не гонка,
    # а безнадёжная конфигурация, о которой клиенту нужно сказать сразу.
    relay = await session(client, unique, experts_required=4, only_join=2)
    body, _ = await relay.masked_body(relay.ring[0], [1, 2, 3])
    response = await relay.post_shares(relay.ring[0], body)

    assert response.status_code == 409
    detail = response.json()["detail"]
    assert "never close its roster" in detail
    assert "2 of 4 slots are staffed" in detail


async def test_a_second_submission_is_a_conflict(
    client: httpx.AsyncClient, unique: str, clean_database: None
) -> None:
    """Строка пишется один раз: перезапись подменила бы часть чужой суммы навсегда."""
    relay = await session(client, unique)
    await relay.publish_keys()
    body, _ = await relay.masked_body(relay.ring[0], [1, 2, 3])
    first = await relay.post_shares(relay.ring[0], body)
    assert first.status_code == 200

    again = await relay.post_shares(relay.ring[0], body)
    assert again.status_code == 409
    assert "already submitted" in again.json()["detail"]


async def test_t_value_is_refused_when_the_lobby_has_no_ties(
    client: httpx.AsyncClient, unique: str, clean_database: None
) -> None:
    """Поправка T_k не имеет смысла вне `ranking_with_ties` и не должна молча храниться."""
    relay = await session(client, unique)
    await relay.publish_keys()
    body, _ = await relay.masked_body(relay.ring[0], [1, 2, 3])
    body["t_value"] = 5
    response = await relay.post_shares(relay.ring[0], body)

    assert response.status_code == 422
    assert "t_value is not allowed" in response.json()["detail"]


async def test_t_value_is_required_for_ranking_with_ties(
    client: httpx.AsyncClient, unique: str, clean_database: None
) -> None:
    """Без поправки T_k знаменатель W был бы неверен, поэтому её требуют явно."""
    relay = await session(client, unique, voting_type="ranking_with_ties")
    await relay.publish_keys()
    body, _ = await relay.masked_body(relay.ring[0], [1, 2, 3], tie_correction=0)
    body.pop("t_value")
    response = await relay.post_shares(relay.ring[0], body)

    assert response.status_code == 422
    assert "t_value is required" in response.json()["detail"]


async def test_rank_values_is_required_for_scores(
    client: httpx.AsyncClient, unique: str, clean_database: None
) -> None:
    """Без второго канала W для `scores` неоткуда взять: клиент обязан его прислать."""
    relay = await session(
        client,
        unique,
        voting_type="scores",
        alternatives=ALTERNATIVES,
        score_min=1,
        score_max=10,
    )
    await relay.publish_keys()
    body, _ = await relay.masked_body(relay.ring[0], [10, 5, 1])
    body.pop("rank_values")
    response = await relay.post_shares(relay.ring[0], body)

    assert response.status_code == 422
    assert "rank_values is required" in response.json()["detail"]


async def test_rank_values_is_refused_when_the_lobby_has_no_rank_channel(
    client: httpx.AsyncClient, unique: str, clean_database: None
) -> None:
    """У `ranking` ранги уже в `values`; лишний канал — подмена контракта."""
    relay = await session(client, unique)
    await relay.publish_keys()
    body, _ = await relay.masked_body(relay.ring[0], [1, 2, 3])
    body["rank_values"] = [1, 2, 3]
    response = await relay.post_shares(relay.ring[0], body)

    assert response.status_code == 422
    assert "rank_values is not allowed" in response.json()["detail"]


async def test_scores_report_concordance_from_the_derived_ranking(
    client: httpx.AsyncClient, unique: str, clean_database: None
) -> None:
    """`scores` даёт W по порядку, выведенному из оценок, — но не Борда.

    Три эксперта ставят одинаковые оценки, значит и порядок у всех один:
    `R_j = [3, 6, 9]`, `S = 18`, знаменатель `N²(n³−n) = 216`, `W = 12·18/216 = 1`.
    Индивидуальных оценок сервер не видит — только замаскированный канал рангов.
    """
    relay = await session(
        client,
        unique,
        voting_type="scores",
        alternatives=ALTERNATIVES,
        score_min=1,
        score_max=10,
    )
    values = [[10, 5, 1], [10, 5, 1], [10, 5, 1]]
    artifacts = await relay.run(values)

    assert artifacts.totals == [30, 15, 3]
    assert artifacts.results["concordance_w"] == 1.0
    assert artifacts.results["borda_scores"] is None
    assert artifacts.results["methods"] == ["sum", "kendall_w"]
    # Канал рангов зашумлён: ни одна строка не равна порядку 1,2,3.
    assert all(list(row) != [1, 2, 3] for row in artifacts.masked_rank_rows)


async def test_a_vector_of_the_wrong_length_is_refused(
    client: httpx.AsyncClient, unique: str, clean_database: None
) -> None:
    """Длина вектора обязана совпадать с числом альтернатив, иначе итог сдвинут."""
    relay = await session(client, unique)
    await relay.publish_keys()
    response = await relay.post_shares(relay.ring[0], {"values": [1, 2]})

    assert response.status_code == 400
    assert "exactly 3 entries" in response.json()["detail"]


async def test_a_non_participant_cannot_submit_anything(
    client: httpx.AsyncClient, unique: str, clean_database: None
) -> None:
    """Посторонний не может стать участником, даже зная id лобби и структуру тела."""
    from invitation_support import account

    relay = await session(client, unique)
    await relay.publish_keys()
    stranger_headers, _ = await account(client, f"nosy{unique}")

    body, _ = await relay.masked_body(relay.ring[0], [1, 2, 3])
    response = await client.post(
        f"/lobbies/{relay.lobby_id}/submit-shares", json=body, headers=stranger_headers
    )
    assert response.status_code in (403, 404)


# --------------------------------------------------------------------------- #
# Владелец как участник собственного голосования
# --------------------------------------------------------------------------- #


async def test_the_owner_can_vote_in_their_own_lobby(
    client: httpx.AsyncClient, unique: str, clean_database: None
) -> None:
    """Пригласив сам себя, владелец голосует наравне с остальными.

    Запрет «владелец не голосует» не имел отношения к защите: протокол обращается
    с владельцем как с любым слотом — своя пара ключей, своя замаскированная строка.
    Тест прогоняет его через фазы 0/1 и требует, чтобы его строка сократилась в
    общий итог вместе с чужими: в базе при этом по-прежнему только шум.
    """
    relay = await session(client, unique, owner_slot=0)
    values = [[1, 2, 3], [2, 3, 1], [3, 1, 2]]
    artifacts = await relay.run(values)

    expected = _column_sums(values)
    assert artifacts.totals == expected == [6, 6, 6]
    assert list(artifacts.masked_rows[0]) != values[0], "строка владельца тоже замаскирована"


async def test_an_owner_who_did_not_self_invite_cannot_submit(
    client: httpx.AsyncClient, unique: str, clean_database: None
) -> None:
    """Владельца не пропускают по праву владения: без слота отправлять нечего."""
    relay = await session(client, unique)
    await relay.publish_keys()
    body, _ = await relay.masked_body(relay.ring[0], [1, 2, 3])
    response = await client.post(
        f"/lobbies/{relay.lobby_id}/submit-shares", json=body, headers=relay.owner_headers
    )
    assert response.status_code == 403


async def test_an_owner_with_an_unaccepted_invite_cannot_submit(
    client: httpx.AsyncClient, unique: str, clean_database: None
) -> None:
    """Слот ещё принадлежит приглашению, а не человеку: пока не принято — 403."""
    relay = await session(client, unique, owner_slot=2, only_join=2)
    body, _ = await relay.masked_body(relay.ring[2], [1, 2, 3])
    response = await relay.post_shares(relay.ring[2], body)
    assert response.status_code == 403


# --------------------------------------------------------------------------- #
# Итоги и приватность базы
# --------------------------------------------------------------------------- #


async def test_results_are_unavailable_before_the_lobby_completes(
    client: httpx.AsyncClient, unique: str, clean_database: None
) -> None:
    """До последней доли итога нет: сумма неполной группы — это не результат."""
    relay = await session(client, unique)
    await relay.publish_keys()
    for expert in relay.ring[: EXPERTS - 1]:
        body, _ = await relay.masked_body(expert, [1, 2, 3])
        assert (await relay.post_shares(expert, body)).status_code == 200

    response = await client.get(
        f"/lobbies/{relay.lobby_id}/results", headers=relay.owner_headers
    )
    assert response.status_code == 409
    assert "only after the lobby is completed" in response.json()["detail"]


async def test_the_database_holds_exactly_the_masked_rows_and_nothing_else(
    client: httpx.AsyncClient,
    unique: str,
    clean_database: None,
    raw_pool: asyncpg.Pool,
) -> None:
    """Ключевое утверждение контракта §6, проверяемое SQL-запросом, а не словами.

    Проверяется против эталонных строк, которые тест собрал сам на отправке: в
    `masked_shares` лежит РОВНО присланное (ничего не подмешано и не потеряно),
    записей ровно N (по одной на слот), и ни одна колонка не содержит открытой
    оценки — потому что колонок для оценки там просто нет, а `values` зашумлены.
    """
    relay = await session(client, unique)
    values = [[1, 2, 3], [2, 3, 1], [3, 1, 2]]
    artifacts = await relay.run(values)

    async with raw_pool.acquire() as connection:
        rows = await connection.fetch(
            "SELECT slot_index, values, t_value, rank_values "
            "FROM masked_shares WHERE lobby_id = $1 ORDER BY slot_index",
            relay.lobby_id,
        )
        columns = {
            str(row["column_name"])
            for row in await connection.fetch(
                "SELECT column_name FROM information_schema.columns "
                "WHERE table_name = 'masked_shares'"
            )
        }

    assert columns == {
        "id",
        "lobby_id",
        "slot_index",
        "values",
        "t_value",
        "rank_values",
        "created_at",
    }
    # Точное совпадение, а не включение: сервер обязан хранить то, что получил.
    assert [int(row["slot_index"]) for row in rows] == list(range(EXPERTS))
    assert [list(row["values"]) for row in rows] == artifacts.masked_rows
    # Для `ranking` ни поправки, ни канала рангов нет ни у кого.
    assert all(row["t_value"] is None for row in rows)
    assert all(row["rank_values"] is None for row in rows)

    # Колонок для открытой оценки нет, а `values` зашумлены: ни одна строка не
    # совпадает с соответствующей оценкой эксперта.
    for position, row in enumerate(rows):
        assert list(row["values"]) != list(values[position])

    # И при этом сумма строк по-прежнему равна истинному итогу.
    assert _column_sums([list(row["values"]) for row in rows]) == artifacts.totals
