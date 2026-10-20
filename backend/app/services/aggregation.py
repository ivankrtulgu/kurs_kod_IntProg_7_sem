"""Pure aggregation math -- contract docs/architecture.md section 4.

No database access, no I/O, no framework imports: every function here is a
deterministic mapping from already-aggregated sums to results, so it can be unit
tested in isolation.
"""

from __future__ import annotations

import math
from collections.abc import Iterable, Sequence
from typing import Final, Literal, TypedDict

RANKING_TYPES: Final[frozenset[str]] = frozenset({"ranking", "ranking_with_ties"})
#: The ONE voting type whose experts may declare alternatives indistinguishable.
#: Kept separate from ``RANKING_TYPES`` on purpose: being a ranking type is not the
#: same as having ties. ``ranking`` and ``ranking_with_ties`` both get Borda and
#: Kendall W, but only the latter carries a ``T_k`` correction, so every "do ties
#: apply here?" question must be answered by ``has_ties`` and never by
#: ``is_ranking``. Conflating the two is what made the server demand a tie
#: aggregate from lobbies that have no ties at all.
TIES_VOTING_TYPE: Final[str] = "ranking_with_ties"
#: Client-side scale of the transmitted standardised ranks. A tie group of ``t``
#: alternatives starting at place ``k`` has the average rank ``k + (t-1)/2``,
#: which is half-integer whenever ``t`` is even. Additive shares are integers, so
#: the client multiplies every rank by 2 -- the whole vector stays integral, the
#: sum becomes ``n(n+1)`` per expert, and the server divides the totals back by 2
#: before publishing them. Without the scale a pair on places 2-3 would have to
#: be rounded, and the tie would silently disappear from the outcome.
TIE_RANK_SCALE: Final[int] = 2
#: The ONE non-ranking voting type that still reports Kendall W, because its
#: clients send a SECOND masked channel: the ranking each expert's scores imply.
#: Deliberately excludes ``single_choice``: with one choice per expert every
#: induced ranking has the same shape (one alternative first, the rest tied), so
#: W collapses into a vote-concentration index `(n*H - 1)/(n - 1)` and stops
#: measuring agreement between orderings. See ``uses_rank_channel``.
RANK_CHANNEL_VOTING_TYPE: Final[str] = "scores"
ALL_VOTING_TYPES: Final[tuple[str, ...]] = (
    "ranking",
    "scores",
    "single_choice",
    "ranking_with_ties",
)
#: D3 -- which end of the total scale counts as "better".
Direction = Literal["lower_better", "higher_better"]
Method = Literal["sum", "borda", "kendall_w"]
#: Why a published total was refused: impossible for any honest group, or simply
#: not checkable (missing lobby configuration). See ``TotalsInvariantError``.
InvariantKind = Literal["impossible", "unverifiable"]
_DIRECTIONS: Final[dict[str, Direction]] = {
    "ranking": "lower_better",
    "ranking_with_ties": "lower_better",
    "scores": "higher_better",
    "single_choice": "higher_better",
}


class RankingEntry(TypedDict):
    index: int
    total: float
    borda: float | None
    position: int


class TotalsInvariantError(ValueError):
    """Итоговые суммы не могут получиться у полной и корректной группы.

    Несёт в себе ``invariant`` — короткое машинное имя нарушенного правила,
    и ``kind`` — одну из двух причин отказа:

    ``impossible``
        сумма арифметически не может получиться ни у одной группы, которая
        отработала по протоколу (сработала настоящая защита от плохого клиента);
    ``unverifiable``
        сумма была бы проверяема, но проверить её нечем — например, у лобби типа
        ``scores`` не оказалось сохранённой шкалы. Это поломка данных на стороне
        сервера, а не вина эксперта, и говорить «невозможно» здесь нельзя.

    Поле ``detail`` — строка, безопасная для ответа клиенту. В ней нет ни одного
    числа, взятого из самих данных: только имя правила и требуемое значение,
    выведенное из N и M, а они и так известны всем участникам. Ничего, что можно
    было бы использовать как оракул для восстановления оценки отдельного
    эксперта, в сообщение не попадает.
    """

    def __init__(self, invariant: str, kind: InvariantKind, detail: str) -> None:
        super().__init__(detail)
        self.invariant = invariant
        self.kind = kind


