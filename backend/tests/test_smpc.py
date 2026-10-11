"""Ядро SMPC-релея: криптография, инварианты долей и доказательство неразличимости.

Здесь нет базы и нет HTTP — только то, что можно доказать арифметикой и
криптографией. Порядок тестов снизу вверх: сначала разбиение, потом контекст
шифрования, потом агрегация, и в конце — главное утверждение проекта, что
наблюдаемых сервером чисел недостаточно, чтобы восстановить чью-то оценку.

Серверную часть проверяем ровно ту, что реально есть в `app.services.smpc`:
`validate_ciphertext` (форма конверта), `expected_phase1_counts` (сколько конвертов
ждать) и `validate_alt_index_coverage` (что сетка (альтернатива, получатель)
покрыта ровно по одному разу — единственная проверка, которая ловит молчаливую
потерю одной альтернативы при формально правильной длине payload).
"""

from __future__ import annotations

import random

import pytest
from app.services.smpc import (
    MAX_CIPHERTEXT_BASE64,
    ShareValidationError,
    expected_phase1_counts,
    json_int_list,
    sum_slot_aggregates,
    sum_tie_aggregates,
    validate_alt_index_coverage,
    validate_ciphertext,
    validate_recipient_set,
)
from smpc_client import (
    MAX_SHARE_ABS,
    MAX_SHARES,
    MIN_SHARES,
    TIE_ALT_INDEX,
    SmpcError,
    build_encrypted_shares,
    context_salt,
    make_ring,
    open_share,
    public_key_set,
    seal_share,
    share_info,
    slot_aggregate,
    split_secret,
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


def ring(seed: str = "t", count: int = RING_SIZE) -> list:
    return make_ring(count, seed=seed)


# --------------------------------------------------------------------------- #
# Разбиение секрета
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize("value", [0, 1, -1, 7, -13, 10**6, -(10**6), 2**31])
@pytest.mark.parametrize("k", [MIN_SHARES, 4, 7, MAX_SHARES])
def test_split_keeps_sum_and_bound(value: int, k: int) -> None:
    """Сумма долей равна значению, и каждая доля остаётся в int32 — §3.1."""
    shares = split_secret(value, k, random.Random(f"{value}/{k}"))
    assert len(shares) == k
    assert sum(shares) == value
    assert all(abs(share) <= MAX_SHARE_ABS for share in shares)


def test_split_is_deterministic_under_a_seed() -> None:
    """Один зерновой ГПСЧ — один и тот же набор долей, иначе падение нельзя повторить."""
    first = split_secret(42, 5, random.Random("seed"))
    second = split_secret(42, 5, random.Random("seed"))
    assert first == second


def test_split_rebalances_closing_share_instead_of_overflowing() -> None:
    """Наивная версия на K=20 даёт замыкающую до 1.9e10; здесь её ломает assert."""
    for seed in ("a", "b", "c", "d", "e"):
        shares = split_secret(0, MAX_SHARES, random.Random(seed))
        assert sum(shares) == 0
        assert max(abs(share) for share in shares) <= MAX_SHARE_ABS


@pytest.mark.parametrize("k", [0, 1, 2, MIN_SHARES - 1, MAX_SHARES + 1, 100])
def test_split_rejects_impossible_slot_counts(k: int) -> None:
    with pytest.raises(SmpcError):
        split_secret(5, k, random.Random("k"))


@pytest.mark.parametrize("value", [1.5, "7", None, True, 2**63, -(2**63)])
def test_split_rejects_values_outside_int64(value: object) -> None:
    """bool — не int для наших целей: `True` как доля 1 молча прошла бы в базу."""
    with pytest.raises(SmpcError):
        split_secret(value, 3, random.Random("v"))  # type: ignore[arg-type]


# --------------------------------------------------------------------------- #
# Контекст шифрования
# --------------------------------------------------------------------------- #


def test_info_binds_recipient_slot_not_sender() -> None:
    """Контекст — слот ПОЛУЧАТЕЛЯ, поэтому конверт не открывается чужим ключом."""
    assert share_info(2, 1, "value") == "smpc-v1|slot:2|alt:1|kind:value"
    assert share_info(0, 0, "tie") == "smpc-v1|slot:0|alt:0|kind:tie"


@pytest.mark.parametrize(
    ("slot", "alt_index"), [(-1, 0), (0, -1), (-5, -5)]
)
def test_info_rejects_negative_indexes(slot: int, alt_index: int) -> None:
    with pytest.raises(SmpcError):
        share_info(slot, alt_index, "value")


def test_salt_depends_on_roster_and_is_order_insensitive() -> None:
    group = ring()
    keys = public_key_set(group)
    assert context_salt(keys) == context_salt(list(reversed(keys)))
    # Замена одного участника обязана менять соль, иначе конверт из чужого состава
    # открылся бы в этой сессии.
    other = make_ring(RING_SIZE, seed="other")
    assert context_salt(keys) != context_salt(public_key_set(other))


def test_salt_refuses_an_empty_roster() -> None:
    with pytest.raises(SmpcError):
        context_salt([])


def test_seal_open_round_trip() -> None:
    group = ring()
    keys = public_key_set(group)
    rng = random.Random("round")
    for sender_index, sender in enumerate(group):
        for recipient_index, recipient in enumerate(group):
            if sender_index == recipient_index:
                continue
            share = rng.randint(-(10**9), 10**9)
            blob = seal_share(
                share=share,
                sender=sender,
                recipient=recipient,
                all_public_keys=keys,
                alt_index=2,
                kind="value",
                rng=rng,
            )
            assert open_share(
                ciphertext=blob,
                recipient=recipient,
                sender_public_key=sender.public_key,
                all_public_keys=keys,
                alt_index=2,
                kind="value",
            ) == share


def test_seal_uses_a_fresh_iv_per_blob() -> None:
    """Один ключ на пару слотов и один info — значит, повтор IV уронил бы GCM."""
    group = ring()
    keys = public_key_set(group)
    rng = random.Random("iv")
    blobs = {
        seal_share(
            share=1,
            sender=group[0],
            recipient=group[1],
            all_public_keys=keys,
            alt_index=0,
            kind="value",
            rng=rng,
        )
        for _ in range(8)
    }
    assert len(blobs) == 8


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("alt_index", 1),  # другой индекс альтернативы
        ("kind", "tie"),  # другой тип данных
    ],
)
def test_open_rejects_wrong_alternative_or_kind(field: str, value: object) -> None:
    group = ring()
    keys = public_key_set(group)
    blob = seal_share(
        share=5,
        sender=group[0],
        recipient=group[1],
        all_public_keys=keys,
        alt_index=0,
        kind="value",
        rng=random.Random("ctx"),
    )
    arguments = {"alt_index": 0, "kind": "value"}
    arguments[field] = value  # type: ignore[assignment]
    with pytest.raises(SmpcError, match="не удалось расшифровать"):
        open_share(
            ciphertext=blob,
            recipient=group[1],
            sender_public_key=group[0].public_key,
            all_public_keys=keys,
            **arguments,  # type: ignore[arg-type]
        )


