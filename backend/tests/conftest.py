"""Integration fixtures: a throwaway PostgreSQL database, or a clean module skip.

Contract section 7 requires the API tests to run against a real database and to
``pytest.skip`` when none is reachable. The database is created while this module
is imported, before any test module imports the application, because
``app.database`` resolves its DSN from settings and caches the pool in a
module-level slot.
"""

from __future__ import annotations

import asyncio
import itertools
import os
import re
from collections.abc import AsyncIterator

import asyncpg
import httpx
import pytest

#: Matches the compose defaults in docker-compose.yml. Note that `db` is a service
#: name resolvable only INSIDE the compose network; a host-side run must either
#: override this via TEST_DATABASE_ADMIN_URL or publish a port on `db`. The default
#: stays on localhost so a bare `pytest` on a developer machine still works.
DEFAULT_ADMIN_DSN = "postgresql://smpc:smpc_local_dev@localhost:5432/smpc"

#: A deliberately STABLE name, not a per-PID one. Inside a container the init
#: process is always PID 1, so a PID-derived name collapses to the same value on
#: every single run -- and any run that dies before `pytest_unconfigure` (a failed
#: assertion, a Ctrl-C, a crashed container) leaves the database behind and makes
#: every later run fail with DuplicateDatabaseError. Bootstrap drops any leftover
#: instead, which is self-healing and leaves no accumulating garbage. The cost is
#: that two concurrent pytest runs against the same server would collide; AGENTS.md
#: §9 rules out CI and parallel pipelines, so local sequential runs are the contract.
TEST_DB_NAME = "smpc_test"
_SAFE_DB_NAME = re.compile(r"\A[a-z0-9_]+\Z")

#: Every table, ordered so the TRUNCATE below reads as the reverse of creation.
#: This mirrors the schema AFTER 006_masked_aggregation.sql. Two names that used to
#: be here are deliberately absent: `slot_aggregates` and `share_blobs` were legacy
#: from the column-wise relay and 006 now DROPs both, so they no longer exist -- the
#: pairwise-mask relay stores one masked row per slot in `masked_shares`, which must
#: be truncated or its rows would leak between tests. `voting_shares` survives only as a
#: read-only VIEW over `masked_shares` -- PostgreSQL refuses TRUNCATE on a view
#: ("cannot truncate a view"), so naming it here would break every database-backed
#: test. `contacts` belongs here for the same reason: it is a per-account list, so
#: a row surviving into the next test would read as that test's own address book.
#: `friend_requests` too -- an un-truncated pending request would make the next test's
#: "already waiting for an answer" assertion pass for the wrong reason.
_ALL_TABLES = (
    "lobby_results",
    "masked_shares",
    "audit_log",
    "friend_requests",
    "lobby_participants",
    "lobbies",
    "contacts",
    "users",
)
_TRUNCATE_SQL = f"TRUNCATE {', '.join(_ALL_TABLES)} RESTART IDENTITY CASCADE"

_database_created = False
_skip_reason: str | None = None
_SUFFIXES = itertools.count(1)

#: Modules that need a live database. They are skipped as a whole when none is
#: reachable, so the unit tests still run on a bare checkout.
_INTEGRATION_MODULES = frozenset(
    {"test_api.py", "test_invitations.py", "test_invite_route.py"}
)


#: Captured once, on first use, which happens inside `_bootstrap` BEFORE it
#: overwrites DATABASE_URL with the throwaway DSN. Resolving it lazily at teardown
#: time would instead return the throwaway DSN, so the cleanup connection would
#: attach to the very database it then tries to drop -- and PostgreSQL refuses that
#: with "cannot drop the currently open database".
_ADMIN_DSN: str | None = None


def _admin_dsn() -> str:
    """The maintenance DSN, used only to create and drop the throwaway database."""
    global _ADMIN_DSN
    if _ADMIN_DSN is None:
        for variable in ("TEST_DATABASE_ADMIN_URL", "DATABASE_URL"):
            candidate = os.environ.get(variable)
            if candidate:
                _ADMIN_DSN = candidate
                break
        else:
            _ADMIN_DSN = DEFAULT_ADMIN_DSN
    return _ADMIN_DSN


def _test_dsn() -> str:
    """Point the application at the throwaway database, keeping the credentials."""
    admin = _admin_dsn()
    scheme, separator, remainder = admin.partition("://")
    if not separator or "/" not in remainder:
        raise RuntimeError(f"cannot derive a test DSN from {admin!r}")
    authority = remainder.partition("/")[0]
    return f"{scheme}://{authority}/{TEST_DB_NAME}"


async def _is_reachable() -> bool:
    try:
        connection = await asyncpg.connect(_admin_dsn(), timeout=5)
    except (OSError, asyncpg.PostgresError):
        return False
    await connection.close()
    return True


