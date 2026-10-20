"""Переключатель видимости итогов (миграция 008, `lobbies.share_results`).

Дефолт TRUE сохраняет прежнее поведение: эксперт завершившейся сессии получает
ITU же страницу результатов, что и владелец. Если владелец снял галочку при
создании, `GET /results` обязан ответить участнику 403 («the owner has hidden
the results»), а владельцу — по-прежнему 200. Факт завершения при этом
остаётся общедоступным: статус в списках меняется независимо от флага.

Один модуль — одна причина: все три случая (скрыто, открыто по умолчанию,
объявление поля) используют один и тот же сквозной сценарий из `relay_flow`.
"""

from __future__ import annotations

import httpx
import pytest

from relay_flow import RelaySession

pytestmark = pytest.mark.usefixtures("clean_database")

#: `ranking` над тремя альтернативами: каждый вектор — перестановка суммой 6,
#: три вектора вместе дают 18, что проходит инварианты финализации (§4.4).
VALUES = [
    [1, 2, 3],
    [2, 3, 1],
    [1, 3, 2],
]


async def _finish(
    client: httpx.AsyncClient, unique: str, *, share_results: bool | None = None
) -> RelaySession:
    """Создать лобби (с флагом или по умолчанию), собрать ключи и отправить строки."""
    session = RelaySession(client, unique)
    options: dict[str, object] = {}
    if share_results is not None:
        options["share_results"] = share_results
    await session.create(**options)
    await session.publish_keys()
    for expert in session.ring:
        body, _state = await session.masked_body(expert, VALUES[expert.slot])
        response = await client.post(
            f"/lobbies/{session.lobby_id}/submit-shares",
            json=body,
            headers=session.expert_headers[expert.slot],
        )
        assert response.status_code == 200, response.text
    return session


async def test_experts_receive_403_when_the_owner_hides_the_results(
    client: httpx.AsyncClient, unique: str
) -> None:
    """Владелец снял галочку: эксперту 403, владельцу — по-прежнему 200."""
    session = await _finish(client, unique, share_results=False)

    expert = await client.get(
        f"/lobbies/{session.lobby_id}/results", headers=session.expert_headers[0]
    )
    assert expert.status_code == 403, expert.text
    assert "hidden" in expert.json()["detail"], expert.text

    owner = await client.get(
        f"/lobbies/{session.lobby_id}/results", headers=session.owner_headers
    )
    assert owner.status_code == 200, owner.text
    assert owner.json()["totals"] is not None


async def test_experts_see_results_by_default(
    client: httpx.AsyncClient, unique: str
) -> None:
    """Галочку не трогали: прежнее поведение, эксперт получает те же итоги."""
    session = await _finish(client, unique)

    owner = await client.get(
        f"/lobbies/{session.lobby_id}/results", headers=session.owner_headers
    )
    assert owner.status_code == 200, owner.text
    expert = await client.get(
        f"/lobbies/{session.lobby_id}/results", headers=session.expert_headers[0]
    )
    assert expert.status_code == 200, expert.text
    assert expert.json()["totals"] == owner.json()["totals"]


async def test_detail_reports_the_flag_to_every_viewer(
    client: httpx.AsyncClient, unique: str
) -> None:
    """Поле видно и в деталях, и в списке: карточка эксперта прячёт кнопку итогов."""
    session = RelaySession(client, unique)
    await session.create(share_results=False)

    owner = await client.get(f"/lobbies/{session.lobby_id}", headers=session.owner_headers)
    assert owner.status_code == 200, owner.text
    assert owner.json()["share_results"] is False

    expert = await client.get(
        f"/lobbies/{session.lobby_id}", headers=session.expert_headers[0]
    )
    assert expert.status_code == 200, expert.text
    assert expert.json()["share_results"] is False

    listed = await client.get("/lobbies", headers=session.expert_headers[0])
    assert listed.status_code == 200, listed.text
    summaries = [item for item in listed.json() if item["id"] == session.lobby_id]
    assert len(summaries) == 1 and summaries[0]["share_results"] is False
