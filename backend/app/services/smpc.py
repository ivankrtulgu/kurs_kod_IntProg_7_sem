"""Encrypted share relay: ciphertext shape validation and per-slot summation.

The server in this design is a courier, not a participant. It routes blobs it
cannot open and then adds up the plaintext *sums* that each slot publishes after
decrypting its own inbox. Two properties follow, and they are the whole point:

* the server holds no private key, so it cannot decrypt a single ``s_{i,j,k}``;
* the only plaintext it ever sees is ``A_k[j] = sum_i s_{i,j,k}``, a sum over
  experts -- not an expert's value.

There is therefore no ``split_secret`` and no server-side aggregation of shares
any more. Splitting happens in the browser (frontend/src/smpc); the mathematics
of the ranking lives, unchanged, in ``app.services.aggregation``.
"""

from __future__ import annotations

import base64
import binascii
from collections.abc import Iterable, Sequence
from typing import Final

#: AES-GCM wire format is base64(iv(12) || ciphertext+tag), and the GCM tag alone
#: is 16 bytes. A blob that cannot hold both is not a blob this protocol could
#: ever have produced, so it is refused before it reaches the database.
GCM_IV_BYTES: Final[int] = 12
GCM_TAG_BYTES: Final[int] = 16
MIN_CIPHERTEXT_BYTES: Final[int] = GCM_IV_BYTES + GCM_TAG_BYTES

