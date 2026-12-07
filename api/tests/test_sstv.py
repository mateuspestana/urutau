# Autor: Matheus C. Pestana
"""SSTV: raspador da ARISS, eventos manuais, passagens dentro dos eventos, agenda e captura."""
import asyncio
import json
import time
from datetime import UTC, datetime

import pytest

from app import schedule, sdr, sstv, sstv_events
from app.schedule import PRI_SAT, PRI_SSTV, decide, plan

# trechos no formato real da página (mais novo primeiro; datas ISO e americanas; série atualizada)
PAGE = """<html><head><script>var x = "2026-01-01 nada";</script></head><body>
<nav><a>Home</a><a>SSTV</a></nav>
<div class="paragraph">
2026-11-05 Expedition 75 Series 35 "Space Memories"<br>
Begins Monday, November 9, 2026 17:45 UTC<br>
Concludes Monday, November 16, 2026 8:15 UTC<br>
Images will be transmitted at 437.550 MHz (+/- Doppler shift) using Robot 36 SSTV mode for 36 seconds
transmission, two minutes off.<br>
</div>
<div class="paragraph">
2026-10-19 Expedition 75 Series 34 &quot;ARISS Hardware&quot;<br>
Begins Thursday October 22 15:30 UTC<br>
Concludes Monday October 26 time 17:45 UTC<br>
Images will be transmitted at 437.55 MHz (+/- Doppler shift), decode with Robot 36 mode.<br>
</div>
<div class="paragraph">
2026-10-01 Expedition 75 Series 34 &quot;ARISS Hardware&quot;<br>
Dates TBD, likely late October.<br>
</div>
<div class="paragraph">
12-04-2025 SSTV Series 30 Update:<br>
The RS-38S SSTV retread of the Series 30 SSTV campaign is scheduled to start at 00:01 UTC December 5.
The campaign will conclude at 23:59 UTC December 13.<br>
Satellite: Rs-38S (NORAD 57189)<br>
Frequency: 437.825 MHz<br>
Mode: Robot 36<br>
</div>
<div class="paragraph">
2025-12-20 New year special<br>
Begins January 3 10:00 UTC, ends January 4 at 1200 UTC on 145.800 MHz, PD 120.<br>
</div>
<div class="paragraph">
2025-06-01 Tentative event<br>
Tentative: begins June 10 and concludes June 12, frequency to be determined.<br>
</div>
</body></html>"""


def _ts(*a: int) -> float:
    return datetime(*a, tzinfo=UTC).timestamp()


def _by_id(events, key):
    return next(e for e in events if e["id"] == key)


def test_parse_eventos_2026_e_serie_atualizada():
    evs = sstv_events.parse(PAGE)
    s35 = _by_id(evs, "ariss-series-35")
    assert s35["start"] == _ts(2026, 11, 9, 17, 45)
    assert s35["end"] == _ts(2026, 11, 16, 8, 15)
    assert s35["freq_mhz"] == 437.55 and s35["mode"] == "robot36"
    assert s35["norad"] == 25544 and s35["sat_name"] == "ISS"
    assert s35["status"] == "confirmed" and s35["title"] == "Space Memories"
    # linha sem ano usa o ano do aviso; o aviso TBD mais antigo da mesma série não estraga o evento
    s34 = _by_id(evs, "ariss-series-34")
    assert s34["start"] == _ts(2026, 10, 22, 15, 30) and s34["end"] == _ts(2026, 10, 26, 17, 45)
    assert s34["status"] == "confirmed"
    assert [e["id"] for e in evs].count("ariss-series-34") == 1


def test_parse_rs38s_data_americana_e_hora_antes_da_data():
    s30 = _by_id(sstv_events.parse(PAGE), "ariss-series-30")
    assert s30["norad"] == 57189 and s30["sat_name"] == "RS-38S"
    assert s30["freq_mhz"] == 437.825
    assert s30["start"] == _ts(2025, 12, 5, 0, 1) and s30["end"] == _ts(2025, 12, 13, 23, 59)
    assert s30["status"] == "confirmed"


