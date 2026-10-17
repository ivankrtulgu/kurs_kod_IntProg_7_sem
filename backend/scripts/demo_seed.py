#!/usr/bin/env python3
"""Сквозная демонстрация: наполняет БД реальными лобби с итогами для владельца.

Зачем этот скрипт
-----------------
Весь курсач построен на том, что сервер НИКОГДА не видит исходные оценки — только
замаскированные строки. Поэтому «вставить готовый итог руками в `lobby_results`»
было бы обманом: в базе не было бы ни `masked_shares`, ни настоящего прохода
протокола. Скрипт вместо этого прогоняет полный цикл, как это делает браузер:

    1. владелец `boss2` создаёт лобби, приглашает N экспертов;
    2. каждый эксперт входит по одноразовому токену;
    3. каждый публикует открытый ключ ECDH (состав закрывается на N-м ключе);
    4. каждый маскирует СВОЙ вектор попарными масками и отправляет одну строку;
    5. сервер сам складывает строки, проверяет инварианты и закрывает лобби.

Все оценки генерируются заранее, но на сервер уходят только `masked_values`.
Данные в БД от этого не становятся «подставными»: это ровно то, что получилось бы
от 20 живых людей, проголосовавших в браузерах.

Что демонстрируется
-------------------
* 4 типа голосования: `ranking`, `ranking_with_ties`, `scores`, `single_choice`;
* методы агрегации: сумма, принцип Борда (для ранжирований) и коэффициент
  конкордации Кендалла W (для ранжирований и для `scores` — во втором случае W
  считается по порядку, который клиент вывел из своих оценок и прислал отдельным
  замаскированным каналом); расчёт идёт на сервере из уже собранных сумм;
* согласованность: от `W = 1` (единодушие) через промежуточную до `W = 0` (полный
  разнобой) — на одинаковом числе экспертов и альтернатив;
* поправка на неразличимые альтернативы `T_k` (§4.3) у типа `ranking_with_ties`;
* статусы: завершённые лобби (`status = completed`) и одно оставленное
  `active` (19 из 20 голосов) — чтобы было видно и «ожидание», и «итог».

Инварианты, ради которых всё это и нужно (§7 агрегации), проверяются самим
сервером при финализации: сумма столбцов рангов обязана быть `N·M(M+1)/2`, у
`single_choice` — ровно `N`, у `scores` каждый столбец лежит в `[N·min, N·max]`.
Нарушение любого из них сервер отклоняет 422 и НЕ закрывает лобби.

Запуск (стенд должен быть поднят: `docker compose up -d`)
--------------------------------------------------------
    python scripts/demo_seed.py

Пере-запуск безопасен: лобби с уже занятым названием у `boss2` переиспользуется,
дубликаты не создаются. Порт/API настраиваются переменной `DEMO_API`
(по умолчанию `http://localhost:8000` — бэкенд напрямую).

Переменные окружения:
    DEMO_API       базовый URL бэкенда (по умолчанию `http://localhost:8000`);
    DEMO_OWNER     имя владельца лобби (по умолчанию `boss2`);
    DEMO_PASSWORD  пароль стенда для владельца и экспертов (по умолчанию `123456`);
    DEMO_EXPERTS   число экспертов (по умолчанию `20`);
    DEMO_SEED      seed колец ключей ECDH (по умолчанию `boss2-demo`);
    DEMO_RESET=1   сначала снести все прошлые лобби `Демо:` и создать заново.
"""

from __future__ import annotations

import asyncio
import os
import sys
from pathlib import Path

import httpx

# Ядро маскирования и математика агрегации живут в тестах / приложении. Скрипту
# они нужны как ЕДИНСТВЕННЫЙ источник истины: дублировать вывод масок здесь
# значило бы демонстрировать не ту криптографию, что реально работает в браузере.
_BACKEND_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_BACKEND_ROOT))
sys.path.insert(0, str(_BACKEND_ROOT / "tests"))

from smpc_client import (  # noqa: E402  (после sys.path)
    Expert,
    induced_ranks,
    make_ring,
    masked_ranks,
    masked_tie,
    masked_values,
    public_key_set,
)

