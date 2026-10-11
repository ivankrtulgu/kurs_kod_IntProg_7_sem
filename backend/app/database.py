"""asyncpg pool management and raw-SQL helpers.

No ORM, no query builder: every statement in the project is hand-written SQL
passed through the helpers below. The pool is created once in the FastAPI
lifespan and stored in a module-level slot so routers can reach it without a
per-request dependency.
"""

from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Final

import asyncpg

from app.config import get_settings

logger = logging.getLogger(__name__)

MIGRATIONS_DIR: Final[Path] = Path(__file__).resolve().parent.parent / "migrations"

_pool: asyncpg.Pool | None = None


class DatabaseNotInitialised(RuntimeError):
    """Raised when a query is attempted before the lifespan started the pool."""


async def _init_connection(conn: asyncpg.Connection) -> None:
    """Decode jsonb into plain Python objects instead of the default str."""
    await conn.set_type_codec(
        "jsonb",
        encoder=json.dumps,
        decoder=json.loads,
        schema="pg_catalog",
    )


async def create_pool() -> asyncpg.Pool:
    global _pool
    if _pool is not None:
        return _pool
    settings = get_settings()
    _pool = await asyncpg.create_pool(
        dsn=settings.database_url,
        min_size=1,
        max_size=10,
        command_timeout=30,
        init=_init_connection,
    )
    return _pool


async def close_pool() -> None:
    global _pool
    if _pool is None:
        return
    await _pool.close()
    _pool = None


def get_pool() -> asyncpg.Pool:
    if _pool is None:
        raise DatabaseNotInitialised("asyncpg pool is not started; call create_pool() first")
    return _pool


async def fetch(sql: str, *args: object) -> list[asyncpg.Record]:
    async with get_pool().acquire() as conn:
        return list(await conn.fetch(sql, *args))


async def fetchrow(sql: str, *args: object) -> asyncpg.Record | None:
    async with get_pool().acquire() as conn:
        return await conn.fetchrow(sql, *args)


async def fetchval(sql: str, *args: object) -> object | None:
    async with get_pool().acquire() as conn:
        return await conn.fetchval(sql, *args)


async def execute(sql: str, *args: object) -> str:
    async with get_pool().acquire() as conn:
        return await conn.execute(sql, *args)


async def record_audit(
    action: str,
    user_id: int | None = None,
    lobby_id: int | None = None,
) -> None:
    """Append one row to audit_log (contract section 2, actions listed in section 5)."""
    await execute(
        "INSERT INTO audit_log (user_id, lobby_id, action) VALUES ($1, $2, $3)",
        user_id,
        lobby_id,
        action,
    )


async def apply_migrations() -> list[str]:
    """Run every backend/migrations/*.sql in filename order. Idempotent.

    The migration files themselves use ``CREATE TABLE IF NOT EXISTS``, so there is
    no bookkeeping table and re-running the app against an existing database is a
    no-op. Returns the names of the files that were executed.
    """
    applied: list[str] = []
    pool = get_pool()
    for path in sorted(MIGRATIONS_DIR.glob("*.sql")):
        sql = path.read_text(encoding="utf-8")
        async with pool.acquire() as conn:
            async with conn.transaction():
                await conn.execute(sql)
        applied.append(path.name)
        logger.info("migration applied: %s", path.name)
    return applied
