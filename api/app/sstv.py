# Autor: Matheus C. Pestana
"""SSTV da ISS (e de outros satélites que a ARISS anunciar): passagens dentro dos eventos, captura,
estado ao vivo e galeria.

A captura grava em /data/sstv/<data>_<satélite>/: `audio.wav` (12 kHz, para reprocessar), as imagens
`img-NNN-<modo>.png` do decodificador e `capture.json` (evento, frequência, imagens, veredito).
"""
from __future__ import annotations

import asyncio
import json
import re
import shutil
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx
from skyfield.api import EarthSatellite, wgs84

from . import decoders, sats, sdr, sstv_events, store

SSTV_DIR = store.DATA / "sstv"
TLE_PATH = store.DATA / "sstv_tle.json"
TLE_MAX_AGE_S = 24 * 3600
PASS_HORIZON_DAYS = 10
MIN_PASS_EL = 5.0
REPROCESS_TIMEOUT_S = 300.0

live: dict[str, Any] = {}
_finalize_lock = asyncio.Lock()
_monitor_task: asyncio.Task | None = None
_passes_cache: dict[str, Any] = {"key": None, "at": 0.0, "items": []}


# ---------- TLE e passagens dentro dos eventos ----------

async def _fetch_tle(norad: int) -> list[str] | None:
    async with httpx.AsyncClient(timeout=15.0, headers={"User-Agent": "rtl-sdr-station/1.0"}) as client:
        r = await client.get("https://celestrak.org/NORAD/elements/gp.php",
                             params={"CATNR": norad, "FORMAT": "tle"})
    lines = [ln.strip() for ln in r.text.splitlines() if ln.strip()]
    if r.status_code == 200 and len(lines) >= 3 and lines[1].startswith("1 "):
        return lines[:3]
    return None


async def tle_for(norad: int) -> list[str] | None:
    """TLE do satélite do evento. A ISS vem do cache de satélites; os outros, de /data/sstv_tle.json."""
    if norad == sstv_events.ISS_NORAD:
        lines = ((await sats.tles()).get("tle") or {}).get("iss")
        if lines:
            return list(lines)
    try:
        cache = json.loads(TLE_PATH.read_text())
    except (OSError, ValueError):
        cache = {}
    item = cache.get(str(norad)) or {}
    if time.time() - float(item.get("fetched") or 0) > TLE_MAX_AGE_S or not item.get("tle"):
        try:
            fresh = await _fetch_tle(norad)
            if fresh:
                item = {"fetched": time.time(), "tle": fresh}
                cache[str(norad)] = item
                TLE_PATH.write_text(json.dumps(cache))
        except Exception as e:
            decoders.log["sstv"].append(f"api: TLE {norad} não baixou ({e}); usando o cache")
    return item.get("tle")


def event_passes(event: dict[str, Any], lines: list[str], lat: float, lon: float,
                 mask: list[dict[str, float]], now: float, horizon_s: float) -> list[dict[str, Any]]:
    """Passagens do satélite do evento dentro da janela do evento (e do horizonte), com céu livre."""
    t0 = max(float(event["start"]), now - 900)
    t1 = min(float(event["end"]), now + horizon_s)
    if t1 <= t0:
        return []
    ts = sats._ts
    sat = EarthSatellite(lines[1], lines[2], lines[0], ts)
    here = wgs84.latlon(lat, lon, 20)
    # começa um pouco antes: uma passagem que já começou também conta
    times, evs = sat.find_events(here, ts.from_datetime(datetime.fromtimestamp(t0, UTC) - timedelta(minutes=15)),
                                 ts.from_datetime(datetime.fromtimestamp(t1, UTC)), altitude_degrees=MIN_PASS_EL)
    out: list[dict[str, Any]] = []
    cur: dict[str, Any] = {}
    for t, ev in zip(times, evs, strict=True):
        alt, az, _ = (sat - here).at(t).altaz()
        if ev == 0:
            cur = {"aos": t.utc_datetime().timestamp(), "aos_az": round(az.degrees)}
        elif ev == 1 and cur:
            cur |= {"tca": t.utc_datetime().timestamp(), "max_el": round(alt.degrees, 1)}
        elif ev == 2 and cur.get("tca"):
            cur |= {"los": t.utc_datetime().timestamp(), "los_az": round(az.degrees)}
            # a janela do evento corta a passagem: só vale o trecho em que a transmissão está no ar
            if cur["los"] > float(event["start"]) and cur["aos"] < float(event["end"]) and cur["los"] > now:
                clear_s, clear_max = sats._clear_stats(sat, here, cur["aos"], cur["los"], mask)
                norad = int(event.get("norad") or sstv_events.ISS_NORAD)
                out.append(cur | {
                    "id": f"sstv:{norad}:{int(cur['aos'])}", "kind": "sstv", "norad": norad,
                    "name": event.get("sat_name") or "ISS", "freq": event.get("freq_mhz"),
                    "sstv_mode": event.get("mode"), "event_id": event.get("id"),
                    "event_title": event.get("title"), "clear_s": clear_s, "clear_max_el": clear_max,
                })
            cur = {}
    return out


