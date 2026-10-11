"""The live lobby socket (contract section 5.5).

The HTTP voting endpoints moved to :mod:`app.routers.shares`, which owns the
encrypted relay. What stays here is the WebSocket, because it is the only part
of the voting surface that is not a request/response exchange, and it carries
progress counters rather than anything an expert submitted.

Note what this module cannot do: there is no ``POST /submit-shares`` here, so the
plaintext path that used to accept per-alternative share vectors no longer exists
on the server. Starlette resolves by registration order, and a duplicate path
across two routers would be decided by mount order rather than by intent -- so
the route is simply declared in one place.
"""

from __future__ import annotations

import logging
from typing import Annotated

from fastapi import APIRouter, HTTPException, Query, WebSocket, WebSocketDisconnect, status

from app.auth.deps import get_user_from_token, load_lobby_access
from app.database import get_pool
from app.services.lobby_state import load_counts, lobby_state_event, manager

logger = logging.getLogger(__name__)

router = APIRouter(tags=["voting"])


async def _refuse(websocket: WebSocket, message: str) -> None:
    """Report an authorisation failure on the socket itself, then close the policy."""
    await websocket.accept()
    await websocket.send_json({"type": "error", "message": message})
    await websocket.close(code=status.WS_1008_POLICY_VIOLATION)


@router.websocket("/ws/lobby/{lobby_id}")
async def lobby_socket(
    websocket: WebSocket,
    lobby_id: int,
    token: Annotated[str, Query(min_length=1)],
) -> None:
    """Live counters for a lobby. Carries no assessment data, only progress.

    The opening frame is the same ``lobby_state`` payload the lobby list uses, so a
    client that reconnects mid-vote re-synchronises without a follow-up REST call.
    Later frames -- ``votes_updated``, and the one-shot ``shares_locked`` that opens
    the phase-2 barrier -- are broadcast by :mod:`app.routers.shares`.
    """
    try:
        user = await get_user_from_token(token)
    except HTTPException as exc:
        await _refuse(websocket, str(exc.detail))
        return
    try:
        access = await load_lobby_access(lobby_id, user)
    except HTTPException as exc:
        await _refuse(websocket, str(exc.detail))
        return
    if not access.is_participant:
        await _refuse(websocket, "only the lobby owner or a joined participant may watch")
        return

    await manager.connect(lobby_id, websocket)
    try:
        counts = await load_counts(get_pool(), lobby_id)
        if counts is not None:
            await websocket.send_json(lobby_state_event(counts))
        while True:
            # The client only needs an open channel; inbound frames are keep-alives.
            await websocket.receive()
    except (WebSocketDisconnect, RuntimeError, OSError) as exc:
        logger.info("lobby socket for lobby %s ended: %s", lobby_id, exc)
    finally:
        manager.disconnect(lobby_id, websocket)
