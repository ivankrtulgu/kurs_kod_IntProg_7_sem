"""Pure-function tests for the aggregation math. No database involved."""

from __future__ import annotations

import pytest

from app.services.aggregation import (
    TotalsInvariantError,
    borda_scores,
    build_ranking,
    carries_tie_correction,
    direction_for,
    has_ties,
    is_ranking,
    kendall_w,
    largest_remainder_ranks,
    methods_for,
    sum_values,
    tie_correction,
    uses_rank_channel,
    validate_totals,
)

# --------------------------------------------------------------------------- #
# Section 4.1 -- universal sum, for all four voting types
# --------------------------------------------------------------------------- #


def test_sum_of_ranks_when_experts_agree_on_a_ranking() -> None:
    # Given three experts who each rank A < B < C
    rows = [[1, 2, 3], [1, 2, 3], [1, 2, 3]]
    # When the shares are summed
    totals = sum_values(rows)
    # Then R_j = N * r_ij for every alternative
    assert totals == [3, 6, 9]


def test_sum_of_scores_when_experts_grade_on_a_scale() -> None:
    # Given three experts scoring A/B/C in [1, 10]
    rows = [[10, 7, 1], [8, 9, 3], [9, 5, 2]]
    # When summed
    totals = sum_values(rows)
    # Then the totals are the per-alternative score sums
    assert totals == [27, 21, 6]


def test_sum_counts_votes_when_the_type_is_single_choice() -> None:
    # Given three experts, each picking exactly one alternative (1/0 indicators)
    rows = [[1, 0, 0], [0, 1, 0], [1, 0, 0]]
    # When summed
    totals = sum_values(rows)
    # Then the totals are vote counts
    assert totals == [2, 1, 0]


def test_sum_of_standardised_ranks_when_experts_tie_alternatives() -> None:
    # Given two experts using Largest-Remainder integer ranks with one tie
    rows = [[2, 1, 3], [1, 3, 2]]
    # When summed
    totals = sum_values(rows)
    # Then the totals are rank sums that still respect the sum invariant per expert
    assert totals == [3, 4, 5]
    assert all(sum(row) == 6 for row in rows)


def test_sum_of_empty_input_is_an_empty_list() -> None:
    # Given no experts have submitted yet
    # When summing
    assert sum_values([]) == []


# --------------------------------------------------------------------------- #
# Section 4.6 -- Borda
# --------------------------------------------------------------------------- #


def test_borda_matches_the_contract_reference_case() -> None:
    # Given N=3, n=4 with every expert ranking (1, 2, 3, 4), so R = (3, 6, 9, 12)
    totals = [3, 6, 9, 12]
    # When Borda is applied, s_j = N*n - R_j
    scores = borda_scores(totals, experts_count=3, alternatives_count=4)
    # Then s = 12 - R = (9, 6, 3, 0) and the best rank-1 alternative wins
    assert scores == [9, 6, 3, 0]
    assert scores.index(max(scores)) == 0


def test_borda_is_the_reverse_order_of_the_rank_sum() -> None:
    # Given any totals
    totals = [10, 4, 7]
    # When Borda is applied
    scores = borda_scores(totals, experts_count=2, alternatives_count=3)
    # Then larger rank sums become smaller Borda scores
    assert scores == [6 - 10, 6 - 4, 6 - 7]
    assert scores[1] > scores[2] > scores[0]


def test_borda_rejects_a_mismatched_length() -> None:
    # Given fewer totals than alternatives
    # When Borda is applied
    with pytest.raises(ValueError):
        borda_scores([1, 2], experts_count=2, alternatives_count=3)


def test_borda_rejects_zero_experts() -> None:
    # Given no experts
    # When Borda is applied
    with pytest.raises(ValueError):
        borda_scores([1, 2], experts_count=0, alternatives_count=2)


# --------------------------------------------------------------------------- #
# Section 4.3 -- tie correction
# --------------------------------------------------------------------------- #


def test_tie_correction_of_a_known_group_size() -> None:
    # Given one group of 3 indistinguishable alternatives
    # When T_k = t^3 - t is computed
    assert tie_correction([3]) == 27 - 3