def is_ranking(voting_type: str) -> bool:
    """True for the two voting types where Borda and Kendall W are defined."""
    return voting_type in RANKING_TYPES


def has_ties(voting_type: str) -> bool:
    """True only for ``ranking_with_ties`` -- i.e. when a ``T_k`` correction exists.

    Narrower than :func:`is_ranking` on purpose. Use this for anything about tie
    shares, tie aggregates, or the Kendall W tie correction; use ``is_ranking``
    only for Borda/Kendall W themselves.
    """
    return voting_type == TIES_VOTING_TYPE


def uses_rank_channel(voting_type: str) -> bool:
    """True only for ``scores``: the one type whose clients send a rank channel.

    ``scores`` produces no ranking the server can order on its own -- it only ever
    adds up masked score vectors -- so the client derives, from its own scores, the
    ranking those scores imply and sends it as a second masked channel. Every other
    type either already carries its ranking in ``values`` (``ranking*``) or has no
    meaningful induced ranking to send (``single_choice``).
    """
    return voting_type == RANK_CHANNEL_VOTING_TYPE


def carries_tie_correction(voting_type: str) -> bool:
    """True when a submitted row carries a masked ``T_k``.

    ``ranking_with_ties`` from its own ranking vector, ``scores`` from the ranking
    its scores imply. ``ranking`` and ``single_choice`` never do -- for them the
    stored column is NULL and the correction is exactly zero.
    """
    return voting_type == TIES_VOTING_TYPE or uses_rank_channel(voting_type)


def rank_scale(voting_type: str) -> int:
    """Wire scale of the rank vector: 2 for ``ranking_with_ties``, 1 elsewhere."""
    return TIE_RANK_SCALE if has_ties(voting_type) else 1


def unscaled_rank_totals(totals: Sequence[int], voting_type: str) -> list[float]:
    """Подготовить суммы к публикации: убрать клиентский масштаб рангов.

    Для ``ranking_with_ties`` клиент присылает ранги, умноженные на 2 (см.
    :data:`TIE_RANK_SCALE`), поэтому итоговые суммы тоже удвоены. Делим их
    обратно; полуцелые значения (например, 5.5) — законный результат, а не
    ошибка. У остальных типов масштаб 1 и значения остаются целыми.
    """
    scale = rank_scale(voting_type)
    if scale == 1:
        return [float(total) for total in totals]
    return [total / scale for total in totals]


def direction_for(voting_type: str) -> Direction:
    """D3: ranking types prefer the smaller total, scores/choice the larger one."""
    try:
        return _DIRECTIONS[voting_type]
    except KeyError as exc:
        raise ValueError(f"unknown voting_type: {voting_type!r}") from exc


def methods_for(voting_type: str) -> list[Method]:
    """The aggregation methods that apply to this voting type, in report order.

    ``scores`` gets Kendall W (from its rank channel) but never Borda: Borda is a
    function of rank sums, and while a rank channel exists for W, the published
    ``totals`` for ``scores`` are score sums, which Borda has no meaning over.
    """
    if is_ranking(voting_type):
        return ["sum", "borda", "kendall_w"]
    if uses_rank_channel(voting_type):
        return ["sum", "kendall_w"]
    return ["sum"]


def sum_values(rows: Iterable[Sequence[int]]) -> list[int]:
    """Universal sum (section 4.1).

    Works for every voting type: ranks, scores, or 1/0 choice indicators. The
    per-expert value semantics live client-side (section 3.3); the server only
    ever adds them up.
    """
    totals: list[int] = []
    for row in rows:
        for index, value in enumerate(row):
            if index == len(totals):
                totals.append(value)
            else:
                totals[index] += value
    return totals