def test_open_rejects_a_third_party_holding_the_box() -> None:
    """Слот 2 не откроет конверт, адресованный слоту 1, своим ключом."""
    group = ring()
    keys = public_key_set(group)
    blob = seal_share(
        share=5,
        sender=group[0],
        recipient=group[1],
        all_public_keys=keys,
        alt_index=0,
        kind="value",
        rng=random.Random("box"),
    )
    with pytest.raises(SmpcError, match="не удалось расшифровать"):
        open_share(
            ciphertext=blob,
            recipient=group[2],  # ключ не тот, ECDH даёт другой ключ
            sender_public_key=group[0].public_key,
            all_public_keys=keys,
            alt_index=0,
            kind="value",
        )


def test_open_rejects_a_foreign_roster() -> None:
    """Тот же слот и то же info, но другая сессия: соль KDF делает ключ другим."""
    session = ring("alpha")
    intruder = ring("beta")
    blob = seal_share(
        share=5,
        sender=session[0],
        recipient=session[1],
        all_public_keys=public_key_set(session),
        alt_index=0,
        kind="value",
        rng=random.Random("roster"),
    )
    with pytest.raises(SmpcError, match="не удалось расшифровать"):
        open_share(
            ciphertext=blob,
            recipient=session[1],
            sender_public_key=session[0].public_key,
            all_public_keys=public_key_set(intruder),  # соль от другого состава
            alt_index=0,
            kind="value",
        )


