"""Ядро релея с попарными масками: вывод масок, их сокращение и форма payload.

Здесь нет базы и нет HTTP — только то, что можно доказать арифметикой и
криптографией. Сначала маскирование: пара слотов выводит общий секрет ECDH, маска
привязана к паре, альтернативе, лобби и составу. Потом — главное равенство:
`Σ_i y_i = Σ_i v_i`, потому что маски каждой пары входят в две строки с
противоположными знаками. В конце — серверная валидация формы, которая обязана
отвергать мусор, не пытаясь при этом «прочитать» значения.

Серверную часть проверяем ровно ту, что реально есть в `app.services.smpc`:
`validate_masked_values` / `validate_masked_tie` (форма и границы), `stage_masked_vote`
(сборка), `sum_masked_values` / `sum_masked_ties` (сложение с теми же правилами на
чтении) и `json_int_list` (перечитывание JSONB из базы).

Последний раздел — численный свидетельство неразличимости из `smpc_solver`: он не
зависит от схемы маскирования и остаётся в силе, потому что сервер в итоге видит
ровно те же суммы.
"""

from __future__ import annotations

import pytest
from app.services.smpc import (
    MAX_MASKED_ABS,
    MaskedVote,
    ShareValidationError,
    json_int_list,
    stage_masked_vote,
    sum_masked_ranks,
    sum_masked_ties,
    sum_masked_values,
    validate_masked_ranks,
    validate_masked_tie,
    validate_masked_values,
)
from smpc_client import (
    MAX_MASK,
    MAX_SHARES,
    MIN_SHARES,
    TIE_ALT_INDEX,
    SmpcError,
    context_salt,
    induced_ranks,
    make_ring,
    mask_info,
    masked_tie,
    masked_values,
    pair_mask,
    public_key_set,
)
from smpc_solver import (
    alternative_vector,
    column_sums,
    enumerate_value_vectors,
    participant_residual,
    row_sums,
    share_matrix,
    totals_of,
)

#: Три слота — минимум контракта, и на нём различие N=2/N=3 становится видимым.
RING_SIZE = 3
#: Оценки одного эксперта по трём альтернативам: места 1..3 в методе сумм.
ROW = [1, 2, 3]
#: Лобби-идентификатор в контексте маски. В тестах фиксирован: маска детерминирована,
#: а не случайна, и незачем прятать это за переменной.
LOBBY_ID = 7


def ring(seed: str = "t", count: int = RING_SIZE) -> list:
    return make_ring(count, seed=seed)


def _salt(group: list) -> bytes:
    return context_salt(public_key_set(group))


# --------------------------------------------------------------------------- #
# Вывод и привязка масок
# --------------------------------------------------------------------------- #


def test_pair_mask_is_deterministic_and_in_range() -> None:
    group = ring()
    salt = _salt(group)
    first = pair_mask(
        lobby_id=LOBBY_ID, low=group[0], high=group[1], salt=salt, alt_index=0, kind="value"
    )
    second = pair_mask(
        lobby_id=LOBBY_ID, low=group[0], high=group[1], salt=salt, alt_index=0, kind="value"
    )
    assert first == second
    assert 0 <= first <= MAX_MASK


def test_pair_mask_requires_ordered_slots() -> None:
    """Пара обязана быть упорядочена: обе стороны собирают один и тот же info."""
    group = ring()
    with pytest.raises(SmpcError):
        pair_mask(
            lobby_id=LOBBY_ID,
            low=group[1],
            high=group[0],
            salt=_salt(group),
            alt_index=0,
            kind="value",
        )
    with pytest.raises(SmpcError):
        pair_mask(
            lobby_id=LOBBY_ID,
            low=group[0],
            high=group[0],
            salt=_salt(group),
            alt_index=0,
            kind="value",
        )


def test_mask_changes_with_the_alternative() -> None:
    """Разные альтернативы — разные маски: иначе смещения были бы скоррелированы."""
    group = ring()
    salt = _salt(group)
    common = {"lobby_id": LOBBY_ID, "low": group[0], "high": group[1], "salt": salt}
    assert pair_mask(**common, alt_index=0, kind="value") != pair_mask(
        **common, alt_index=1, kind="value"
    )


