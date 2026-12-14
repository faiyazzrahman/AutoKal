"""Per-request async Supabase Auth & PostgREST service client."""
from __future__ import annotations

from typing import Any
import httpx

from .config import settings


class SupabaseAPIError(Exception):
    def __init__(self, status_code: int, message: str, detail: Any = None):
        super().__init__(message)
        self.status_code = status_code
        self.message = message
        self.detail = detail


def _extract_error(resp: httpx.Response) -> str:
    try:
        data = resp.json()
        if isinstance(data, dict):
            return (
                data.get("msg")
                or data.get("error_description")
                or data.get("message")
                or data.get("error")
                or resp.text
            )
    except Exception:
        pass
    return resp.text or f"HTTP {resp.status_code}"


class SupabaseService:
    """Async Supabase client that isolates auth per-request via user JWTs."""

    def __init__(self) -> None:
        settings.validate()
        self.base_url = settings.SUPABASE_URL
        self.api_key = settings.SUPABASE_PUBLISHABLE_KEY
        self._client = httpx.AsyncClient(timeout=20.0)

    async def close(self) -> None:
        await self._client.aclose()

    def _auth_headers(self, token: str | None = None) -> dict[str, str]:
        headers = {
            "apikey": self.api_key,
            "Content-Type": "application/json",
        }
        if token:
            headers["Authorization"] = f"Bearer {token}"
        return headers

    def _rest_headers(
        self,
        token: str,
        prefer: str | None = None,
    ) -> dict[str, str]:
        headers = {
            "apikey": self.api_key,
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        }
        if prefer:
            headers["Prefer"] = prefer
        return headers

    # ── Auth ──────────────────────────────────────────────────────────────────

    async def signup(self, email: str, password: str, full_name: str) -> dict[str, Any]:
        resp = await self._client.post(
            f"{self.base_url}/auth/v1/signup",
            headers=self._auth_headers(),
            json={
                "email": email.strip(),
                "password": password,
                "data": {"full_name": full_name.strip()},
            },
        )
        if resp.status_code >= 400:
            raise SupabaseAPIError(resp.status_code, _extract_error(resp))
        return resp.json()

    async def login(self, email: str, password: str) -> dict[str, Any]:
        resp = await self._client.post(
            f"{self.base_url}/auth/v1/token",
            params={"grant_type": "password"},
            headers=self._auth_headers(),
            json={"email": email.strip(), "password": password},
        )
        if resp.status_code >= 400:
            raise SupabaseAPIError(resp.status_code, _extract_error(resp))
        return resp.json()

    async def refresh(self, refresh_token: str) -> dict[str, Any]:
        resp = await self._client.post(
            f"{self.base_url}/auth/v1/token",
            params={"grant_type": "refresh_token"},
            headers=self._auth_headers(),
            json={"refresh_token": refresh_token},
        )
        if resp.status_code >= 400:
            raise SupabaseAPIError(resp.status_code, _extract_error(resp))
        return resp.json()

    async def get_user(self, token: str) -> dict[str, Any]:
        resp = await self._client.get(
            f"{self.base_url}/auth/v1/user",
            headers=self._auth_headers(token),
        )
        if resp.status_code >= 400:
            raise SupabaseAPIError(resp.status_code, _extract_error(resp))
        return resp.json()

    async def logout(self, token: str) -> None:
        await self._client.post(
            f"{self.base_url}/auth/v1/logout",
            headers=self._auth_headers(token),
        )

    # ── PostgREST ─────────────────────────────────────────────────────────────

    async def select(
        self,
        token: str,
        table: str,
        params: list[tuple[str, str]] | dict[str, str] | None = None,
        with_count: bool = False,
    ) -> tuple[list[dict[str, Any]], int | None]:
        prefer = "count=exact" if with_count else None
        resp = await self._client.get(
            f"{self.base_url}/rest/v1/{table}",
            headers=self._rest_headers(token, prefer=prefer),
            params=params,
        )
        if resp.status_code >= 400:
            raise SupabaseAPIError(resp.status_code, _extract_error(resp))
        total: int | None = None
        if with_count:
            cr = resp.headers.get("content-range", "")
            if "/" in cr:
                total_part = cr.split("/")[-1]
                if total_part.isdigit():
                    total = int(total_part)
        data = resp.json()
        return (data if isinstance(data, list) else []), total

    async def insert(
        self,
        token: str,
        table: str,
        rows: dict[str, Any] | list[dict[str, Any]],
        chunk_size: int = 200,
    ) -> list[dict[str, Any]]:
        if isinstance(rows, dict):
            batch = [rows]
        else:
            batch = rows
        if not batch:
            return []

        results: list[dict[str, Any]] = []
        for i in range(0, len(batch), chunk_size):
            chunk = batch[i : i + chunk_size]
            resp = await self._client.post(
                f"{self.base_url}/rest/v1/{table}",
                headers=self._rest_headers(token, prefer="return=representation"),
                json=chunk,
            )
            if resp.status_code >= 400:
                raise SupabaseAPIError(resp.status_code, _extract_error(resp))
            data = resp.json()
            if isinstance(data, list):
                results.extend(data)
            elif isinstance(data, dict):
                results.append(data)
        return results

    async def update(
        self,
        token: str,
        table: str,
        filters: list[tuple[str, str]] | dict[str, str],
        values: dict[str, Any],
    ) -> list[dict[str, Any]]:
        resp = await self._client.patch(
            f"{self.base_url}/rest/v1/{table}",
            headers=self._rest_headers(token, prefer="return=representation"),
            params=filters,
            json=values,
        )
        if resp.status_code >= 400:
            raise SupabaseAPIError(resp.status_code, _extract_error(resp))
        data = resp.json()
        return data if isinstance(data, list) else ([data] if isinstance(data, dict) else [])

    async def delete(
        self,
        token: str,
        table: str,
        filters: list[tuple[str, str]] | dict[str, str],
    ) -> list[dict[str, Any]]:
        resp = await self._client.delete(
            f"{self.base_url}/rest/v1/{table}",
            headers=self._rest_headers(token, prefer="return=representation"),
            params=filters,
        )
        if resp.status_code >= 400:
            raise SupabaseAPIError(resp.status_code, _extract_error(resp))
        data = resp.json()
        return data if isinstance(data, list) else []
