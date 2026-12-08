# Autor: Matheus C. Pestana
"""Dados das capturas (resumo, detalhe, estatísticas, CSV), piso de ruído e previsão longa."""
import asyncio
import csv
import io
import json
import time

from test_sats import START, TLE

from app import sats

LINE_SYNC = "(I) Progress 12%, SNR : 5.200000dB, Peak SNR: 5.400000dB, Viterbi : SYNCED BER : 0.01, Deframer : SYNCED"


def _cap(root, dirname, **meta):
    d = root / dirname
    d.mkdir(parents=True)
    (d / "capture.json").write_text(json.dumps(meta))
    return d


def _track(els, sync_from=None, sync_to=None):
    out = []
    for i, el in enumerate(els):
        sync = sync_from is not None and sync_from <= i <= sync_to
        out.append({"t": i * 10.0, "az": 100.0 + i, "el": el, "sync": sync, "snr": 4.0 + i if sync else 0.5})
    return out


def test_ponto_do_ceu_guarda_o_snr():
    st = {"snr_last": 5.2}
    sats.record_sky_point(LINE_SYNC, st, 110.0, 35.0, 11.0)
    assert st["sky"][0]["snr"] == 5.2 and st["sky"][0]["sync"] is True


def test_resumo_de_captura_antiga_sai_do_trajeto():
    meta = {"sky_track": _track([5, 15, 30, 45, 30, 15, 5], sync_from=2, sync_to=4)}
    sm = sats.summarize(meta)
    assert sm["max_el"] == 45
    assert sm["sync_fraction"] == round(3 / 7, 3)
    assert sm["lowest_sync_el"] == 30 and sm["first_sync_el"] == 30
    assert sm["el_at_peak_snr"] == 30  # o último ponto travado tem o maior SNR
    assert sm["aos_az"] == 100.0


def test_resumo_prefere_a_geometria_prevista():
    meta = {"pass": {"max_el": 61.2, "aos_az": 10, "los_az": 190}, "sky_track": _track([5, 20, 5])}
    sm = sats.summarize(meta)
    assert (sm["max_el"], sm["aos_az"], sm["los_az"]) == (61.2, 10, 190)
    assert sats.summarize({})["sync_fraction"] is None


def test_estatisticas_por_faixa_de_elevacao_e_csv(tmp_path, monkeypatch):
    root = tmp_path / "sat"
    t0 = 1796700000.0
    for i, (el, ver, gain) in enumerate([(15, "no_signal", 40), (25, "weak", 40), (50, "ok", 40),
                                         (55, "ok", 30), (48, "locked_no_image", 30), (70, "ok", 40)]):
        _cap(root, f"2026120{i}_1200_meteor-m2-4", sat="meteor-m2-4", name="Meteor-M2 4", start=t0 + i * 6000,
             gain=gain, verdict=ver, images=3 if ver == "ok" else 0, snr_peak=2.0 + i, pipeline_used="x",
             **({"noise_db": -30.0 - i} if i < 3 else {}),
             sky_track=_track([5, el / 2, el, el / 2, 5], sync_from=1 if ver != "no_signal" else None, sync_to=3))
    _cap(root, "20261209_1200_meteor-m2-3", verdict="interrupted", start=t0)
    monkeypatch.setattr(sats, "SAT_DIR", root)
    st = sats.capture_stats()
    assert st["total"]["n"] == 6 and st["total"]["ok"] == 3 and st["interrupted"] == 1
    faixa = {b["from"]: b for b in st["by_el"]}
    assert faixa[45.0]["n"] == 3 and faixa[45.0]["ok"] == 2
    assert st["suggest_min_el"] == 45.0
    assert st["lowest_ok_max_el"] == 50
    assert {g["key"]: g["n"] for g in st["by_gain"]} == {30.0: 2, 40.0: 4}
    assert st["noise"]["n"] == 3 and st["noise"]["avg_db"] == -31.0
    assert st["best"][0]["snr_peak"] == 7.0
    rows = list(csv.DictReader(io.StringIO(sats.capture_csv())))
    assert len(rows) == 7 and set(sats.CSV_FIELDS) == set(rows[0])
    assert rows[0]["start_utc"]  # datas legíveis no CSV


