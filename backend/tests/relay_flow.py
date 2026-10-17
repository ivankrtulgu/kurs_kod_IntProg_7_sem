"""Сквозной прогон релея масок по HTTP: ключи, замаскированные доли и чтение итога.

Один модуль — одна причина существования: тесты `test_api`, `test_completion_race`
и `test_invite_route` повторяют один и тот же сценарий целиком, и разводить его по
многим местам нельзя. Сценарий ровно такой, какой выполняет браузер:

    0. каждый эксперт публикует свой открытый ключ (POST /crypto/peers);
       ждём, пока `roster_closed` станет true, — маски выводимы только по полному
       набору ключей;
    1. каждый прячет СВОИ значения попарными масками и одним запросом отправляет
       замаскированный вектор (POST /submit-shares). Долей и фаз больше нет: сервер
       получает готовый шумный вектор, а не конверты по слотам;
    2. последний слот завершает лобби НА СЕРВЕРЕ, после чего /results отдаёт
       замороженный итог. Фазы 2 (расшифровка и публикация A_k) не существует.

Всё ключевое — в `smpc_client`: здесь только HTTP-обвязка и учёт того, что тест
знает (свои незамаскированные значения) и что знает только сервер (зашумлённые
строки в `masked_shares`). Приватный ключ наружу не уходит и в базу не попадает —
это и есть проверяемое утверждение всего модуля.
"""

from __future__ import annotations

from dataclasses import dataclass, field

import httpx

from smpc_client import (
    Expert,
    induced_ranks,
    make_ring,
    masked_ranks,
    masked_tie,
    masked_values,
    public_key_set,
)

#: Сколько альтернатив в сценарии по умолчанию. Три — минимум из контракта и
#: одновременно конфигурация, на которой руками проверяются все ожидаемые
#: суммы из README, поэтому менять её молча нельзя.
DEFAULT_ALTERNATIVES = ["A", "B", "C"]


def _tie_correction_of(ranks: list[int]) -> int:
    """``T_k = Σ (t³ − t)`` (§4.3) по вектору рангов — то же, что шлёт фронтенд."""
    buckets: dict[int, int] = {}
    for rank in ranks:
        buckets[rank] = buckets.get(rank, 0) + 1
    return sum(size**3 - size for size in buckets.values())


@dataclass(slots=True)
class SealedVote:
    """Что эксперт отправляет в единственном запросе: замаскированный вектор.

    Аналог `SealedVote` во фронтенде. Незамаскированные значения остаются только
    здесь, у теста; на сервер уходит ровно `masked_values` + `masked_tie`
    (+ `masked_ranks` для `scores`).
    """

    expert: Expert
    masked_values: list[int]
    masked_tie: int | None
    masked_ranks: list[int] | None = None


@dataclass(slots=True)
class SessionArtifacts:
    """Всё, что сервер в итоге знает, и то, что знает только каждый эксперт."""

    lobby_id: int
    voting_type: str
    alternatives: list[str]
    values: list[list[int]]
    tie_corrections: list[int]
    #: Зашумлённые строки в порядке слотов: сервер видит ровно это открытым текстом.
    masked_rows: list[list[int]]
    totals: list[int]
    tie_sum: int
    results: dict[str, object]
    sealed: list[SealedVote] = field(default_factory=list)
    #: Зашумлённый канал рангов (только `scores`): `[]` для остальных типов.
    masked_rank_rows: list[list[int]] = field(default_factory=list)


