"""FastAPI application: lifespan, CORS, router mounting, health, error shaping."""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import UTC, datetime

from fastapi import FastAPI, Request, status
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.config import get_settings
from app.database import apply_migrations, close_pool, create_pool, fetchval
from app.routers import (
    contacts,
    crypto_peers,
    friend_requests,
    lobbies,
    results,
    shares,
    users,
    voting,
)

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
logger = logging.getLogger(__name__)

_HEALTH_SQL = "SELECT 1 AS ok"


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    """Own the database pool for the whole process and migrate on boot."""
    await create_pool()
    applied = await apply_migrations()
    logger.info("startup complete, migrations in place: %s", applied)
    try:
        yield
    finally:
        await close_pool()


def create_app() -> FastAPI:
    settings = get_settings()
    application = FastAPI(
        title="Confidential expert ranking (SMPC)",
        version="1.0.0",
        lifespan=lifespan,
    )
    application.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origins,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @application.exception_handler(RequestValidationError)
    async def _on_validation_error(
        _request: Request, exc: RequestValidationError
    ) -> JSONResponse:
        # Contract 5.1: malformed input is a 400, not a framework 422. The error
        # list is encoded first because a failed custom validator leaves a live
        # exception object in ``ctx``, which JSONResponse cannot serialise.
        return JSONResponse(
            status_code=status.HTTP_400_BAD_REQUEST,
            content={
                "detail": "invalid request payload",
                "errors": jsonable_encoder(exc.errors()),
            },
        )

    @application.get("/health", tags=["meta"])
    async def health() -> JSONResponse:
        await fetchval(_HEALTH_SQL)
        return JSONResponse(
            {"status": "ok", "time": datetime.now(UTC).isoformat(timespec="seconds")}
        )

    application.include_router(users.router)
    # Friend requests before contacts on purpose: the request flow is the only way a
    # contact comes into existence, so reading them in that order keeps the mounting
    # consistent with the lifecycle rather than looking arbitrary.
    application.include_router(friend_requests.router)
    application.include_router(contacts.router)
    application.include_router(lobbies.router)
    # The encrypted share relay MUST be mounted. `voting` keeps only the WebSocket
    # (see its module docstring), so before this line existed the server exposed no
    # way to submit anything at all -- neither the retired plaintext path nor the
    # replacement. Mounted after `lobbies` so that if a path ever appears in both,
    # the more specific relay route is registered first rather than by accident.
    application.include_router(shares.router)
    # Фаза 0 протокола: GET справочника слотов и POST публикации своего ключа на
    # том же пути. Отдельный модуль, потому что ответ у обоих маршрутов один и тот
    # же (PeerList), и клиенту после публикации ключа не нужен второй запрос.
    application.include_router(crypto_peers.router)
    application.include_router(voting.router)
    application.include_router(results.router)
    return application


app = create_app()
