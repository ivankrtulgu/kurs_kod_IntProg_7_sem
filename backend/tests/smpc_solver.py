"""Свидетельства и перебор: чем доказывается неразличимость индивидуальных оценок.

Сервер после фазы 2 знает ровно две вещи, и обе — открытым текстом:

    A_k[j]     — сумма долей, которые слот k расшифровал САМ,  k = 0..N-1
    totals[j] = Σ_k A_k[j] = Σ_i v_{i,j}                  — итог голосования

Ключевое наблюдение, из-за которого конфиденциальность здесь доказуема, а не
декларативна: доли можно перераспределять между экспертами как угодно, и все
опубликованные числа останутся теми же, если сохранить сумму по строке. То есть
для одного столбца j множество

    V = { v ∈ Z^N : Σ_i v_i = totals[j] }

есть множество всех векторов оценок, совместимых с наблюдаемым сервером, если
не учитывать границы модуля доли. Границы в `splitSecret` есть, но сервер о них
не знает и проверить не может: он не видит ни одной доли, только их суммы.

Отсюда две функции этого модуля:

* `share_matrix` — построить ЯВНУЮ матрицу долей `s_{i,j,k}` с заданными суммами
  по строкам `v` и по столбцам `A_k` (north-west corner). Свидетельство
  существования: «такая сессия совместима с этими наблюдениями».
* `enumerate_value_vectors` — перебрать все целочисленные `v` нужной длины с
  заданной суммой в заданных границах. Свидетельство неразличимости: если
  векторов больше одного и среди них есть настоящий, наблюдаемые `A_k` не
  определяют ничьей оценки.

Этот модуль не «взламывает» сервер. Шифротексты сервер прочитать не может: у него
нет ни одного приватного ключа. Перебор идёт исключительно по открытым числам —
ровно тот объём информации, которым располагает честный-но-любопытный сервер.
"""

from __future__ import annotations

from collections.abc import Iterator, Sequence

#: Матрица долей: `matrix[i][j][k]` — доля оценки `v_{i,j}`, адресованная слоту k.
#: `matrix[i][j][i]` — та самая доля, которую эксперт i НЕ отправляет.
ShareMatrix = list[list[list[int]]]


def share_matrix(
    values: Sequence[Sequence[int]], column_sums: Sequence[Sequence[int]]
) -> ShareMatrix:
    """Матрица долей со строками `values[i][j]` и столбцами `A_k[j]`.

    North-west corner в две фазы, по одной альтернативе. Фаза 1 кладёт ВСЮ строку
    в текущий столбец и двигает столбец только когда тот обнулился. Этого само по
    себе мало: если столбец требует больше, чем есть во всех строках сразу, жадный
    шаг исчерпает строки, оставив столбцы недобранными. Причём happens это не
    только на отрицательных маржах — их достаточно, чтобы конструкция работала
    для любых знаков, потому что доли бывают отрицательными (см. `split_secret`),
    а значит отрицательны и A_k.

    Фаза 2 чинит остаток столбцов, не трогая суммы строк: всё изменение вносится в
    строку 0, перекладывая массу из столбца 0 в столбец k. Остаток столбца 0 при
    этом обнуляется сам, потому что сумма остатков равна нулю (суммы марж совпали).
    """
    experts_count = len(values)
    if experts_count < 1:
        raise ValueError("нужен хотя бы один эксперт")
    if experts_count != len(column_sums):
        raise ValueError("число экспертов в маржах не совпадает")
    alternatives_count = len(values[0])
    for row in values:
        if len(row) != alternatives_count:
            raise ValueError("все строки должны быть одной длины")
    for column in column_sums:
        if len(column) != alternatives_count:
            raise ValueError("все столбцы должны быть одной длины")

    matrix: ShareMatrix = [
        [[0] * experts_count for _ in range(alternatives_count)] for _ in range(experts_count)
    ]
    for j in range(alternatives_count):
        rest_rows = [int(values[i][j]) for i in range(experts_count)]
        rest_columns = [int(column_sums[k][j]) for k in range(experts_count)]
        if sum(rest_rows) != sum(rest_columns):
            raise ValueError(
                f"маржи по альтернативе {j} не сходятся: "
                f"{sum(rest_rows)} != {sum(rest_columns)}"
            )

        k = 0
        for i in range(experts_count):
            matrix[i][j][k] += rest_rows[i]
            rest_columns[k] -= rest_rows[i]
            if rest_columns[k] == 0 and k + 1 < experts_count:
                k += 1

        for target in range(1, experts_count):
            remainder = rest_columns[target]
            if remainder == 0:
                continue
            matrix[0][j][target] += remainder
            matrix[0][j][0] -= remainder
            rest_columns[target] = 0
            # Столбец 0 теряет ровно столько же, сколько получает target, поэтому
            # его остаток РАСТЁТ на remainder. Без этой строки остаток остался бы
            # первоначальным и финальная проверка ниже ругалась бы на верный расчёт.
            rest_columns[0] += remainder
        if rest_columns[0] != 0:
            raise ValueError(
                f"остаток столбца 0 по альтернативе {j} не сошёлся: {rest_columns[0]}"
            )
    return matrix


