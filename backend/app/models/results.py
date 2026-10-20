"""Pydantic v2 schemas for the results and audit endpoints."""

from __future__ import annotations

from datetime import datetime
from typing import Literal

from pydantic import BaseModel

from app.models.lobbies import VotingType
from app.services.aggregation import Direction, Method


class RankingItem(BaseModel):
    index: int
    name: str
    total: float
    borda: float | None
    position: int


class Results(BaseModel):
    lobby_id: int
    voting_type: VotingType
    direction: Direction
    alternatives: list[str]
    totals: dict[str, float]
    borda_scores: dict[str, float] | None
    concordance_w: float | None
    methods: list[Method]
    tie_correction_sum: int
    ranking: list[RankingItem]
    participant_count: int
    computed_at: datetime


class AuditEntry(BaseModel):
    action: Literal[
        "register",
        "login",
        "create_lobby",
        "invite",
        "join",
        "submit_shares",
    ]
    username: str
    created_at: datetime


__all__ = ["AuditEntry", "RankingItem", "Results"]
