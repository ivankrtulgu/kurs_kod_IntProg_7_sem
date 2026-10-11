"""Password hashing with the ``bcrypt`` package directly.

``passlib`` is deliberately absent: it is unmaintained and breaks against
bcrypt 4.x/5.x because it probes a ``__about__`` attribute that no longer exists.
"""

from __future__ import annotations

import bcrypt

#: Cost 12 is the usual interactive-login setting on a dev laptop.
DEFAULT_ROUNDS = 12


def hash_password(password: str, *, rounds: int = DEFAULT_ROUNDS) -> str:
    """Return a bcrypt hash (``$2b$...``) for the given plaintext password."""
    return bcrypt.hashpw(password.encode("utf-8"), bcrypt.gensalt(rounds)).decode("utf-8")


def verify_password(password: str, password_hash: str) -> bool:
    """Constant-time check of a plaintext password against a stored bcrypt hash."""
    try:
        return bcrypt.checkpw(password.encode("utf-8"), password_hash.encode("utf-8"))
    except ValueError:
        # Malformed/unsupported hash in the database: not a match, not a crash.
        return False


__all__ = ["DEFAULT_ROUNDS", "hash_password", "verify_password"]
