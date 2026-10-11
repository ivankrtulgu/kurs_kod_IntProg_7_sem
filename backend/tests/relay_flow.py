"""Сквозной прогон двухфазного релея по HTTP: фаза 0, 1, 2 и чтение итога.

Один модуль — одна причина существования: три теста (`test_api`) и несколько
проверок в `test_smpc` повторяют один и тот же сценарий целиком, и разводить его
по тринадцати местам нельзя. Сценарий ровно такой, какой выполняет браузер:

    0. каждый эксперт публикует свой открытый ключ (POST /crypto/peers);
       ждём, пока `roster_closed` станет true, — иначе соль KDF не окончательна;
    1. каждый разбивает значения на N долей, шифрует доли чужим слотам и
       отправляет M·(N-1) конвертов (POST /submit-shares), свою долю сохраняя;
    2. каждый забирает свой ящик (GET /shares/inbox), расшифровывает N-1 конвертов
       и публикует СУММУ A_k (POST /publish-aggregate);
    3. последний слот завершает лобби, после чего /results отдаёт замороженный итог.

Всё ключевое — в `smpc_client`: здесь только HTTP-обвязка и учёт того, что тест
уже знает (свои доли) и что знает только сервер (`A_k` в `slot_aggregates`).
Никакой приватный ключ наружу не уходит и в базу не попадает — это и есть
проверяемое утверждение всего модуля.
"""

from __future__ import annotations

import random
from dataclasses import dataclass, field

import httpx

from smpc_client import (
    TIE_ALT_INDEX,
    EncryptedBlob,
    Expert,
    build_encrypted_shares,
    make_ring,
    open_share,
    public_key_set,
    slot_aggregate,
)

#: Сколько альтернатив в сценарии по умолчанию. Три — минимум из контракта и
#: одновременно конфигурация, на которой руками проверяются все ожидаемые
#: суммы из README, поэтому менять её молча нельзя.
DEFAULT_ALTERNATIVES = ["A", "B", "C"]


@dataclass(slots=True)
class SealedVote:
    """Что эксперт сохраняет у себя после фазы 1 — его собственные доли.

    Аналог `SealedVote` во фронтенде: без этих чисел фаза 2 не сойдётся, и они
    не восстанавливаются из базы ни при каких условиях.
    """

    expert: Expert
    all_public_keys: list[str]
    kept_values: list[int] = field(default_factory=list)
    kept_tie: int | None = None
    #: Ровно те шифротексты, которые ушли на сервер: база обязана совпасть с этим
    #: множеством, иначе сервер что-то добавил, потерял или переписал.
    sent_ciphertexts: list[str] = field(default_factory=list)


@dataclass(slots=True)
class SessionArtifacts:
    """Всё, что сервер в итоге знает, и то, что знает только каждый эксперт."""

    lobby_id: int
    voting_type: str
    alternatives: list[str]
    values: list[list[int]]
    tie_corrections: list[int]
    #: `A_k` в порядке слотов: сервер видит ровно это открытым текстом.
    aggregates: list[list[int]]
    tie_aggregates: list[int | None]
    totals: list[int]
    tie_sum: int
    #: Объединение всех отправленных конвертов — эталон для проверки базы.
    sent_ciphertexts: set[str]
    results: dict[str, object]