def test_tie_correction_sums_over_every_group() -> None:
    # Given groups of 2, 3 and 1 alternatives
    # When they are combined
    total = tie_correction([2, 3, 1])
    # Then 8-2 + 27-3 + 1-1 = 30
    assert total == 30


def test_tie_correction_ignores_singletons() -> None:
    # Given every alternative is in its own group
    # When the correction is computed it is zero
    assert tie_correction([1, 1, 1, 1]) == 0


def test_tie_correction_is_never_negative() -> None:
    # Given only singleton and grouped alternatives
    # When many random group sizes are evaluated, T_k >= 0 always holds
    for size in range(1, 21):
        assert tie_correction([size]) >= 0


def test_tie_correction_rejects_a_zero_sized_group() -> None:
    # Given a degenerate group
    # When the correction is computed
    with pytest.raises(ValueError):
        tie_correction([0])


# --------------------------------------------------------------------------- #
# Section 4.4 -- Kendall W, all four reference cases
# --------------------------------------------------------------------------- #


def test_kendall_w_is_one_on_total_agreement() -> None:
    # Given N=3, n=3, all experts rank (1, 2, 3) so R=(3,6,9), c=6, S=18
    # and the denominator is 9*24 = 216
    # When W = 12S / denominator
    result = kendall_w([3, 6, 9], experts_count=3, alternatives_count=3, tie_correction_sum=0)
    # Then W = 216/216 = 1.0
    assert result == 1.0


def test_kendall_w_is_zero_on_a_full_cycle() -> None:
    # Given N=3, n=3 with rankings (1,2,3), (2,3,1), (3,1,2) so R=(6,6,6) and S=0
    # When W is computed
    result = kendall_w([6, 6, 6], experts_count=3, alternatives_count=3, tie_correction_sum=0)
    # Then W = 0.0
    assert result == 0.0


def test_kendall_w_is_one_on_total_agreement_with_a_tie() -> None:
    # Given N=2, n=3, both experts give (1.5, 1.5, 3) so R=(3,3,6), c=4, S=6
    # and sum(T_k)=12, giving a denominator of 4*24 - 2*12 = 72
    # When W is computed
    result = kendall_w([3, 3, 6], experts_count=2, alternatives_count=3, tie_correction_sum=12)
    # Then W = 72/72 = 1.0
    assert result == 1.0


def test_kendall_w_is_undefined_when_the_denominator_is_zero() -> None:
    # Given N=2, n=2 with every alternative tied, so the denominator is
    # 4*(8-2) - 2*12 = 0
    # When W is computed
    result = kendall_w([2, 2], experts_count=2, alternatives_count=2, tie_correction_sum=12)
    # Then W is undefined, not an exception and not a division by zero
    assert result is None


# --------------------------------------------------------------------------- #
# Section 4.4 -- guards and the [0, 1] range
# --------------------------------------------------------------------------- #


def test_kendall_w_is_undefined_for_a_single_expert() -> None:
    # Given exactly one expert, whose totals trivially sit at the mean
    # When W is computed
    result = kendall_w([1, 2, 3], experts_count=1, alternatives_count=3, tie_correction_sum=0)
    # Then W is undefined
    assert result is None


def test_kendall_w_rejects_totals_of_the_wrong_length() -> None:
    # Given two totals for three alternatives
    # When W is computed
    with pytest.raises(ValueError):
        kendall_w([1, 2], experts_count=2, alternatives_count=3, tie_correction_sum=0)


def test_kendall_w_is_undefined_for_a_single_alternative() -> None:
    # Given n=1, where n**3 - n is 0 and no ties are possible
    # When W is computed
    result = kendall_w([3], experts_count=3, alternatives_count=1, tie_correction_sum=0)
    # Then the denominator is zero and W is undefined
    assert result is None


@pytest.mark.parametrize("experts_count", [2, 3, 5, 8])
@pytest.mark.parametrize("alternatives_count", [2, 3, 4, 6, 9])
def test_kendall_w_always_lands_inside_the_unit_interval(experts_count: int, alternatives_count: int) -> None:
    # Given every possible strict permutation-style total for N experts and n
    # alternatives (a permutation repeated experts_count times, so total agreement)
    base = list(range(1, alternatives_count + 1))
    totals = [value * experts_count for value in base]
    # When W is computed
    result = kendall_w(totals, experts_count, alternatives_count, tie_correction_sum=0)
    # Then the coefficient is inside [0, 1]
    assert result is not None
    assert 0.0 <= result <= 1.0