#: DoS bound, stated explicitly as the spec requires. One blob seals a single
#: integer share, whose plaintext is at most ~8 bytes under the [-1e9, 1e9] split,
#: so the realistic ceiling is 28 + 8 = 36 decoded bytes. 512 leaves a 14x margin
#: for a future larger share or AAD while still capping what one authenticated
#: participant can make the server store: 380 blobs * ~688 base64 chars ~= 256 KB
#: per submission at the protocol maximum (N = M = 20).
MAX_CIPHERTEXT_BYTES: Final[int] = 512
#: base64 is 4 characters per 3 bytes, rounded up, plus slack for whitespace-free
#: padding variance across encoders.
MAX_CIPHERTEXT_BASE64: Final[int] = 4 * ((MAX_CIPHERTEXT_BYTES + 2) // 3) + 4


class ShareValidationError(ValueError):
    """A submitted payload does not match the shape the lobby's protocol demands."""


# --------------------------------------------------------------------------- #
# Ciphertext shape
# --------------------------------------------------------------------------- #


def validate_ciphertext(ciphertext: object, label: str) -> str:
    """Base64-decode ``ciphertext`` to prove it is a well-formed blob, then hand
    the original string back.

    The decode is a *shape* check, not an attack: the server has no private key,
    so it could not read the plaintext even if it wanted to. The value is stored
    exactly as received, byte for byte, so what the recipient decrypts is what the
    sender sealed.
    """
    if not isinstance(ciphertext, str):
        raise ShareValidationError(f"{label} must be a base64 string")
    if len(ciphertext) > MAX_CIPHERTEXT_BASE64:
        raise ShareValidationError(
            f"{label} exceeds the {MAX_CIPHERTEXT_BASE64}-character limit"
        )
    try:
        decoded = base64.b64decode(ciphertext, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ShareValidationError(f"{label} is not valid base64") from exc
    if len(decoded) < MIN_CIPHERTEXT_BYTES:
        raise ShareValidationError(
            f"{label} decodes to {len(decoded)} bytes, "
            f"below the {GCM_IV_BYTES}-byte IV plus {GCM_TAG_BYTES}-byte tag minimum"
        )
    if len(decoded) > MAX_CIPHERTEXT_BYTES:
        raise ShareValidationError(
            f"{label} decodes to {len(decoded)} bytes, above the "
            f"{MAX_CIPHERTEXT_BYTES}-byte limit"
        )
    return ciphertext


# --------------------------------------------------------------------------- #
# Phase 1 payload shape
# --------------------------------------------------------------------------- #


def expected_phase1_counts(
    alternatives_count: int, experts_count: int, needs_ties: bool
) -> tuple[int, int]:
    """``(share blobs, tie blobs)`` one expert must upload.

    Each value is split into ``N`` shares of which the expert keeps one, so exactly
    ``M * (N - 1)`` sealed blobs travel and ``N - 1`` travel for ``T_k`` -- and
    neither is zero only when the group is a single expert.
    """
    if alternatives_count < 1:
        raise ShareValidationError("alternatives_count must be >= 1")
    if experts_count < 1:
        raise ShareValidationError("experts_count must be >= 1")
    travelling = alternatives_count * (experts_count - 1)
    return travelling, (experts_count - 1 if needs_ties else 0)


def _expected_recipients(experts_count: int, sender_slot: int) -> set[int]:
    """Every slot except the sender's own -- the sender keeps its own share."""
    if not 0 <= sender_slot < experts_count:
        raise ShareValidationError(f"sender slot {sender_slot} is out of range")
    return set(range(experts_count)) - {sender_slot}


def validate_recipient_set(
    recipients: Iterable[object], experts_count: int, sender_slot: int, label: str
) -> None:
    """Each slot in ``[0, N)`` except the sender's own must appear exactly once."""
    expected = _expected_recipients(experts_count, sender_slot)
    seen: set[int] = set()
    for position, recipient in enumerate(recipients):
        if not isinstance(recipient, int) or isinstance(recipient, bool):
            raise ShareValidationError(f"{label}[{position}].recipient_slot must be an integer")
        if recipient not in expected:
            raise ShareValidationError(
                f"{label}[{position}].recipient_slot {recipient} is not one of "
                f"{sorted(expected)}"
            )
        if recipient in seen:
            raise ShareValidationError(f"{label} repeats recipient_slot {recipient}")
        seen.add(recipient)
    if seen != expected:
        missing = sorted(expected - seen)
        raise ShareValidationError(f"{label} is missing recipient_slot {missing}")


def validate_alt_index_coverage(
    pairs: Sequence[tuple[object, object]],
    alternatives_count: int,
    experts_count: int,
    sender_slot: int,
    label: str = "shares",
) -> None:
    """``(alt_index, recipient_slot)`` must be a bijection onto the whole grid.

    Set equality against ``{0..M-1} x recipients`` is the check that actually
    pins the payload, and it is strictly stronger than the two marginal ones:
    a payload holding ``(0, 1)`` twice and ``(0, 2)`` missing has the right
    length, the right recipient multiset and the right alternative multiset,
    yet the expert's value for alternative 0 would never reach slot 2 while slot
    1 decrypts it twice -- the total would still add up, so no later stage would
    notice, and one alternative would silently aggregate over a smaller group.
    Comparing the pair *set* closes that hole, at the cost of a grid of at most
    20x19 = 380 entries.
    """
    expected_recipients = _expected_recipients(experts_count, sender_slot)
    seen: set[tuple[int, int]] = set()
    for position, (raw_alt, raw_recipient) in enumerate(pairs):
        if not isinstance(raw_alt, int) or isinstance(raw_alt, bool):
            raise ShareValidationError(f"{label}[{position}].alt_index must be an integer")
        if not isinstance(raw_recipient, int) or isinstance(raw_recipient, bool):
            raise ShareValidationError(
                f"{label}[{position}].recipient_slot must be an integer"
            )
        if not 0 <= raw_alt < alternatives_count:
            raise ShareValidationError(
                f"{label}[{position}].alt_index {raw_alt} is out of range "
                f"[0, {alternatives_count})"
            )
        if raw_recipient not in expected_recipients:
            raise ShareValidationError(
                f"{label}[{position}].recipient_slot {raw_recipient} is not one of "
                f"{sorted(expected_recipients)}"
            )
        pair = (raw_alt, raw_recipient)
        if pair in seen:
            raise ShareValidationError(
                f"{label} repeats the (alt_index, recipient_slot) pair {pair}"
            )
        seen.add(pair)
    expected_pairs = {
        (alt_index, recipient)
        for alt_index in range(alternatives_count)
        for recipient in expected_recipients
    }
    if seen != expected_pairs:
        missing = sorted(expected_pairs - seen)
        raise ShareValidationError(
            f"{label} must carry every (alt_index, recipient_slot) pair exactly once; "
            f"missing {missing[:8]}{'...' if len(missing) > 8 else ''}"
        )


# --------------------------------------------------------------------------- #
# Phase 2 aggregation
# --------------------------------------------------------------------------- #


def sum_slot_aggregates(
    rows: Iterable[Sequence[object]], alternatives_count: int
) -> list[int]:
    """``totals[j] = sum_k A_k[j]``, i.e. the group's totals for every alternative.

    The equality that makes this exact is associativity of the additive split::

        sum_k A_k[j] = sum_k sum_i s_{i,j,k} = sum_i (sum_k s_{i,j,k}) = sum_i v_{i,j}

    The server can do this sum because it never saw a share: each row is a
    published per-slot partial aggregate, and every term of the inner sum was
    sealed to the slot that decrypted it.
    """
    if alternatives_count < 1:
        raise ShareValidationError("alternatives_count must be >= 1")
    totals = [0] * alternatives_count
    for row_index, aggregates in enumerate(rows):
        if not isinstance(aggregates, (list, tuple)):
            raise ShareValidationError(f"slot_aggregates[{row_index}] must be an array")
        if len(aggregates) != alternatives_count:
            raise ShareValidationError(
                f"slot_aggregates[{row_index}] must hold exactly {alternatives_count} "
                f"entries, got {len(aggregates)}"
            )
        for position, value in enumerate(aggregates):
            if not isinstance(value, int) or isinstance(value, bool):
                raise ShareValidationError(
                    f"slot_aggregates[{row_index}][{position}] must be an integer"
                )
            totals[position] += int(value)
    return totals


def sum_tie_aggregates(rows: Iterable[object], *, needs_ties: bool) -> int:
    """``sum(T_k)`` from the slots' published tie aggregates.

    Every slot contributes the same additive quantity it computed for its own
    ``A_k[tie]``, so the grand total equals the sum of the experts' raw
    corrections -- the input Kendall W needs, with no expert's ``T_k`` exposed.

    ``needs_ties`` is explicit because "no tie aggregate" and "a null tie
    aggregate" are different things, and conflating them breaks real lobbies:
    a ``ranking`` lobby has no indistinguishable alternatives, so every slot
    legitimately publishes ``t_aggregate = NULL``, and demanding an integer
    there refused to score the lobby at all. Symmetrically, ``None`` is NOT
    quietly read as 0 when ties ARE expected -- that would let a lobby dodge the
    Kendall W correction by publishing nulls, so a null in that case is still
    an error. And a non-null aggregate where no ties exist is refused too,
    rather than being silently summed into a correction nobody asked for.
    """
    if not needs_ties:
        for position, value in enumerate(rows):
            if value is not None:
                raise ShareValidationError(
                    f"slot_aggregates[{position}].t_aggregate must be null when the "
                    "voting type has no ties"
                )
        return 0
    total = 0
    for position, value in enumerate(rows):
        if value is None:
            raise ShareValidationError(f"slot_aggregates[{position}].t_aggregate is null")
        if not isinstance(value, int) or isinstance(value, bool):
            raise ShareValidationError(
                f"slot_aggregates[{position}].t_aggregate must be an integer"
            )
        total += int(value)
    return total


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
        if not isinstance(value, int) or isinstance(value, bool):
            raise ShareValidationError(f"{label}[{position}] must be an integer")
        values.append(int(value))
    return values


__all__ = [
    "GCM_IV_BYTES",
    "GCM_TAG_BYTES",
    "MAX_CIPHERTEXT_BASE64",
    "MAX_CIPHERTEXT_BYTES",
    "MIN_CIPHERTEXT_BYTES",
    "ShareValidationError",
    "expected_phase1_counts",
    "json_int_list",
    "sum_slot_aggregates",
    "sum_tie_aggregates",
    "validate_alt_index_coverage",
    "validate_ciphertext",
    "validate_recipient_set",
]