def test_parse_virada_de_ano_hora_sem_dois_pontos_e_pd120():
    ev = _by_id(sstv_events.parse(PAGE), "ariss-post-2025-12-20")
    assert ev["start"] == _ts(2026, 1, 3, 10, 0) and ev["end"] == _ts(2026, 1, 4, 12, 0)
    assert ev["freq_mhz"] == 145.8 and ev["mode"] == "pd120"


def test_parse_tentativo_nao_confirma():
    ev = _by_id(sstv_events.parse(PAGE), "ariss-post-2025-06-01")
    assert ev["status"] == "tentative"


def test_parse_ignora_script_e_pagina_vazia():
    assert sstv_events.parse("<html><script>2026-01-01 x</script></html>") == []
    assert sstv_events.parse("") == []


def test_user_agent_ascii():
    sstv_events.USER_AGENT.encode("ascii")


def test_eventos_manuais():
    cfg = {"sstv_manual_events": [
        {"title": "Teste", "start": "2026-12-10T10:00:00Z", "end": "2026-12-11T10:00:00Z", "freq_mhz": 437.55},
        {"start": 100, "end": 50, "freq_mhz": 437.55},  # fim antes do início
        {"start": 1, "end": 2},  # sem frequência
    ]}
    evs = sstv_events.manual_events(cfg)
    assert len(evs) == 1
    assert evs[0]["start"] == _ts(2026, 12, 10, 10) and evs[0]["status"] == "confirmed"
    assert evs[0]["norad"] == 25544


def test_ariss_events_cache_e_falha(tmp_path, monkeypatch):
    monkeypatch.setattr(sstv_events, "CACHE_PATH", tmp_path / "c.json")
    calls = []

    async def fetch_ok():
        calls.append(1)
        return PAGE

    monkeypatch.setattr(sstv_events, "_fetch", fetch_ok)
    d = asyncio.run(sstv_events.ariss_events())
    assert d["error"] is None and len(d["events"]) >= 4
    asyncio.run(sstv_events.ariss_events())  # dentro do TTL: não busca de novo
    assert len(calls) == 1

    async def fetch_fail():
        raise RuntimeError("fora do ar")

    monkeypatch.setattr(sstv_events, "_fetch", fetch_fail)
    d = asyncio.run(sstv_events.ariss_events(force=True))
    assert "fora do ar" in d["error"] and len(d["events"]) >= 4  # mantém o cache


# ISS (TLE real de dez/2026 não é necessário: qualquer TLE válido da ISS gera passagens)
ISS_TLE = ["ISS (ZARYA)",
           "1 25544U 98067A   26339.50000000  .00016717  00000+0  30375-3 0  9990",
           "2 25544  51.6400 120.0000 0005000  80.0000 280.0000 15.49500000 12345"]


def test_event_passes_dentro_da_janela():
    t0 = _ts(2026, 12, 5, 12)
    ev = {"id": "e", "start": t0, "end": t0 + 2 * 86400, "freq_mhz": 437.55, "mode": "robot36",
          "norad": 25544, "sat_name": "ISS", "title": "T"}
    items = sstv.event_passes(ev, ISS_TLE, -22.9, -43.2, [], now=t0, horizon_s=10 * 86400)
    assert items, "a ISS passa sobre o Rio várias vezes em dois dias"
    for p in items:
        assert p["los"] > ev["start"] and p["aos"] < ev["end"]
        assert p["kind"] == "sstv" and p["freq"] == 437.55 and p["event_id"] == "e"
    assert all(p["clear_s"] > 0 for p in items if p["max_el"] >= 15)
    # máscara tapando o céu inteiro até 80°: nada de céu livre
    blocked = sstv.event_passes(ev, ISS_TLE, -22.9, -43.2, [{"az_from": 0, "az_to": 360, "el": 80}],
                                now=t0, horizon_s=10 * 86400)
    marked = sstv.mark_blocked(blocked, {"sat_horizon_mask": [{"az_from": 0, "az_to": 360, "el": 80}],
                                         "sstv_min_clear_s": 60})
    assert all(p["blocked"] for p in marked)