def mark_blocked(items: list[dict[str, Any]], cfg: dict[str, Any]) -> list[dict[str, Any]]:
    """Com máscara de horizonte, passagem com menos céu livre que `sstv_min_clear_s` fica de fora."""
    has_mask = bool(sats.parse_mask(cfg.get("sat_horizon_mask")))
    need = float(cfg.get("sstv_min_clear_s") or 0)
    return [p | {"blocked": bool(has_mask and float(p.get("clear_s") or 0) < need)} for p in items]


def active_events(events: list[dict[str, Any]], now: float) -> list[dict[str, Any]]:
    """Confirmados, com frequência, ainda não terminados."""
    return [e for e in events if e.get("status") == "confirmed" and e.get("start") and e.get("end")
            and e.get("freq_mhz") and float(e["end"]) > now]


async def passes(events: list[dict[str, Any]] | None = None, force: bool = False) -> list[dict[str, Any]]:
    """Passagens dentro dos eventos ativos/próximos (cache de 30 min por conjunto de eventos e máscara)."""
    cfg = store.load_config()
    now = time.time()
    if events is None:
        events = (await sstv_events.all_events()).get("events") or []
    evs = active_events(events, now)
    rx = store.receiver()
    if rx is None or not evs:
        return []
    mask = sats.parse_mask(cfg.get("sat_horizon_mask"))
    key = json.dumps([[e["id"], e["start"], e["end"], e.get("norad")] for e in evs] + [mask, list(rx)])
    if not force and _passes_cache["key"] == key and now - _passes_cache["at"] < 1800:
        items = _passes_cache["items"]
    else:
        items = []
        for e in evs:
            lines = await tle_for(int(e.get("norad") or sstv_events.ISS_NORAD))
            if not lines:
                continue
            items += await asyncio.to_thread(event_passes, e, lines, rx[0], rx[1], mask, now,
                                             PASS_HORIZON_DAYS * 86400.0)
        items.sort(key=lambda p: p["aos"])
        _passes_cache.update(key=key, at=now, items=items)
    return mark_blocked([p for p in items if p["los"] > now], cfg)


# ---------- captura ----------

def _write_meta(out: Path, patch: dict[str, Any]) -> None:
    path = out / "capture.json"
    try:
        meta = json.loads(path.read_text())
    except (OSError, ValueError):
        meta = {}
    meta.update(patch)
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(meta, indent=2, ensure_ascii=False))
    tmp.replace(path)


