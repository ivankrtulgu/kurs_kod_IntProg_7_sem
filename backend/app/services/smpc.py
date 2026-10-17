"""Secure aggregation: masked-value validation and per-slot summation.

The server in this design is a pure adder. Each expert adds pairwise masks to its
own vector before submitting, and the masks cancel when the server sums all the
rows -- so the only number the server ever computes is ``sum_i v_{i,j}``, the
group's total for alternative ``j``. Two properties follow, and they are the
whole point:

* the server never sees an unmasked ``v_{i,j}``, because it holds no ECDH secret
  from which a mask could be derived;
* one submission per expert is enough: there is no second phase and no inbox.

There is therefore no ``split_secret`` and no ciphertext on the wire any more.
Masking happens in the browser (frontend/src/smpc); the mathematics of the
ranking lives, unchanged, in ``app.services.aggregation``.

The bounds here are deliberately loose. A single mask is < 2^31 and an expert's
value is tiny (a rank, a score, a 0/1 vote), so one masked cell is well under
2^32; a full submission is bounded by ``MAX_MASKED_ABS`` with a wide margin. The
check exists to reject garbage and to cap what one authenticated participant can
store, not to prove the payload is a legal vote -- the server cannot and does
not try to.
"""

from __future__ import annotations

from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from typing import Final

#: Inclusive absolute bound for one masked cell. A sum of at most ~100 pairwise
#: masks each < 2^31 stays under 2^38, so 2^48 leaves a four-order-of-magnitude
#: margin while still refusing a plausible-looking but absurd payload.
MAX_MASKED_ABS: Final[int] = 1 << 48


class ShareValidationError(ValueError):
    """A submitted payload does not match the shape the lobby's protocol demands."""


# --------------------------------------------------------------------------- #
# Masked payload shape
# --------------------------------------------------------------------------- #


def _is_int(value: object) -> bool:
    """A real integer, and not a bool: ``True`` is a float-ish 1 in disguise and
    would smuggle a value the protocol never produced into the arithmetic."""
    return isinstance(value, int) and not isinstance(value, bool)


def validate_masked_values(values: object, alternatives_count: int) -> list[int]:
    """Check one expert's masked vector: length M, integers, inside the bound."""
    if alternatives_count < 1:
        raise ShareValidationError("alternatives_count must be >= 1")
    if not isinstance(values, (list, tuple)):
        raise ShareValidationError("values must be an array")
    if len(values) != alternatives_count:
        raise ShareValidationError(
            f"values must hold exactly {alternatives_count} entries, got {len(values)}"
        )
    checked: list[int] = []
    for position, value in enumerate(values):
        if not _is_int(value):
            raise ShareValidationError(f"values[{position}] must be an integer")
        if abs(int(value)) > MAX_MASKED_ABS:
            raise ShareValidationError(
                f"values[{position}] exceeds the ±{MAX_MASKED_ABS} bound"
            )
        checked.append(int(value))
    return checked


def validate_masked_tie(t_value: object, *, needs_ties: bool) -> int | None:
    """Check the masked tie correction.

    ``needs_ties`` is explicit because "no tie correction" and "a null tie
    correction" are different things and conflating them breaks real lobbies: a
    ``ranking`` lobby has no indistinguishable alternatives, so every expert
    legitimately sends ``t_value = null``, and demanding an integer there would
    refuse to score the lobby at all. Symmetrically, ``null`` is NOT quietly read
    as 0 when ties ARE expected -- that would let a lobby dodge the Kendall W
    correction -- and a non-null correction where none exists is refused too.

    Ties are expected for ``ranking_with_ties`` AND for ``scores``: the latter
    derives its ranking from its own scores, and equal scores there are genuine
    ties whose ``T_k`` must reach the same denominator. That is why the guard is
    the generic ``needs_ties`` and not a literal ``ranking_with_ties`` check.
    """
    if not needs_ties:
        if t_value is not None:
            raise ShareValidationError(
                "t_value must be null when the voting type has no ties"
            )
        return None
    if t_value is None:
        raise ShareValidationError(
            "t_value is required when the voting type carries a tie correction"
        )
    if not _is_int(t_value):
        raise ShareValidationError("t_value must be an integer")
    if abs(int(t_value)) > MAX_MASKED_ABS:
        raise ShareValidationError(f"t_value exceeds the ±{MAX_MASKED_ABS} bound")
    return int(t_value)


def validate_masked_ranks(
    rank_values: object, alternatives_count: int, *, needed: bool
) -> list[int] | None:
    """Check the masked rank channel that ``scores`` sends for Kendall W.

    Same presence rules as :func:`validate_masked_tie`, for the same reason: the
    channel is required for ``scores`` and forbidden everywhere else, and ``null``
    is never quietly read as "no ranks". The vector has the same shape as a value
    vector -- one masked cell per alternative -- so it reuses
    :func:`validate_masked_values` rather than duplicating the length/type/bound
    checks.
    """
    if not needed:
        if rank_values is not None:
            raise ShareValidationError(
                "rank_values must be null when the voting type has no rank channel"
            )
        return None
    if rank_values is None:
        raise ShareValidationError("rank_values is required for scores")
    return validate_masked_values(rank_values, alternatives_count)