def row_sums(matrix: ShareMatrix) -> list[list[int]]:
    """`values[i][j] = Σ_k s_{i,j,k}` — оценки, закодированные матрицей долей."""
    return [[sum(row) for row in alternative] for alternative in matrix]


def column_sums(matrix: ShareMatrix) -> list[list[int]]:
    """`A_k[j] = Σ_i s_{i,j,k}` — то, что слот k опубликовал бы открытым текстом."""
    experts_count = len(matrix)
    alternatives_count = len(matrix[0])
    return [
        [sum(matrix[i][j][k] for i in range(experts_count)) for j in range(alternatives_count)]
        for k in range(experts_count)
    ]


def totals_of(aggregates: Sequence[Sequence[int]]) -> list[int]:
    """`totals[j] = Σ_k A_k[j]` — публичный итог голосования по альтернативе j."""
    alternatives_count = len(aggregates[0])
    return [
        sum(int(aggregates[k][j]) for k in range(len(aggregates)))
        for j in range(alternatives_count)
    ]


def enumerate_value_vectors(
    total: int,
    experts_count: int,
    *,
    lower: int = -8,
    upper: int = 8,
    limit: int | None = None,
) -> Iterator[tuple[int, ...]]:
    """Все целочисленные векторы длины N с суммой `total` в границах [lower, upper].

    Последняя координата не перебирается, а выводится из суммы, поэтому перебор
    линеен по (upper-lower)^(N-1) и детерминирован: тот же набор кандидатов в
    том же порядке при каждом запуске, без множеств, порядок которых зависит от
    хэшей имён.
    """
    if experts_count < 1:
        raise ValueError("нужен хотя бы один эксперт")
    if lower > upper:
        raise ValueError("границы перебора перепутаны")
    free = experts_count - 1
    if free == 0:
        if lower <= total <= upper:
            yield (total,)
        return

    emitted = 0
    head = [lower] * free

    def recurse(depth: int, used: int) -> Iterator[tuple[int, ...]]:
        nonlocal emitted
        if depth == free:
            tail = total - used
            if not lower <= tail <= upper:
                return
            if limit is not None and emitted >= limit:
                return
            emitted += 1
            yield (*head[:free], tail)
            return
        for value in range(lower, upper + 1):
            if limit is not None and emitted >= limit:
                return
            head[depth] = value
            yield from recurse(depth + 1, used + value)

    yield from recurse(0, 0)


def alternative_vector(truth: Sequence[int], *, step: int = 1) -> tuple[int, ...] | None:
    """Другой вектор с той же суммой, что и `truth`, но не равный ему.

    Строится переносом `step` из последней координаты в первую, поэтому сумма
    сохраняется тождественно, а не «примерно». `None` означает, что сдвинуть
    нечего: на границах перебора такой альтернативы действительно нет, и врать
    тесту об этом не нужно.
    """
    if len(truth) < 2:
        return None
    shifted = list(truth)
    shifted[0] += step
    shifted[-1] -= step
    if shifted == list(truth):
        return None
    return tuple(shifted)


def participant_residual(total: int, own_value: int) -> int:
    """`Σ_{i≠k} v_{i,j}`, которое знает участник k: итог минус его собственное.

    Это НЕ атака на сервер, а граница модели, которую честно называет
    `MIN_EXPERTS = 3` в `app/models/lobbies.py`: при N = 2 остаток равен полному
    вектору единственного другого эксперта, и шифрование долей его не спасает.
    При N = 3 остаётся лишь сумма двух, а это не оценка ни одного из них.
    """
    return total - own_value


__all__ = [
    "ShareMatrix",
    "alternative_vector",
    "column_sums",
    "enumerate_value_vectors",
    "participant_residual",
    "row_sums",
    "share_matrix",
    "totals_of",
]