async def _create_database() -> None:
    """Drop any leftover from a crashed run, then create a clean database."""
    connection = await asyncpg.connect(_admin_dsn())
    try:
        # A previous run may have died before pytest_unconfigure could clean up.
        # Terminate stragglers first, otherwise DROP fails on "is being accessed
        # by other users" whenever a pooled connection outlived its test.
        await connection.execute(
            "SELECT pg_terminate_backend(pid) FROM pg_stat_activity"
            " WHERE datname = $1 AND pid <> pg_backend_pid()",
            TEST_DB_NAME,
        )
        await connection.execute(f'DROP DATABASE IF EXISTS "{TEST_DB_NAME}"')
        # A database name is an identifier, so it cannot be a bind parameter.
        await connection.execute(f'CREATE DATABASE "{TEST_DB_NAME}"')
    finally:
        await connection.close()


async def _drop_database() -> None:
    connection = await asyncpg.connect(_admin_dsn())
    try:
        await connection.execute(
            "SELECT pg_terminate_backend(pid) FROM pg_stat_activity"
            " WHERE datname = $1 AND pid <> pg_backend_pid()",
            TEST_DB_NAME,
        )
        await connection.execute(f'DROP DATABASE IF EXISTS "{TEST_DB_NAME}"')
    finally:
        await connection.close()


def _bootstrap() -> None:
    """Create the throwaway database and point the app at it.

    A missing database is deliberately *not* fatal for the whole session: the SMPC
    and aggregation unit tests need no server at all. The reason is recorded so
    that only the API module is skipped (contract section 7).
    """
    global _database_created, _skip_reason
    if not _SAFE_DB_NAME.match(TEST_DB_NAME):
        raise RuntimeError("TEST_DB_NAME must be a safe SQL identifier")
    if os.environ.get("SKIP_DB_TESTS"):
        _skip_reason = "SKIP_DB_TESTS is set"
        return
    if not asyncio.run(_is_reachable()):
        _skip_reason = f"PostgreSQL is not reachable at {_admin_dsn()!r}"
        return
    asyncio.run(_create_database())
    os.environ["DATABASE_URL"] = _test_dsn()
    _database_created = True


def pytest_collection_modifyitems(
    config: pytest.Config, items: list[pytest.Item]
) -> None:
    """Skip only the integration modules, so the unit tests still run without a DB."""
    if _skip_reason is None:
        return
    marker = pytest.mark.skip(reason=f"{_skip_reason}: skipping the API tests")
    for item in items:
        if item.path.name in _INTEGRATION_MODULES:
            item.add_marker(marker)


def pytest_unconfigure(config: pytest.Config) -> None:
    """Drop the throwaway database so the server is left exactly as we found it."""
    if _database_created:
        asyncio.run(_drop_database())


def _patch_starlette_status() -> None:
    """Bridge a status constant that only newer Starlette exposes.

    ``HTTP_422_UNPROCESSABLE_CONTENT`` was added to Starlette after 0.41; the
    application uses it, and an older Starlette (as a bare developer machine may
    have) would make ``import app.main`` fail with an AttributeError -- turning
    every database-backed test into a collection error rather than a skip. Aliasing
    it to the older spelling, guarded by ``hasattr``, is a no-op on the pinned
    container versions and lets the same suite run on either. This is a test-only
    compatibility shim; the application itself must target the pinned versions.
    """
    from starlette import status as _status

    if not hasattr(_status, "HTTP_422_UNPROCESSABLE_CONTENT"):
        _status.HTTP_422_UNPROCESSABLE_CONTENT = _status.HTTP_422_UNPROCESSABLE_ENTITY


_patch_starlette_status()
_bootstrap()


@pytest.fixture
async def client() -> AsyncIterator[httpx.AsyncClient]:
    """An ASGI client on the real app, with the pool and migrations in place."""
    if _skip_reason is not None:
        pytest.skip(_skip_reason)
    from app.main import app

    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(
            transport=transport, base_url="http://testserver"
        ) as http_client:
            yield http_client


@pytest.fixture
async def raw_pool(client: httpx.AsyncClient) -> AsyncIterator[asyncpg.Pool]:
    """The application's own pool, for assertions that must bypass the API."""
    from app.database import get_pool

    yield get_pool()


@pytest.fixture
async def clean_database(raw_pool: asyncpg.Pool) -> AsyncIterator[None]:
    """Empty every table between tests, so each one starts from a known state.

    Opt-in: the unit tests in ``test_smpc`` and ``test_aggregation`` never touch a
    database, so this must not be autouse for the whole session.
    """
    yield
    async with raw_pool.acquire() as connection:
        await connection.execute(_TRUNCATE_SQL)


@pytest.fixture
def unique() -> str:
    """A short per-test suffix, so usernames cannot collide within one session."""
    return f"{os.getpid()}{next(_SUFFIXES)}"
