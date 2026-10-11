"""Барьеры двухфазного релея: закрытый состав группы и полный ящик слота.

Оба барьера отвечают на один вопрос -- «пора ли начинать фазу?» -- но разными
средствами, и ни один из них не заменяет другой.

**Барьер состава** (:func:`load_roster_state`). Соль KDF выводит браузер каждого
эксперта из набора опубликованных открытых ключей, поэтому набор обязан быть
окончательным ДО того, как уйдёт первый шифротекст. Пока ключей меньше
``experts_required``, любой отправитель заморозил бы соль по неполному списку, и
каждый участник оказался бы в своём контексте: конверты не открылись бы никогда,
а отказ выглядел бы как ошибка криптографии, а не как недособранная группа.
Проверка поэтому живёт на сервере: кадр WebSocket -- это подсказка клиенту, а не
основание пропустить фазу.

**Гейт публикации** (:func:`load_inbox_senders`). ``A_k`` -- это сумма долей,
которые слот ``k`` расшифровал сам. Недостающая хоть одна доля от хоть одного
отправителя тихо занижает ``A_k``, а с ней и ``sum_k A_k[j]``, которое обязано
равняться ``sum_i v_{i,j}``: итог выглядит правдоподобно, коэффициент
конкордации Кендалла W оказывается посчитан для неверных рангов, и ничто
downstream этого не замечает -- сумма целых чисел не проверяема. Сервер не
способен отличить «эксперт ошибся» от «сервер молча выбросил конверт», поэтому
проверка живёт здесь: она превращает тихо неверное число в явный отказ сессии.
Восстановить выброшенное нельзя -- сессия провалится, но не соврёт.

Обе проверки решены в той же форме, что уже принята в проекте: множеством, а не
скаляром (ср. :func:`app.services.lobby_state.load_submitted_slots` и
:func:`app.services.aggregation_store.every_slot_published`). Лишний отправитель
вне ``[0, N)`` не должен иметь право заместить собой пропущенный слот, а
равенство множеств этого не допускает.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Final

from app.services.lobby_state import QueryFetcher, QueryRunner

#: Состав группы. ``slot_index IS NOT NULL`` отсекает резервных приглашённых
#: (standby): слота у них нет, в набор ключей они не входят и в составе не
#: считаются. Значения ключей не читаются: COUNT по факту не-NULL их и не
#: возвращает.
#:
#: ``slot_count`` считает именно ВСТУПИВШИХ (``token_used``), а не просто получивших
#: слот. Слот выдаётся уже на приглашении, поэтому «имею слот» и « буду участвовать»
#: — разные вещи, и для ответа «состав когда-нибудь закроется?» нужен второй факт:
#: приглашённый, не активировавший токен, не опубликует ключ никогда. Считать
#: назначенных сломов значило бы объявить лобби укомплектованным и увести
#: эксперта в вечное ожидание ключей от того, кто не собирается приходить.
_ROSTER_SQL: Final[str] = """
SELECT COUNT(*) FILTER (WHERE p.token_used) AS slot_count,
       COUNT(*) FILTER (WHERE p.public_key IS NOT NULL) AS ready_count
  FROM lobby_participants p
 WHERE p.lobby_id = $1 AND p.slot_index IS NOT NULL
"""

#: Отправители, чьи конверты действительно лежат в ящике слота. Форма повторяет
#: ``lobby_state._SUBMITTED_SLOTS_SQL`` и идёт по ``share_blobs_recipient_idx``.
#: Считаются отправители, а не конверты: у каждого отправителя M (+1 на поправку
#: связок) блобов, и подсчёт строк не отличил бы «все доли на месте» от «одна
#: доля потерялась».
_INBOX_SENDERS_SQL: Final[str] = """
SELECT DISTINCT sender_slot AS slot
  FROM share_blobs
 WHERE lobby_id = $1 AND recipient_slot = $2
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
        """Фаза 1 разрешена: у каждого из N слотов опубликован открытый ключ.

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


async def load_inbox_senders(
    runner: QueryFetcher, lobby_id: int, slot_index: int
) -> frozenset[int]:
    """Слоты-отправители, чьи конверты лежат в ящике ``slot_index``.

    Запрос отбирает по ``recipient_slot``, то есть по слоту, который сервер сам
    выдал вызывающему, а не по полю из тела запроса: чужим ящиком подделать
    подсчёт нельзя, поэтому клиент не может «дописать» себе недостающие
    отправители. Шифротексты по-прежнему не выбираются -- нужен только факт
    существования строки.
    """
    rows = await runner.fetch(_INBOX_SENDERS_SQL, lobby_id, slot_index)
    return frozenset(int(row["slot"]) for row in rows)


def inbox_is_complete(senders: frozenset[int], experts_count: int, own_slot: int) -> bool:
    """Ящик слота заполнен целиком: свой слот плюс ровно все ``[0, N) \\ {k}``.

    Равенство множеств, а не ``len(senders) == N - 1``, по той же причине, что и
    в ``lobby_state.LobbyCounts.shares_locked``: отправитель вне ``[0, N)``
    появиться не может (слот всегда берётся из строки состава, написанной этим
    же сервером), поэтому единственный способ сравнение ужесточить, не сломав ни
    одного честного клиента, -- это запретить лишнему отправителю замещать
    пропущенный слот. При ``experts_count == 1`` ожидаемое множество пусто, и
    один эксперт корректно публикует ``A_0 = v``.
    """
    return senders == frozenset(range(experts_count)) - {own_slot}


__all__ = [
    "RosterState",
    "inbox_is_complete",
    "load_inbox_senders",
    "load_roster_state",
]