def handle_event(line: str) -> dict[str, Any] | None:
    """Uma linha JSON do `urutau-sstv` → estado ao vivo (e capture.json a cada imagem)."""
    try:
        ev = json.loads(line)
    except ValueError:
        line = line.strip()
        if line:
            decoders.log["sstv"].append(line[:300])
        return None
    if not isinstance(ev, dict):
        return None
    kind = ev.get("ev")
    now = time.time()
    if kind == "vis":
        # o decodificador junta a imagem inteira antes de montar: o progresso é o tempo desde o VIS
        live.update(mode=ev.get("mode"), lines=ev.get("lines"), seconds=ev.get("seconds"),
                    receiving=True, vis_at=now)
        live["vis_count"] = int(live.get("vis_count") or 0) + 1
        decoders.log["sstv"].append(f"VIS: {ev.get('mode')} ({ev.get('width')}x{ev.get('lines')}, "
                                    f"{ev.get('seconds')} s, desvio {ev.get('shift_hz')} Hz)")
    elif kind == "image":
        img = {"file": ev.get("file"), "mode": ev.get("mode"), "width": ev.get("width"),
               "height": ev.get("height"), "partial": bool(ev.get("partial")), "lines": ev.get("lines"),
               "at": now}
        live.setdefault("images", []).append(img)
        live.update(receiving=False)
        decoders.log["sstv"].append(f"imagem: {img['file']}" + (" (incompleta)" if img["partial"] else ""))
        if live.get("dir"):
            _write_meta(SSTV_DIR / str(live["dir"]), {"images": live["images"]})
    elif kind == "error":
        decoders.log["sstv"].append(f"decodificador: {ev.get('msg')}")
    elif kind == "done":
        live["decoder_done"] = True
    return ev


def verdict(images: list[dict[str, Any]], vis_count: int, interrupted: bool) -> str:
    if any(not i.get("partial") for i in images):
        return "ok"
    if images:
        return "partial"
    if interrupted:
        return "interrupted"
    return "no_signal" if not vis_count else "no_image"


def live_status() -> dict[str, Any] | None:
    if not live:
        return None
    return dict(live)


