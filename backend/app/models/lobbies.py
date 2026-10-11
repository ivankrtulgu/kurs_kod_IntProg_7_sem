"""Pydantic v2 schemas for lobbies. No ORM types live here."""

from __future__ import annotations

from datetime import datetime
from typing import Annotated, Final, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.services.aggregation import Direction

VotingType = Literal["ranking", "scores", "single_choice", "ranking_with_ties"]
LobbyStatus = Literal["active", "completed"]

Username = Annotated[str, Field(min_length=3, max_length=64)]
Password = Annotated[str, Field(min_length=6, max_length=128)]
Alternative = Annotated[str, Field(min_length=1, max_length=200)]

MIN_ALTERNATIVES = 2
MAX_ALTERNATIVES = 20

#: Нижняя граница N = experts_required. Граница не выбрана из удобства, а
#: выведена из арифметики утечки, которую криптография не закрывает.
#:
#: Протокол публикует итоговые суммы столбцов ``totals[j] = sum_i v_{i,j}``
#: открытым текстом — это и есть результат голосования, его видят все. При этом
#: каждый эксперт знает свой собственный вектор ``v_{.,i}``, потому что вводил
#: его сам. Значит участник всегда может вычислить ``totals[j] - v_{i,j}`` для
#: любого другого эксперта ``i``, то есть узнать точную сумму оценок всех
#: остальных. При ``N = 2`` эта сумма И ЕСТЬ весь набор оценок единственного
#: другого эксперта: он восстанавливается точно, без единой атаки на
#: криптографию, и никакое шифрование долей от этого не спасает. При ``N = 3``
#: участник узнаёт лишь сумму двух остальных, а это не оценка ни одного из них.
#: Поэтому 3 — не консервативный запас, а точное значение: ниже конфиденциальности
#: между участниками нет вовсе. Понижать эту константу нельзя.
MIN_EXPERTS: Final[int] = 3

MAX_EXPERTS: Final[int] = 20
MAX_INVITES = 20


class InvitationCreate(BaseModel):
    usernames: list[Username] = Field(min_length=1, max_length=MAX_INVITES)

    @field_validator("usernames")
    @classmethod
    def _trim_and_dedupe(cls, value: list[str]) -> list[str]:
        cleaned = [item.strip() for item in value]
        if any(not item for item in cleaned):
            raise ValueError("usernames must not be blank")
        if len(set(cleaned)) != len(cleaned):
            raise ValueError("usernames must not repeat")
        return cleaned


class LobbyCreate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    title: Annotated[str, Field(min_length=1, max_length=200)]
    description: Annotated[str, Field(max_length=2000)] | None = None
    voting_type: VotingType
    alternatives: list[Alternative] = Field(
        min_length=MIN_ALTERNATIVES, max_length=MAX_ALTERNATIVES
    )
    experts_required: int = Field(le=MAX_EXPERTS)
    invited_usernames: list[Username] = Field(min_length=1, max_length=MAX_INVITES)
    score_min: int | None = None
    score_max: int | None = None

    @field_validator("experts_required")
    @classmethod
    def _validate_experts_required(cls, value: int) -> int:
        """Нижняя граница N с объяснением причины, а не только числом.

        ``ge=MIN_EXPERTS`` в самом поле дало бы стандартный текст Pydantic
        («Input should be greater than or equal to 3»), из которого не видно,
        почему два эксперта недопустимы. Ошибка видна пользователю, поэтому
        здесь та же стилистика, что у остальных валидаторов этой модели
        (``raise ValueError(...)``) — FastAPI отдаёт её как 400 с ``errors``,
        и фронтенд подхватывает её без частных случаев.
        """
        if value < MIN_EXPERTS:
            raise ValueError(
                f"experts_required должен быть не меньше {MIN_EXPERTS}: итоговые "
                "суммы оценок публикуются открытым текстом, а каждый эксперт знает "
                "свои собственные оценки, поэтому любой участник вычитает из итога "
                "свои значения. При двух экспертах в остатке остаётся ровно полный "
                "набор оценок второго — он восстанавливается точно, без атаки на "
                f"криптографию. При {MIN_EXPERTS} в остатке только сумма двух других, "
                "а это не оценка ни одного из них"
            )
        return value

    @field_validator("alternatives")
    @classmethod
    def _validate_alternatives(cls, value: list[str]) -> list[str]:
        cleaned = [item.strip() for item in value]
        if any(not item for item in cleaned):
            raise ValueError("alternatives must not be blank")
        folded = {item.casefold() for item in cleaned}
        if len(folded) != len(cleaned):
            raise ValueError("alternatives must be unique (case-insensitive)")
        return cleaned

    @field_validator("invited_usernames")
    @classmethod
    def _validate_invited(cls, value: list[str]) -> list[str]:
        cleaned = [item.strip() for item in value]
        if any(not item for item in cleaned):
            raise ValueError("invited_usernames must not be blank")
        if len(set(cleaned)) != len(cleaned):
            raise ValueError("invited_usernames must not repeat")
        return cleaned

    @model_validator(mode="after")
    def _score_range_matches_voting_type(self) -> LobbyCreate:
        if self.voting_type == "scores":
            if self.score_min is None or self.score_max is None:
                raise ValueError("score_min and score_max are required for scores")
            if self.score_min >= self.score_max:
                raise ValueError("score_min must be < score_max")
        return self

    def resolved_score_range(self) -> tuple[int | None, int | None]:
        """Non-scores voting types always store NULL (D4)."""
        if self.voting_type != "scores":
            return (None, None)
        return (self.score_min, self.score_max)


class Invitation(BaseModel):
    username: str
    invite_token: str
    token_used: bool
    joined_at: datetime | None


class JoinResult(BaseModel):
    lobby_id: int
    user_id: int


class LobbySummary(BaseModel):
    id: int
    owner_id: int
    title: str
    voting_type: VotingType
    status: LobbyStatus
    experts_required: int
    alternatives_count: int
    joined_count: int
    submitted_count: int
    created_at: datetime
    completed_at: datetime | None
    is_owner: bool
    has_voted: bool


class LobbyDetail(LobbySummary):
    description: str | None
    alternatives: list[str]
    score_min: int | None
    score_max: int | None
    invitations: list[Invitation]


__all__ = [
    "Alternative",
    "Direction",
    "Invitation",
    "InvitationCreate",
    "JoinResult",
    "LobbyCreate",
    "LobbyDetail",
    "LobbyStatus",
    "LobbySummary",
    "Password",
    "Username",
    "VotingType",
]
