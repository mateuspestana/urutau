"""Resumo de um intervalo já observado, salvo separadamente dos registros brutos."""
from __future__ import annotations

import json
import sqlite3
import time
from contextlib import closing
from typing import Any

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, Field

from . import flightlog, sats, store

router = APIRouter(prefix="/api/experiments")
DB = store.DATA / "experiments.db"


class Study(BaseModel):
    title: str = Field(min_length=1, max_length=100)
    antenna: str = Field(min_length=1, max_length=120)
    notes: str = Field(default="", max_length=2000)
    hours: int = Field(ge=1, le=168)


def connect():
    db = sqlite3.connect(DB)
    db.execute("CREATE TABLE IF NOT EXISTS studies(id INTEGER PRIMARY KEY, payload TEXT NOT NULL)")
    return closing(db)


@router.get("")
def studies() -> list[dict[str, Any]]:
    with connect() as db:
        return [json.loads(row[1]) | {"id": row[0]} for row in
                db.execute("SELECT id, payload FROM studies ORDER BY id DESC")]


@router.get("/compare")
def compare(ids: list[int] = Query(min_length=2, max_length=6)) -> list[dict[str, Any]]:
    saved = {s["id"]: s for s in studies()}
    if len(set(ids)) != len(ids) or not all(i in saved for i in ids):
        raise HTTPException(400, "ids")
    return [saved[i] for i in ids]


@router.post("")
def create(body: Study) -> dict[str, Any]:
    end = time.time()
    start = end - body.hours * 3600
    with closing(sqlite3.connect(f"file:{flightlog.DB_PATH}?mode=ro", uri=True)) as log:
        count, km, rssi = log.execute(
            "SELECT count(*),max(km),avg(rssi) FROM positions WHERE ts BETWEEN ? AND ?", (start, end)
        ).fetchone()
        drops = log.execute(
            "SELECT count(*) FROM station_events WHERE kind='usb' AND detail LIKE 'queda%' AND ts BETWEEN ? AND ?",
            (start, end)
        ).fetchone()[0]
    captures = []
    for path in sats.SAT_DIR.glob("*/capture.json"):
        try:
            meta = json.loads(path.read_text())
            if isinstance(meta, dict) and start <= float(meta.get("start") or 0) <= end:
                captures.append(meta)
        except (OSError, ValueError, TypeError):
            continue
    noise = [c["noise_db"] for c in captures if isinstance(c.get("noise_db"), (float, int))]
    payload = body.model_dump() | {
        "end": end, "positions": count, "max_km": km, "rssi": rssi, "usb": drops,
        "captures": len(captures), "images": sum(bool(c.get("images")) for c in captures),
        "noise": sum(noise) / len(noise) if noise else None,
    }
    with connect() as db:
        row = db.execute("INSERT INTO studies(payload) VALUES (?)", (json.dumps(payload),))
        db.commit()
        return payload | {"id": row.lastrowid}
