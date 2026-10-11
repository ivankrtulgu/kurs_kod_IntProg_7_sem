"""Auth routes: /auth/register, /auth/login, /auth/me (contract section 5.1)."""

from __future__ import annotations

from typing import Annotated

import asyncpg
from fastapi import APIRouter, Depends, HTTPException, status

from app.auth.deps import CurrentUser, get_current_user
from app.auth.jwt import create_access_token
from app.auth.passwords import hash_password, verify_password
from app.database import fetchrow, record_audit
from app.models.users import (
    LoginRequest,
    RegisterRequest,
    TokenResponse,
    UserPublic,
    UserSummary,
)

router = APIRouter(prefix="/auth", tags=["auth"])

_USER_BY_NAME_SQL = "SELECT id, username, password_hash, role, created_at FROM users WHERE username = $1"
_INSERT_USER_SQL = """
INSERT INTO users (username, password_hash, role)
VALUES ($1, $2, 'expert')
RETURNING id, username, role, created_at
"""


def _to_public(record: asyncpg.Record) -> UserPublic:
    return UserPublic(
        id=record["id"],
        username=record["username"],
        role=record["role"],
        created_at=record["created_at"],
    )


@router.post("/register", response_model=UserPublic, status_code=status.HTTP_201_CREATED)
async def register(payload: RegisterRequest) -> UserPublic:
    """Create an account. Usernames are the invite identity, so they stay unique."""
    existing = await fetchrow(_USER_BY_NAME_SQL, payload.username)
    if existing is not None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail="username is already taken"
        )
    record = await fetchrow(_INSERT_USER_SQL, payload.username, hash_password(payload.password))
    await record_audit("register", user_id=record["id"])
    return _to_public(record)


@router.post("/login", response_model=TokenResponse)
async def login(payload: LoginRequest) -> TokenResponse:
    """Exchange username + password for a bearer token."""
    record = await fetchrow(_USER_BY_NAME_SQL, payload.username)
    if record is None or not verify_password(payload.password, record["password_hash"]):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED, detail="invalid username or password"
        )
    await record_audit("login", user_id=record["id"])
    return TokenResponse(
        access_token=create_access_token(record["id"], record["username"]),
        token_type="bearer",
        user=UserSummary(id=record["id"], username=record["username"], role=record["role"]),
    )


@router.get("/me", response_model=UserPublic)
async def me(user: Annotated[CurrentUser, Depends(get_current_user)]) -> UserPublic:
    """The authenticated account, including its created_at timestamp."""
    return UserPublic(
        id=user.id, username=user.username, role=user.role, created_at=user.created_at
    )