class RelaySession:
    """Один лобби, N экспертов и криптография из `smpc_client`."""

    def __init__(self, client: httpx.AsyncClient, unique: str) -> None:
        self._client = client
        self._unique = unique
        self.owner_headers: dict[str, str] = {}
        self.expert_headers: dict[int, dict[str, str]] = {}
        self.ring: list[Expert] = []
        self.lobby_id: int = 0
        self.alternatives: list[str] = []
        self.voting_type: str = "ranking"
        self.experts_required: int = 3

    # ---------------------------------------------------------------- фаза 0 -- #

    async def create(
        self,
        *,
        voting_type: str = "ranking",
        alternatives: list[str] | None = None,
        experts_required: int = 3,
        extra_invitees: int = 0,
        only_join: int | None = None,
        owner_slot: int | None = None,
        **lobby_options: object,
    ) -> None:
        """Создать лобби, зарегистрировать экспертов и раздать одноразовые токены.

        `only_join` оставляет часть приглашённых невошедшими. Так получается лобби,
        которому владелец недодал слотов: `experts_required` больше числа вошедших,
        и состав не закроется НИКОГДА — это отдельный отказ сервера, и его нужно уметь
        показать, а не только подразумевать счастливым сценарием.

        `owner_slot` отдаёт один слот владельцу лобби: владелец вправе голосовать в
        собственном голосовании, пригласив сам себя, и тогда он занимает слот ровно
        как любой эксперт. Для этого его ник становится одним из `invited`, и весь
        дальнейший сценарий (join, публикация ключа, маскирование) не отличает его
        от остальных.
        """
        from invitation_support import account

        alternatives = alternatives or list(DEFAULT_ALTERNATIVES)
        self.alternatives = alternatives
        self.voting_type = voting_type
        self.experts_required = experts_required
        self.ring = make_ring(experts_required, seed=self._unique)
        # Имена для логина НЕ берутся из `make_ring`: там они короткие ("e0"), а
        # регистрация требует минимум 3 символа, и — что хуже — они одинаковы в
        # КАЖДОМ тесте сессии. Из-за второго `account()` молча залогинилась бы на
        # эксперта из чужого лобби, и слоты перестали бы принадлежать своей сессии.
        # Имя строится из `unique`, поэтому и длина, и уникальность обеспечены.
        account_names = [f"x{self._unique}x{slot}" for slot in range(experts_required)]

        self.owner_headers, _ = await account(self._client, f"own{self._unique}")
        if owner_slot is not None:
            account_names[owner_slot] = f"own{self._unique}"
        invited = list(account_names)
        standby = [f"spare{self._unique}x{index}" for index in range(extra_invitees)]
        for username in [*invited, *standby]:
            _, _ = await account(self._client, username)
        headers: dict[int, dict[str, str]] = {}
        for slot, username in enumerate(account_names):
            headers[slot], _ = await account(self._client, username)
        self.expert_headers = headers

        response = await self._client.post(
            "/lobbies",
            json={
                "title": "Relay harness",
                "voting_type": voting_type,
                "alternatives": alternatives,
                "experts_required": experts_required,
                "invited_usernames": [*invited, *standby],
                **lobby_options,
            },
            headers=self.owner_headers,
        )
        assert response.status_code == 201, response.text
        self.lobby_id = int(response.json()["id"])

        tokens = {
            str(entry["username"]): str(entry["invite_token"])
            for entry in response.json()["invitations"]
        }
        join_slots = range(experts_required) if only_join is None else range(only_join)
        for slot in join_slots:
            joined = await self._client.post(
                f"/lobbies/{self.lobby_id}/join",
                params={"token": tokens[account_names[slot]]},
                headers=headers[slot],
            )
            assert joined.status_code == 200, joined.text

    async def publish_keys(self) -> None:
        """Опубликовать открытый ключ каждого слота и дождаться закрытия состава."""
        for expert in self.ring:
            response = await self._client.post(
                f"/lobbies/{self.lobby_id}/crypto/peers",
                json={"public_key": expert.public_key},
                headers=self.expert_headers[expert.slot],
            )
            assert response.status_code == 200, response.text
        directory = await self._directory(self.ring[0].slot)
        assert directory["roster_closed"] is True, directory
        assert directory["roster_ready_count"] == self.experts_required, directory
        assert [slot["slot_index"] for slot in directory["slots"]] == list(
            range(self.experts_required)
        ), directory
        for slot in directory["slots"]:
            assert slot["public_key"] is not None, slot

    async def _directory(self, slot: int) -> dict[str, object]:
        response = await self._client.get(
            f"/lobbies/{self.lobby_id}/crypto/peers",
            headers=self.expert_headers[slot],
        )
        assert response.status_code == 200, response.text
        body: dict[str, object] = response.json()
        return body

    # ------------------------------------------------------------- маскирование -- #

    async def masked_body(
        self,
        expert: Expert,
        values: list[int],
        tie_correction: int | None = None,
    ) -> tuple[dict[str, object], SealedVote]:
        """Замаскировать вектор одного эксперта: вернуть тело POST и его состояние.

        Отделено от отправки, потому что тесты барьеров должны ПОСЛАТЬ тело, зная
        заранее, что сервер его отвергнет, и проверить код отказа — утверждать 200
        здесь нельзя. `tie_correction` используется только для
        `ranking_with_ties`; для `scores` поправка и канал рангов выводятся из
        самих оценок ровно так, как это делает браузер.
        """
        all_public_keys = public_key_set(self.ring)
        masked = masked_values(
            values=values,
            my_slot=expert.slot,
            ring=self.ring,
            all_public_keys=all_public_keys,
            lobby_id=self.lobby_id,
        )
        state = SealedVote(expert=expert, masked_values=masked, masked_tie=None)
        body: dict[str, object] = {"values": list(masked)}
        if self.voting_type == "ranking_with_ties":
            tie = masked_tie(
                value=tie_correction if tie_correction is not None else 0,
                my_slot=expert.slot,
                ring=self.ring,
                all_public_keys=all_public_keys,
                lobby_id=self.lobby_id,
            )
            state.masked_tie = tie
            body["t_value"] = tie
        elif self.voting_type == "scores":
            # Второй канал: порядок, выведенный из оценок, и его T_k. Браузер шлёт
            # то же самое, поэтому тест проверяет настоящий протокол `scores`, а не
            # облегчённую версию.
            ranks = induced_ranks(values)
            tie = masked_tie(
                value=_tie_correction_of(ranks),
                my_slot=expert.slot,
                ring=self.ring,
                all_public_keys=all_public_keys,
                lobby_id=self.lobby_id,
            )
            masked_r = masked_ranks(
                values=ranks,
                my_slot=expert.slot,
                ring=self.ring,
                all_public_keys=all_public_keys,
                lobby_id=self.lobby_id,
            )
            state.masked_tie = tie
            state.masked_ranks = masked_r
            body["t_value"] = tie
            body["rank_values"] = masked_r
        return body, state

    async def post_shares(
        self, expert: Expert, body: dict[str, object]
    ) -> httpx.Response:
        """Отправить подготовленное тело БЕЗ проверки кода ответа."""
        return await self._client.post(
            f"/lobbies/{self.lobby_id}/submit-shares",
            json=body,
            headers=self.expert_headers[expert.slot],
        )

    async def submit_masked(
        self,
        values: list[list[int]],
        tie_corrections: list[int] | None = None,
    ) -> list[SealedVote]:
        """Замаскировать и отправить вектор каждого эксперта. Возвращает их состояния.

        `values[i][j]` — оценка i-го эксперта по j-й альтернативе. `tie_corrections[i]`
        обязателен ровно для `ranking_with_ties`.
        """
        assert len(values) == self.experts_required, "по одному вектору на эксперта"
        tie_corrections = tie_corrections or [0] * self.experts_required
        sealed: list[SealedVote] = []
        for position, expert in enumerate(self.ring):
            body, state = await self.masked_body(
                expert, values[position], tie_corrections[position]
            )
            response = await self.post_shares(expert, body)
            assert response.status_code == 200, response.text
            sealed.append(state)
        return sealed

    # ----------------------------------------------------------------- сценарий -- #

    async def run(
        self,
        values: list[list[int]],
        tie_corrections: list[int] | None = None,
    ) -> SessionArtifacts:
        """Полный прогон фазы 0/1 и чтение итогов (сервер финализирует сам)."""
        assert self.lobby_id, "сначала create()"
        await self.publish_keys()
        sealed = await self.submit_masked(values, tie_corrections)
        response = await self._client.get(
            f"/lobbies/{self.lobby_id}/results", headers=self.owner_headers
        )
        assert response.status_code == 200, response.text
        results: dict[str, object] = response.json()
        # Ключи totals — строковые индексы альтернатив, поэтому сортируем по int:
        # при M ≥ 10 лексикографический порядок дал бы 10 раньше 2.
        raw_totals: dict[str, int] = results["totals"]  # type: ignore[assignment]
        totals = [raw_totals[str(index)] for index in range(len(self.alternatives))]
        return SessionArtifacts(
            lobby_id=self.lobby_id,
            voting_type=self.voting_type,
            alternatives=self.alternatives,
            values=values,
            tie_corrections=list(tie_corrections or [0] * self.experts_required),
            masked_rows=[list(state.masked_values) for state in sealed],
            totals=totals,
            tie_sum=int(results["tie_correction_sum"]),
            results=results,
            sealed=sealed,
            masked_rank_rows=[
                list(state.masked_ranks) for state in sealed if state.masked_ranks is not None
            ],
        )


__all__ = [
    "DEFAULT_ALTERNATIVES",
    "RelaySession",
    "SealedVote",
    "SessionArtifacts",
]