def _slug(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-") or "sat"


async def start_capture(freq: float | None, gain: float | None, extra: dict[str, Any] | None) -> str:
    global _monitor_task
    extra = extra or {}
    cfg = store.load_config()
    if freq is None:
        return "SSTV: falta a frequência"
    g = float(gain if gain is not None else cfg.get("sstv_gain", 40.0))
    dur = int(extra.get("duration") or 600)
    name = str(extra.get("sat_name") or extra.get("sat") or "ISS")
    now = time.time()
    out = SSTV_DIR / f"{datetime.now().strftime('%Y%m%d_%H%M')}_{_slug(name)}"
    out.mkdir(parents=True, exist_ok=True)
    live.clear()
    live.update({"dir": out.name, "sat_name": name, "norad": extra.get("norad"), "freq_mhz": float(freq),
                 "gain": g, "started_at": now, "until": now + dur, "event_id": extra.get("event_id"),
                 "event_title": extra.get("event_title"), "expected_mode": extra.get("sstv_mode"),
                 "images": [], "vis_count": 0, "mode": None, "lines": None, "seconds": None,
                 "receiving": False, "finalized": False})
    _write_meta(out, {"sat_name": name, "norad": extra.get("norad"), "freq_mhz": float(freq), "gain": g,
                      "start": now, "duration": dur, "event_id": extra.get("event_id"),
                      "event_title": extra.get("event_title"), "expected_mode": extra.get("sstv_mode"),
                      "max_el": extra.get("max_el"), "images": []})
    if _monitor_task and not _monitor_task.done():
        _monitor_task.cancel()
    await sdr.start_sstv(float(freq), g, out, dur, handle_event,
                         {"sat": name, "dir": out.name, "event_id": extra.get("event_id")},
                         after_ok=_after_natural_end)
    _monitor_task = asyncio.create_task(_monitor())
    return ""


async def _after_natural_end() -> None:
    """Fim do áudio: fecha a captura e, se ela foi manual, devolve o dongle ao último modo escolhido."""
    from . import modes, schedule  # import tardio: os dois chegam aqui
    await finalize_capture()
    if not schedule.job and sdr.state.mode == "idle":
        st = modes.remembered()
        await modes.apply(st["mode"], st.get("freq"), st.get("gain"), st.get("freqs"), origin="sstv: fim")


async def _monitor() -> None:
    """Se a pessoa (ou a agenda) troca de modo no meio, a captura fecha como interrompida."""
    try:
        while True:
            await asyncio.sleep(2)
            if not live or live.get("finalized"):
                return
            if sdr.state.mode != "sstv":
                await asyncio.sleep(1)  # dá tempo de o fim natural chegar primeiro
                if not live.get("finalized"):
                    await finalize_capture(interrupted=not live.get("decoder_done"))
                return
    except asyncio.CancelledError:
        pass


async def finalize_capture(*, interrupted: bool = False) -> None:
    async with _finalize_lock:
        if not live or live.get("finalized"):
            return
        live["finalized"] = True
        live["receiving"] = False
        out = SSTV_DIR / str(live.get("dir"))
        images = list(live.get("images") or [])
        # o decodificador foi morto antes de avisar: conta o que ficou na pasta
        if not images and out.is_dir():
            images = [{"file": p.name, "partial": "parcial" in p.name} for p in sorted(out.glob("img-*.png"))]
        v = verdict(images, int(live.get("vis_count") or 0), interrupted)
        live["verdict"] = v
        _write_meta(out, {"end": time.time(), "images": images, "vis_count": live.get("vis_count") or 0,
                          "verdict": v, "interrupted": interrupted})
        decoders.log["sstv"].append(f"api: captura SSTV fechada ({v}, {len(images)} imagem(ns))")


# ---------- galeria ----------

def _images(d: Path) -> list[str]:
    return sorted(str(p.relative_to(SSTV_DIR)) for p in d.glob("img-*.png") if p.is_file())


def captures(limit: int = 40) -> list[dict[str, Any]]:
    if not SSTV_DIR.exists():
        return []
    out: list[dict[str, Any]] = []
    dirs = sorted((p for p in SSTV_DIR.iterdir() if p.is_dir() and not p.name.startswith(".")), reverse=True)
    for d in dirs[:limit]:
        try:
            meta = json.loads((d / "capture.json").read_text())
        except (OSError, ValueError):
            meta = {}
        imgs = _images(d)
        size = sum(p.stat().st_size for p in d.rglob("*") if p.is_file())
        out.append(meta | {"dir": d.name, "images": imgs, "image_count": len(imgs), "bytes": size,
                           "has_audio": (d / "audio.wav").is_file(),
                           "running": bool(live and live.get("dir") == d.name and not live.get("finalized"))})
    return out


def safe_path(rel: str) -> Path | None:
    return sats.safe_path(rel, SSTV_DIR)


def make_thumb(rel: str, w: int = 480) -> Path | None:
    return sats.make_thumb(rel, w, SSTV_DIR)


def safe_capture_dir(dirname: str) -> Path | None:
    return sats.safe_capture_dir(dirname, SSTV_DIR)


def zip_capture(dirname: str) -> Path | None:
    return sats.zip_capture(dirname, SSTV_DIR)


def _running(dirname: str) -> bool:
    return bool(live and live.get("dir") == dirname and not live.get("finalized"))


def delete_capture(dirname: str) -> tuple[bool, str]:
    p = safe_capture_dir(dirname)
    if not p:
        return False, "caminho inválido"
    if _running(dirname):
        return False, "captura em andamento"
    shutil.rmtree(p)
    return True, ""


async def reprocess_capture(dirname: str) -> tuple[bool, str, int]:
    """Decodifica de novo o `audio.wav` com o `slowrx-cli` (as imagens antigas saem antes)."""
    out = safe_capture_dir(dirname)
    if not out:
        return False, "caminho inválido", 0
    if _running(dirname):
        return False, "captura em andamento", 0
    wav = out / "audio.wav"
    if not wav.is_file() or wav.stat().st_size < 12000 * 2:
        return False, "sem áudio gravado", 0
    for p in out.glob("img-*.png"):
        p.unlink(missing_ok=True)
    proc = await asyncio.create_subprocess_exec(
        "slowrx-cli", "-i", str(wav), "-o", str(out), "-q",
        stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE)
    try:
        _, err = await asyncio.wait_for(proc.communicate(), timeout=REPROCESS_TIMEOUT_S)
    except TimeoutError:
        proc.kill()
        return False, "tempo esgotado", 0
    files = sorted(out.glob("img-*.png"))
    images = [{"file": p.name, "mode": p.stem.split("-", 2)[-1], "partial": False} for p in files]
    meta_patch: dict[str, Any] = {"images": images, "reprocessed": time.time()}
    if images:
        meta_patch["verdict"] = "ok"
    _write_meta(out, meta_patch)
    if not images and proc.returncode not in (0, 1):
        return False, (err or b"").decode(errors="replace").strip()[-300:] or "slowrx-cli falhou", 0
    return True, "", len(images)