@pytest.mark.parametrize("mutate", ["flip", "truncate", "empty"])
def test_open_rejects_tampered_ciphertext(mutate: str) -> None:
    group = ring()
    keys = public_key_set(group)
    import base64

    blob = seal_share(
        share=5,
        sender=group[0],
        recipient=group[1],
        all_public_keys=keys,
        alt_index=0,
        kind="value",
        rng=random.Random("tamper"),
    )
    raw = bytearray(base64.b64decode(blob))
    if mutate == "flip":
        raw[-1] ^= 0x01  # портим тег GCM
    elif mutate == "truncate":
        raw = raw[:8]
    else:
        raw = bytearray()
    broken = base64.b64encode(bytes(raw)).decode("ascii")
    with pytest.raises(SmpcError):
        open_share(
            ciphertext=broken,
            recipient=group[1],
            sender_public_key=group[0].public_key,
            all_public_keys=keys,
            alt_index=0,
            kind="value",
        )


# --------------------------------------------------------------------------- #
# Протокол обмена: A_k и его сумма
# --------------------------------------------------------------------------- #


def test_slot_aggregates_sum_to_the_group_totals() -> None:
    """`Σ_k A_k[j] = Σ_i v_{i,j}` — единственное равенство, ради которого всё и затевалось.

    Значения неотрицательные, потому что в методе сумм ранг 1 сильнее ранга 3; знак
    проверяется отдельно, здесь важна сама аддитивность, а не знак итога.
    """
    group = ring()
    keys = public_key_set(group)
    values = [[1, 2, 3], [1, 1, 2], [2, 3, 1]]
    sealed_kept: list[list[int]] = []
    # received[k][j] — расшифрованные доли, которые слот k сложил по альтернативе j
    received: list[list[list[int]]] = [[[] for _ in ROW] for _ in group]

    for index, expert in enumerate(group):
        rng = random.Random(f"values/{index}")
        kept_row: list[int] = []
        for alt_index, value in enumerate(values[index]):
            kept, blobs = build_encrypted_shares(
                value=value,
                my_slot=expert.slot,
                ring=group,
                all_public_keys=keys,
                alt_index=alt_index,
                kind="value",
                rng=rng,
            )
            kept_row.append(kept)
            for blob in blobs:
                received[blob.recipient_slot][alt_index].append(
                    open_share(
                        ciphertext=blob.ciphertext,
                        recipient=group[blob.recipient_slot],
                        sender_public_key=expert.public_key,
                        all_public_keys=keys,
                        alt_index=alt_index,
                        kind="value",
                    )
                )
        sealed_kept.append(kept_row)

    aggregates = [
        [
            slot_aggregate(received[slot][alt], sealed_kept[slot][alt])
            for alt in range(len(ROW))
        ]
        for slot in range(RING_SIZE)
    ]
    expected = [sum(values[i][alt] for i in range(RING_SIZE)) for alt in range(len(ROW))]
    assert sum_slot_aggregates(aggregates, len(ROW)) == expected
    assert totals_of(aggregates) == expected


def test_keeps_the_callers_own_share_off_the_wire() -> None:
    """Отправлено ровно M*(N-1) конвертов: своей доли у теста не остаётся."""
    group = ring()
    keys = public_key_set(group)
    kept, blobs = build_encrypted_shares(
        value=9,
        my_slot=1,
        ring=group,
        all_public_keys=keys,
        alt_index=0,
        kind="value",
        rng=random.Random("count"),
    )
    travelling, tie_blobs = expected_phase1_counts(1, RING_SIZE, False)
    assert len(blobs) == travelling == 2
    assert tie_blobs == 0
    assert {blob.recipient_slot for blob in blobs} == {0, 2}
    assert all(blob.alt_index == 0 for blob in blobs)
    assert isinstance(kept, int)