def test_kendall_w_is_rounded_to_six_decimals() -> None:
    # Given a ranking with a fractional coefficient
    # When W is computed
    result = kendall_w([1, 2, 3], experts_count=2, alternatives_count=3, tie_correction_sum=0)
    # Then the value carries at most six decimal places
    assert result is not None
    assert result == round(result, 6)


# --------------------------------------------------------------------------- #
# Section 4.7 / D3 -- direction and final order
# --------------------------------------------------------------------------- #


def test_direction_prefers_the_lower_total_for_ranking() -> None:
    # Given the two ranking voting types
    # When the direction is looked up
    assert direction_for("ranking") == "lower_better"
    assert direction_for("ranking_with_ties") == "lower_better"


def test_direction_prefers_the_higher_total_for_scores_and_choice() -> None:
    # Given the two non-ranking voting types
    # When the direction is looked up
    assert direction_for("scores") == "higher_better"
    assert direction_for("single_choice") == "higher_better"


def test_direction_rejects_an_unknown_voting_type() -> None:
    # Given a voting type outside the contract's four
    # When the direction is looked up
    with pytest.raises(ValueError):
        direction_for("pairwise")


def test_ranking_sorts_ascending_when_lower_is_better() -> None:
    # Given totals where the smallest rank sum belongs to the third alternative
    totals = [9, 6, 3]
    borda = borda_scores(totals, experts_count=3, alternatives_count=3)
    # When the final order is built for a ranking type
    ranking = build_ranking(totals, borda, "lower_better")
    # Then the best alternative comes first with position 1
    assert [(entry["index"], entry["position"]) for entry in ranking] == [(2, 1), (1, 2), (0, 3)]
    assert ranking[0]["total"] == 3


def test_ranking_sorts_descending_when_higher_is_better() -> None:
    # Given vote counts where the most-voted alternative is the last one
    totals = [1, 3, 2]
    # When the final order is built for a single_choice type
    ranking = build_ranking(totals, None, "higher_better")
    # Then the most-voted alternative comes first and borda stays null
    assert [entry["index"] for entry in ranking] == [1, 2, 0]
    assert all(entry["borda"] is None for entry in ranking)


def test_ranking_breaks_ties_by_ascending_index() -> None:
    # Given three alternatives with identical totals
    totals = [7, 7, 7]
    # When the final order is built the result must be deterministic
    ranking = build_ranking(totals, None, "lower_better")
    # Then the alternatives keep their index order
    assert [entry["index"] for entry in ranking] == [0, 1, 2]
    assert [entry["position"] for entry in ranking] == [1, 2, 3]


def test_ranking_rejects_borda_of_a_different_length() -> None:
    # Given two Borda scores for three totals
    # When the final order is built
    with pytest.raises(ValueError):
        build_ranking([1, 2, 3], [1, 2], "lower_better")


# --------------------------------------------------------------------------- #
# Method selection
# --------------------------------------------------------------------------- #


def test_ranking_types_expose_all_three_methods() -> None:
    # Given a strict ranking and a ranking with ties
    # When the method list is built
    assert methods_for("ranking") == ["sum", "borda", "kendall_w"]
    assert methods_for("ranking_with_ties") == ["sum", "borda", "kendall_w"]


def test_scores_expose_the_sum_and_concordance_but_not_borda() -> None:
    # Given a score scale
    # When the method list is built, W applies (from the rank channel) but not
    # Borda: Borda is a function of rank sums, and the published totals for scores
    # are score sums.
    assert methods_for("scores") == ["sum", "kendall_w"]
    assert not is_ranking("scores")


def test_single_choice_exposes_only_the_sum() -> None:
    # Given a single-choice ballot
    # When the method list is built, neither Borda nor W applies: every expert's
    # induced ranking has the same shape, so W would collapse to a vote
    # concentration index and stop measuring agreement between orderings.
    assert methods_for("single_choice") == ["sum"]
    assert not is_ranking("single_choice")