def test_mask_changes_with_the_pair() -> None:
    group = ring()
    salt = _salt(group)
    assert pair_mask(
        lobby_id=LOBBY_ID, low=group[0], high=group[1], salt=salt, alt_index=0, kind="value"
    ) != pair_mask(
        lobby_id=LOBBY_ID, low=group[0], high=group[2], salt=salt, alt_index=0, kind="value"
    )


def test_mask_changes_with_the_lobby() -> None:
    group = ring()
    salt = _salt(group)
    assert pair_mask(
        lobby_id=1, low=group[0], high=group[1], salt=salt, alt_index=0, kind="value"
    ) != pair_mask(lobby_id=2, low=group[0], high=group[1], salt=salt, alt_index=0, kind="value")


def test_mask_changes_with_the_kind() -> None:
    group = ring()
    salt = _salt(group)
    assert pair_mask(
        lobby_id=LOBBY_ID, low=group[0], high=group[1], salt=salt, alt_index=0, kind="value"
    ) != pair_mask(lobby_id=LOBBY_ID, low=group[0], high=group[1], salt=salt, alt_index=0, kind="tie")


def test_mask_binds_to_the_roster_salt() -> None:
    """Соль выводится из состава, поэтому другая сессия даёт другую маску."""
    group = ring()
    other = make_ring(RING_SIZE, seed="other")
    assert pair_mask(
        lobby_id=LOBBY_ID, low=group[0], high=group[1], salt=_salt(group), alt_index=0, kind="value"
    ) != pair_mask(
        lobby_id=LOBBY_ID, low=group[0], high=group[1], salt=_salt(other), alt_index=0, kind="value"
    )


def test_mask_info_names_the_ordered_pair() -> None:
    assert mask_info(3, 0, 2, 1, "value") == "smpc-mask-v1|lobby:3|lo:0|hi:2|alt:1|kind:value"
    with pytest.raises(SmpcError):
        mask_info(3, 2, 0, 1, "value")
    with pytest.raises(SmpcError):
        mask_info(3, 0, 2, -1, "value")


def test_salt_depends_on_roster_and_is_order_insensitive() -> None:
    group = ring()
    keys = public_key_set(group)
    assert context_salt(keys) == context_salt(list(reversed(keys)))
    # Замена одного участника обязана менять соль, иначе маска из чужого состава
    # совпала бы в этой сессии и суммы не сошлись бы.
    other = make_ring(RING_SIZE, seed="other")
    assert context_salt(keys) != context_salt(public_key_set(other))


def test_salt_refuses_an_empty_roster() -> None:
    with pytest.raises(SmpcError):
        context_salt([])


def test_ring_requires_the_contract_minimum() -> None:
    with pytest.raises(SmpcError):
        make_ring(MIN_SHARES - 1)


def test_expert_public_key_is_a_loadable_point() -> None:
    """Ключ слота — валидная SEC1-точка P-256, а не случайная строка."""
    assert ring()[0].public_key_object is not None


# --------------------------------------------------------------------------- #
# Сокращение масок: Σ_i y_i = Σ_i v_i
# --------------------------------------------------------------------------- #


def _mask_all(values: list[list[int]], group: list, keys: list[str]) -> list[list[int]]:
    return [
        masked_values(
            values=values[index],
            my_slot=group[index].slot,
            ring=group,
            all_public_keys=keys,
            lobby_id=LOBBY_ID,
        )
        for index in range(len(group))
    ]


def test_masked_rows_cancel_to_the_plaintext_sum() -> None:
    """Главное равенство: сумма зашумлённых строк равна сумме оценок, точно в целых."""
    group = ring()
    keys = public_key_set(group)
    values = [[1, 2, 3], [1, 1, 2], [2, 3, 1]]
    rows = _mask_all(values, group, keys)

    expected = [sum(values[i][alt] for i in range(RING_SIZE)) for alt in range(len(ROW))]
    observed = [sum(row[alt] for row in rows) for alt in range(len(ROW))]
    assert observed == expected


def test_each_masked_row_shifts_away_from_the_plaintext() -> None:
    """Отдельная строка не равна оценке эксперта: её маски видны только в сумме."""
    group = ring()
    keys = public_key_set(group)
    values = [[1, 2, 3], [1, 1, 2], [2, 3, 1]]
    rows = _mask_all(values, group, keys)
    for index, row in enumerate(rows):
        assert list(row) != list(values[index])