API = os.environ.get("DEMO_API", "http://localhost:8000").rstrip("/")
# Пароль стенда: у `boss2` он уже такой, этим же паролём скрипт заводит своих
# экспертов. На боевом контуре задаётся через `DEMO_PASSWORD`, дефолт рассчитан
# только на локальный docker-compose.
PASSWORD = os.environ.get("DEMO_PASSWORD", "123456")
OWNER = os.environ.get("DEMO_OWNER", "boss2")
EXPERTS = int(os.environ.get("DEMO_EXPERTS", "20"))
SEED = os.environ.get("DEMO_SEED", "boss2-demo")
#: Общий префикс названий — по нему `DEMO_RESET` находит и сносит старые прогоны.
TITLE_PREFIX = "Демо: "
RANK_ALTS = ["Альфа", "Бета", "Гамма", "Дельта", "Эпсилон"]
SCORE_MIN, SCORE_MAX = 1, 10

_expert_names = [f"demo_e{index:02d}" for index in range(EXPERTS)]


# --------------------------------------------------------------------------- #
# Вспомогательные генераторы оценок
# --------------------------------------------------------------------------- #
#
# ВСЁ, что ниже, — это ЧЕСТНЫЕ оценки экспертов, которые в жизни ввёл бы человек.
# На сервер они уйдут замаскированными. Генераторы подобраны так, чтобы каждый
# лобби показывал конкретное свойство метода, а не «случайные числа».


def ranking_uniform() -> list[list[int]]:
    """Единодушие: все ставят одинаковый порядок. Ожидаемо W = 1."""
    base = list(range(1, len(RANK_ALTS) + 1))
    return [list(base) for _ in range(EXPERTS)]


def ranking_balanced() -> list[list[int]]:
    """Полный разнобой: ранги закручены, каждый столбец суммируется одинаково.

    При `EXPERTS` кратном `M` каждый альтернатив получает каждый ранг поровну,
    поэтому суммы столбцов равны, S = 0 и W = 0 ровно. Это не «маленькое W», а
    арифметически выверенный ноль согласованности.
    """
    n = len(RANK_ALTS)
    matrix: list[list[int]] = []
    for expert in range(EXPERTS):
        shift = expert % n
        matrix.append([((index + shift) % n) + 1 for index in range(n)])
    return matrix


def ranking_partial() -> list[list[int]]:
    """Средняя согласованность: большинство согласны, каждый пятый — нет."""
    n = len(RANK_ALTS)
    base = list(range(1, n + 1))
    matrix: list[list[int]] = []
    for expert in range(EXPERTS):
        if expert % 5 == 0:
            matrix.append([((index + 2) % n) + 1 for index in range(n)])
        else:
            matrix.append(list(base))
    return matrix


#: Целые ранги со СОХРАНЯЮЩЕЙСЯ ничьей: три верхние альтернативы неразличимы.
#:
#: Почему не `[1.5, 1.5, 3, 4, 5]`: §4.5 превращает полуцелые средние ранги в
#: целые Largest-Remainder, и НИЧЬЯ ИЗ ДВУХ при этом РАСТВОРЯЕТСЯ — две доли по
#: 0.5 решает меньший индекс, вектор становится `[2, 1, 3, 4, 5]`, и поправки
#: `T_k` уже нет (см. `frontend/src/smpc/tieCorrection.ts`). Чтобы ничья
#: пережила округление, группа должна быть нечётной по «весу долей»: три равных
#: ранга `[2, 2, 2, 4, 5]` дают base с нулевым остатком и остаются равными.
TIED_TOP3 = [2, 2, 2, 4, 5]


def tie_group_sizes(ranks: list[int]) -> list[int]:
    """Размеры групп равных ранГОВ по вектору, который реально уходит на сервер."""
    buckets: dict[int, int] = {}
    for rank in ranks:
        buckets[rank] = buckets.get(rank, 0) + 1
    return sorted(size for size in buckets.values() if size >= 2)


def tie_correction_of(ranks: list[int]) -> int:
    """`T_k = Σ (t³ − t)` (§4.3) — ровно то, что шлёт фронтенд как `t_value`."""
    return sum(size**3 - size for size in tie_group_sizes(ranks))


