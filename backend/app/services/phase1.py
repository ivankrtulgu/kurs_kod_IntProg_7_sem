"""Phase 1 staging: turn a submitted payload into rows the relay will store.

This is where "shape only" is enforced. Every rule here is about cardinality,
indexing and encoding. The function never decrypts, never interprets and never
sees a value -- it cannot, because ``s_{i,j,k}`` exists only inside a ciphertext
addressed to a slot whose private key this process does not hold.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass

from app.services.smpc import (
    ShareValidationError,
    expected_phase1_counts,
    validate_alt_index_coverage,
    validate_ciphertext,
    validate_recipient_set,
)

#: ``(alt_index, recipient_slot, ciphertext)`` as it arrives on the wire.
ShareRow = tuple[int, int, str]
#: ``(recipient_slot, ciphertext)`` for one share of the tie correction.
TieRow = tuple[int, str]


@dataclass(frozen=True, slots=True)
class StagedBlob:
    """One validated relay row, ready to insert."""

    recipient_slot: int
    alt_index: int | None
    is_tie: bool
    ciphertext: str


def stage_shares(
    shares: Sequence[ShareRow],
    t_shares: Sequence[TieRow],
    *,
    alternatives_count: int,
    experts_count: int,
    sender_slot: int,
    needs_ties: bool,
) -> list[StagedBlob]:
    """Validate one expert's whole phase-1 payload and return it in row order.

    The four independent checks, in the order they are cheapest to fail:

    1. **Cardinality** -- ``M * (N - 1)`` sealed shares and ``N - 1`` tie blobs.
       Strictly a consequence of the split: the expert keeps ``s_{i,i}`` locally,
       so exactly one share per value never travels.
    2. **Recipients** -- every slot in ``[0, N)`` except the sender's own, once.
    3. **Alternatives** -- every index in ``[0, M)`` once per recipient slot. With
       check 2 this pins ``(alt_index, recipient_slot)`` to a bijection onto the
       grid, which is strictly stronger than the length check: a duplicated pair
       and a missing one would cancel out in a count but cannot both survive this.
    4. **Encoding** -- every blob base64-decodes to at least an IV and a GCM tag,
       and stays inside the per-blob size bound.

    ``t_shares`` is only permitted for ``ranking_with_ties``; the caller checks
    that presence rule, because it has to answer 422 rather than 400 for it.
    """
    expected_shares, expected_ties = expected_phase1_counts(
        alternatives_count, experts_count, needs_ties
    )
    if len(shares) != expected_shares:
        raise ShareValidationError(
            f"shares must have exactly {expected_shares} entries ({alternatives_count}"
            f" alternatives x {experts_count - 1} recipients), got {len(shares)}"
        )
    if len(t_shares) != expected_ties:
        raise ShareValidationError(
            f"t_shares must have exactly {expected_ties} entries, got {len(t_shares)}"
        )
    # `t_shares` has no alternative dimension, so its recipients really are a
    # single group of N-1 distinct slots and `validate_recipient_set` is the right
    # check for it.
    #
    # `shares` must NOT be projected down to bare recipient_slots and passed here.
    # It is a FLAT list of M*(N-1) blobs, so every recipient legitimately appears
    # once per alternative; collapsing away `alt_index` makes a correct submission
    # look like it repeats a recipient, which rejected every lobby with M >= 2 --
    # that is, every lobby the schema permits. `validate_alt_index_coverage` below
    # is the correct check for the flat form: it compares the (alt, recipient)
    # pairs against the full cross product, which already rejects an unexpected
    # recipient, a duplicated pair, and a missing pair. Do not re-add a
    # recipient-only pre-check on `shares`.
    #
    # The t_shares check is conditional on `needs_ties`, and must stay that way.
    # For every voting type other than ranking_with_ties the cardinality check
    # above has already forced t_shares to be EMPTY, which is correct: there are
    # no indistinguishable alternatives, so there is no correction to carry.
    # Validating an empty group is not "trivially true" -- `validate_recipient_set`
    # demands the group be exactly N-1 distinct slots, so it reported the empty
    # payload as "t_shares is missing recipient_slot [1, 2]" and rejected the
    # ordinary ranking/scores/single_choice lobbies outright. An empty group is
    # legal precisely when ties are not needed, so skip the check in that case.
    if needs_ties:
        validate_recipient_set(
            (recipient for recipient, _ct in t_shares),
            experts_count,
            sender_slot,
            "t_shares",
        )
    validate_alt_index_coverage(
        [(alt, recipient) for alt, recipient, _ct in shares],
        alternatives_count,
        experts_count,
        sender_slot,
    )
    staged: list[StagedBlob] = []
    for position, (alt_index, recipient_slot, ciphertext) in enumerate(shares):
        staged.append(
            StagedBlob(
                recipient_slot=recipient_slot,
                alt_index=alt_index,
                is_tie=False,
                ciphertext=validate_ciphertext(ciphertext, f"shares[{position}].ciphertext"),
            )
        )
    for position, (recipient_slot, ciphertext) in enumerate(t_shares):
        staged.append(
            StagedBlob(
                recipient_slot=recipient_slot,
                alt_index=None,
                is_tie=True,
                ciphertext=validate_ciphertext(
                    ciphertext, f"t_shares[{position}].ciphertext"
                ),
            )
        )
    return staged


__all__ = ["ShareRow", "StagedBlob", "TieRow", "stage_shares"]
