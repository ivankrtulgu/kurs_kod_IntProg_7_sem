"""One-time invitation tokens."""

from __future__ import annotations

import secrets

#: 32 URL-safe characters ~= 192 bits of entropy; long enough to be unguessable.
TOKEN_BYTES = 24


def generate_invite_token() -> str:
    """Cryptographically secure, single-use invitation token.

    The token travels in a query string, so the alphabet is URL-safe and the
    length is fixed to keep the entropy unambiguous.
    """
    return secrets.token_urlsafe(TOKEN_BYTES)


__all__ = ["TOKEN_BYTES", "generate_invite_token"]
