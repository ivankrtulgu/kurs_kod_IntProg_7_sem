"""Application settings, loaded from the environment (or a local .env)."""

from __future__ import annotations

from functools import lru_cache
from typing import Annotated

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, NoDecode, SettingsConfigDict

class Settings(BaseSettings):
    """Environment-driven configuration. See README for the docker-compose values."""

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
        case_sensitive=False,
    )

    database_url: str = Field(
        default="postgresql://smpc:smpc@localhost:5432/smpc",
        description="asyncpg DSN used by the module-level pool.",
    )
    jwt_secret: str = Field(
        default="dev-only-change-me",
        description="HMAC secret for python-jose; override outside local development.",
    )
    jwt_algorithm: str = "HS256"
    jwt_ttl_minutes: int = Field(default=720, ge=1, le=60 * 24 * 30)
    # NoDecode keeps pydantic-settings from JSON-parsing the env var, so the
    # comma-separated form used by docker-compose/.env also works.
    cors_origins: Annotated[list[str], NoDecode] = Field(
        default_factory=lambda: [
            "http://localhost",
            "http://localhost:5173",
            "http://localhost:3000",
        ],
    )

    @field_validator("cors_origins", mode="before")
    @classmethod
    def _accept_comma_separated(cls, value: object) -> object:
        if not isinstance(value, str):
            return value
        stripped = value.strip()
        if stripped.startswith("["):
            return value
        return [item.strip() for item in stripped.split(",") if item.strip()]


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings()


__all__ = ["Settings", "get_settings"]