def _sstv_pass(aos: float, max_el: float = 40.0, **kw):
    return {"aos": aos, "los": aos + 600, "max_el": max_el, "freq": 437.55, "norad": 25544, "name": "ISS",
            "sstv_mode": "robot36", "event_id": "ariss-series-35", "blocked": False} | kw


def test_plan_sstv_respeita_elevacao_mascara_e_desligado():
    now = 1_000_000.0
    cfg = {"sstv_auto": True, "sstv_min_el": 15, "sstv_gain": 38}
    ps = [_sstv_pass(now + 100), _sstv_pass(now + 7200, max_el=10), _sstv_pass(now + 9000, blocked=True)]
    segs = plan(now, cfg, [], [], [], sstv_passes=ps)
    assert len(segs) == 1
    s = segs[0]
    assert s.kind == "sstv" and s.mode == "sstv" and s.priority == PRI_SSTV
    assert s.params["freq"] == 437.55 and s.params["gain"] == 38
    assert s.start == now + 100 - schedule.SSTV_PAD_S
    assert plan(now, {"sstv_auto": False}, [], [], [], sstv_passes=ps) == []


def test_sstv_preempta_meteor():
    now = 1_000_000.0
    cfg = {"sstv_auto": True, "sat_auto": True, "sat_min_el": 20}
    sat_pass = {"kind": "lrpt", "sat": "meteor-m2-4", "name": "Meteor-M2 4", "aos": now - 120, "los": now + 600,
                "max_el": 50}
    segs = plan(now, cfg, [], [sat_pass], [], sstv_passes=[_sstv_pass(now - 10)])
    sat = next(s for s in segs if s.kind == "sat")
    job = {"mode": "sat", "until": now + 700, "prev": "adsb", "label": sat.label, "priority": PRI_SAT,
           "seg_id": sat.id, "kind": "sat", "params": sat.params, "actual_mode": "sat"}
    a = decide(now, job, segs)
    assert a.op == "preempt" and a.segment and a.segment.kind == "sstv"


def test_handle_event_e_veredito(tmp_path, monkeypatch):
    monkeypatch.setattr(sstv, "SSTV_DIR", tmp_path)
    (tmp_path / "cap").mkdir()
    sstv.live.clear()
    sstv.live.update(dir="cap", images=[], vis_count=0)
    sstv.handle_event('{"ev":"vis","mode":"robot36","width":320,"lines":240,"seconds":36.0,"shift_hz":12.0}')
    assert sstv.live["mode"] == "robot36" and sstv.live["seconds"] == 36.0 and sstv.live["receiving"]
    sstv.handle_event('{"ev":"image","file":"img-001-robot36.png","mode":"robot36","width":320,'
                      '"height":240,"partial":false}')
    sstv.handle_event("lixo que não é json")
    meta = json.loads((tmp_path / "cap" / "capture.json").read_text())
    assert meta["images"][0]["file"] == "img-001-robot36.png"
    assert sstv.live["vis_count"] == 1 and not sstv.live["receiving"]
    assert sstv.verdict(sstv.live["images"], 1, False) == "ok"
    assert sstv.verdict([{"partial": True}], 1, False) == "partial"
    assert sstv.verdict([], 0, False) == "no_signal"
    assert sstv.verdict([], 2, False) == "no_image"
    assert sstv.verdict([], 0, True) == "interrupted"
    sstv.live.clear()


