# syntax=docker/dockerfile:1
#
# Backend image — FastAPI + uvicorn (docs/architecture.md §8).
# Build context is ./backend, so only requirements.txt, app/ and migrations/
# are ever in the build context (see .dockerignore next to this file).
#
# NOTE ON MIGRATIONS: there is deliberately NO separate migration runner and no
# entrypoint script. The SQL files in ./migrations are applied by the application
# itself during the FastAPI startup lifespan (app/main.py -> database.py), after
# the asyncpg pool is opened. That keeps a single source of truth for "the schema
# is migrated" and makes the container a plain, boring `uvicorn` process.

FROM python:3.11-slim AS base

# Fail fast, no .pyc clutter, unbuffered logs so `docker compose logs` is live.
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONFAULTHANDLER=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

WORKDIR /app

# Build deps first, in their own layer, so a source-only change does not
# re-run the compiler toolchain. Needed for the binary wheels of:
#   * asyncpg  -> Cython + a C compiler
#   * bcrypt   -> Rust toolchain (cargo)
# python:3.11-slim is Debian bookworm, which also ships libpq headers needed by
# libpq/psycopg2; it already contains gcc so no build-essential download.
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
        build-essential \
        cargo \
        pkg-config \
        libpq-dev \
        curl \
    ; \
    rm -rf /var/lib/apt/lists/*

# Dependencies layer. requirements.txt is owned by the backend agent; this
# image just consumes it. --mount=type=cache keeps pip's HTTP cache out of the
# image and out of any layer.
COPY requirements.txt ./
RUN --mount=type=cache,target=/root/.cache/pip \
    pip install --no-cache-dir -r requirements.txt

# Non-root runtime user. The user is created in the builder-visible layer above
# so uid/gid are fixed (10001) and the final stage never needs root.
RUN set -eux; \
    groupadd --system --gid 10001 appuser; \
    useradd --system --uid 10001 --gid 10001 --home-dir /app --shell /usr/sbin/nologin appuser

# Application code, owned by root and only readable+writable by appuser.
COPY --chown=root:appuser app/ ./app/
COPY --chown=root:appuser migrations/ ./migrations/

USER 10001:10001

EXPOSE 8000

# Kept in sync with the `healthcheck` in docker-compose.yml so the image is
# self-describing even when run standalone (docker run -p 8000:8000 ...).
HEALTHCHECK --interval=5s --timeout=5s --start-period=30s --retries=12 \
    CMD ["python", "-c", "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8000/health', timeout=3).status == 200 else 1)"]

CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
