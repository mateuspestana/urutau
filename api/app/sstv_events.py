# Autor: Matheus C. Pestana
"""Programação dos eventos SSTV da ARISS, raspada de https://www.ariss.org/upcoming-sstv-events.html.

A página é texto livre, do mais novo para o mais antigo: cada aviso começa com uma data (`2026-11-05 …` ou
`12-04-2025 …`) e traz, em linhas soltas, início e fim em UTC, frequência e modo. Os formatos variam
("Begins Monday, November 9, 2026 17:45 UTC", "should begin shortly after 11:15 UTC on April 10",
"scheduled to start at 00:01 UTC December 5"), então o parser procura mês, dia, ano e hora em cada linha
que fala de início ou fim, sem depender da ordem. Avisos da mesma série se juntam (vale o mais novo com
horários completos). Sem horários, o evento fica "tentativo": aparece, mas a agenda não o usa.
"""
from __future__ import annotations

import html as htmllib
import json
import re
import time
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx

from . import __version__, store

URL = "https://www.ariss.org/upcoming-sstv-events.html"
CACHE_PATH = store.DATA / "sstv_events.json"
CACHE_TTL_S = 6 * 3600
ISS_NORAD = 25544
KNOWN_SATS = {25544: "ISS", 57189: "RS-38S"}
# cabeçalho HTTP só aceita ASCII
USER_AGENT = f"Urutau/{__version__} (RTL-SDR station; +https://github.com/mateuspestana/urutau)"