def test_masks_differ_per_alternative_for_the_same_value() -> None:
    """Одна и та же оценка по двум альтернативам маскируется по-разному."""
    group = ring()
    keys = public_key_set(group)
    masked = masked_values(
        values=[5, 5],
        my_slot=group[1].slot,
        ring=group,
        all_public_keys=keys,
        lobby_id=LOBBY_ID,
    )
    assert masked[0] != masked[1]


def test_tie_masks_cancel_to_the_tie_sum() -> None:
    """Поправка T_k маскируется тем же способом и так же сокращается."""
    group = ring()
    keys = public_key_set(group)
    ties = [6, 6, 0]
    masked = [
        masked_tie(
            value=ties[index],
            my_slot=group[index].slot,
            ring=group,
            all_public_keys=keys,
            lobby_id=LOBBY_ID,
        )
        for index in range(RING_SIZE)
    ]
    assert sum(masked) == sum(ties)
    assert all(masked[index] != ties[index] for index in range(RING_SIZE))


def test_tie_mask_uses_the_tie_kind() -> None:
    """Одна пара, одна альтернатива, одно значение — но `tie` даёт другую маску."""
    group = ring()
    keys = public_key_set(group)
    as_tie = masked_tie(
        value=5, my_slot=group[0].slot, ring=group, all_public_keys=keys, lobby_id=LOBBY_ID
    )
    as_value = masked_values(
        values=[5], my_slot=group[0].slot, ring=group, all_public_keys=keys, lobby_id=LOBBY_ID
    )[0]
    assert as_tie != as_value
    assert TIE_ALT_INDEX == 0


# --------------------------------------------------------------------------- #
# Серверная валидация формы
# --------------------------------------------------------------------------- #


def test_validate_masked_values_accepts_and_returns_ints() -> None:
    assert validate_masked_values([1, -2, 3], 3) == [1, -2, 3]


@pytest.mark.parametrize(
    "bad",
    [
        [1, 2],
        [1, 2, 3, 4],
        [1, 2.5, 3],
        [1, True, 3],
        [1, "2", 3],
        [1, 2, MAX_MASKED_ABS + 1],
        "123",
    ],
)
def test_validate_masked_values_refuses_bad_shape(bad: object) -> None:
    with pytest.raises(ShareValidationError):
        validate_masked_values(bad, 3)


def test_validate_masked_tie_presence_rules() -> None:
    assert validate_masked_tie(5, needs_ties=True) == 5
    assert validate_masked_tie(None, needs_ties=False) is None
    with pytest.raises(ShareValidationError):
        validate_masked_tie(None, needs_ties=True)
    with pytest.raises(ShareValidationError):
        validate_masked_tie(5, needs_ties=False)
    with pytest.raises(ShareValidationError):
        validate_masked_tie(MAX_MASKED_ABS + 1, needs_ties=True)


def test_stage_masked_vote_returns_a_canonical_payload() -> None:
    staged = stage_masked_vote([1, 2, 3], None, alternatives_count=3, needs_ties=False)
    assert staged == MaskedVote(values=[1, 2, 3], t_value=None, rank_values=None)
    tied = stage_masked_vote([1, 2, 3], 6, alternatives_count=3, needs_ties=True)
    assert tied == MaskedVote(values=[1, 2, 3], t_value=6, rank_values=None)


def test_stage_masked_vote_carries_the_rank_channel_when_asked() -> None:
    staged = stage_masked_vote(
        [10, 5, 1],
        6,
        alternatives_count=3,
        needs_ties=True,
        rank_values=[7, 8, 9],
        needs_rank_channel=True,
    )
    assert staged == MaskedVote(values=[10, 5, 1], t_value=6, rank_values=[7, 8, 9])


def test_validate_masked_ranks_presence_rules() -> None:
    assert validate_masked_ranks([1, 2, 3], 3, needed=True) == [1, 2, 3]
    assert validate_masked_ranks(None, 3, needed=False) is None
    with pytest.raises(ShareValidationError, match="required"):
        validate_masked_ranks(None, 3, needed=True)
    with pytest.raises(ShareValidationError, match="must be null"):
        validate_masked_ranks([1, 2, 3], 3, needed=False)
    with pytest.raises(ShareValidationError, match="entries"):
        validate_masked_ranks([1, 2], 3, needed=True)