def test_only_scores_uses_the_rank_channel() -> None:
    # The second masked channel (the induced ranking) exists for `scores` alone:
    # `ranking*` already carry their ranking in `values`, and `single_choice` has
    # no meaningful induced ranking to send.
    assert uses_rank_channel("scores")
    assert not uses_rank_channel("ranking")
    assert not uses_rank_channel("ranking_with_ties")
    assert not uses_rank_channel("single_choice")


def test_tie_correction_is_carried_by_ties_and_by_scores() -> None:
    # T_k is meaningful wherever ties exist in the vector that reaches the server:
    # `ranking_with_ties` sends it directly, `scores` derives it from equal scores.
    assert carries_tie_correction("ranking_with_ties")
    assert carries_tie_correction("scores")
    # `ranking` has no ties at all, and `single_choice` has no rank channel.
    assert not carries_tie_correction("ranking")
    assert not carries_tie_correction("single_choice")


def test_being_a_ranking_type_is_not_the_same_as_having_ties() -> None:
    # `ranking` and `ranking_with_ties` are BOTH ranking types -- that is what makes
    # Borda and Kendall W apply to them -- but only the second one carries a T_k.
    # The two questions need two predicates, and answering the second with the first
    # is not a stylistic slip: it is what broke phase 1 twice (an empty t_shares and
    # a null t_aggregate are both legitimate for `ranking`, and both were rejected)
    # and what broke result scoring a third time. Pinned here so the distinction has
    # a name and a test of its own.
    assert is_ranking("ranking")
    assert is_ranking("ranking_with_ties")
    assert not has_ties("ranking")
    assert has_ties("ranking_with_ties")
    # The non-ranking types have no ties either, and no correction to carry.
    assert not has_ties("scores")
    assert not has_ties("single_choice")


# --------------------------------------------------------------------------- #
# Section 4.5 -- Largest-Remainder rounding of half ranks
# --------------------------------------------------------------------------- #


def test_largest_remainder_keeps_a_perfect_ranking_untouched() -> None:
    # Given exact ranks 1..4 with no fractional parts
    # When they are rounded by the Largest-Remainder rule
    assert largest_remainder_ranks([1.0, 2.0, 3.0, 4.0]) == [1, 2, 3, 4]


def test_largest_remainder_keeps_the_total_at_n_n_plus_one_over_two() -> None:
    # Given a group of three tied alternatives occupying places 1..3, so the
    # exact standardised rank is 1 + (3-1)/2 = 2 for all of them
    # When they are rounded
    rounded = largest_remainder_ranks([2.0, 2.0, 2.0])
    # Then the expert's rank sum is exactly n(n+1)/2 = 6
    assert rounded == [2, 2, 2]
    assert sum(rounded) == 6


def test_largest_remainder_balances_a_pair_of_halves() -> None:
    # Given exact ranks 1.5, 1.5, 3 for n=3 (a tie for first place)
    # When they are rounded
    rounded = largest_remainder_ranks([1.5, 1.5, 3.0])
    # Then the sum is exactly 6 and every value is within 0.5 of its exact rank
    assert sum(rounded) == 6
    for got, exact in zip(rounded, [1.5, 1.5, 3.0], strict=True):
        assert abs(got - exact) <= 0.5


@pytest.mark.parametrize("n", [2, 3, 4, 5, 8, 13, 20])
def test_largest_remainder_always_preserves_the_expert_rank_sum(n: int) -> None:
    # Given a strict ranking of n alternatives with random ties merged in
    exact = [float(value) for value in range(1, n + 1)]
    for start in range(0, n, 2):
        # When consecutive alternatives are declared indistinguishable
        group = exact[start : start + 2]
        if len(group) == 2:
            midpoint = (group[0] + group[1]) / 2
            exact[start] = midpoint
            exact[start + 1] = midpoint
    # When Largest-Remainder rounding runs
    rounded = largest_remainder_ranks(exact)
    # Then the sum is exactly n(n+1)/2 and the error per entry is at most 0.5
    assert sum(rounded) == n * (n + 1) // 2
    for got, want in zip(rounded, exact, strict=True):
        assert abs(got - want) <= 0.5