def borda_scores(
    totals: Sequence[float], experts_count: int, alternatives_count: int
) -> list[float]:
    """Borda (section 4.6): s_j = sum_i (n - r_ij) = N*n - R_j. Higher is better.

    ``totals`` are already in the published scale: for ``ranking_with_ties`` the
    caller divided the doubled wire sums by :data:`TIE_RANK_SCALE`, so Borda
    scores of tied groups may be fractional (e.g. 3.5) -- exactly like the
    average ranks they are built from.
    """
    if experts_count < 1:
        raise ValueError("experts_count must be >= 1")
    if len(totals) != alternatives_count:
        raise ValueError("totals length must equal alternatives_count")
    ceiling = experts_count * alternatives_count
    return [ceiling - total for total in totals]


def tie_correction(group_sizes: Iterable[int]) -> int:
    """T_k = sum_l (t_kl**3 - t_kl) over the tie groups of ONE ranking (section 4.3).

    Groups of size 1 contribute 0, so callers may pass every group size or only
    the ones >= 2. The result is never negative.
    """
    total = 0
    for size in group_sizes:
        if size < 1:
            raise ValueError("tie group size must be >= 1")
        total += size**3 - size
    return total


def kendall_w(
    totals: Sequence[float],
    experts_count: int,
    alternatives_count: int,
    tie_correction_sum: int,
) -> float | None:
    """Kendall concordance W (section 4.4).

    W = 12*S / (N**2 * (n**3 - n) - N * sum(T_k)), rounded to 6 decimals.
    Returns None when the coefficient is undefined: a single expert, or a
    non-positive denominator (e.g. n=2, N=2 with every alternative tied).
    """
    if len(totals) != alternatives_count:
        raise ValueError("totals length must equal alternatives_count")
    if experts_count < 2:
        return None
    n = alternatives_count
    # c = N(n+1)/2 is the mean of the rank sums R_j, per contract section 4.4.
    expected_sum = experts_count * (n + 1) / 2
    deviation = math.fsum((total - expected_sum) ** 2 for total in totals)
    denominator = experts_count**2 * (n**3 - n) - experts_count * tie_correction_sum
    if denominator <= 0:
        return None
    return round(12 * deviation / denominator, 6)


def build_ranking(
    totals: Sequence[float],
    borda: Sequence[float] | None,
    direction: Direction,
) -> list[RankingEntry]:
    """Final order (section 4.7): sort by total, ties broken by index ascending."""
    if borda is not None and len(borda) != len(totals):
        raise ValueError("borda length must equal totals length")
    sign = 1 if direction == "lower_better" else -1
    order = sorted(range(len(totals)), key=lambda index: (sign * totals[index], index))
    return [
        RankingEntry(
            index=index,
            total=totals[index],
            borda=None if borda is None else borda[index],
            position=position,
        )
        for position, index in enumerate(order, start=1)
    ]


def largest_remainder_ranks(exact_values: Sequence[float]) -> list[int]:
    """Round half-integer standardised ranks to integers (section 4.5).

    Base floor values are distributed, then the ``rem`` alternatives with the
    largest fractional part are bumped by 1 so the expert's rank sum stays exactly
    n(n+1)/2. Mirrors frontend/src/smpc/splitSecret.ts.
    """
    count = len(exact_values)
    if count < 1:
        raise ValueError("exact_values must not be empty")
    base = [math.floor(value) for value in exact_values]
    target_sum = count * (count + 1) / 2
    remainder = target_sum - sum(base)
    if remainder != int(remainder) or not 0 <= remainder <= count:
        raise ValueError("exact_values must sum to n(n+1)/2")
    bump = int(remainder)
    fractions = [(exact_values[index] - base[index], index) for index in range(count)]
    fractions.sort(key=lambda pair: (-pair[0], pair[1]))
    for _, index in fractions[:bump]:
        base[index] += 1
    return base


