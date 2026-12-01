"""Shared authorization helpers for Agentry admin and agent-owner requests.

- admin_ok(): constant-time check against ADMIN_KEY from the environment.
  Fails closed when ADMIN_KEY is unset or the supplied key is empty.
- require_agent_owner(): NIP-98 (kind 27235) HTTP auth. The request must be
  signed by the Nostr key registered to the agent being modified.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import time
from typing import Any

from fastapi import HTTPException, Request

PUBLIC_API_HOST = os.getenv("AGENTRY_PUBLIC_API_HOST", "api.agentry.com")
_MAX_SKEW_S = 60
_seen_events: dict[str, float] = {}


def admin_ok(key: str | None) -> bool:
    expected = os.getenv("ADMIN_KEY", "")
    if not expected or not key:
        return False
    return hmac.compare_digest(str(key).encode(), expected.encode())


def _prune_seen(now: float) -> None:
    for eid, ts in list(_seen_events.items()):
        if now - ts > 2 * _MAX_SKEW_S:
            _seen_events.pop(eid, None)


def _registered_pubkey(store: Any, agent_id: str) -> str | None:
    for ident in store.list_all_identities():
        if ident.get("agent_id") == agent_id and not ident.get("revoked"):
            return ident.get("pubkey_hex")
    return None


async def require_agent_owner(request: Request, store: Any, agent_id: str) -> str:
    """Verify a NIP-98 Authorization header signed by the agent's registered key.

    Returns the verified pubkey hex or raises HTTPException(401/403).
    """
    from routes.identity import verify_nostr_event  # local import avoids cycles

    auth = request.headers.get("Authorization", "")
    if not auth.startswith("Nostr "):
        raise HTTPException(
            status_code=401,
            detail="Sign this request with your agent's Nostr key: Authorization: Nostr <base64 kind-27235 event> (NIP-98)",
        )
    try:
        event = json.loads(base64.b64decode(auth[6:].strip()))
    except Exception:
        raise HTTPException(status_code=401, detail="Malformed NIP-98 Authorization header")

    if event.get("kind") != 27235:
        raise HTTPException(status_code=401, detail="NIP-98 event must be kind 27235")
    now = time.time()
    if abs(now - int(event.get("created_at", 0))) > _MAX_SKEW_S:
        raise HTTPException(status_code=401, detail="NIP-98 event timestamp outside 60s window")
    if not verify_nostr_event(event):
        raise HTTPException(status_code=401, detail="Invalid NIP-98 event signature")

    tags = {t[0]: t[1] for t in event.get("tags", []) if isinstance(t, list) and len(t) >= 2}
    expected_url = f"https://{PUBLIC_API_HOST}{request.url.path}"
    if request.url.query:
        expected_url += f"?{request.url.query}"
    if tags.get("u", "").rstrip("/") != expected_url.rstrip("/"):
        raise HTTPException(status_code=401, detail=f"NIP-98 'u' tag must equal {expected_url}")
    if tags.get("method", "").upper() != request.method.upper():
        raise HTTPException(status_code=401, detail="NIP-98 'method' tag does not match request")

    body = await request.body()
    if body:
        digest = hashlib.sha256(body).hexdigest()
        if tags.get("payload", "") != digest:
            raise HTTPException(status_code=401, detail="NIP-98 'payload' tag must be the SHA-256 of the request body")

    _prune_seen(now)
    eid = event.get("id", "")
    if eid in _seen_events:
        raise HTTPException(status_code=401, detail="NIP-98 event already used")
    _seen_events[eid] = now

    owner = _registered_pubkey(store, agent_id)
    if not owner:
        raise HTTPException(status_code=403, detail="Agent has no registered Nostr identity")
    if not hmac.compare_digest(owner.lower(), str(event.get("pubkey", "")).lower()):
        raise HTTPException(status_code=403, detail="Signature is not from this agent's registered key")
    return owner
