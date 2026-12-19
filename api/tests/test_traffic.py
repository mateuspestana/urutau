import asyncio
from unittest.mock import AsyncMock, Mock

import httpx

from app import main, range_study
from app.traffic import Traffic


def test_shared_snapshot(monkeypatch):
    from app import aircraftdb, store

    async def check():
        source = Traffic()
        client = AsyncMock()
        source.client = client
        client.get.return_value = Mock(**{"json.return_value": {"aircraft": [{"hex": "abcd"}]}})
        monkeypatch.setattr(aircraftdb, "enrich", AsyncMock())
        cfg = {}
        monkeypatch.setattr(store, "load_config", lambda: cfg)
        a, b = await asyncio.gather(source.snapshot(), source.snapshot())
        assert a == b and len(a["aircraft"]) == 1
        client.get.assert_awaited_once()
        aircraftdb.enrich.assert_awaited_once()
        cfg["adsb_url"] = "http://different"
        client.get.side_effect = httpx.ConnectError("offline")
        assert (await source.snapshot())["aircraft"] == []
        assert client.get.await_count == 2
        await source.close()
        client.aclose.assert_awaited_once()

    asyncio.run(check())


def test_range_summary(monkeypatch):
    monkeypatch.setattr(range_study.study, "polar_max_km", [0.0] * 359 + [123.456])
    assert asyncio.run(main.range_totals()) == {"max_km": 123.46, "sectors_hit": 1}


def test_stream(monkeypatch):
    async def check():
        monkeypatch.setattr(main.auth, "auth_required", lambda: False)
        monkeypatch.setattr(main.traffic, "snapshot", AsyncMock(return_value={"aircraft": []}))
        res = await main.live_events(Mock())
        assert res.headers["X-Accel-Buffering"] == "no"
        assert (await anext(res.body_iterator)).startswith("event: mode")
        assert (await anext(res.body_iterator)).startswith("event: aircraft")
        await res.body_iterator.aclose()

    asyncio.run(check())


def test_hourly_gaps_and_unique_aircraft(tmp_path, monkeypatch):
    from app import flightlog

    monkeypatch.setattr(flightlog, "DB_PATH", tmp_path / "test.db")
    monkeypatch.setattr(flightlog, "_conn", None)
    monkeypatch.setattr(flightlog, "_active", {})
    monkeypatch.setattr(flightlog.time, "time", lambda: 10860)
    for ts in (10810, 10840):
        flightlog.ingest([{"hex": "abcdef", "lat": 1, "lon": 2, "alt_baro": 6123, "rssi": -15}], (1, 1), now=ts)
    rows = flightlog.telemetry(2)
    assert rows[0]["aircraft"] is None
    assert rows[1]["aircraft"] == 1
    assert rows[1]["rssi"] == -15
    assert flightlog.coverage()[0]["feet"] == 5000
    replay = flightlog.replay(10810, 10840)
    assert len(replay["points"]) == 1 and not replay["truncated"]
    assert replay["points"][0]["hex"] == "abcdef"
    flightlog.close()


def test_scanner_rejects_stale_session():
    import pytest
    from fastapi import HTTPException

    with pytest.raises(HTTPException) as error:
        asyncio.run(main.set_mode(main.ModeRequest(mode="fm", scan_started_at=-1)))
    assert error.value.status_code == 409


def test_studies(tmp_path, monkeypatch):
    from app import experiments, flightlog, sats

    monkeypatch.setattr(experiments, "DB", tmp_path / "studies.db")
    monkeypatch.setattr(sats, "SAT_DIR", tmp_path)
    monkeypatch.setattr(flightlog, "DB_PATH", tmp_path / "flightlog.db")
    monkeypatch.setattr(flightlog, "_conn", None)
    flightlog.init()
    for name in ("A", "B"):
        experiments.create(experiments.Study(title=name, antenna="dipolo", hours=1))
    assert [r["title"] for r in experiments.compare([1, 2])] == ["A", "B"]
    assert experiments.studies()[0]["max_km"] is None
    flightlog.close()