_MONTHS = {m: i for i, m in enumerate(
    ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"], start=1)}
_HEADER_ISO = re.compile(r"^(20\d\d)-(\d{1,2})-(\d{1,2})\b\s*(.*)$")
_HEADER_US = re.compile(r"^(\d{1,2})-(\d{1,2})-(20\d\d)\b\s*(.*)$")
_START_RE = re.compile(r"\b(begins?|beginning|start(?:s|ing|ed)?|switched on|date/start)\b", re.I)
_END_RE = re.compile(r"\b(conclude[sd]?|ends?|switched off|stops?)\b", re.I)
_MONTH_DAY = re.compile(
    r"\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s*(\d{1,2})(?:st|nd|rd|th)?\b", re.I)
_YEAR = re.compile(r"\b(20\d\d)\b")
_TIME = re.compile(r"\b([01]?\d|2[0-3]):([0-5]\d)\b|\b([01]\d|2[0-3])([0-5]\d)\s*(?:UTC|Z)\b")
_SENTENCE = re.compile(r"(?<=[.;!])\s+(?=[A-Z])")
_FREQ = re.compile(r"\b(\d{3}\.\d{1,3})\s*MHz", re.I)
_MODE = re.compile(r"\b(robot\s?-?(24|36|72)|pd\s?-?(50|90|120|160|180|240|290)|scottie\s?-?(1|2|dx)|"
                   r"martin\s?-?(1|2))\b", re.I)
_SERIES = re.compile(r"\bseries\s*(\d+)", re.I)
_NORAD = re.compile(r"\bNORAD\s*#?\s*(\d{5})", re.I)
_TENTATIVE = re.compile(r"\b(tbd|tentative|to be determined)\b", re.I)
_TITLE = re.compile(r"[\"“”]([^\"“”]{3,80})[\"“”]")


def page_text(html: str) -> list[str]:
    """HTML → linhas de texto (sem scripts, menus colapsados em linhas curtas que o parser ignora)."""
    body = re.sub(r"(?is)<(script|style|noscript)\b.*?</\1>", " ", html)
    body = re.sub(r"(?i)<br\s*/?>|</(p|div|h[1-6]|li|tr|section|article)>", "\n", body)
    body = re.sub(r"(?s)<[^>]+>", " ", body)
    text = htmllib.unescape(body).replace("\xa0", " ")
    return [ln for ln in (re.sub(r"\s+", " ", raw).strip() for raw in text.splitlines()) if ln]


def _header(line: str) -> tuple[datetime, str] | None:
    m = _HEADER_ISO.match(line)
    if m:
        y, mo, d, rest = int(m[1]), int(m[2]), int(m[3]), m[4]
    else:
        m = _HEADER_US.match(line)
        if not m:
            return None
        mo, d, y, rest = int(m[1]), int(m[2]), int(m[3]), m[4]
    try:
        return datetime(y, mo, d, tzinfo=UTC), rest.strip()
    except ValueError:
        return None


def _when(line: str, ref: datetime) -> tuple[datetime | None, bool]:
    """(data/hora UTC, tem_hora). Sem ano na linha, usa o do aviso; se cair muito antes dele, é o ano seguinte."""
    md = _MONTH_DAY.search(line)
    if not md:
        return None, False
    month = _MONTHS[md[1].lower()[:3]]
    day = int(md[2])
    ym = _YEAR.search(line[md.end():md.end() + 12]) or _YEAR.search(line)
    year = int(ym[1]) if ym else ref.year
    tm = _TIME.search(line)
    if tm:
        hh, mm = (int(tm[1]), int(tm[2])) if tm[1] is not None else (int(tm[3]), int(tm[4]))
    else:
        hh, mm = 0, 0
    try:
        dt = datetime(year, month, day, hh, mm, tzinfo=UTC)
    except ValueError:
        return None, False
    if not ym and dt < ref - timedelta(days=183):  # aviso de dezembro para evento de janeiro
        dt = dt.replace(year=year + 1)
    return dt, bool(tm)


def _mode_tag(raw: str) -> str:
    return re.sub(r"[\s-]+", "", raw).lower()


def _blocks(lines: list[str]) -> list[tuple[datetime, str, list[str]]]:
    out: list[tuple[datetime, str, list[str]]] = []
    for ln in lines:
        h = _header(ln)
        if h:
            out.append((h[0], h[1], []))
        elif out:
            out[-1][2].append(ln)
    return out


def _split_start_end(line: str) -> list[tuple[str, str]]:
    """Trechos da frase que falam de início e de fim. "Begins Jan 3 10:00, ends Jan 4 12:00" vira dois."""
    ms, me = _START_RE.search(line), _END_RE.search(line)
    if ms and me:
        if ms.start() < me.start():
            return [("start", line[:me.start()]), ("end", line[me.start():])]
        return [("end", line[:ms.start()]), ("start", line[ms.start():])]
    if ms:
        return [("start", line)]
    if me:
        return [("end", line)]
    return []


def _parse_block(posted: datetime, head: str, body: list[str]) -> dict[str, Any]:
    text = " ".join([head, *body])
    ev: dict[str, Any] = {
        "posted": posted.date().isoformat(),
        "series": int(m[1]) if (m := _SERIES.search(text)) else None,
        "title": (m[1].strip() if (m := _TITLE.search(text)) else head[:120]),
        "start": None, "end": None, "start_has_time": False, "end_has_time": False,
        "freq_mhz": float(m[1]) if (m := _FREQ.search(text)) else None,
        "mode": _mode_tag(m[1]) if (m := _MODE.search(text)) else None,
        "norad": None,
        "tentative": bool(_TENTATIVE.search(text)),
        "text": "\n".join([head, *body])[:2000],
    }
    if (m := _NORAD.search(text)):
        ev["norad"] = int(m[1])
    elif re.search(r"\bRS-?38S\b", text, re.I):
        ev["norad"] = 57189
    sentences = [s for ln in [head, *body] for s in _SENTENCE.split(ln) if s]
    for ln in sentences:
        for key, part in _split_start_end(ln):
            dt, has_time = _when(part, posted)
            if dt is None:
                continue
            if ev[key] is None or (has_time and not ev[f"{key}_has_time"]):
                ev[key], ev[f"{key}_has_time"] = dt, has_time
    return ev


def parse(html: str) -> list[dict[str, Any]]:
    """Eventos da página, do mais novo para o mais antigo. Datas em epoch UTC."""
    raw = [_parse_block(*b) for b in _blocks(page_text(html))]
    merged: dict[str, dict[str, Any]] = {}
    order: list[str] = []
    for ev in raw:  # a página vem do mais novo para o mais antigo
        key = f"series-{ev['series']}" if ev["series"] is not None else f"post-{ev['posted']}"
        cur = merged.get(key)
        if cur is None:
            merged[key] = dict(ev)
            order.append(key)
            continue
        complete = cur["start_has_time"] and cur["end_has_time"]
        for f in ("start", "end"):
            if not complete and ev[f] is not None and (cur[f] is None or (ev[f"{f}_has_time"]
                                                                          and not cur[f"{f}_has_time"])):
                cur[f], cur[f"{f}_has_time"] = ev[f], ev[f"{f}_has_time"]
        for f in ("freq_mhz", "mode", "norad"):
            if cur[f] is None:
                cur[f] = ev[f]
        if cur["title"] == "" and ev["title"]:
            cur["title"] = ev["title"]
    out: list[dict[str, Any]] = []
    for key in order:
        ev = merged[key]
        norad = ev["norad"] or ISS_NORAD
        confirmed = (ev["start"] is not None and ev["end"] is not None and ev["start_has_time"]
                     and ev["end_has_time"] and ev["end"] > ev["start"] and ev["freq_mhz"] is not None)
        out.append({
            "id": f"ariss-{key}",
            "source": "ariss",
            "series": ev["series"],
            "title": ev["title"],
            "posted": ev["posted"],
            "start": ev["start"].timestamp() if ev["start"] else None,
            "end": ev["end"].timestamp() if ev["end"] else None,
            "freq_mhz": ev["freq_mhz"],
            "mode": ev["mode"],
            "norad": norad,
            "sat_name": KNOWN_SATS.get(norad, f"NORAD {norad}"),
            "status": "confirmed" if confirmed else "tentative",
            "text": ev["text"],
        })
    return out


def manual_events(cfg: dict[str, Any]) -> list[dict[str, Any]]:
    """Eventos cadastrados à mão (config `sstv_manual_events`): início/fim em epoch ou ISO-8601 UTC."""
    out: list[dict[str, Any]] = []
    for i, m in enumerate(cfg.get("sstv_manual_events") or []):
        try:
            start, end = _ts(m["start"]), _ts(m["end"])
            freq = float(m["freq_mhz"])
        except (KeyError, TypeError, ValueError):
            continue
        if end <= start:
            continue
        norad = int(m.get("norad") or ISS_NORAD)
        out.append({
            "id": f"manual-{i}", "source": "manual", "series": None,
            "title": str(m.get("title") or "Evento manual")[:120], "posted": None,
            "start": start, "end": end, "freq_mhz": freq, "mode": m.get("mode") or None,
            "norad": norad, "sat_name": KNOWN_SATS.get(norad, f"NORAD {norad}"),
            "status": "confirmed", "text": "",
        })
    return out


def _ts(v: Any) -> float:
    if isinstance(v, (int, float)):
        return float(v)
    dt = datetime.fromisoformat(str(v).replace("Z", "+00:00"))
    return (dt if dt.tzinfo else dt.replace(tzinfo=UTC)).timestamp()


def _load_cache() -> dict[str, Any]:
    try:
        return json.loads(CACHE_PATH.read_text())
    except (OSError, ValueError):
        return {}


async def _fetch() -> str:
    headers = {"User-Agent": USER_AGENT}
    async with httpx.AsyncClient(timeout=20.0, headers=headers, follow_redirects=True) as client:
        r = await client.get(URL)
        r.raise_for_status()
        return r.text


async def ariss_events(force: bool = False) -> dict[str, Any]:
    """Eventos da ARISS com cache de 6 h em /data/sstv_events.json; se a página falhar, fica o cache."""
    cache = _load_cache()
    if not force and time.time() - float(cache.get("fetched") or 0) < CACHE_TTL_S and "events" in cache:
        return cache
    try:
        events = parse(await _fetch())
        cache = {"fetched": time.time(), "events": events, "error": None}
    except Exception as e:
        cache = cache | {"error": f"{type(e).__name__}: {e}"[:300], "tried": time.time()}
        cache.setdefault("events", [])
    try:
        CACHE_PATH.write_text(json.dumps(cache))
    except OSError:
        pass
    return cache


async def all_events(force: bool = False) -> dict[str, Any]:
    """ARISS + manuais, com `fetched`/`error` da raspagem."""
    cache = await ariss_events(force)
    events = list(cache.get("events") or []) + manual_events(store.load_config())
    return {"events": events, "fetched": cache.get("fetched"), "error": cache.get("error"), "url": URL}
