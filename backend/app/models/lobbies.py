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
MAX_ALTERNATIVES = 100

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

MAX_EXPERTS: Final[int] = 100
MAX_INVITES = 100


class InvitationCreate(BaseModel):
    """Кого пригласить: по ID, по нику, либо без указания конкретных людей.

    ``user_ids`` — основной способ. ID однозначен и не зависит от того, как человек
    напишет свой ник (``Alice`` и ``alice`` — разные строки, хотя человек один), а
    ник человек может и забыть, и перепутать в переписке. Поэтому ID показывается
    в шапке приложения: его и называют друг другу.

    ``usernames`` оставлен для удобства и обратной совместимости: ввести ник целиком
    быстрее, чем искать его в переписке. Ноль, одна и любая смесь полей допустимы,
    но хотя бы одно поле должно быть заполнено — иначе это не приглашение.

    ``slots`` — универсальные ссылки: слоты без конкретного адресата. Занять их
    может любой, кто зарегистрировался и открыл ссылку, поэтому владелец не знает,
    кто именно придёт. Полезно, когда пригласить нужно «кого угодно из коллеги»,
    и невозможно, когда нужен конкретный человек.
    """

    model_config = ConfigDict(str_strip_whitespace=True)

    user_ids: list[int] = Field(default_factory=list, max_length=MAX_INVITES)
    usernames: list[Username] = Field(default_factory=list, max_length=MAX_INVITES)
    slots: int = Field(default=0, ge=0, le=MAX_INVITES)

    @field_validator("usernames")
    @classmethod
    def _trim_and_dedupe_usernames(cls, value: list[str]) -> list[str]:
        cleaned = [item.strip() for item in value]
        if any(not item for item in cleaned):
            raise ValueError("usernames must not be blank")
        if len(set(cleaned)) != len(cleaned):
            raise ValueError("usernames must not repeat")
        return cleaned

    @field_validator("user_ids")
    @classmethod
    def _sane_user_ids(cls, value: list[int]) -> list[int]:
        if any(item < 1 for item in value):
            raise ValueError("user_ids must be positive")
        if len(set(value)) != len(value):
            raise ValueError("user_ids must not repeat")
        return value

    @model_validator(mode="after")
    def _not_empty(self) -> "InvitationCreate":
        if not self.user_ids and not self.usernames and self.slots == 0:
            raise ValueError("укажите хотя бы одного участника или универсальную ссылку")
        return self

    @property
    def requested_slots(self) -> int:
        return len(self.user_ids) + len(self.usernames) + self.slots


class LobbyCreate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    title: Annotated[str, Field(min_length=1, max_length=200)]
    description: Annotated[str, Field(max_length=2000)] | None = None
    voting_type: VotingType
    alternatives: list[Alternative] = Field(
        min_length=MIN_ALTERNATIVES, max_length=MAX_ALTERNATIVES
    )
    experts_required: int = Field(le=MAX_EXPERTS)
    #: Кого пригласить — те же три способа, что и у ``POST /lobbies/{id}/invite``:
    #: по ID (основной), по нику (удобный) либо ссылки без адресата. Хотя бы одно
    #: из трёх полей должно быть заполнено, иначе лобби создаётся, в который
    #: невозможно войти, — а такой лобби владелец потом ещё и закрыть не сможет.
    invited_user_ids: list[int] = Field(default_factory=list, max_length=MAX_INVITES)
    invited_usernames: list[Username] = Field(default_factory=list, max_length=MAX_INVITES)
    open_links: int = Field(default=0, ge=0, le=MAX_INVITES)
    score_min: int | None = None
    score_max: int | None = None
    #: Показывать итоги участникам, а не только владельцу. По умолчанию включено:
    #: это прежнее поведение. Если организатор снимает галочку, GET /results
    #: отвечает эксперту 403 — факт завершения остаётся общедоступным, а его
    #: содержимое видит только владелец.
    share_results: bool = True

    @field_validator("invited_user_ids")
    @classmethod
    def _validate_invited_ids(cls, value: list[int]) -> list[int]:
        if any(item < 1 for item in value):
            raise ValueError("invited_user_ids must be positive")
        if len(set(value)) != len(value):
            raise ValueError("invited_user_ids must not repeat")
        return value

    @model_validator(mode="after")
    def _somebody_is_invited(self) -> LobbyCreate:
        if not self.invited_user_ids and not self.invited_usernames and self.open_links == 0:
            raise ValueError(
                "пригласите хотя бы одного участника (по ID или нику) "
                "либо выдайте универсальную ссылку"
            )
        return self

    @property
    def requested_slots(self) -> int:
        return len(self.invited_user_ids) + len(self.invited_usernames) + self.open_links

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
    #: `None` у универсальной ссылки: слот выдан без адресата, и им может
    #: воспользоваться любой зарегистрировавшийся. До активации неизвестно, кто
    #: именно придёт, — в этом отличие от обычного приглашения.
    username: str | None
    invite_token: str
    token_used: bool
    joined_at: datetime | None
    open_slot: bool = False


class JoinResult(BaseModel):
    lobby_id: int
    user_id: int


class LobbySummary(BaseModel):
    id: int
    owner_id: int
    title: str
    #: Описание лобби — в списке тоже: карточка в «Моих лобби» его показывает.
    #: Раньше поля не было вовсе, и `LobbyList` читал `undefined`, а `truncate`
    #: падал на `undefined.length`, уронив всю страницу целиком.
    description: str | None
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
    #: Слот вызывающего в этом лобби; `None`, если его нет среди приглашённых.
    #: Владелец лобби голосует наравне с остальными, но только если пригласил сам
    #: себя — и отличить эти два случая можно только по этому полю.
    my_slot: int | None
    #: Одноразовый токен приглашения, если лобби пригласило вызывающего, а он его
    #: ещё не принял. Единственный способ открыть приглашение по нику или ID из
    #: своего аккаунта: без него получатель должен был бы добывать ссылку у
    #: владельца вручную, и приглашение по нику не работало ни для кого.
    invite_token: str | None
    #: `True`, если приглашение уже принято (`token_used`). По нему карточка
    #: попадает в «Участвую», а не в «Приглашения».
    joined: bool
    #: Итоги сессии видны участникам, а не только организатору. Дефолт TRUE —
    #: прежнее поведение; при False эксперт в карточке не видит кнопку итогов,
    #: а GET /results для него отвечает 403.
    share_results: bool


class LobbyDetail(LobbySummary):
    # `description` is inherited from LobbySummary: the list card renders it too, and
    # redeclaring it here hid the fact that the list query did not select it.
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