def test_tie_shares_travel_as_a_separate_envelope() -> None:
    """Поправка T_k едет отдельным конвертом с alt_index=0 в контексте и null в API."""
    group = ring()
    keys = public_key_set(group)
    kept, blobs = build_encrypted_shares(
        value=6,
        my_slot=0,
        ring=group,
        all_public_keys=keys,
        alt_index=TIE_ALT_INDEX,
        kind="tie",
        rng=random.Random("tie"),
    )
    assert len(blobs) == RING_SIZE - 1
    wire = [blob.as_wire() for blob in blobs]
    assert all(entry["alt_index"] is None for entry in wire)
    assert sum_tie_aggregates(
        [
            slot_aggregate(
                [
                    open_share(
                        ciphertext=str(entry["ciphertext"]),
                        recipient=group[int(entry["recipient_slot"])],
                        sender_public_key=group[0].public_key,
                        all_public_keys=keys,
                        alt_index=TIE_ALT_INDEX,
                        kind="tie",
                    )
                    for entry in wire
                    if entry["recipient_slot"] == slot
                ],
                kept if slot == 0 else 0,
            )
            for slot in range(RING_SIZE)
        ],
        needs_ties=True,
    ) == 6


def test_expected_phase1_counts_matches_the_protocol_maximum() -> None:
    """На пределе N=M=20 один эксперт отправляет 380 конвертов, а с T_k ещё 19."""
    assert expected_phase1_counts(20, 20, True) == (380, 19)
    assert expected_phase1_counts(3, 3, False) == (6, 0)
    assert expected_phase1_counts(1, 1, True) == (0, 0)


# --------------------------------------------------------------------------- #
# Серверная валидация формы
# --------------------------------------------------------------------------- #


def test_validate_ciphertext_accepts_a_real_blob_and_returns_it_verbatim() -> None:
    """Сервер проверяет форму, а не читает: значение хранится байт в байт."""
    group = ring()
    blob = seal_share(
        share=1,
        sender=group[0],
        recipient=group[1],
        all_public_keys=public_key_set(group),
        alt_index=0,
        kind="value",
        rng=random.Random("shape"),
    )
    assert validate_ciphertext(blob, "ciphertext") == blob
    assert len(blob) < MAX_CIPHERTEXT_BASE64


@pytest.mark.parametrize(
    ("bad", "label"),
    [
        (123, "must be a base64 string"),
        ("не-base64!!", "not valid base64"),
        ("AAAA", "below"),  # 3 байта: меньше IV(12) + tag(16)
        ("A" * (MAX_CIPHERTEXT_BASE64 + 1), "character limit"),
    ],
)
def test_validate_ciphertext_refuses_impossible_blobs(bad: object, label: str) -> None:
    with pytest.raises(ShareValidationError, match=label):
        validate_ciphertext(bad, "ciphertext")


def test_validate_ciphertext_refuses_an_oversized_decoded_blob() -> None:
    import base64

    # 513 байта кодируются в 684 символа, то есть проходят ограничение по длине
    # строки (688) и падают уже на размере после декодирования — иначе проверка ниже
    # была бы недостижимой и проверяла бы не то ограничение.
    huge = base64.b64encode(b"\0" * 513).decode("ascii")
    assert len(huge) < MAX_CIPHERTEXT_BASE64
    with pytest.raises(ShareValidationError, match="above"):
        validate_ciphertext(huge, "ciphertext")


def test_recipient_set_must_exclude_the_sender_and_cover_the_rest() -> None:
    validate_recipient_set([0, 2], 3, sender_slot=1, label="shares")
    for bad in ([0], [0, 0], [0, 1], [0, 2, 2], [0, "2"], [True, 2]):
        with pytest.raises(ShareValidationError):
            validate_recipient_set(bad, 3, sender_slot=1, label="shares")


