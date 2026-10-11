"""JWT issuing and verification (contract section 5)."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any, Final

from jose import JWTError, jwt

from app.config import get_settings

BEARER: Final[str] = "bearer"


class InvalidTokenError(ValueError):
    """The bearer token is missing, expired, malformed or signed by someone else."""


@dataclass(frozen=True, slots=True)
class TokenPayload:
    user_id: int
    username: str


def create_access_token(user_id: int, username: str) -> str:
    """Sign a JWT whose ``sub`` is the user id rendered as a string."""
    settings = get_settings()
    expires_at = datetime.now(UTC) + timedelta(minutes=settings.jwt_ttl_minutes)
    claims: dict[str, Any] = {
        "sub": str(user_id),
        "username": username,
        "exp": expires_at,
    }
    return jwt.encode(claims, settings.jwt_secret, algorithm=settings.jwt_algorithm)


def decode_access_token(token: str) -> TokenPayload:
    """Verify signature/expiry and return the typed payload.

    Raises ``InvalidTokenError`` for every failure mode so callers never have to
    distinguish an expired token from a forged one.
    """
    settings = get_settings()
    try:
        claims = jwt.decode(token, settings.jwt_secret, algorithms=[settings.jwt_algorithm])
    except JWTError as exc:
        raise InvalidTokenError(str(exc)) from exc
    subject = claims.get("sub")
    username = claims.get("username")
    if not isinstance(subject, str) or not subject.isascii() or not subject.isdigit():
        raise InvalidTokenError("token subject is not a numeric user id")
    if not isinstance(username, str) or not username:
        raise InvalidTokenError("token is missing the username claim")
    return TokenPayload(user_id=int(subject), username=username)


__all__ = ["BEARER", "InvalidTokenError", "TokenPayload", "create_access_token", "decode_access_token"]
