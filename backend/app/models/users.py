"""Pydantic v2 schemas for users and authentication."""

from __future__ import annotations

from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field

from app.models.lobbies import Password, Username


class RegisterRequest(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    username: Username
    password: Password


class LoginRequest(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    username: Username
    password: str = Field(min_length=1, max_length=128)


class UserPublic(BaseModel):
    id: int
    username: str
    role: str
    created_at: datetime


class UserSummary(BaseModel):
    id: int
    username: str
    role: str


class TokenResponse(BaseModel):
    access_token: str
    token_type: str
    user: UserSummary


__all__ = ["LoginRequest", "RegisterRequest", "TokenResponse", "UserPublic", "UserSummary"]