# --------------------------------------------------------------------------- #
# Totals invariants -- the guard that refuses to save a nonsensical result
# --------------------------------------------------------------------------- #


def test_ranking_totals_must_add_up_to_n_times_m_ranks() -> None:
    # Given three experts ranking three alternatives strictly
    # 1+2+3 = 6 per expert, so 18 across the group
    validate_totals([3, 6, 9], "ranking", experts_count=3, alternatives_count=3)
    # When one share was dropped or double-counted, the total moves
    with pytest.raises(TotalsInvariantError) as dropped:
        validate_totals([3, 4, 7], "ranking", experts_count=3, alternatives_count=3)
    assert dropped.value.invariant == "ranking_total_sum"
    assert dropped.value.kind == "impossible"


def test_ties_do_not_relax_the_sum_invariant() -> None:
    # A tie group is announced by T_k, not by repeating a rank. The transmitted
    # vector is a permutation of 1..M, so the fixed total STILL holds for
    # ranking_with_ties -- this is the whole reason the guard is not narrowed there.
    validate_totals(
        [3, 6, 9], "ranking_with_ties", experts_count=3, alternatives_count=3
    )
    with pytest.raises(TotalsInvariantError) as broken:
        validate_totals(
            [3, 4, 7], "ranking_with_ties", experts_count=3, alternatives_count=3
        )
    assert broken.value.invariant == "ranking_total_sum"
    # And the integerization that makes this true is sum-preserving. Note it is NOT
    # always a permutation of 1..M: when every alternative is tied, [2.5,2.5,2.5]
    # rounds to [2,2,2], which repeats a value and still sums to 6. The invariant
    # relies on the sum, never on the permutation, which is why a test may not
    # assert permutation-ness as a proxy for it.
    for exact in ([1.5, 1.5, 3.0], [1.0, 2.0, 3.0], [2.5, 2.5, 2.5]):
        assert sum(largest_remainder_ranks(exact)) == 6
    for exact in ([1.5, 1.5, 3.0], [1.0, 2.0, 3.0]):
        assert sorted(largest_remainder_ranks(exact)) == [1, 2, 3]


def test_single_choice_totals_must_equal_the_number_of_experts() -> None:
    validate_totals([2, 1, 0], "single_choice", experts_count=3, alternatives_count=3)
    with pytest.raises(TotalsInvariantError) as impossible:
        validate_totals([3, 1, 0], "single_choice", experts_count=3, alternatives_count=3)
    assert impossible.value.invariant == "single_choice_total_sum"


def test_scores_totals_are_checked_per_column_against_the_stored_scale() -> None:
    # Given a 1..5 scale and three experts, each column total lies in [3, 15]
    validate_totals(
        [3, 15, 9],
        "scores",
        experts_count=3,
        alternatives_count=3,
        score_min=1,
        score_max=5,
    )
    with pytest.raises(TotalsInvariantError) as out_of_range:
        validate_totals(
            [3, 16, 9],
            "scores",
            experts_count=3,
            alternatives_count=3,
            score_min=1,
            score_max=5,
        )
    assert out_of_range.value.invariant == "score_column_range"


def test_scores_without_a_stored_scale_are_refused_as_unverifiable() -> None:
    # A missing scale is a server-side data defect, NOT proof of a bad expert, so
    # the kind must be "unverifiable" rather than "impossible" -- the distinction is
    # the difference between blaming a participant and blaming ourselves.
    with pytest.raises(TotalsInvariantError) as no_scale:
        validate_totals([3, 9, 9], "scores", experts_count=3, alternatives_count=3)
    assert no_scale.value.invariant == "score_bounds_configured"
    assert no_scale.value.kind == "unverifiable"


def test_largest_remainder_rejects_exact_values_that_do_not_balance() -> None:
    # Given exact ranks that do not sum to n(n+1)/2
    # When rounding is attempted
    with pytest.raises(ValueError):
        largest_remainder_ranks([1.0, 2.0, 9.0])


def test_largest_remainder_rejects_an_empty_ranking() -> None:
    # Given no alternatives at all
    # When rounding is attempted
    with pytest.raises(ValueError):
        largest_remainder_ranks([])
