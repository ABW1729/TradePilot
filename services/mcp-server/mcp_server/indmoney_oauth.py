"""OAuth 2.0 PKCE (S256) flow for official INDmoney MCP (https://mcp.indmoney.com/mcp).

Implements standard MCP OAuth discovery:
1. RFC 9728 Protected Resource Metadata (`/.well-known/oauth-protected-resource`)
2. RFC 8414 Authorization Server Metadata (`/.well-known/oauth-authorization-server`)
3. Optional RFC 7591 Dynamic Client Registration (when `registration_endpoint` is available)
4. Authorization Code + PKCE (S256)

Security:
- Access tokens are kept in-memory only (never logged, never committed, never returned in API responses).
- Explicit env overrides are supported if the provider uses custom OAuth URLs or a pre-registered client_id.
"""

from __future__ import annotations

import base64
import hashlib
import os
import secrets
import time
from functools import lru_cache
from typing import Any
from urllib.parse import urlencode, urlparse

import httpx


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def generate_pkce_pair() -> tuple[str, str]:
    verifier = _b64url(secrets.token_bytes(48))
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    challenge = _b64url(digest)
    return verifier, challenge


class INDmoneyOAuthManager:
    def __init__(self) -> None:
        self.mcp_url = os.getenv("INDMONEY_MCP_URL", "https://mcp.indmoney.com/mcp").strip()
        self.redirect_uri = os.getenv(
            "INDMONEY_OAUTH_REDIRECT_URI",
            "http://localhost:8000/api/v1/mcp/indmoney/callback",
        ).strip()
        self.client_id = os.getenv("INDMONEY_OAUTH_CLIENT_ID", "").strip()
        self.client_secret = os.getenv("INDMONEY_OAUTH_CLIENT_SECRET", "").strip()
        self.auth_url_override = os.getenv("INDMONEY_OAUTH_AUTH_URL", "").strip()
        self.token_url_override = os.getenv("INDMONEY_OAUTH_TOKEN_URL", "").strip()
        self.scopes = os.getenv("INDMONEY_OAUTH_SCOPES", "portfolio:read market:read").strip()

        # In-memory PKCE state and token storage (never logged or persisted to disk)
        self._pending: dict[str, dict[str, Any]] = {}
        self._access_token: str | None = os.getenv("INDMONEY_MCP_TOKEN", "").strip() or None
        self._expires_at: float | None = None
        self._discovered_meta: dict[str, Any] = {}

    @property
    def is_connected(self) -> bool:
        if not self._access_token:
            return False
        if self._expires_at is not None and time.time() >= self._expires_at:
            return False
        return True

    def get_access_token(self) -> str | None:
        return self._access_token if self.is_connected else None

    def disconnect(self) -> None:
        self._access_token = None
        self._expires_at = None
        self._pending.clear()

    def status(self) -> dict[str, Any]:
        return {
            "mcp_url": self.mcp_url,
            "connected": self.is_connected,
            "redirect_uri": self.redirect_uri,
            "client_id_configured": bool(self.client_id),
            "token_present": bool(self._access_token),
            "expires_at": self._expires_at,
            "read_only_enforced": True,
        }

    def discover_metadata(self) -> dict[str, Any]:
        """Discover OAuth authorization & token endpoints via RFC 9728 / RFC 8414."""
        if self.auth_url_override and self.token_url_override:
            meta = {
                "authorization_endpoint": self.auth_url_override,
                "token_endpoint": self.token_url_override,
            }
            self._discovered_meta = meta
            return meta

        parsed = urlparse(self.mcp_url)
        origin = f"{parsed.scheme}://{parsed.netloc}"

        with httpx.Client(timeout=10.0) as client:
            auth_server_origin = origin
            # Step 1: RFC 9728 Protected Resource Metadata
            for prm_url in (
                f"{origin}/.well-known/oauth-protected-resource",
                f"{origin}/.well-known/oauth-protected-resource{parsed.path}",
            ):
                try:
                    r = client.get(prm_url)
                    if r.status_code == 200:
                        prm = r.json()
                        servers = prm.get("authorization_servers") or []
                        if servers:
                            auth_server_origin = str(servers[0]).rstrip("/")
                        break
                except Exception:
                    continue

            # Step 2: RFC 8414 Authorization Server Metadata / OIDC discovery
            for as_url in (
                f"{auth_server_origin}/.well-known/oauth-authorization-server",
                f"{auth_server_origin}/.well-known/openid-configuration",
            ):
                try:
                    r = client.get(as_url)
                    if r.status_code == 200:
                        meta = r.json()
                        if meta.get("authorization_endpoint") and meta.get("token_endpoint"):
                            self._discovered_meta = meta
                            return meta
                except Exception:
                    continue

        raise RuntimeError(
            "Could not auto-discover INDmoney OAuth endpoints from "
            f"{origin}. Set INDMONEY_OAUTH_AUTH_URL and INDMONEY_OAUTH_TOKEN_URL in .env."
        )

    def _ensure_client_id(self, meta: dict[str, Any]) -> str:
        if self.client_id:
            return self.client_id
        reg_url = meta.get("registration_endpoint")
        if not reg_url:
            raise RuntimeError(
                "INDmoney OAuth server did not expose dynamic client registration. "
                "Set INDMONEY_OAUTH_CLIENT_ID in .env."
            )
        supported_grants = meta.get("grant_types_supported") or ["authorization_code", "refresh_token"]
        supported_auth = meta.get("token_endpoint_auth_methods_supported") or ["client_secret_post"]
        auth_method = "client_secret_post" if "client_secret_post" in supported_auth else supported_auth[0]
        payload = {
            "client_name": "TradePilot AI (Read-Only)",
            "redirect_uris": [self.redirect_uri],
            "grant_types": supported_grants,
            "response_types": ["code"],
            "token_endpoint_auth_method": auth_method,
            "scope": self.scopes,
        }
        with httpx.Client(timeout=10.0) as client:
            resp = client.post(reg_url, json=payload)
            if resp.status_code >= 400:
                raise RuntimeError(
                    f"Dynamic client registration failed ({resp.status_code}): {resp.text}"
                )
            data = resp.json()
        cid = str(data.get("client_id", "")).strip()
        if not cid:
            raise RuntimeError("Dynamic client registration did not return a client_id.")
        self.client_id = cid
        if data.get("client_secret"):
            self.client_secret = str(data["client_secret"]).strip()
        return cid

    def start_login(self) -> dict[str, Any]:
        meta = self.discover_metadata()
        client_id = self._ensure_client_id(meta)
        state = _b64url(secrets.token_bytes(24))
        verifier, challenge = generate_pkce_pair()

        self._pending[state] = {
            "code_verifier": verifier,
            "token_endpoint": meta["token_endpoint"],
            "client_id": client_id,
            "created_at": time.time(),
        }
        # Clean stale states older than 10 minutes
        cutoff = time.time() - 600
        self._pending = {k: v for k, v in self._pending.items() if v["created_at"] >= cutoff}

        params = {
            "response_type": "code",
            "client_id": client_id,
            "redirect_uri": self.redirect_uri,
            "state": state,
            "code_challenge": challenge,
            "code_challenge_method": "S256",
        }
        if self.scopes:
            params["scope"] = self.scopes
        auth_url = f"{meta['authorization_endpoint']}?{urlencode(params)}"
        return {"ok": True, "auth_url": auth_url, "state": state}

    def handle_callback(self, state: str, code: str) -> dict[str, Any]:
        pending = self._pending.pop(state, None)
        if not pending:
            return {"ok": False, "error": "Invalid or expired OAuth state parameter."}

        form = {
            "grant_type": "authorization_code",
            "code": code,
            "redirect_uri": self.redirect_uri,
            "client_id": pending["client_id"],
            "code_verifier": pending["code_verifier"],
        }
        if self.client_secret:
            form["client_secret"] = self.client_secret

        try:
            with httpx.Client(timeout=15.0) as client:
                resp = client.post(
                    pending["token_endpoint"],
                    data=form,
                    headers={"Content-Type": "application/x-www-form-urlencoded"},
                )
                resp.raise_for_status()
                data = resp.json()
        except Exception as exc:
            return {"ok": False, "error": f"Token exchange failed: {exc}"}

        token = str(data.get("access_token", "")).strip()
        if not token:
            return {"ok": False, "error": "OAuth token endpoint did not return an access_token."}

        self._access_token = token
        expires_in = data.get("expires_in")
        self._expires_at = (time.time() + float(expires_in)) if expires_in else None
        return {"ok": True, "connected": True, "expires_at": self._expires_at}


@lru_cache(maxsize=1)
def get_indmoney_oauth() -> INDmoneyOAuthManager:
    return INDmoneyOAuthManager()