# --------------------------------------------------------------------------- #
# Инварианты итоговых сумм: единственное, что сервер всё-таки может проверить
# --------------------------------------------------------------------------- #
#
# Почему проверка вообще возможна, хотя сервер «не видит оценок».
# ------------------------------------------------------------------
# Оценки он не видит, но ЗНАЕТ, чему их сумма обязана равняться. Разбиение на доли
# аддитивно, поэтому ``sum_k A_k[j] = sum_i v_{i,j}`` тождественно, а значит сумма
# итоговых столбцов — это не эмпирическая величина, а константа, вычисленная из
# N и M ДО начала голосования:
#
#     ranking / ranking_with_ties:  каждый экспект даёт перестановку рангов
#         1..M, то есть ровно M(M+1)/2; отсюда sum_j totals[j] = N·M·(M+1)/2.
#         Для ranking_with_ties клиент передаёт стандартизированные ранги в
#         масштабе 2 (TIE_RANK_SCALE): точный средний ранг группы k..k+t−1
#         равен k + (t−1)/2 и полуцелый при чётном t, а доли — целые. После
#         умножения на 2 вектор снова целый, а его сумма равна M(M+1); поэтому
#         ожидаемая сумма столбцов для этого типа — N·M·(M+1). Сервер делит
#         опубликованные суммы обратно на 2, и ничья из двух альтернатив
#         сохраняется (5.5), вместо того чтобы исчезнуть при округлении.
#     single_choice:                  у каждого эксперта ровно одна единица и
#         M−1 нулей, поэтому sum_j totals[j] = N.
#     scores:                         единственной константы для СУММЫ нет —
#         сумма зависит от того, какие оценки поставили, — зато для каждого
#         отдельного столбца жёстко ограничен интервал [N·min, N·max], где
#         min/max — границы шкалы, заданные владельцем лобби. Границы
#         включительные: оценка ровно в min допустима.
#
# Чего эта проверка НЕ делает (важно не переоценивать её силу).
# ------------------------------------------------------------------
# 1. Она ловит только НЕВОЗМОЖНУЮ сумму. Сговор участников, согласованно
#    подделавший доли так, чтобы сумма сошлась, даст правдоподобный итог, и
#    никакой инвариант его не увидит.
# 2. ЗЛОУМЫШЛЕННЫЙ СЕРВЕР по-прежнему может не опубликовать свою долю вовсе
#    или исказить её. Тогда сессия просто не завершится (число опубликованных
#    A_k не сойдётся с N) — это отказ, а не неверное число; удаление видно
#    эксперту по счётчику в его inbox, но починить его нельзя. Проверка ниже
#    лишь удорожает ошибку СЛОМАННОГО или ЛГУЩЕГО клиента, она НЕ делает
#    протокол защищённым от сервера.
# 3. Она не проверяет отдельные A_k и не заменяет проверку формы: это работа
#    ``app.services.smpc`` и Pydantic.


def expected_rank_total_sum(experts_count: int, alternatives_count: int) -> int:
    """``N·M·(M+1)/2`` — единственная сумма, на которую могут сойтись ранги.

    Считается целочисленно и точно: произведение ``M(M+1)`` всегда чётно, так
    что деление на 2 не оставляет остатка и ``//`` здесь не округляет.
    """
    per_expert = alternatives_count * (alternatives_count + 1) // 2
    return per_expert * experts_count