def test_detalhe_da_captura_lista_imagens_e_produtos(tmp_path, monkeypatch):
    from PIL import Image

    root = tmp_path / "sat"
    d = _cap(root, "20261208_1516_meteor-m2-4", sat="meteor-m2-4", verdict="ok",
             sky_track=_track([10, 40, 10], 0, 2))
    (d / "MSU-MR").mkdir()
    Image.new("RGB", (40, 20)).save(d / "MSU-MR" / "msu_mr_rgb_221.png")
    (d / "meteor_m2-x_lrpt.cadu").write_bytes(b"x" * 100)
    monkeypatch.setattr(sats, "SAT_DIR", root)
    det = sats.capture_detail(d.name)
    assert det["image_count"] == 1 and det["products"] == {"MSU-MR": 1}
    assert (det["image_list"][0]["w"], det["image_list"][0]["h"]) == (40, 20)
    assert det["cadu_bytes"] == 100 and det["max_el"] == 40
    assert sats.capture_detail("../etc") is None


def test_piso_de_ruido_antes_da_captura(monkeypatch):
    async def fake_spectrum(a, b, binw, gain, secs):
        assert 137.4 <= a < 137.9 < b and secs == sats.NOISE_PROBE_S
        return [{"mhz": 137.5 + i * 0.01, "db": -30.0 + (i % 3)} for i in range(30)]

    monkeypatch.setattr(sats.sdr, "run_spectrum", fake_spectrum)
    monkeypatch.setattr(sats.store, "load_config", lambda: {})
    out = asyncio.run(sats._noise_probe(40.0))
    assert out["noise_db"] == -29.0 and out["noise_gain"] == 40.0
    monkeypatch.setattr(sats.store, "load_config", lambda: {"sat_noise_probe": False})
    assert asyncio.run(sats._noise_probe(40.0)) == {}


def test_piso_de_ruido_que_falha_nao_impede_a_captura(monkeypatch):
    async def boom(*a):
        raise OSError("sem dongle")

    monkeypatch.setattr(sats.sdr, "run_spectrum", boom)
    monkeypatch.setattr(sats.store, "load_config", lambda: {})
    assert asyncio.run(sats._noise_probe(40.0)) == {}


def test_epoca_do_tle():
    ep = sats.tle_epoch(TLE["meteor-m2-3"])
    # 26317.61610038 = 13/11/2026 14:47 UTC
    assert abs(ep - START.timestamp() - (0.61610038 * 86400 - 12 * 3600)) < 1


def test_previsao_de_14_dias_e_janela(monkeypatch):
    items = sats._compute(TLE, -22.9, -43.2, 336.0, 0.0, start=START)
    assert items[-1]["aos"] - START.timestamp() > 13 * 86400
    now = time.time()
    fake = [{"sat": "meteor-m2-3", "kind": "lrpt", "aos": now + h * 3600, "los": now + h * 3600 + 600}
            for h in (1, 30, 100, 300)]
    assert len(sats._window(fake, 48, {})) == 2
    assert len(sats._window(fake, 336, {})) == 4


def test_cache_de_passagens_reaproveita_janela_maior(monkeypatch):
    calls = []
    now = time.time()

    def fake_compute(tle, lat, lon, hours, *a):
        calls.append(hours)
        return [{"sat": "meteor-m2-3", "kind": "lrpt", "aos": now + h * 3600, "los": now + h * 3600 + 600}
                for h in (1, 100)]

    async def fake_tles():
        return {"tle": TLE, "fetched": now}

    monkeypatch.setattr(sats, "_compute", fake_compute)
    monkeypatch.setattr(sats, "tles", fake_tles)
    monkeypatch.setattr(sats.store, "receiver", lambda: (-22.9, -43.2))
    monkeypatch.setattr(sats.store, "load_config", lambda: {})
    sats._passes.update(at=0.0, items=[], hours=0.0)
    assert len(asyncio.run(sats.passes(hours=168))) == 2
    assert len(asyncio.run(sats.passes(hours=48))) == 1  # do cache de 7 dias
    assert calls == [168.0]
    sats._passes.update(at=0.0, items=[], hours=0.0)
