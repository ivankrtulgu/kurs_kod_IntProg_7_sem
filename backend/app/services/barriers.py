"""Барьер состава группы: когда открытые ключи собраны полностью.

Единственный барьер здесь -- **барьер состава** (:func:`load_roster_state`).
Соль KDF, из которой выводятся попарные маски, вычисляется браузером каждого
эксперта из набора опубликованных открытых ключей, поэтому набор обязан быть
окончательным ДО того, как уйдёт первая замаскированная доля. Пока ключей меньше
``experts_required``, любой отправитель замаскировал бы доли по неполному списку,
и каждая пара вывела бы разные маски: суммы не сократились бы, а итог разошёлся
бы с истинным. Отказ выглядел бы как ошибка криптографии, а не как недособранная
группа. Проверка поэтому живёт на сервере: кадр WebSocket -- это подсказка
клиенту, а не основание пропустить отправку.

Прежний «гейт публикации» (полнота ящика слота) здесь больше не нужен: фазы 2
нет, второй раз никто не возвращается, а сервер суммирует доли сам, как только
придёт последняя.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Final

from app.services.lobby_state import QueryRunner

#: Состав группы. ``slot_index IS NOT NULL`` отсекает резервных приглашённых
#: (standby): слота у них нет, в набор ключей они не входят и в составе не
#: считаются. Значения ключей не читаются: COUNT по факту не-NULL их и не
#: возвращает.
#:
#: ``slot_count`` считает именно ВСТУПИВШИХ (``token_used``), а не просто получивших
#: слот. Слот выдаётся уже на приглашении, поэтому «имею слот» и «буду участвовать»
#: — разные вещи, и для ответа «состав когда-нибудь закроется?» нужен второй факт:
#: приглашённый, не активировавший токен, не опубликует ключ никогда. Считать
#: назначенных слотов значило бы объявить лобби укомплектованным и увести
#: эксперта в вечное ожидание ключей от того, кто не собирается приходить.
_ROSTER_SQL: Final[str] = """
SELECT COUNT(*) FILTER (WHERE p.token_used) AS slot_count,
       COUNT(*) FILTER (WHERE p.public_key IS NOT NULL) AS ready_count
  FROM lobby_participants p
 WHERE p.lobby_id = $1 AND p.slot_index IS NOT NULL
"""


@dataclass(frozen=True, slots=True)
class RosterState:
    """Сколько слотов в группе и сколько из них уже опубликовало открытый ключ."""

    experts_required: int
    #: Slots that have actually joined (``token_used``), not merely been assigned.
    #: This is the "staffed" count: a slot is staffed when its holder showed up.
    slot_count: int
    ready_count: int

    @property
    def closed(self) -> bool:
        """Отправка разрешена: у каждого из N слотов опубликован открытый ключ.

        ``>=``, а не ``==``: назначение слотов ограничено ``experts_required``
        (``app.services.slots.next_slot_index``), так что лишних быть не может,
        и сравнение остаётся устойчивым к данным, собранным до этого ограничения.
        """
        return self.ready_count >= self.experts_required

    @property
    def understaffed(self) -> bool:
        """Пришло меньше экспертов, чем требуется: состав не закроется никогда.

        Отдельное свойство, а не частный случай ``closed``: эксперту, который
        упёрся в 409, нужно сказать *почему* -- «ждём остальных» и «владелец не
        пригласил никого» это разные ситуации с разными действиями. Считаются
        пришедшие, а не получившие слот: неактивировавший токен не опубликует
        ключ никогда, поэтому ждать его бессмысленно -- это разрыв в составе,
        который уже нельзя закрыть без новых приглашений.
        """
        return self.slot_count < self.experts_required


async def load_roster_state(
    runner: QueryRunner, lobby_id: int, experts_required: int
) -> RosterState:
    """Состав группы по ``lobby_participants``. Публичные ключи не выбираются.

    Отсутствующая строка трактуется как «состава нет» (нули), а не как исключение:
    агрегат без GROUP BY всегда возвращает строку, так что ветка недостижима при
    живом соединении, и трактовка fail-closed -- единственная, которая при
    появлении лобби в гонке упрётся в 409, а не в 500.
    """
    record = await runner.fetchrow(_ROSTER_SQL, lobby_id)
    if record is None:
        return RosterState(experts_required=experts_required, slot_count=0, ready_count=0)
    return RosterState(
        experts_required=experts_required,
        slot_count=int(record["slot_count"]),
        ready_count=int(record["ready_count"]),
    )


__all__ = [
    "RosterState",
    "load_roster_state",
]