def ranking_ties_uniform() -> tuple[list[list[int]], list[int]]:
    """Все связывают три верхние позиции. Ожидаемо W = 1 и T_k > 0."""
    values = [list(TIED_TOP3) for _ in range(EXPERTS)]
    ties = [tie_correction_of(TIED_TOP3) for _ in range(EXPERTS)]
    return values, ties


def scores_matrix() -> list[list[int]]:
    """Оценки 1..10 по фиксированному профилю предпочтений с малой поправкой.

    Важно НЕ раскручивать профиль по кругу: любая равномерная ротация делает
    столбцы одинаковыми по сумме (каждый альтернатив получает каждый балл
    одинаково часто), и «итог» вырождается в ничью. Здесь базовые оценки заданы
    по альтернативам, а `((i + j) % 2)` добавляет разброс, не выравнивая столбцы.
    """
    base = [9, 7, 8, 5, 6]
    return [[base[index] + ((expert + index) % 2) for index in range(len(base))] for expert in range(EXPERTS)]


def single_choice_matrix() -> list[list[int]]:
    """Один голос на эксперта, распределённый неравномерно по альтернативам.

    Веса `[7, 5, 4, 3, 1]` намеренно неодинаковы: так виден и явный лидер, и
    отставание, тогда как равномерное `i % n` дало бы ничью у всех. Числа голосов
    масштабируются под фактическое `EXPERTS` (метод наибольших остатков), поэтому
    инвариант сервера «сумма столбцов = N» держится при любом числе экспертов.
    """
    n = len(RANK_ALTS)
    weights = ([7, 5, 4, 3, 1] + [0] * n)[:n]
    weight_sum = sum(weights)
    counts = [EXPERTS * weight // weight_sum for weight in weights]
    remainder = EXPERTS - sum(counts)
    for rank, alternative in enumerate(sorted(range(n), key=lambda k: weights[k], reverse=True)):
        if rank >= remainder:
            break
        counts[alternative] += 1
    matrix = [[0] * n for _ in range(EXPERTS)]
    expert = 0
    for alternative, count in enumerate(counts):
        for _ in range(count):
            if expert >= EXPERTS:
                break
            matrix[expert][alternative] = 1
            expert += 1
    return matrix


# --------------------------------------------------------------------------- #
# HTTP-обвязка
# --------------------------------------------------------------------------- #


class Demo:
    """Один клиент API, владелец `boss2` и уже вошедшие эксперты."""

    def __init__(self, client: httpx.AsyncClient) -> None:
        self._client = client
        self._owner_headers: dict[str, str] = {}
        self._expert_headers: dict[int, dict[str, str]] = {}
        self.ring: list[Expert] = []
        self._lobby_tokens: dict[str, str] = {}

    async def account(self, username: str) -> dict[str, str]:
        """Зарегистрировать (или перелогиниться, если уже есть) и вернуть заголовки."""
        await self._client.post("/auth/register", json={"username": username, "password": PASSWORD})
        response = await self._client.post(
            "/auth/login", json={"username": username, "password": PASSWORD}
        )
        if response.status_code == 401:
            raise SystemExit(
                f"Не удалось войти как «{username}»: аккаунт уже существует с другим паролем.\n"
                f"Задайте пароль стенда переменной DEMO_PASSWORD и запустите снова:\n"
                f"    $env:DEMO_PASSWORD='<пароль>'; python scripts/demo_seed.py"
            )
        response.raise_for_status()
        token = response.json()["access_token"]
        return {"Authorization": f"Bearer {token}"}

    async def bootstrap(self) -> None:
        """Создать владельца и всех экспертов; собрать кольцо ключей ECDH."""
        self._owner_headers = await self.account(OWNER)
        for index, name in enumerate(_expert_names):
            self._expert_headers[index] = await self.account(name)
        # Кольцо слотов 0..N-1. Ключи детерминированы seed'ом; маски от них
        # дополнительно привязаны к lobby_id в контексте, поэтому переиспользовать
        # одни и те же ключи в разных лобби безопасно и корректно.
        self.ring = make_ring(EXPERTS, seed=SEED, prefix="demo_e")

    # ----------------------------------------------------------------- лобби -- #

    async def existing_titles(self) -> dict[str, int]:
        """Названия уже существующих лобби `boss2` -> их id (для идемпотентности)."""
        response = await self._client.get("/lobbies", headers=self._owner_headers)
        response.raise_for_status()
        return {str(item["title"]): int(item["id"]) for item in response.json()}

    async def create_lobby(self, *, title: str, voting_type: str, **extra: object) -> dict[str, object]:
        """Создать лобби и запомнить одноразовые токены приглашений."""
        payload: dict[str, object] = {
            "title": title,
            "description": "Демонстрационное лобби, созданное скриптом scripts/demo_seed.py",
            "voting_type": voting_type,
            "alternatives": list(RANK_ALTS),
            "experts_required": EXPERTS,
            "invited_usernames": list(_expert_names),
        }
        payload.update(extra)
        response = await self._client.post("/lobbies", json=payload, headers=self._owner_headers)
        response.raise_for_status()
        created = response.json()
        self._lobby_tokens = {
            str(entry["username"]): str(entry["invite_token"]) for entry in created["invitations"]
        }
        return created

    async def join_all(self, lobby_id: int) -> None:
        """Каждый эксперт входит по своему одноразовому токену."""
        for index, name in enumerate(_expert_names):
            response = await self._client.post(
                f"/lobbies/{lobby_id}/join",
                params={"token": self._lobby_tokens[name]},
                headers=self._expert_headers[index],
            )
            response.raise_for_status()

    async def publish_keys(self, lobby_id: int) -> None:
        """Фаза 0: опубликовать открытый ключ каждого слота, закрыв состав."""
        for expert in self.ring:
            response = await self._client.post(
                f"/lobbies/{lobby_id}/crypto/peers",
                json={"public_key": expert.public_key},
                headers=self._expert_headers[expert.slot],
            )
            response.raise_for_status()
        directory = await self._client.get(
            f"/lobbies/{lobby_id}/crypto/peers", headers=self._expert_headers[0]
        )
        directory.raise_for_status()
        body = directory.json()
        assert body["roster_closed"] is True, body
        assert body["roster_ready_count"] == EXPERTS, body

    async def submit(
        self,
        lobby_id: int,
        expert: Expert,
        values: list[int],
        tie: int | None,
        voting_type: str,
    ) -> None:
        """Фаза 1: замаскировать вектор одного эксперта и отправить одной строкой.

        Для `scores` вместе с оценками уходит ВТОРОЙ замаскированный канал — порядок,
        выведенный из этих же оценок, и его `T_k`. Так сервер считает W, не видя ни
        одной оценки: канал зашумлён теми же попарными масками, что и оценки, но
        под другим `kind`.
        """
        all_keys = public_key_set(self.ring)
        masked = masked_values(
            values=values,
            my_slot=expert.slot,
            ring=self.ring,
            all_public_keys=all_keys,
            lobby_id=lobby_id,
        )
        body: dict[str, object] = {"values": masked}
        if voting_type == "scores":
            ranks = induced_ranks(values)
            body["t_value"] = masked_tie(
                value=tie_correction_of(ranks),
                my_slot=expert.slot,
                ring=self.ring,
                all_public_keys=all_keys,
                lobby_id=lobby_id,
            )
            body["rank_values"] = masked_ranks(
                values=ranks,
                my_slot=expert.slot,
                ring=self.ring,
                all_public_keys=all_keys,
                lobby_id=lobby_id,
            )
        elif tie is not None:
            body["t_value"] = masked_tie(
                value=tie,
                my_slot=expert.slot,
                ring=self.ring,
                all_public_keys=all_keys,
                lobby_id=lobby_id,
            )
        response = await self._client.post(
            f"/lobbies/{lobby_id}/submit-shares", json=body, headers=self._expert_headers[expert.slot]
        )
        response.raise_for_status()

    async def results(self, lobby_id: int) -> dict[str, object] | None:
        response = await self._client.get(f"/lobbies/{lobby_id}/results", headers=self._owner_headers)
        if response.status_code == 409:
            return None
        response.raise_for_status()
        return response.json()

    async def detail(self, lobby_id: int) -> dict[str, object]:
        response = await self._client.get(f"/lobbies/{lobby_id}", headers=self._owner_headers)
        response.raise_for_status()
        return response.json()

    async def delete_lobby(self, lobby_id: int) -> bool:
        """Снести демо-лобби (только своё). 403 для чужих — молча пропускаем."""
        response = await self._client.delete(f"/lobbies/{lobby_id}", headers=self._owner_headers)
        return response.status_code in (204, 404)


# --------------------------------------------------------------------------- #
# Сценарии
# --------------------------------------------------------------------------- #


class Scenario:
    """Одно лобби: как оно заполняется и что должно получиться."""

    def __init__(
        self,
        *,
        key: str,
        title: str,
        voting_type: str,
        build,
        expect: str,
        complete: bool = True,
        extra: dict[str, object] | None = None,
    ) -> None:
        self.key = key
        self.title = title
        self.voting_type = voting_type
        self.build = build
        self.expect = expect
        self.complete = complete
        self.extra = extra or {}


def build_scenarios() -> list[Scenario]:
    """Все демонстрационные лобби. Согласованность варьируется на одном M и N."""
    return [
        Scenario(
            key="ranking-uniform",
            title="Демо: ранжирование, единодушие (W≈1)",
            voting_type="ranking",
            build=lambda: (ranking_uniform(), None),
            expect="W = 1, Борда убывает, лучший альтернатив с наименьшей суммой",
        ),
        Scenario(
            key="ranking-balanced",
            title="Демо: ранжирование, полный разнобой (W≈0)",
            voting_type="ranking",
            build=lambda: (ranking_balanced(), None),
            expect="W = 0, суммы столбцов равны — согласованности нет вовсе",
        ),
        Scenario(
            key="ranking-partial",
            title="Демо: ранжирование, частичное согласие (0<W<1)",
            voting_type="ranking",
            build=lambda: (ranking_partial(), None),
            expect="промежуточное W: большинство согласны, часть нет",
        ),
        Scenario(
            key="ranking-ties",
            title="Демо: ранжирование с неразличимыми (T_k>0)",
            voting_type="ranking_with_ties",
            build=lambda: (lambda: ranking_ties_uniform())(),
            expect="W = 1 с поправкой T_k: три верхние альтернативы объявлены равными",
        ),
        Scenario(
            key="scores",
            title="Демо: оценки 1–10 (сумма + согласованность)",
            voting_type="scores",
            build=lambda: (scores_matrix(), None),
            expect=(
                "сумма оценок (больше — лучше) и W по порядку, выведенному из оценок; "
                "Борда не считается"
            ),
            extra={"score_min": SCORE_MIN, "score_max": SCORE_MAX},
        ),
        Scenario(
            key="single-choice",
            title="Демо: единственный выбор (подсчёт голосов)",
            voting_type="single_choice",
            build=lambda: (single_choice_matrix(), None),
            expect="сумма столбцов = N: каждый отдал ровно один голос",
        ),
        Scenario(
            key="ranking-active",
            title="Демо: активное лобби, 19 из 20 (итога ещё нет)",
            voting_type="ranking",
            build=lambda: (ranking_uniform(), None),
            expect="status=active, отправок 19/20, GET /results отвечает 409",
            complete=False,
        ),
    ]


# --------------------------------------------------------------------------- #
# Печать итогов
# --------------------------------------------------------------------------- #


def _fmt_results(results: dict[str, object]) -> str:
    """Читабельная сводка итога: методы, направление, W, T_k и таблица рейтинга."""
    lines: list[str] = []
    ranking = results["ranking"]  # type: ignore[assignment]
    alternatives = results["alternatives"]  # type: ignore[assignment]
    w = results.get("concordance_w")
    tie_sum = int(results.get("tie_correction_sum") or 0)
    has_borda = results.get("borda_scores") is not None
    methods = ", ".join(results["methods"])  # type: ignore[arg-type]

    lines.append(f"    методы: {methods}")
    lines.append(f"    направление: {results['direction']}")
    if w is not None:
        lines.append(f"    коэффициент конкордации Кендалла W = {w}")
    if tie_sum > 0:
        lines.append(f"    поправка на неразличимые T_k = {tie_sum}")
    borda_head = "Борда" if has_borda else ""
    lines.append(f"    {'место':<7}{'альтернатива':<14}{'сумма':>7}{borda_head:>9}")
    for entry in ranking:
        name = alternatives[int(entry["index"])]
        borda_value = "" if entry["borda"] is None else str(entry["borda"])
        lines.append(
            f"    {str(entry['position']):<7}{name:<14}{str(entry['total']):>7}{borda_value:>9}"
        )
    return "\n".join(lines)


async def run_scenario(demo: Demo, scenario: Scenario, existing: dict[str, int]) -> dict[str, object]:
    """Создать/переиспользовать лобби и прогнать его до нужного статуса."""
    lobby_id = existing.get(scenario.title)
    if lobby_id is None:
        created = await demo.create_lobby(
            title=scenario.title, voting_type=scenario.voting_type, **scenario.extra
        )
        lobby_id = int(created["id"])
        await demo.join_all(lobby_id)
        await demo.publish_keys(lobby_id)
        values, tie = scenario.build()
        for position, expert in enumerate(demo.ring):
            if not scenario.complete and position == EXPERTS - 1:
                # Последний эксперт не голосует: лобби остаётся активным.
                continue
            expert_tie = None if tie is None else tie[position]
            await demo.submit(
                lobby_id, expert, list(values[position]), expert_tie, scenario.voting_type
            )
    results = await demo.results(lobby_id)
    detail = await demo.detail(lobby_id)
    return {
        "lobby_id": lobby_id,
        "status": detail["status"],
        "submitted": detail["submitted_count"],
        "required": detail["experts_required"],
        "results": results,
    }


async def main() -> int:
    async with httpx.AsyncClient(base_url=API, timeout=120.0) as client:
        demo = Demo(client)
        print(f"API: {API}")
        print(f"Владелец: {OWNER}   Экспертов: {EXPERTS}   Альтернатив: {len(RANK_ALTS)}")
        await demo.bootstrap()
        existing = await demo.existing_titles()

        # `DEMO_RESET=1` сносит прошлые демо-лобби, чтобы данные перегенерировались
        # с нуля (нужно, если поменяли сценарии или версию генераторов).
        if os.environ.get("DEMO_RESET"):
            removed = 0
            for title, lobby_id in existing.items():
                if title.startswith(TITLE_PREFIX) and await demo.delete_lobby(lobby_id):
                    removed += 1
            print(f"DEMO_RESET: удалено прошлых демо-лобби — {removed}")
            existing = await demo.existing_titles()

        print("\n" + "=" * 78)
        print("СЦЕНАРИИ")
        print("=" * 78)
        for scenario in build_scenarios():
            outcome = await run_scenario(demo, scenario, existing)
            reused = scenario.title in existing
            tag = "переиспользовано" if reused else "создано"
            print(f"\n[{scenario.key}] {scenario.title}")
            print(f"    тип: {scenario.voting_type}   статус: {outcome['status']}   "
                  f"отправок: {outcome['submitted']}/{outcome['required']}   ({tag})")
            print(f"    ожидание: {scenario.expect}")
            if outcome["results"] is not None:
                print(_fmt_results(outcome["results"]))
            else:
                print("    итог недоступен (409) — лобби ещё активно")

        # Итоговая сводка всех лобби владельца, как он их видит в интерфейсе.
        lobbies = await demo._client.get("/lobbies", headers=demo._owner_headers)
        lobbies.raise_for_status()
        print("\n" + "=" * 78)
        print(f"ЛОББИ ВЛАДЕЛЬЦА {OWNER} (как в «Мои лобби»)")
        print("=" * 78)
        for item in lobbies.json():
            print(
                f"  #{str(item['id']):<4}{str(item['status']):<10}"
                f"{str(item['submitted_count'])}/{str(item['experts_required']):<3}"
                f"{str(item['voting_type']):<20}{item['title']}"
            )
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
