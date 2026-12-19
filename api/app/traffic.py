"""Um snapshot do ultrafeeder para o registro, o mapa e a torre."""
from __future__ import annotations

import asyncio
import time
from typing import Any

import httpx

from . import aircraftdb, store


class Traffic:
    def __init__(self):
        self.client: httpx.AsyncClient | None = None
        self.lock = asyncio.Lock()
        self.until = 0.0
        self.base = ""
        self.data: dict[str, Any] = {}

    async def snapshot(self) -> dict[str, Any]:
        base = store.load_config().get("adsb_url") or "http://ultrafeeder"
        async with self.lock:
            if base == self.base and time.monotonic() < self.until:
                return self.data
            if self.client is None:
                self.client = httpx.AsyncClient(timeout=4.0)
            try:
                r = await self.client.get(f"{base}/data/aircraft.json")
                r.raise_for_status()
                data = r.json()
                await aircraftdb.enrich(data.get("aircraft") or [], base)
            except Exception as e:
                data = {"now": 0, "messages": 0, "aircraft": [], "error": str(e)}
            self.data = data
            self.base = base
            self.until = time.monotonic() + 0.45
            return self.data

    async def close(self):
        if self.client is not None:
            await self.client.aclose()
            self.client = None
        self.until = 0


traffic = Traffic()
