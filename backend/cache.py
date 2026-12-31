"""Lightweight in-process TTL cache for fast Auth & read-endpoint caching."""
from __future__ import annotations

from collections import OrderedDict
import hashlib
import time
from typing import Any


class TTLCache:
    """Bounded LRU + TTL cache safe for single-process asyncio FastAPI / warm Vercel workers."""

    def __init__(self, max_items: int = 512) -> None:
        self._max_items = max_items
        self._store: OrderedDict[str, tuple[float, Any]] = OrderedDict()

    def get(self, key: str) -> Any | None:
        item = self._store.get(key)
        if item is None:
            return None
        expires_at, value = item
        if time.monotonic() >= expires_at:
            self._store.pop(key, None)
            return None
        self._store.move_to_end(key)
        return value

    def set(self, key: str, value: Any, ttl_seconds: float = 20.0) -> None:
        self._store[key] = (time.monotonic() + ttl_seconds, value)
        self._store.move_to_end(key)
        while len(self._store) > self._max_items:
            self._store.popitem(last=False)

    def delete(self, key: str) -> None:
        self._store.pop(key, None)

    def invalidate_prefix(self, prefix: str) -> None:
        keys = [k for k in self._store if k.startswith(prefix)]
        for k in keys:
            self._store.pop(k, None)

    def clear(self) -> None:
        self._store.clear()


def token_fingerprint(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()[:24]


auth_cache = TTLCache(max_items=256)
data_cache = TTLCache(max_items=512)


def invalidate_all_data_cache() -> None:
    """Clear read-endpoint micro-cache immediately after any data mutation."""
    data_cache.clear()