class RelaySession:
    """Один лобби, три эксперта и криптография из `smpc_client`."""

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
        **lobby_options: object,
    ) -> None:
        """Создать лобби, зарегистрировать экспертов и раздать одноразовые токены.

        `only_join` оставляет часть приглашённых невошедшими. Так получается лобби,
        которому владелец недодал слотов: `experts_required` больше числа вошедших,
        и состав не закроется НИКОГДА — это отдельный отказ сервера, и его нужно уметь
        показать, а не только подразумевать счастливым сценарием.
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

    # ---------------------------------------------------------------- фаза 1 -- #

    async def seal_body(
        self,
        expert: Expert,
        values: list[int],
        tie_correction: int = 0,
        *,
        seed: str = "phase1",
    ) -> tuple[dict[str, object], SealedVote]:
        """Запечатать доли одного эксперта: вернуть тело POST и его собственные доли.

        Отделено от отправки, потому что тесты барьеров должны ПОСЛАТЬ тело, зная заранее,
        что сервер его отвергнет, и проверить код отказа — утверждать 200 здесь нельзя.
        """
        rng = random.Random(f"{self._unique}/{seed}/{expert.slot}")
        state = SealedVote(expert=expert, all_public_keys=public_key_set(self.ring))
        blobs: list[EncryptedBlob] = []
        for alt_index, value in enumerate(values):
            kept, built = build_encrypted_shares(
                value=value,
                my_slot=expert.slot,
                ring=self.ring,
                all_public_keys=state.all_public_keys,
                alt_index=alt_index,
                kind="value",
                rng=rng,
            )
            state.kept_values.append(kept)
            blobs.extend(built)
        kept_tie, tie_blobs = build_encrypted_shares(
            value=tie_correction,
            my_slot=expert.slot,
            ring=self.ring,
            all_public_keys=state.all_public_keys,
            alt_index=TIE_ALT_INDEX,
            kind="tie",
            rng=rng,
        )
        state.kept_tie = kept_tie
        body: dict[str, object] = {"shares": [blob.as_wire() for blob in blobs]}
        state.sent_ciphertexts.extend(blob.ciphertext for blob in blobs)
        if self.voting_type == "ranking_with_ties":
            body["t_shares"] = [blob.as_wire() for blob in tie_blobs]
            state.sent_ciphertexts.extend(blob.ciphertext for blob in tie_blobs)
        return body, state

    async def post_shares(
        self, expert: Expert, body: dict[str, object]
    ) -> httpx.Response:
        """Отправить подготовленное тело фазы 1 БЕЗ проверки кода ответа."""
        return await self._client.post(
            f"/lobbies/{self.lobby_id}/submit-shares",
            json=body,
            headers=self.expert_headers[expert.slot],
        )

    async def submit_phase_one(
        self,
        values: list[list[int]],
        tie_corrections: list[int] | None = None,
        *,
        seed: str = "phase1",
    ) -> list[SealedVote]:
        """Запечатать и отправить доли каждого эксперта. Возвращает их доли.

        `values[i][j]` — оценка i-го эксперта по j-й альтернативе. `tie_corrections[i]`
        обязателен ровно для `ranking_with_ties`: там поправка T_k едет отдельным
        конвертом, как и во фронтенде (sealVote.ts).
        """
        assert len(values) == self.experts_required, "по одному вектору на эксперта"
        tie_corrections = tie_corrections or [0] * self.experts_required
        sealed: list[SealedVote] = []
        for position, expert in enumerate(self.ring):
            body, state = await self.seal_body(
                expert, values[position], tie_corrections[position], seed=seed
            )
            response = await self.post_shares(expert, body)
            assert response.status_code == 200, response.text
            sealed.append(state)
        return sealed

    async def post_aggregate(
        self, expert: Expert, alt_aggregates: list[int], t_aggregate: int | None = None
    ) -> httpx.Response:
        """Опубликовать A_k БЕЗ проверки кода ответа."""
        body: dict[str, object] = {"alt_aggregates": alt_aggregates}
        if t_aggregate is not None:
            body["t_aggregate"] = t_aggregate
        return await self._client.post(
            f"/lobbies/{self.lobby_id}/publish-aggregate",
            json=body,
            headers=self.expert_headers[expert.slot],
        )

    # ---------------------------------------------------------------- фаза 2 -- #

    async def aggregates_for(
        self, sealed: list[SealedVote]
    ) -> tuple[list[list[int]], list[int | None]]:
        """Decrypt every inbox and build each slot's ``A_k`` row — without publishing.

        Split out from :meth:`publish_phase_two` so a test can control WHEN the rows go
        out. The completion race is about interleaving: three concurrent publishes each
        see a different partial set, and the fix is the post-commit re-check. A helper
        that publishes as it computes cannot express that ordering.
        """
        aggregates: list[list[int]] = []
        tie_aggregates: list[int | None] = []
        for expert in self.ring:
            response = await self._client.get(
                f"/lobbies/{self.lobby_id}/shares/inbox",
                headers=self.expert_headers[expert.slot],
            )
            assert response.status_code == 200, response.text
            inbox: dict[str, object] = response.json()
            assert inbox["locked"] is True, inbox

            received: dict[int, list[int]] = {index: [] for index in range(len(self.alternatives))}
            for item in inbox["shares"]:  # type: ignore[union-attr]
                sender_slot = int(item["sender_slot"])
                alt_index = int(item["alt_index"])
                share = open_share(
                    ciphertext=str(item["ciphertext"]),
                    recipient=expert,
                    sender_public_key=self._peer_key(sender_slot),
                    all_public_keys=sealed[expert.slot].all_public_keys,
                    alt_index=alt_index,
                    kind="value",
                )
                received[alt_index].append(share)
            own_row = [
                slot_aggregate(received[index], sealed[expert.slot].kept_values[index])
                for index in range(len(self.alternatives))
            ]

            t_aggregate: int | None = None
            if self.voting_type == "ranking_with_ties":
                tie_received = [
                    open_share(
                        ciphertext=str(item["ciphertext"]),
                        recipient=expert,
                        sender_public_key=self._peer_key(int(item["sender_slot"])),
                        all_public_keys=sealed[expert.slot].all_public_keys,
                        alt_index=TIE_ALT_INDEX,
                        kind="tie",
                    )
                    for item in inbox["t_shares"]  # type: ignore[union-attr]
                ]
                kept_tie = sealed[expert.slot].kept_tie
                assert kept_tie is not None, "поправка T_k обязана быть сохранена локально"
                t_aggregate = slot_aggregate(tie_received, kept_tie)

            aggregates.append(own_row)
            tie_aggregates.append(t_aggregate)
        return aggregates, tie_aggregates

    async def publish_aggregate(
        self, slot: int, alt_aggregates: list[int], t_aggregate: int | None = None
    ) -> httpx.Response:
        """Publish one slot's ``A_k`` — the request a real expert's phase 2 makes."""
        body: dict[str, object] = {"alt_aggregates": alt_aggregates}
        if t_aggregate is not None:
            body["t_aggregate"] = t_aggregate
        return await self._client.post(
            f"/lobbies/{self.lobby_id}/publish-aggregate",
            json=body,
            headers=self.expert_headers[slot],
        )

    async def publish_phase_two(
        self, sealed: list[SealedVote]
    ) -> tuple[list[list[int]], list[int | None]]:
        """Расшифровать свои ящики и опубликовать суммы `A_k`.

        Возвращает `([[A_0], ..., [A_{N-1}]], [A_0^tie, ..., A_{N-1}^tie])` — то
        самое, что после этого лежит в `slot_aggregates` открытым текстом и
        является единственными числами об оценках, доступными серверу.
        """
        aggregates, tie_aggregates = await self.aggregates_for(sealed)
        for expert, row, tie in zip(self.ring, aggregates, tie_aggregates, strict=True):
            published = await self.publish_aggregate(expert.slot, row, tie)
            assert published.status_code == 200, published.text
        return aggregates, tie_aggregates

    def _peer_key(self, slot: int) -> str:
        for expert in self.ring:
            if expert.slot == slot:
                return expert.public_key
        raise AssertionError(f"в кольце нет слота {slot}")

    # ----------------------------------------------------------------- сценарий -- #

    async def run(
        self,
        values: list[list[int]],
        tie_corrections: list[int] | None = None,
        *,
        seed: str = "phase1",
    ) -> SessionArtifacts:
        """Полный прогон фазы 0/1/2 и чтение итогов."""
        assert self.lobby_id, "сначала create()"
        await self.publish_keys()
        sealed = await self.submit_phase_one(values, tie_corrections, seed=seed)
        aggregates, tie_aggregates = await self.publish_phase_two(sealed)
        response = await self._client.get(
            f"/lobbies/{self.lobby_id}/results", headers=self.owner_headers
        )
        assert response.status_code == 200, response.text
        results: dict[str, object] = response.json()
        # Ключи totals — строковые индексы альтернатив, поэтому сортируем по int:
        # при M ≥ 10 лексикографический порядок дал бы 10 раньше 2.
        raw_totals: dict[str, int] = results["totals"]  # type: ignore[assignment]
        totals = [raw_totals[str(index)] for index in range(len(self.alternatives))]
        sent = {
            ciphertext for state in sealed for ciphertext in state.sent_ciphertexts
        }
        return SessionArtifacts(
            lobby_id=self.lobby_id,
            voting_type=self.voting_type,
            alternatives=self.alternatives,
            values=values,
            tie_corrections=list(tie_corrections or [0] * self.experts_required),
            aggregates=aggregates,
            tie_aggregates=tie_aggregates,
            totals=totals,
            tie_sum=int(results["tie_correction_sum"]),
            sent_ciphertexts=sent,
            results=results,
        )


__all__ = [
    "DEFAULT_ALTERNATIVES",
    "RelaySession",
    "SealedVote",
    "SessionArtifacts",
]