@dataclass(frozen=True, slots=True)
class MaskedVote:
    """One expert's validated payload, ready to insert."""

    values: list[int]
    t_value: int | None
    #: The masked induced ranking, present only for ``scores``; ``None`` otherwise.
    rank_values: list[int] | None


def stage_masked_vote(
    values: object,
    t_value: object,
    *,
    alternatives_count: int,
    needs_ties: bool,
    rank_values: object = None,
    needs_rank_channel: bool = False,
) -> MaskedVote:
    """Validate a whole submission and return it in canonical form."""
    return MaskedVote(
        values=validate_masked_values(values, alternatives_count),
        t_value=validate_masked_tie(t_value, needs_ties=needs_ties),
        rank_values=validate_masked_ranks(
            rank_values, alternatives_count, needed=needs_rank_channel
        ),
    )


# --------------------------------------------------------------------------- #
# Summation
# --------------------------------------------------------------------------- #


def sum_masked_values(rows: Iterable[Sequence[object]], alternatives_count: int) -> list[int]:
    """``totals[j] = sum_i y_i[j] = sum_i v_i[j]``.

    The equality that makes this exact is the pairwise cancellation of the masks:
    every ``+m_{i,l}`` an expert added is cancelled by the ``-m_{i,l}`` its peer
    added, so the masks vanish from the sum and the group's true totals remain.
    """
    if alternatives_count < 1:
        raise ShareValidationError("alternatives_count must be >= 1")
    totals = [0] * alternatives_count
    for row_index, values in enumerate(rows):
        if not isinstance(values, (list, tuple)):
            raise ShareValidationError(f"values[{row_index}] must be an array")
        if len(values) != alternatives_count:
            raise ShareValidationError(
                f"values[{row_index}] must hold exactly {alternatives_count} "
                f"entries, got {len(values)}"
            )
        for position, value in enumerate(values):
            if not _is_int(value):
                raise ShareValidationError(
                    f"values[{row_index}][{position}] must be an integer"
                )
            totals[position] += int(value)
    return totals


def sum_masked_ties(values: Iterable[object], *, needs_ties: bool) -> int:
    """``sum(T_i)`` from the masked tie corrections, with the same cancellation.

    Same presence rules as :func:`validate_masked_tie`, restated for the read
    path: a hand-edited row must not be able to slip a null into a tied lobby's
    Kendall W denominator or a phantom correction into an untied one.
    """
    if not needs_ties:
        for position, value in enumerate(values):
            if value is not None:
                raise ShareValidationError(
                    f"t_value[{position}] must be null when the voting type has no ties"
                )
        return 0
    total = 0
    for position, value in enumerate(values):
        if value is None:
            raise ShareValidationError(f"t_value[{position}] is null")
        if not _is_int(value):
            raise ShareValidationError(f"t_value[{position}] must be an integer")
        total += int(value)
    return total


def sum_masked_ranks(
    rows: Iterable[object], alternatives_count: int, *, needs_rank_channel: bool
) -> list[int]:
    """``R_j = sum_i rank_i[j]`` from the masked rank channel, with cancellation.

    Same presence rules as :func:`validate_masked_ranks`, restated for the read
    path: a hand-edited row must not be able to slip a missing rank channel into a
    ``scores`` lobby's Kendall W, nor a phantom one into a lobby that has none.
    """
    if not needs_rank_channel:
        for position, row in enumerate(rows):
            if row is not None:
                raise ShareValidationError(
                    f"rank_values[{position}] must be null when the voting type "
                    "has no rank channel"
                )
        return [0] * alternatives_count
    totals = [0] * alternatives_count
    for position, row in enumerate(rows):
        if row is None:
            raise ShareValidationError(f"rank_values[{position}] is null")
        values = json_int_list(row, alternatives_count, f"rank_values[{position}]")
        for index, value in enumerate(values):
            totals[index] += value
    return totals


def json_int_list(raw: object, expected_length: int, label: str) -> list[int]:
    """Re-read a JSONB array of integers, rejecting anything else.

    The write path already validated the value with Pydantic, so this exists for
    the read path: a row written by an older build, or edited by hand, must not be
    able to smuggle a float or a string into the arithmetic.
    """
    if not isinstance(raw, (list, tuple)):
        raise ShareValidationError(f"{label} must be a JSON array")
    if len(raw) != expected_length:
        raise ShareValidationError(
            f"{label} must hold exactly {expected_length} entries, got {len(raw)}"
        )
    values: list[int] = []
    for position, value in enumerate(raw):
        if not _is_int(value):
            raise ShareValidationError(f"{label}[{position}] must be an integer")
        values.append(int(value))
    return values


__all__ = [
    "MAX_MASKED_ABS",
    "MaskedVote",
    "ShareValidationError",
    "json_int_list",
    "stage_masked_vote",
    "sum_masked_ranks",
    "sum_masked_ties",
    "sum_masked_values",
    "validate_masked_ranks",
    "validate_masked_tie",
    "validate_masked_values",
]
