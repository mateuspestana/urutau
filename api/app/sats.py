# Autor: Matheus C. Pestana
"""Satélites: previsão de passagens (skyfield + TLE do CelesTrak) e captura LRPT dos Meteor-M
com o SatDump. A agenda unificada mora em `schedule.py` (este módulo só reexporta o necessário).
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx
from skyfield.api import EarthSatellite, load, wgs84

from . import decoders, satdump_cfg, sdr, store

SAT_DIR = store.DATA / "sat"
THUMB_DIR = SAT_DIR / ".thumbs"
TLE_PATH = store.DATA / "tle.json"
TLE_MAX_AGE_S = 24 * 3600
TRACK_STEP_S = 10.0
THUMB_MAX_W = 1280
THUMB_MIN_W = 32
IMAGES_MAX = 80
PRODUCT_DIRS = ("MSU-MR", "MSU-MR (Filled)")
ZIP_SKIP_SUFFIXES = (".cadu", ".cbor")

# Limiares do veredito (dados reais da estação, antena de estoque, nov/2026)
SNR_WEAK_DB = 3.0
PIPELINE_SWITCH_S = 120.0
PIPELINE_SWITCH_SNR_DB = 4.0
SYNC_LINE_INTERVAL_S = 10.0
MIN_CAPTURE_S = 60.0
PIPELINE_72K = "meteor_m2-x_lrpt"
PIPELINE_80K = "meteor_m2-x_lrpt_80k"
# O SatDump ao vivo só roda demod + decodificador (live_cfg do pipeline); as imagens MSU-MR
# saem da etapa seguinte, que precisa de --finish_processing ou de uma rodada offline sobre o .cadu.
OFFLINE_TIMEOUT_S = 600.0
MIN_CADU_BYTES = 1024 * 50
# Máscara de horizonte: abaixo de 10° quase nunca sai imagem, então "céu livre" começa aí
CLEAR_MIN_EL_DEG = 10.0
SKY_SECTOR_DEG = 30
SKY_EL_BANDS = (0.0, 20.0, 40.0, 60.0, 90.0)
SKY_POINTS_MAX = 4000

# NOAA 15/18/19 (APT) foram desativados em 2025; ficam de fora.
SATS: list[dict[str, Any]] = [
    {"id": "meteor-m2-3", "name": "Meteor-M2 3", "norad": 57166, "freq": 137.9, "kind": "lrpt",
     "pipeline": PIPELINE_72K},
    {"id": "meteor-m2-4", "name": "Meteor-M2 4", "norad": 59051, "freq": 137.9, "kind": "lrpt",
     "pipeline": PIPELINE_72K},
    {"id": "iss", "name": "ISS", "norad": 25544, "freq": 437.55, "kind": "info",
     "note": "SSTV nos eventos da ARISS (437.550 FM desde 2026; aba SSTV), voz em 145.800 e APRS em 145.825"},
]
BY_ID = {s["id"]: s for s in SATS}

# Estado da captura em curso (SNR/sync por passagem; o log da UI não serve como fonte)
live: dict[str, Any] = {}
# satélite e receptor da captura em curso, para marcar az/el de cada linha de sincronismo
_sky_ctx: dict[str, Any] = {}
_finalize_lock = asyncio.Lock()
_monitor_task: asyncio.Task | None = None

_ts = load.timescale()
_passes: dict[str, Any] = {"at": 0.0, "items": []}


# ---------- máscara de horizonte ----------

def parse_mask(raw: Any) -> list[dict[str, float]]:
    """Setores bloqueados `{az_from, az_to, el}`: de az_from a az_to no sentido horário, céu tapado até `el`."""
    out: list[dict[str, float]] = []
    for item in raw or []:
        try:
            a = float(item["az_from"]) % 360
            b = float(item["az_to"]) % 360
            el = max(0.0, min(90.0, float(item["el"])))
        except (KeyError, TypeError, ValueError):
            continue
        if el > 0:
            out.append({"az_from": round(a, 1), "az_to": round(b, 1), "el": round(el, 1)})
    return out


def _in_sector(az: float, a: float, b: float) -> bool:
    az %= 360
    return a <= az <= b if a <= b else (az >= a or az <= b)


def sky_blocked(az: float, el: float, mask: list[dict[str, float]]) -> bool:
    return any(_in_sector(az, m["az_from"], m["az_to"]) and el < m["el"] for m in mask)


def sky_clear(az: float, el: float, mask: list[dict[str, float]]) -> bool:
    return el >= CLEAR_MIN_EL_DEG and not sky_blocked(az, el, mask)


def _clear_stats(sat: Any, here: Any, aos: float, los: float,
                 mask: list[dict[str, float]]) -> tuple[float, float]:
    """Segundos da passagem em céu livre e a maior elevação vista nesse trecho."""
    clear_s, clear_max = 0.0, 0.0
    t = aos
    while t <= los:
        alt, az, _ = (sat - here).at(_ts.from_datetime(datetime.fromtimestamp(t, UTC))).altaz()
        if sky_clear(az.degrees, alt.degrees, mask):
            clear_s += TRACK_STEP_S
            clear_max = max(clear_max, alt.degrees)
        t += TRACK_STEP_S
    return clear_s, round(clear_max, 1)


def mark_blocked(items: list[dict[str, Any]], cfg: dict[str, Any]) -> list[dict[str, Any]]:
    """`blocked`: com máscara definida, passagem LRPT com menos céu livre que `sat_min_clear_s`."""
    has_mask = bool(parse_mask(cfg.get("sat_horizon_mask")))
    need = float(cfg.get("sat_min_clear_s") or 0)
    return [p | {"blocked": bool(has_mask and p.get("kind") == "lrpt"
                                 and float(p.get("clear_s") or 0) < need)} for p in items]


# ---------- TLE e passagens ----------

async def _fetch_tles() -> dict[str, list[str]]:
    out: dict[str, list[str]] = {}
    async with httpx.AsyncClient(timeout=15.0, headers={"User-Agent": "rtl-sdr-station/1.0"}) as client:
        for s in SATS:
            r = await client.get("https://celestrak.org/NORAD/elements/gp.php",
                                 params={"CATNR": s["norad"], "FORMAT": "tle"})
            lines = [ln.strip() for ln in r.text.splitlines() if ln.strip()]
            if r.status_code == 200 and len(lines) >= 3 and lines[1].startswith("1 "):
                out[s["id"]] = lines[:3]
    return out


async def tles() -> dict[str, Any]:
    cached: dict[str, Any] = {}
    if TLE_PATH.exists():
        try:
            cached = json.loads(TLE_PATH.read_text())
        except ValueError:
            cached = {}
    if time.time() - cached.get("fetched", 0) > TLE_MAX_AGE_S or not cached.get("tle"):
        try:
            fresh = await _fetch_tles()
            if fresh:
                cached = {"fetched": time.time(), "tle": cached.get("tle", {}) | fresh}
                TLE_PATH.write_text(json.dumps(cached))
        except Exception as e:
            decoders.log["sat"].append(f"api: TLE não baixou ({e}); usando o cache")
    return cached


def _compute(tle: dict[str, list[str]], lat: float, lon: float, hours: float, min_el: float,
             start: datetime | None = None,
             mask: list[dict[str, float]] | None = None) -> list[dict[str, Any]]:
    here = wgs84.latlon(lat, lon, 20)
    begin = start or datetime.now(UTC)
    t0 = _ts.from_datetime(begin)
    t1 = _ts.from_datetime(begin + timedelta(hours=hours))
    items: list[dict[str, Any]] = []
    for sid, lines in tle.items():
        meta = BY_ID.get(sid)
        if not meta:
            continue
        sat = EarthSatellite(lines[1], lines[2], lines[0], _ts)
        times, events = sat.find_events(here, t0, t1, altitude_degrees=5.0)
        cur: dict[str, Any] = {}
        for t, ev in zip(times, events, strict=True):
            if ev == 0:
                cur = {"aos": t.utc_datetime().timestamp()}
                cur["aos_az"] = round((sat - here).at(t).altaz()[1].degrees)
            elif ev == 1 and cur:
                alt, az, _ = (sat - here).at(t).altaz()
                cur["tca"] = t.utc_datetime().timestamp()
                cur["max_el"] = round(alt.degrees, 1)
            elif ev == 2 and cur.get("tca"):
                cur["los"] = t.utc_datetime().timestamp()
                cur["los_az"] = round((sat - here).at(t).altaz()[1].degrees)
                if cur["max_el"] >= min_el or meta["kind"] == "info":
                    if meta["kind"] == "lrpt":
                        cur["clear_s"], cur["clear_max_el"] = _clear_stats(
                            sat, here, cur["aos"], cur["los"], mask or [])
                    items.append(cur | {
                        "sat": sid, "name": meta["name"], "freq": meta["freq"],
                        "kind": meta["kind"], "id": pass_id(sid, cur["aos"]),
                    })
                cur = {}
    items.sort(key=lambda p: p["aos"])
    return items


def pass_id(sat: str, aos: float) -> str:
    """Id estável da passagem: satélite + AOS inteiro (epoch)."""
    return f"{sat}-{int(aos)}"


def parse_pass_id(pid: str) -> tuple[str, int] | None:
    if not pid or "-" not in pid:
        return None
    sat, aos_s = pid.rsplit("-", 1)
    if sat not in BY_ID:
        return None
    try:
        return sat, int(aos_s)
    except ValueError:
        return None


def _sample_track(sat_id: str, aos: float, los: float, lat: float, lon: float,
                  lines: list[str], step: float = TRACK_STEP_S) -> list[dict[str, Any]]:
    """Amostras az/el a cada `step` s entre AOS e LOS (inclusive)."""
    here = wgs84.latlon(lat, lon, 20)
    sat = EarthSatellite(lines[1], lines[2], lines[0], _ts)
    if los < aos:
        return []
    n = int((los - aos) / step) + 1
    samples: list[dict[str, Any]] = []
    for i in range(n):
        t = aos + i * step
        if t > los + 1e-6:
            break
        ti = _ts.from_datetime(datetime.fromtimestamp(t, UTC))
        alt, az, _ = (sat - here).at(ti).altaz()
        samples.append({"t": round(t, 1), "az": round(az.degrees, 1), "el": round(alt.degrees, 1)})
    if samples and samples[-1]["t"] < los - 0.5:
        ti = _ts.from_datetime(datetime.fromtimestamp(los, UTC))
        alt, az, _ = (sat - here).at(ti).altaz()
        samples.append({"t": round(los, 1), "az": round(az.degrees, 1), "el": round(alt.degrees, 1)})
    return samples


async def track(pass_key: str) -> dict[str, Any] | None:
    """Trajetória az/el de uma passagem (`sat-aos`). Reusa TLE em cache e `_compute`."""
    parsed = parse_pass_id(pass_key)
    if not parsed:
        return None
    sat_id, aos_i = parsed
    rx = store.receiver()
    if rx is None:
        return None
    data = await tles()
    tle = data.get("tle") or {}
    lines = tle.get(sat_id)
    if not lines:
        return None
    # tenta achar a passagem no cache; senão recalcula janela curta em torno do AOS
    items = _passes.get("items") or []
    match = next((p for p in items if p.get("id") == pass_key or (
        p["sat"] == sat_id and int(p["aos"]) == aos_i)), None)
    if not match:
        start = datetime.fromtimestamp(aos_i - 600, UTC)
        items = await asyncio.to_thread(_compute, {sat_id: lines}, rx[0], rx[1], 6.0, 0.0, start)
        match = next((p for p in items if p["sat"] == sat_id and int(p["aos"]) == aos_i), None)
    if not match:
        return None
    samples = await asyncio.to_thread(
        _sample_track, sat_id, match["aos"], match["los"], rx[0], rx[1], lines)
    return {
        "id": pass_key,
        "sat": sat_id,
        "name": match.get("name") or BY_ID[sat_id]["name"],
        "aos": match["aos"],
        "los": match["los"],
        "tca": match.get("tca"),
        "max_el": match.get("max_el"),
        "step_s": TRACK_STEP_S,
        "points": samples,
    }


def _altaz_now(sat_id: str, lines: list[str], lat: float, lon: float) -> dict[str, Any]:
    here = wgs84.latlon(lat, lon, 20)
    sat = EarthSatellite(lines[1], lines[2], lines[0], _ts)
    t = _ts.now()
    alt, az, _ = (sat - here).at(t).altaz()
    meta = BY_ID[sat_id]
    return {
        "sat": sat_id,
        "name": meta["name"],
        "az": round(az.degrees, 1),
        "el": round(alt.degrees, 1),
        "above": bool(alt.degrees > 0),  # numpy.bool não serializa no FastAPI
    }


async def now_positions() -> list[dict[str, Any]]:
    """Az/el atuais de cada satélite rastreado (com TLE em cache)."""
    rx = store.receiver()
    if rx is None:
        return []
    data = await tles()
    tle = data.get("tle") or {}
    out: list[dict[str, Any]] = []
    for sid, lines in tle.items():
        if sid not in BY_ID:
            continue
        out.append(await asyncio.to_thread(_altaz_now, sid, lines, rx[0], rx[1]))
    return out


async def passes(force: bool = False) -> list[dict[str, Any]]:
    cfg = store.load_config()
    mask = parse_mask(cfg.get("sat_horizon_mask"))
    if (not force and time.time() - _passes["at"] < 1800 and _passes["items"]
            and _passes.get("mask") == mask):
        return mark_blocked([p for p in _passes["items"] if p["los"] > time.time()], cfg)
    rx = store.receiver()
    if rx is None:  # sem localização não há como calcular passagens
        return []
    data = await tles()
    tle = data.get("tle") or {}
    if not tle:
        return []
    items = await asyncio.to_thread(_compute, tle, rx[0], rx[1], 48.0, 0.0, None, mask)
    _passes.update(at=time.time(), items=items, tle_fetched=data.get("fetched"), mask=mask)
    return mark_blocked([p for p in items if p["los"] > time.time()], cfg)


# ---------- captura ----------

_SNR_RE = re.compile(r"SNR\s*:\s*(-?\d+(?:\.\d+)?)\s*dB", re.I)
_PEAK_RE = re.compile(r"Peak\s*SNR\s*:\s*(-?\d+(?:\.\d+)?)\s*dB", re.I)
_VITERBI_RE = re.compile(r"Viterbi\s*:\s*(SYNCED|NOSYNC)", re.I)
_DEFRAMER_RE = re.compile(r"Deframer\s*:\s*(SYNCED|NOSYNC)", re.I)


def _strip_ansi(line: str) -> str:
    return re.sub(r"\x1b\[[0-9;]*m", "", line).strip()


def ingest_satdump_line(text: str, stats: dict[str, Any] | None = None) -> dict[str, Any]:
    """Atualiza stats a partir de uma linha do SatDump. Função pura sobre o dict (mutável)."""
    st = stats if stats is not None else live
    if not text or not st:
        return st
    now = time.time()
    m = _PEAK_RE.search(text)
    if m:
        peak = float(m.group(1))
        st["snr_peak"] = max(float(st.get("snr_peak") or 0), peak)
    m = _SNR_RE.search(text)
    if m:
        snr = float(m.group(1))
        st["snr_last"] = snr
        if snr > 0:
            n = int(st.get("samples") or 0) + 1
            mean = float(st.get("snr_mean") or 0)
            st["snr_mean"] = mean + (snr - mean) / n
            st["samples"] = n
        if st.get("snr_peak") is None:
            st["snr_peak"] = snr
        else:
            st["snr_peak"] = max(float(st["snr_peak"]), snr)
    vm = _VITERBI_RE.search(text)
    if vm:
        if vm.group(1).upper() == "SYNCED":
            st["viterbi_sync_n"] = int(st.get("viterbi_sync_n") or 0) + 1
            st.setdefault("first_sync_ts", now)
    dm = _DEFRAMER_RE.search(text)
    if dm:
        if dm.group(1).upper() == "SYNCED":
            st["deframer_sync_n"] = int(st.get("deframer_sync_n") or 0) + 1
            st.setdefault("first_sync_ts", now)
    sync_n = max(int(st.get("viterbi_sync_n") or 0), int(st.get("deframer_sync_n") or 0))
    st["sync_seconds"] = round(sync_n * SYNC_LINE_INTERVAL_S, 1)
    st["elapsed"] = round(now - float(st.get("started_at") or now), 1)
    return st


def verdict(stats: dict[str, Any], image_count: int, elapsed: float) -> str:
    """Veredito da captura a partir das estatísticas medidas nesta passagem."""
    if elapsed < MIN_CAPTURE_S:
        return "interrupted"
    if image_count >= 1:
        return "ok"
    synced = bool(stats.get("first_sync_ts") or (stats.get("viterbi_sync_n") or 0) > 0
                  or (stats.get("deframer_sync_n") or 0) > 0)
    if synced:
        return "locked_no_image"
    peak = float(stats.get("snr_peak") or 0)
    if peak >= SNR_WEAK_DB:
        return "weak"
    return "no_signal"


def _pipeline_id(cfg: dict[str, Any], forced: str | None = None) -> str:
    if forced:
        return forced
    choice = str(cfg.get("sat_pipeline") or "auto").lower()
    if choice == "80k":
        return PIPELINE_80K
    if choice == "72k":
        return PIPELINE_72K
    return PIPELINE_72K  # auto começa em 72k


def _count_images(out: Path) -> int:
    return sum(1 for p in out.rglob("*") if p.is_file() and p.suffix.lower() in (".png", ".jpg"))


def _write_capture_meta(out: Path, extra: dict[str, Any]) -> None:
    path = out / "capture.json"
    meta: dict[str, Any] = {}
    try:
        meta = json.loads(path.read_text())
    except (OSError, ValueError):
        pass
    meta.update(extra)
    path.write_text(json.dumps(meta, indent=2))


def live_status() -> dict[str, Any] | None:
    if not live or sdr.state.mode != "sat":
        return None
    elapsed = time.time() - float(live.get("started_at") or time.time())
    return {
        "snr": live.get("snr_last"),
        "snr_peak": live.get("snr_peak"),
        "snr_mean": live.get("snr_mean"),
        "synced": bool(live.get("first_sync_ts")),
        "elapsed": round(elapsed, 1),
        "pipeline": live.get("pipeline"),
        "dir": live.get("dir"),
    }


async def _prepare_satdump() -> dict[str, Any]:
    """TLE e projeção do SatDump em dia com a estação (ver satdump_cfg). Devolve a configuração."""
    cfg = store.load_config()
    data = await tles()
    await asyncio.to_thread(satdump_cfg.prepare, cfg, data.get("tle") or {}, store.receiver())
    return cfg


def _fill_args(cfg: dict[str, Any]) -> list[str]:
    """`--fill_missing`: pasta "MSU-MR (Filled)" com as linhas perdidas interpoladas (o original fica)."""
    return ["--fill_missing"] if cfg.get("sat_fill_missing", True) else []


async def process_cadu_offline(out: Path) -> int:
    """Gera as imagens a partir dos .cadu da pasta (rede de segurança se a etapa final não rodou, e
    reprocessamento). O maior .cadu primeiro; para no primeiro que der imagem."""
    cfg = await _prepare_satdump()
    cadus = sorted(out.glob("*.cadu"), key=lambda c: c.stat().st_size, reverse=True)
    for cadu in cadus:
        pipeline = cadu.stem
        if pipeline not in (PIPELINE_72K, PIPELINE_80K) or cadu.stat().st_size < MIN_CADU_BYTES:
            continue
        cmd = ["satdump", pipeline, "cadu", str(cadu), str(out), *_fill_args(cfg)]
        try:
            proc = await asyncio.create_subprocess_exec(
                *cmd, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL)
        except OSError as e:
            decoders.log["sat"].append(f"api: processamento offline falhou: {e}")
            return _count_images(out)
        try:
            await asyncio.wait_for(proc.wait(), timeout=OFFLINE_TIMEOUT_S)
        except TimeoutError:
            proc.kill()
            await proc.wait()
            decoders.log["sat"].append(f"api: processamento offline de {cadu.name} estourou o tempo")
            continue
        decoders.log["sat"].append(f"api: {cadu.name} processado offline (código {proc.returncode})")
        if _count_images(out):
            break
    return _count_images(out)


async def finalize_capture(*, interrupted: bool = False) -> None:
    """Grava veredito e estatísticas no capture.json. Idempotente."""
    async with _finalize_lock:
        if not live.get("dir") or live.get("finalized"):
            return
        out = SAT_DIR / str(live["dir"])
        started = float(live.get("started_at") or time.time())
        elapsed = time.time() - started
        images = _count_images(out) if out.is_dir() else 0
        if images == 0 and out.is_dir():
            images = await process_cadu_offline(out)
        stats = {
            "snr_peak": live.get("snr_peak"),
            "snr_mean": round(float(live["snr_mean"]), 3) if live.get("snr_mean") is not None else None,
            "snr_last": live.get("snr_last"),
            "samples": live.get("samples", 0),
            "viterbi_sync_n": live.get("viterbi_sync_n", 0),
            "deframer_sync_n": live.get("deframer_sync_n", 0),
            "sync_seconds": live.get("sync_seconds", 0),
            "first_sync_ts": live.get("first_sync_ts"),
        }
        ver = "interrupted" if interrupted and elapsed < MIN_CAPTURE_S else verdict(stats, images, elapsed)
        _write_capture_meta(out, {
            **stats,
            "images": images,
            "ended_at": time.time(),
            "elapsed": round(elapsed, 1),
            "verdict": ver,
            "locked": bool(stats.get("first_sync_ts")),
            "pipeline_used": live.get("pipeline"),
            "sky_track": list(live.get("sky") or []),
        })
        live["finalized"] = True
        _restore_sink_append()
        if ver == "ok":
            try:
                from . import alerts
                alerts.on_sat_ok(str(live["dir"]), sat=live.get("sat"), images=images)
            except Exception:
                pass


def record_sky_point(text: str, stats: dict[str, Any], az: float, el: float, now: float) -> None:
    """Linha de status do decodificador (Viterbi/Deframer) → ponto do céu com ou sem sincronismo."""
    vm = _VITERBI_RE.search(text)
    dm = _DEFRAMER_RE.search(text)
    if not vm and not dm:
        return
    sync = any(m and m.group(1).upper() == "SYNCED" for m in (vm, dm))
    stats.setdefault("sky", []).append(
        {"t": round(now, 1), "az": round(az, 1), "el": round(el, 1), "sync": sync})


def _sat_altaz_now() -> tuple[float, float] | None:
    sat, here = _sky_ctx.get("sat"), _sky_ctx.get("here")
    if sat is None or here is None:
        return None
    alt, az, _ = (sat - here).at(_ts.now()).altaz()
    return az.degrees, alt.degrees


def _install_sink_ingest() -> None:
    """O SatDump escreve SNR/Progress no stderr, que o leitor do processo só empilha em decoders.log["sat"]:
    o gancho da fila alimenta as estatísticas ao vivo."""
    def ingest(text: Any) -> None:
        if isinstance(text, str):
            clean = _strip_ansi(text)
            ingest_satdump_line(clean)
            if live and ("Viterbi" in clean or "Deframer" in clean):
                pos = _sat_altaz_now()
                if pos:
                    record_sky_point(clean, live, pos[0], pos[1], time.time())

    decoders.log["sat"].hook = ingest  # type: ignore[attr-defined]


def _restore_sink_append() -> None:
    decoders.log["sat"].hook = None  # type: ignore[attr-defined]


async def _spawn_satdump(pipeline: str, out: Path, meta: dict[str, Any], g: float, dur: int,
                         sat_id: str) -> None:
    cmd = ["satdump", "live", pipeline, str(out), "--source", "rtlsdr", *sdr.device_args("satdump"),
           "--samplerate", "1.024e6", "--frequency", f"{meta['freq']}e6", "--gain", str(g),
           "--timeout", str(max(30, dur)), "--finish_processing", *_fill_args(store.load_config())]
    sink = decoders.log["sat"]
    _install_sink_ingest()

    def on_line(line: str) -> None:
        text = _strip_ansi(line)
        if not text:
            return
        sink.append(text[:300])  # o gancho da fila faz o parse uma única vez

    await sdr.start_lines(
        "sat", cmd, on_line,
        {"sat": meta["name"], "sat_id": sat_id, "freq_mhz": meta["freq"], "gain": g,
         "until": time.time() + dur, "dir": out.name, "pipeline": pipeline},
        sink, "satdump", ok_exit=True, after_ok=_after_natural_end)


async def _after_natural_end() -> None:
    """O SatDump saiu sozinho no fim da passagem: fecha a captura e, se ela foi manual, devolve o dongle
    ao último modo escolhido (a agenda devolve o das capturas dela)."""
    from . import modes, schedule  # import tardio: os dois importam sats
    if not schedule.job and sdr.state.mode == "idle":
        st = modes.remembered()
        await modes.apply(st["mode"], st.get("freq"), st.get("gain"), st.get("freqs"), origin="satélite: fim")
    await finalize_capture()  # depois: o processamento offline do .cadu não segura o dongle


async def _monitor_capture() -> None:
    """Acompanha a captura: troca 72k→80k em auto, e finaliza quando o modo sai de sat."""
    switched = False
    try:
        while True:
            await asyncio.sleep(2)
            if not live or live.get("finalized"):
                return
            if sdr.state.mode != "sat":
                await finalize_capture(interrupted=True)
                return
            # auto: após 120 s com SNR alto e sem sync → tenta 80k pelo restante
            if (not switched and live.get("auto_pipeline") and live.get("pipeline") == PIPELINE_72K
                    and time.time() - float(live.get("started_at") or 0) >= PIPELINE_SWITCH_S
                    and float(live.get("snr_peak") or 0) >= PIPELINE_SWITCH_SNR_DB
                    and not live.get("first_sync_ts")):
                remain = int(float(live.get("until") or time.time()) - time.time())
                if remain < 60:
                    continue
                switched = True
                out = SAT_DIR / str(live["dir"])
                meta = BY_ID[live["sat_id"]]
                live["pipeline"] = PIPELINE_80K
                live["pipeline_switched"] = True
                _write_capture_meta(out, {"pipeline_used": PIPELINE_80K, "pipeline_switched_at": time.time()})
                decoders.log["sat"].append("api: trocando para pipeline 80k (auto)")
                await _spawn_satdump(PIPELINE_80K, out, meta, float(live["gain"]), remain, live["sat_id"])
    except asyncio.CancelledError:
        raise
    except Exception as e:
        decoders.log["sat"].append(f"api: monitor captura: {e}")


async def start_capture(sat_id: str, duration: float | None, gain: float | None) -> str:
    global _monitor_task
    meta = BY_ID.get(sat_id)
    if not meta or meta["kind"] != "lrpt":
        return f"satélite sem captura automática: {sat_id or '?'}"
    cfg = store.load_config()
    g = gain if gain is not None else cfg["sat_gain"]
    dur = int(duration or 900)
    stamp = datetime.now().strftime("%Y%m%d_%H%M")
    out = SAT_DIR / f"{stamp}_{sat_id}"
    out.mkdir(parents=True, exist_ok=True)
    choice = str(cfg.get("sat_pipeline") or "auto").lower()
    pipeline = _pipeline_id(cfg)
    now = time.time()
    # limpa log e estado: cada captura mede o próprio SNR (não herda da anterior)
    decoders.log["sat"].clear()
    live.clear()
    live.update({
        "sat_id": sat_id, "dir": out.name, "started_at": now, "until": now + dur,
        "gain": g, "pipeline": pipeline, "auto_pipeline": choice == "auto",
        "snr_last": None, "snr_peak": 0.0, "snr_mean": 0.0, "samples": 0,
        "viterbi_sync_n": 0, "deframer_sync_n": 0, "sync_seconds": 0, "finalized": False,
    })
    _write_capture_meta(out, {
        "sat": sat_id, "name": meta["name"], "start": now, "duration": dur,
        "freq": meta["freq"], "gain": g, "pipeline_used": pipeline, "sat_pipeline": choice,
    })
    await _prepare_satdump()
    _sky_ctx.clear()
    rx = store.receiver()
    lines = ((await tles()).get("tle") or {}).get(sat_id)
    if rx and lines:
        _sky_ctx.update(sat=EarthSatellite(lines[1], lines[2], lines[0], _ts),
                        here=wgs84.latlon(rx[0], rx[1], 20))
    if _monitor_task and not _monitor_task.done():
        _monitor_task.cancel()
    await _spawn_satdump(pipeline, out, meta, float(g), dur, sat_id)
    _monitor_task = asyncio.create_task(_monitor_capture())
    return ""


def sky_quality() -> dict[str, Any]:
    """Onde a antena trava: pontos az/el das capturas (com ou sem sync) e a taxa de sync por setor."""
    points: list[dict[str, Any]] = []
    if SAT_DIR.exists():
        for d in sorted(SAT_DIR.iterdir(), reverse=True):
            if not d.is_dir() or d.name.startswith("."):
                continue
            try:
                track = json.loads((d / "capture.json").read_text()).get("sky_track") or []
            except (OSError, ValueError):
                continue
            points.extend(p for p in track if isinstance(p, dict) and "az" in p and "el" in p)
            if len(points) >= SKY_POINTS_MAX:
                break
    points = points[:SKY_POINTS_MAX]
    bands = list(zip(SKY_EL_BANDS[:-1], SKY_EL_BANDS[1:], strict=True))
    sectors: list[dict[str, Any]] = []
    for a in range(0, 360, SKY_SECTOR_DEG):
        for lo, hi in bands:
            inside = [p for p in points if a <= float(p["az"]) % 360 < a + SKY_SECTOR_DEG
                      and lo <= float(p["el"]) < hi]
            if inside:
                synced = sum(1 for p in inside if p.get("sync"))
                sectors.append({"az_from": a, "az_to": a + SKY_SECTOR_DEG, "el_from": lo, "el_to": hi,
                                "n": len(inside), "synced": synced,
                                "ratio": round(synced / len(inside), 3)})
    return {"points": [{"az": p["az"], "el": p["el"], "sync": bool(p.get("sync"))} for p in points],
            "sectors": sectors, "step_s": SYNC_LINE_INTERVAL_S}


def _image_priority(rel: str) -> tuple[int, str]:
    """Projetadas, depois compostos RGB, depois canais; as preenchidas (Filled) depois das originais."""
    name = rel.lower()
    if "projected" in name:
        rank = 0
    elif "rgb" in name or "composite" in name:
        rank = 1
    else:
        rank = 2
    if "(filled)" in name:
        rank += 3
    return (rank, rel)


def captures(limit: int = 30) -> list[dict[str, Any]]:
    if not SAT_DIR.exists():
        return []
    out = []
    dirs = sorted(
        (p for p in SAT_DIR.iterdir() if p.is_dir() and not p.name.startswith(".")),
        reverse=True,
    )[:limit]
    for d in dirs:
        meta: dict[str, Any] = {}
        try:
            meta = json.loads((d / "capture.json").read_text())
        except (OSError, ValueError):
            pass
        imgs = sorted(
            (str(p.relative_to(SAT_DIR)) for p in d.rglob("*")
             if p.is_file() and p.suffix.lower() in (".png", ".jpg", ".jpeg")
             and ".thumbs" not in p.parts),
            key=_image_priority,
        )
        size = sum(p.stat().st_size for p in d.rglob("*") if p.is_file() and ".thumbs" not in p.parts)
        # capturas antigas sem veredito continuam válidas (UI mostra "sem dados")
        out.append(meta | {"dir": d.name, "images": imgs[:IMAGES_MAX], "image_count": len(imgs), "bytes": size})
    return out


def safe_path(rel: str, root: Path | None = None) -> Path | None:
    """Arquivo dentro de `root` (padrão SAT_DIR; o SSTV passa a pasta dele), sem `..`."""
    root = root or SAT_DIR
    try:
        base = root.resolve()
        p = (root / rel).resolve()
    except OSError:
        return None
    if base not in p.parents or not p.is_file():
        return None
    return p


def _flatten(im: Any) -> Any:
    """RGB para JPEG. Com transparência (as projetadas: faixa pequena num mapa de 4000 px), recorta a faixa
    de dados e põe sobre fundo branco; senão a miniatura vira um retângulo preto."""
    from PIL import Image, ImageFilter
    if im.mode in ("RGBA", "LA") or (im.mode == "P" and "transparency" in im.info):
        im = im.convert("RGBA")
        # a erosão apaga as linhas finas do contorno do mapa, que cobrem a imagem toda
        box = im.getchannel("A").filter(ImageFilter.MinFilter(7)).getbbox()
        if box:
            pad = 40
            im = im.crop((max(0, box[0] - pad), max(0, box[1] - pad),
                          min(im.width, box[2] + pad), min(im.height, box[3] + pad)))
        bg = Image.new("RGB", im.size, (255, 255, 255))
        bg.paste(im, mask=im.getchannel("A"))
        return bg
    return im.convert("RGB")


def make_thumb(rel: str, w: int = 480, root: Path | None = None) -> Path | None:
    """Gera (ou reusa) miniatura JPEG em <root>/.thumbs/ (padrão SAT_DIR). Valida com safe_path."""
    thumbs = THUMB_DIR if root is None else root / ".thumbs"
    src = safe_path(rel, root)
    if not src:
        return None
    if src.suffix.lower() not in (".png", ".jpg", ".jpeg", ".webp"):
        return None
    width = max(THUMB_MIN_W, min(int(w or 480), THUMB_MAX_W))
    try:
        mtime = int(src.stat().st_mtime)
    except OSError:
        return None
    key = hashlib.sha1(f"{rel}|{width}|{mtime}".encode()).hexdigest()[:20]
    out = thumbs / f"{key}_{width}.jpg"
    if out.is_file():
        return out
    try:
        from PIL import Image
        thumbs.mkdir(parents=True, exist_ok=True)
        with Image.open(src) as im:
            im = _flatten(im)
            im.thumbnail((width, width), Image.Resampling.LANCZOS)
            im.save(out, "JPEG", quality=82, optimize=True)
    except Exception:
        return None
    return out if out.is_file() else None


def safe_capture_dir(dirname: str, root: Path | None = None) -> Path | None:
    """Diretório de captura dentro de `root` (padrão SAT_DIR), bloqueando `..`."""
    if not dirname or "/" in dirname or "\\" in dirname or dirname.startswith("."):
        return None
    root = root or SAT_DIR
    try:
        base = root.resolve()
        p = (root / dirname).resolve()
    except OSError:
        return None
    if p.parent != base or not p.is_dir():
        return None
    return p


def delete_capture(dirname: str) -> tuple[bool, str]:
    import shutil
    p = safe_capture_dir(dirname)
    if not p:
        return False, "caminho inválido"
    shutil.rmtree(p)
    return True, ""


async def reprocess_capture(dirname: str) -> tuple[bool, str, int]:
    """Refaz as imagens a partir do .cadu, com a configuração atual (preenchimento, projeção, TLE)."""
    import shutil
    out = safe_capture_dir(dirname)
    if not out:
        return False, "caminho inválido", 0
    if live.get("dir") == dirname and not live.get("finalized"):
        return False, "captura em andamento", 0
    if not any(c.stat().st_size >= MIN_CADU_BYTES for c in out.glob("*.cadu")):
        return False, "captura sem dados do satélite (.cadu vazio)", 0
    for sub in PRODUCT_DIRS:
        if (out / sub).is_dir():
            shutil.rmtree(out / sub)
    images = await process_cadu_offline(out)
    meta: dict[str, Any] = {}
    try:
        meta = json.loads((out / "capture.json").read_text())
    except (OSError, ValueError):
        pass
    extra: dict[str, Any] = {"images": images, "reprocessed_at": time.time()}
    if images and meta.get("verdict") in (None, "locked_no_image", "weak", "no_signal"):
        extra["verdict"] = "ok"
    _write_capture_meta(out, extra)
    return True, "", images


def zip_capture(dirname: str, root: Path | None = None) -> Path | None:
    """ZIP temporário com as imagens e os metadados da captura (sem .cadu/.cbor, que só servem ao SatDump).
    PNG já é comprimido: vai sem recomprimir."""
    import tempfile
    import zipfile
    src = safe_capture_dir(dirname, root)
    if not src:
        return None
    fd, name = tempfile.mkstemp(prefix=f"urutau_{dirname}_", suffix=".zip")
    os.close(fd)
    with zipfile.ZipFile(name, "w") as zf:
        for f in sorted(src.rglob("*")):
            if not f.is_file() or f.suffix.lower() in ZIP_SKIP_SUFFIXES or ".thumbs" in f.parts:
                continue
            method = zipfile.ZIP_STORED if f.suffix.lower() in (".png", ".jpg", ".jpeg") else zipfile.ZIP_DEFLATED
            zf.write(f, f"{dirname}/{f.relative_to(src)}", compress_type=method)
    return Path(name)


def delete_empty_captures() -> int:
    """Apaga pastas de captura sem imagem. Devolve quantas removeu."""
    import shutil
    if not SAT_DIR.exists():
        return 0
    n = 0
    for d in list(SAT_DIR.iterdir()):
        if not d.is_dir() or d.name.startswith("."):
            continue
        if _count_images(d) == 0:
            shutil.rmtree(d, ignore_errors=True)
            n += 1
    return n


# ---------- agenda: delegada a schedule (compat com testes e /api/sat/passes) ----------

def __getattr__(name: str) -> Any:
    """job / suppressed / agenda_log vivem em schedule; reexporta sob demanda."""
    if name in ("job", "suppressed", "agenda_log"):
        from . import schedule
        return getattr(schedule, name)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


def _sonde_window(now: float, cfg: dict[str, Any]) -> float | None:
    from . import schedule
    return schedule.sonde_window(now, cfg)


async def _tick() -> None:
    from . import schedule
    await schedule.tick()


async def scheduler_loop() -> None:
    from . import schedule
    await schedule.scheduler_loop()


def agenda_status() -> dict[str, Any]:
    from . import schedule
    st = schedule.agenda_status()
    st["tle_fetched"] = _passes.get("tle_fetched")
    return st