def test_sum_masked_ranks_reads_an_absent_channel_as_zero() -> None:
    assert sum_masked_ranks([None, None], 3, needs_rank_channel=False) == [0, 0, 0]
    assert sum_masked_ranks([[1, 2, 3], [4, 5, 6]], 3, needs_rank_channel=True) == [5, 7, 9]
    with pytest.raises(ShareValidationError, match="is null"):
        sum_masked_ranks([[1, 2, 3], None], 3, needs_rank_channel=True)
    with pytest.raises(ShareValidationError, match="must be null"):
        sum_masked_ranks([[1, 2, 3]], 3, needs_rank_channel=False)


def test_induced_ranks_orders_by_score_and_preserves_the_sum() -> None:
    # Единодушие: оценки по убыванию дают строгий порядок 1..M.
    assert induced_ranks([10, 5, 1]) == [1, 2, 3]
    # Обратный порядок оценок — обратный порядок рангов.
    assert induced_ranks([1, 5, 10]) == [3, 2, 1]
    # Ничья нечётного размера переживает Largest-Remainder: три равные верхние
    # оценки получают общий средний ранг 2, четвёртая — 4. Σ r_j = n(n+1)/2 = 10.
    ranks = induced_ranks([5, 5, 5, 1])
    assert ranks == [2, 2, 2, 4]
    assert sum(ranks) == 10


def test_induced_ranks_always_sums_to_n_n_plus_one_over_two() -> None:
    import itertools

    # Сумма сохраняется даже когда все оценки равны (тогда вектор — все средние
    # ранги, не перестановка): это и есть инвариант, который проверяет сервер.
    for scores in itertools.product(range(3), repeat=3):
        ranks = induced_ranks(list(scores))
        assert sum(ranks) == 6, (scores, ranks)
        assert all(1 <= rank <= 3 for rank in ranks), (scores, ranks)


def test_sum_masked_values_rejects_rows_it_cannot_add() -> None:
    assert sum_masked_values([[1, 2], [3, 4]], 2) == [4, 6]
    with pytest.raises(ShareValidationError, match="entries"):
        sum_masked_values([[1, 2]], 3)
    with pytest.raises(ShareValidationError, match="must be an integer"):
        sum_masked_values([[1, 2.5]], 2)
    with pytest.raises(ShareValidationError, match="must be an integer"):
        sum_masked_values([[1, True]], 2)
    with pytest.raises(ShareValidationError, match="must be an array"):
        sum_masked_values([7], 1)


def test_sum_masked_ties_refuses_a_null() -> None:
    assert sum_masked_ties([1, 2, 3], needs_ties=True) == 6
    with pytest.raises(ShareValidationError, match="null"):
        sum_masked_ties([1, None], needs_ties=True)


def test_sum_masked_ties_reads_an_absent_correction_as_zero() -> None:
    """У лобби, где неразличимых альтернатив нет, колонка NULL — и это ноль.

    Сторож регрессии. `ranking` и `ranking_with_ties` — оба ранжирующих типа,
    поэтому код, который решал вопрос «существует ли T_k» через `is_ranking(...)`,
    отправлял обычные `ranking`-лобби в ветку поправки, где их законные NULL
    читались как ошибка, и лобби невозможно было подсчитать. Здесь закреплены обе
    стороны контракта: одни None — это ноль, а не-None там, где поправки нет,
    по-прежнему отвергается, а не молча прибавляется.
    """
    assert sum_masked_ties([None, None, None], needs_ties=False) == 0
    assert sum_masked_ties([], needs_ties=False) == 0
    with pytest.raises(ShareValidationError, match="must be null"):
        sum_masked_ties([None, 5, None], needs_ties=False)


def test_json_int_list_refuses_a_float_smuggled_into_jsonb() -> None:
    assert json_int_list([1, -2], 2, "totals") == [1, -2]
    for bad in ([1.0], ["1"], [True], [1, 2]):
        with pytest.raises(ShareValidationError):
            json_int_list(bad, 1, "totals")


# --------------------------------------------------------------------------- #
# Главное утверждение: наблюдений недостаточно, чтобы восстановить оценку
# --------------------------------------------------------------------------- #