def test_finalize_conta_imagens_da_pasta(tmp_path, monkeypatch):
    monkeypatch.setattr(sstv, "SSTV_DIR", tmp_path)
    d = tmp_path / "cap"
    d.mkdir()
    (d / "img-001-pd120.png").write_bytes(b"x")
    sstv.live.clear()
    sstv.live.update(dir="cap", images=[], vis_count=1, finalized=False)
    asyncio.run(sstv.finalize_capture(interrupted=True))
    meta = json.loads((d / "capture.json").read_text())
    assert meta["verdict"] == "ok" and len(meta["images"]) == 1
    sstv.live.clear()


def test_galeria_caminhos_seguros_zip_e_delete(tmp_path, monkeypatch):
    monkeypatch.setattr(sstv, "SSTV_DIR", tmp_path)
    d = tmp_path / "20261210_1000_iss"
    d.mkdir()
    (d / "img-001-robot36.png").write_bytes(b"png")
    (d / "audio.wav").write_bytes(b"RIFF")
    (d / "capture.json").write_text(json.dumps({"sat_name": "ISS"}))
    caps = sstv.captures()
    assert caps[0]["images"] == ["20261210_1000_iss/img-001-robot36.png"] and caps[0]["has_audio"]
    assert sstv.safe_path("../etc/passwd") is None
    assert sstv.safe_path("20261210_1000_iss/img-001-robot36.png") is not None
    assert sstv.safe_capture_dir("..") is None
    z = sstv.zip_capture("20261210_1000_iss")
    import zipfile
    with zipfile.ZipFile(z) as zf:
        assert "20261210_1000_iss/img-001-robot36.png" in zf.namelist()
    z.unlink()
    sstv.live.clear()
    sstv.live.update(dir="20261210_1000_iss", finalized=False)
    assert sstv.delete_capture("20261210_1000_iss") == (False, "captura em andamento")
    sstv.live.clear()
    assert sstv.delete_capture("20261210_1000_iss") == (True, "")
    assert not d.exists()


def test_reprocessar_sem_audio(tmp_path, monkeypatch):
    monkeypatch.setattr(sstv, "SSTV_DIR", tmp_path)
    (tmp_path / "cap").mkdir()
    sstv.live.clear()
    ok, err, n = asyncio.run(sstv.reprocess_capture("cap"))
    assert not ok and err == "sem áudio gravado" and n == 0
    assert asyncio.run(sstv.reprocess_capture("../x"))[1] == "caminho inválido"


def test_script_de_recepcao():
    s = sdr.sstv_rx_script(437.55, 40.0, 600)
    assert s.startswith("timeout 600 rtl_fm ")
    assert "-f 437.55M" in s and "-s 48k" in s and "-E dc" in s
    assert "| sox " in s and f"-r {sdr.SSTV_RATE}" in s and "highpass 300" in s


def test_start_segment_sstv_passa_frequencia_e_duracao(monkeypatch):
    calls = {}

    async def fake_apply(mode, freq, gain, freqs, extra, origin=""):
        calls.update(mode=mode, freq=freq, gain=gain, extra=extra)
        return True, ""

    monkeypatch.setattr(schedule.modes, "apply", fake_apply)
    monkeypatch.setattr(schedule, "note", lambda *a, **k: None)
    now = time.time()
    seg = plan(now, {"sstv_auto": True, "sstv_gain": 35}, [], [], [], sstv_passes=[_sstv_pass(now + 5)])[0]
    assert asyncio.run(schedule._start_segment(seg, "adsb"))
    assert calls["mode"] == "sstv" and calls["freq"] == 437.55 and calls["gain"] == 35
    assert 600 <= calls["extra"]["duration"] <= 660 and calls["extra"]["sat_name"] == "ISS"
    assert schedule.job["kind"] == "sstv"
    schedule.job.clear()


@pytest.mark.parametrize("raw", ["", "{}", "[1]"])
def test_handle_event_tolera_linhas_estranhas(raw):
    sstv.live.clear()
    sstv.handle_event(raw)
    sstv.live.clear()