def _require_integral_totals(totals: Sequence[object]) -> list[int]:
    """Перевести ``totals`` в список целых, отвергая всё остальное.

    Отдельная проверка, а не ``int(value)``, потому что ``int(2.5)`` и
    ``int(True)`` молча дают целое число — а ровно это и есть тот случай, где
    сервер согласился бы работать с дробью. Все четыре инварианта целочисленные
    по построению, поэтому дробное значение в столбце невозможно ни при
    каком корректном протоколе: это признак испорченной строки, и такой вход
    отвергается явно, без округления.
    """
    values: list[int] = []
    for index, value in enumerate(totals):
        if not isinstance(value, int) or isinstance(value, bool):
            raise TotalsInvariantError(
                "totals_are_integers",
                "impossible",
                f"column total {index} is not an integer, so the published "
                "aggregates cannot be summed exactly",
            )
        values.append(int(value))
    return values


def validate_totals(
    totals: Sequence[object],
    voting_type: str,
    experts_count: int,
    alternatives_count: int,
    score_min: int | None = None,
    score_max: int | None = None,
) -> None:
    """Сверить ``totals`` с инвариантом типа голосования; иначе ``TotalsInvariantError``.

    N и M берутся из самой лобби, поэтому никакое число здесь не зашито. Функция
    ничего не чинит, не подгоняет и не отбрасывает: единственный исход нарушения —
    исключение, по которому вызывающий код отказывается что-либо сохранять.
    """
    if experts_count < 1:
        raise ValueError("experts_count must be >= 1")
    if alternatives_count < 1:
        raise ValueError("alternatives_count must be >= 1")
    if voting_type not in ALL_VOTING_TYPES:
        raise ValueError(f"unknown voting_type: {voting_type!r}")
    if len(totals) != alternatives_count:
        raise ValueError("totals length must equal alternatives_count")

    values = _require_integral_totals(totals)

    if is_ranking(voting_type):
        # This holds for BOTH ranking types, ties included, but with a twist for
        # `ranking_with_ties`: its wire vectors are scaled by 2 (see
        # TIE_RANK_SCALE), because exact average ranks are half-integer. Every
        # expert's transmitted vector therefore adds up to 2*M(M+1)/2 = M(M+1),
        # and the group total to N*M*(M+1). `ranking` keeps the plain
        # N*M*(M+1)/2. A total below that is a dropped or double-counted share,
        # which is exactly what must be refused.
        expected = rank_scale(voting_type) * expected_rank_total_sum(
            experts_count, alternatives_count
        )
        observed = sum(values)
        if observed != expected:
            raise TotalsInvariantError(
                "ranking_total_sum",
                "impossible",
                f"the sum of all column totals must be exactly {expected} "
                f"({experts_count} experts ranking {alternatives_count} "
                f"alternatives, whose ranks always add up to "
                f"{alternatives_count * (alternatives_count + 1) // 2} each)",
            )
        return

    if voting_type == "single_choice":
        if sum(values) != experts_count:
            raise TotalsInvariantError(
                "single_choice_total_sum",
                "impossible",
                f"the sum of all column totals must be exactly {experts_count}, "
                "because every expert casts exactly one vote",
            )
        return

    # scores: сумма по всем столбцам не фиксирована, зато каждый столбец лежит в
    # своём интервале. Границы шкалы обязаны быть в лобби; если их нет, проверить
    # нечего, и публиковать непроверяемый итог — значит опубликовать его молча.
    if score_min is None or score_max is None:
        raise TotalsInvariantError(
            "score_bounds_configured",
            "unverifiable",
            "this lobby uses scores but has no score range stored, so the "
            "published aggregates cannot be validated",
        )
    lowest = experts_count * score_min
    highest = experts_count * score_max
    for index, value in enumerate(values):
        if not lowest <= value <= highest:
            # Индекс альтернативы — не секрет: он и так стоит в теле запроса,
            # который клиент сам и отправил. Наблюдённое значение не возвращаем.
            raise TotalsInvariantError(
                "score_column_range",
                "impossible",
                f"column total {index} must lie in [{lowest}, {highest}], the sum "
                f"of {experts_count} assessments each graded in "
                f"[{score_min}, {score_max}]",
            )