def test_published_numbers_are_consistent_with_many_different_value_vectors() -> None:
    """Свидетельство неразличимости: сумма 8 не выделяет вектор (5, 2, 1).

    Сначала строим ЯВНУЮ матрицу долей, которая даёт именно опубликованные суммы и
    именно настоящие оценки — значит, наблюдения непротиворечивы. Затем перебираем
    все векторы с той же суммой и показываем, что настоящий — лишь один из многих,
    то есть ничьей оценки наблюдения не определяют.
    """
    truth = [[5], [2], [1]]
    published = [[100], [200], [-292]]  # сумма столбцов = 8, как и сумма истины
    matrix = share_matrix(truth, published)

    assert row_sums(matrix) == truth
    assert column_sums(matrix) == published
    assert totals_of(column_sums(matrix)) == [8]

    candidates = list(enumerate_value_vectors(8, RING_SIZE, lower=-8, upper=8))
    assert tuple(t[0] for t in truth) in candidates
    assert len(candidates) > 1
    # Явный второй кандидат с той же суммой: сервер не может их различить.
    other = alternative_vector(tuple(t[0] for t in truth))
    assert other is not None and other in candidates


def test_share_matrix_refuses_margins_that_do_not_meet() -> None:
    with pytest.raises(ValueError, match="не сходятся"):
        share_matrix([[5], [2], [1]], [[100], [200], [-293]])
    with pytest.raises(ValueError, match="экспертов"):
        share_matrix([[1], [1]], [[1]])
    with pytest.raises(ValueError, match="одной длины"):
        share_matrix([[1, 2], [1], [1]], [[1], [1], [1]])


def test_every_individual_value_stays_undetermined_at_three_experts() -> None:
    """При N=3 остаток `totals - v_i` — это сумма ДВУХ оценок, а не чья-то одна.

    Именно поэтому `MIN_EXPERTS = 3` и есть нижняя граница модели, и именно поэтому
    маскирование при N=2 не даёт ничего: там остаток равен вектору единственного
    другого эксперта целиком.
    """
    total = 8
    truth = (5, 2, 1)
    candidates = set(enumerate_value_vectors(total, RING_SIZE, lower=-8, upper=8))
    assert truth in candidates

    for index in range(RING_SIZE):
        observed = {vector[index] for vector in candidates}
        # Значение эксперта index наблюдается более чем одним способом...
        assert len(observed) > 1, f"значение слота {index} определено однозначно"
        # ...и остаток, который он сам может вычесть, тоже не определяет никого.
        residuals = {participant_residual(total, vector[index]) for vector in candidates}
        assert len(residuals) > 1


def test_two_experts_would_leak_the_other_one_entirely() -> None:
    """Честная граница модели, а не дефект реализации: при N=2 приватности нет.

    Здесь ровно два кандидата на пару (1, 1) и (2, 0) с одной суммой 2 — сервер,
    увидевший total=2, различает их только если знает чью-то оценку. Сумма не
    добавляет информации, поэтому защита при N=2 отсутствует по построению.
    """
    candidates = set(enumerate_value_vectors(2, 2, lower=0, upper=2))
    assert (1, 1) in candidates and (2, 0) in candidates
    assert len(candidates) == 3  # ровно (0, 2), (1, 1), (2, 0)
    # Остаток участника — это и есть вектор второго эксперта, а не сумма двоих.
    assert participant_residual(2, 1) == 1
    assert participant_residual(2, 0) == 2


def test_enumeration_is_bounded_and_deterministic() -> None:
    """Перебор не выходит за заданные границы и повторяет порядок при каждом запуске."""
    first = list(enumerate_value_vectors(0, 3, lower=-1, upper=1))
    second = list(enumerate_value_vectors(0, 3, lower=-1, upper=1))
    assert first == second
    assert all(all(-1 <= value <= 1 for value in vector) for vector in first)
    assert all(sum(vector) == 0 for vector in first)
    assert len(first) == 7  # ровно 7 целочисленных троек с суммой 0 в {-1,0,1}
    assert len(list(enumerate_value_vectors(0, 3, lower=-1, upper=1, limit=2))) == 2


def test_enumeration_refuses_impossible_arguments() -> None:
    with pytest.raises(ValueError, match="эксперт"):
        list(enumerate_value_vectors(0, 0))
    with pytest.raises(ValueError, match="перепутаны"):
        list(enumerate_value_vectors(0, 3, lower=5, upper=-5))
    assert list(enumerate_value_vectors(7, 1, lower=0, upper=10)) == [(7,)]
    assert list(enumerate_value_vectors(99, 1, lower=0, upper=10)) == []


def test_max_shares_matches_the_contract_ceiling() -> None:
    assert MIN_SHARES == 3
    assert MAX_SHARES == 100