def test_grid_coverage_catches_a_swapped_recipient_with_the_right_length() -> None:
    """Длина и оба маргинала тут верные, поэтому пропуск пары не ловится иначе.

    `(0, 1)` дважды и `(0, 2)` ни разу: длина 2 верна, набор получателей {1, 2}
    верен, набор альтернатив {0, 0} верен — а слот 2 никогда не узнает оценку
    альтернативы 0, и итог по ней посчитается по меньшей группе. Именно этот случай
    и оправдывает сравнение множества ПАР, а не двух маргиналов.
    """
    good = [(0, 1), (0, 2), (1, 1), (1, 2)]
    validate_alt_index_coverage(good, 2, 3, sender_slot=0, label="shares")
    with pytest.raises(ShareValidationError, match="pair"):
        validate_alt_index_coverage([(0, 1), (0, 1)], 2, 3, sender_slot=0, label="shares")


def test_grid_coverage_catches_a_missing_alternative() -> None:
    with pytest.raises(ShareValidationError, match="missing"):
        validate_alt_index_coverage([(0, 1)], 2, 3, sender_slot=0, label="shares")


@pytest.mark.parametrize("bad", [(-1, 1), (2, 1), (0, 1.0), (0, "1"), (0, True)])
def test_grid_coverage_refuses_out_of_range_and_non_integer_pairs(bad: tuple) -> None:
    with pytest.raises(ShareValidationError):
        validate_alt_index_coverage([bad], 2, 3, sender_slot=0, label="shares")


def test_sum_slot_aggregates_rejects_rows_it_cannot_add() -> None:
    with pytest.raises(ShareValidationError, match="entries"):
        sum_slot_aggregates([[1, 2]], 3)
    with pytest.raises(ShareValidationError, match="must be an integer"):
        sum_slot_aggregates([[1, 2.5]], 2)
    with pytest.raises(ShareValidationError, match="must be an integer"):
        sum_slot_aggregates([[1, True]], 2)
    with pytest.raises(ShareValidationError, match="must be an array"):
        sum_slot_aggregates([7], 1)


def test_sum_tie_aggregates_refuses_a_null() -> None:
    assert sum_tie_aggregates([1, 2, 3], needs_ties=True) == 6
    with pytest.raises(ShareValidationError, match="null"):
        sum_tie_aggregates([1, None], needs_ties=True)


def test_sum_tie_aggregates_reads_an_absent_correction_as_zero() -> None:
    """У лобби, где неразличимых альтернатив нет, колонка NULL — и это ноль.

    Сторож регрессии. `ranking` и `ranking_with_ties` — оба ранжирующих типа,
    поэтому код, который решал вопрос «существует ли T_k» через `is_ranking(...)`,
    отправлял обычные `ranking`-лобби в ветку поправки, где их законные NULL
    читались как ошибка, и лобби невозможно было подсчитать. Тот же conflation
    дважды сломал приём долей, поэтому здесь закреплены обе стороны контракта:
    одни None — это ноль, а не-None там, где поправки нет, по-прежнему
    отвергается, а не молча прибавляется.
    """
    assert sum_tie_aggregates([None, None, None], needs_ties=False) == 0
    assert sum_tie_aggregates([], needs_ties=False) == 0
    with pytest.raises(ShareValidationError, match="must be null"):
        sum_tie_aggregates([None, 5, None], needs_ties=False)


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

    Сначала строим ЯВНУЮ матрицу долей, которая даёт именно опубликованные A_k и
    именно настоящие оценки — значит, наблюдения непротиворечивы. Затем
    перебираем все векторы с той же суммой и показываем, что настоящий — лишь
    один из многих, то есть ничьей оценки наблюдения не определяют.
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
    шифрование долей при N=2 не даёт ничего: там остаток равен вектору
    единственного другого эксперта целиком.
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
    увидевший total=2, различает их только если знает чью-то оценку. Сумма долей
    не добавляет информации, поэтому защита при N=2 отсутствует по построению.
    """
    candidates = set(enumerate_value_vectors(2, 2, lower=0, upper=2))
    assert (1, 1) in candidates and (2, 0) in candidates
    assert len(candidates) == 3  # ровно (0, 2), (1, 1), (2, 0)
    # Остаток участника — это и есть вектор второго эксперта, а не сумма двоих.
    assert participant_residual(2, 1) == 1
    assert participant_residual(2, 0) == 2


def test_enumeration_is_bounded_and_deterministic() -> None:
    """Перебор не выходит за заданные границы и повторяет порядок при каждом запусте."""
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
