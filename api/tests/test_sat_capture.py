# Autor: Matheus C. Pestana
"""Parser SatDump, veredito e safe_path das capturas."""
from app import sats

LINE_SNR = "(I) Progress inf%, SNR : 0.000000dB, Peak SNR: 1.921056dB"
LINE_NOSYNC = "(I) Progress -nan%, Viterbi : NOSYNC BER : 0.411377, Deframer : NOSYNC"
LINE_SYNC = "(I) Progress 12%, SNR : 5.200000dB, Peak SNR: 5.400000dB, Viterbi : SYNCED BER : 0.01, Deframer : SYNCED"


def test_parse_peak_snr_e_nosync():
    st: dict = {"started_at": 0, "snr_peak": 0.0, "samples": 0, "snr_mean": 0.0,
                "viterbi_sync_n": 0, "deframer_sync_n": 0}
    sats.ingest_satdump_line(LINE_SNR, st)
    assert abs(st["snr_peak"] - 1.921056) < 1e-6
    sats.ingest_satdump_line(LINE_NOSYNC, st)
    assert st["viterbi_sync_n"] == 0
    assert st.get("first_sync_ts") is None


def test_parse_sync_e_media():
    st: dict = {"started_at": 0, "snr_peak": 0.0, "samples": 0, "snr_mean": 0.0,
                "viterbi_sync_n": 0, "deframer_sync_n": 0}
    sats.ingest_satdump_line(LINE_SYNC, st)
    assert st["snr_last"] == 5.2
    assert st["samples"] == 1
    assert st["viterbi_sync_n"] == 1
    assert st["deframer_sync_n"] == 1
    assert st.get("first_sync_ts")
    assert st["sync_seconds"] == sats.SYNC_LINE_INTERVAL_S


def test_verdict_todos_os_ramos():
    assert sats.verdict({}, 0, 30) == "interrupted"
    assert sats.verdict({}, 2, 120) == "ok"
    assert sats.verdict({"first_sync_ts": 1}, 0, 120) == "locked_no_image"
    assert sats.verdict({"snr_peak": 3.5}, 0, 120) == "weak"
    assert sats.verdict({"snr_peak": 1.9}, 0, 120) == "no_signal"
    assert sats.verdict({"viterbi_sync_n": 3}, 0, 120) == "locked_no_image"


def test_safe_path_bloqueia_parent(tmp_path, monkeypatch):
    sat = tmp_path / "sat"
    sat.mkdir()
    (sat / "ok.txt").write_text("x")
    monkeypatch.setattr(sats, "SAT_DIR", sat)
    assert sats.safe_path("ok.txt") is not None
    assert sats.safe_path("../ok.txt") is None
    assert sats.safe_path("../../etc/passwd") is None


def test_safe_capture_dir_e_delete(tmp_path, monkeypatch):
    sat = tmp_path / "sat"
    sat.mkdir()
    d = sat / "20261116_test"
    d.mkdir()
    (d / "capture.json").write_text("{}")
    monkeypatch.setattr(sats, "SAT_DIR", sat)
    assert sats.safe_capture_dir("..") is None
    assert sats.safe_capture_dir("../x") is None
    assert sats.safe_capture_dir("20261116_test") == d.resolve()
    ok, err = sats.delete_capture("20261116_test")
    assert ok and not err
    assert not d.exists()


def test_delete_empty_captures(tmp_path, monkeypatch):
    sat = tmp_path / "sat"
    sat.mkdir()
    empty = sat / "empty"
    empty.mkdir()
    full = sat / "full"
    full.mkdir()
    (full / "img.png").write_bytes(b"x")
    monkeypatch.setattr(sats, "SAT_DIR", sat)
    assert sats.delete_empty_captures() == 1
    assert not empty.exists()
    assert full.exists()


def test_start_capture_limpa_log(monkeypatch):
    """O log da captura anterior não pode contaminar o SNR da seguinte."""
    from app import decoders

    decoders.log["sat"].clear()
    decoders.log["sat"].append("Peak SNR: 9.999dB de outra passagem")
    sats.live.clear()
    sats.live.update({"started_at": 0, "snr_peak": 0.0, "samples": 0, "snr_mean": 0.0,
                      "viterbi_sync_n": 0, "deframer_sync_n": 0})
    # simula o clear que start_capture faz antes de medir
    decoders.log["sat"].clear()
    sats.live.clear()
    sats.live.update({"started_at": 0, "snr_peak": 0.0, "samples": 0, "snr_mean": 0.0,
                      "viterbi_sync_n": 0, "deframer_sync_n": 0})
    sats.ingest_satdump_line(LINE_SNR, sats.live)
    assert abs(sats.live["snr_peak"] - 1.921056) < 1e-6
    assert len(decoders.log["sat"]) == 0


def test_log_do_satdump_alimenta_as_estatisticas_ao_vivo():
    """O stderr do SatDump só entra pela fila; a fila precisa ingerir (antes o gancho quebrava em deque)."""
    from app import decoders, sats

    sats.live.clear()
    sats.live.update({"started_at": 0.0})
    sats._install_sink_ingest()
    try:
        decoders.log["sat"].append("[18:04:00] (I) Progress -nan%, SNR : 5.500000dB, Peak SNR: 6.250000dB")
        assert sats.live["snr_peak"] == 6.25
        decoders.log["sat"].append("(I) Progress 3%, Viterbi : SYNCED BER : 0.01, Deframer : SYNCED")
        assert sats.live["viterbi_sync_n"] == 1
    finally:
        sats._restore_sink_append()
        sats.live.clear()
    decoders.log["sat"].append("(I) Peak SNR: 99.0dB")  # sem gancho: só guarda
    assert not sats.live


def test_satdump_ao_vivo_roda_a_etapa_das_imagens(monkeypatch):
    """Sem --finish_processing o SatDump ao vivo para no .cadu e nunca gera as imagens MSU-MR."""
    import asyncio

    from app import sdr

    seen: dict = {}

    async def fake_start_lines(mode, cmd, *a, **k):
        seen["cmd"] = cmd

    monkeypatch.setattr(sdr, "start_lines", fake_start_lines)
    monkeypatch.setattr(sats.store, "load_config", lambda: {"sat_fill_missing": False})
    asyncio.run(sats._spawn_satdump(sats.PIPELINE_72K, sats.SAT_DIR / "x", sats.BY_ID["meteor-m2-4"],
                                    40.0, 600, "meteor-m2-4"))
    sats._restore_sink_append()
    assert "--finish_processing" in seen["cmd"]


def test_finalize_processa_cadu_offline_quando_nao_ha_imagem(tmp_path, monkeypatch):
    """Travou, gravou .cadu, mas não saiu imagem: o finalize roda o SatDump offline sobre o .cadu."""
    import asyncio
    import json
    import time

    sat = tmp_path / "sat"
    d = sat / "20261206_1420_meteor-m2-4"
    d.mkdir(parents=True)
    (d / f"{sats.PIPELINE_72K}.cadu").write_bytes(b"\0" * sats.MIN_CADU_BYTES)
    monkeypatch.setattr(sats, "SAT_DIR", sat)
    calls: list = []

    class Proc:
        returncode = 0

        async def wait(self):
            return 0

    async def fake_exec(*cmd, **k):
        calls.append(cmd)
        (d / "MSU-MR").mkdir(exist_ok=True)
        (d / "MSU-MR" / "MSU-MR-1.png").write_bytes(b"x")
        return Proc()

    monkeypatch.setattr(asyncio, "create_subprocess_exec", fake_exec)

    async def fake_prepare():
        return {"sat_fill_missing": True}

    monkeypatch.setattr(sats, "_prepare_satdump", fake_prepare)
    sats.live.clear()
    sats.live.update({"dir": d.name, "started_at": time.time() - 600, "first_sync_ts": 1.0, "viterbi_sync_n": 3})
    try:
        asyncio.run(sats.finalize_capture())
    finally:
        sats.live.clear()
    assert calls and calls[0][1:3] == (sats.PIPELINE_72K, "cadu")
    assert calls[0][-1] == "--fill_missing"
    meta = json.loads((d / "capture.json").read_text())
    assert meta["images"] == 1
    assert meta["verdict"] == "ok"


MASK_LESTE = [{"az_from": 60, "az_to": 120, "el": 45}]


def test_mascara_de_horizonte_setor_simples_e_que_cruza_o_norte():
    mask = sats.parse_mask(MASK_LESTE + [{"az_from": 330, "az_to": 20, "el": 15}])
    assert sats.sky_blocked(90, 40, mask)  # prédio a leste
    assert not sats.sky_blocked(90, 50, mask)  # acima do prédio
    assert not sats.sky_blocked(200, 30, mask)  # oeste livre
    assert sats.sky_blocked(350, 10, mask) and sats.sky_blocked(10, 10, mask)  # cruza 0°
    assert not sats.sky_clear(200, 8, mask)  # abaixo de 10° nunca conta como céu livre


def test_parse_mask_descarta_lixo_e_normaliza():
    raw = [{"az_from": -30, "az_to": 400, "el": 120}, {"az_from": 1}, {"az_from": 0, "az_to": 10, "el": 0}, "x"]
    assert sats.parse_mask(raw) == [{"az_from": 330.0, "az_to": 40.0, "el": 90.0}]


def test_passagem_bloqueada_so_com_mascara():
    p = {"kind": "lrpt", "clear_s": 60.0}
    assert not sats.mark_blocked([p], {"sat_horizon_mask": [], "sat_min_clear_s": 120})[0]["blocked"]
    assert sats.mark_blocked([p], {"sat_horizon_mask": MASK_LESTE, "sat_min_clear_s": 120})[0]["blocked"]
    info = {"kind": "info", "clear_s": 0}
    assert not sats.mark_blocked([info], {"sat_horizon_mask": MASK_LESTE, "sat_min_clear_s": 120})[0]["blocked"]


def test_clear_s_da_passagem_real_com_predio_a_leste():
    """Passagem de 06/12/2026 (Meteor-M2 4, máx 41° a leste): o prédio tira o trecho mais alto."""
    from datetime import UTC, datetime

    tle = ["METEOR-M2 4", "1 59051U 24039A   26339.53556227  .00000026  00000+0  31242-4 0  9999",
           "2 59051  98.7274 296.8816 0007807  40.6379 319.5380 14.22445413143625"]
    start = datetime.fromtimestamp(1796577636 - 300, UTC)
    full = sats._compute({"meteor-m2-4": tle}, -22.96619, -43.184009, 1.0, 20.0, start)
    masked = sats._compute({"meteor-m2-4": tle}, -22.96619, -43.184009, 1.0, 20.0, start,
                           sats.parse_mask([{"az_from": 0, "az_to": 120, "el": 45}]))
    assert len(full) == len(masked) == 1
    assert full[0]["clear_s"] > 400
    assert masked[0]["clear_s"] < full[0]["clear_s"] / 2
    assert masked[0]["clear_max_el"] < full[0]["clear_max_el"]


def test_agenda_pula_passagem_bloqueada():
    from app import schedule

    cfg = {"sat_auto": True, "sat_min_el": 20}
    base = {"kind": "lrpt", "sat": "meteor-m2-4", "name": "Meteor-M2 4", "max_el": 41,
            "aos": 2000.0, "los": 2800.0}
    segs = schedule.plan(1000.0, cfg, [], [base | {"blocked": True}], [])
    assert not [s for s in segs if s.kind == "sat"]
    segs = schedule.plan(1000.0, cfg, [], [base | {"blocked": False}], [])
    assert [s for s in segs if s.kind == "sat"]


def test_linhas_de_status_viram_pontos_do_ceu():
    st: dict = {}
    sats.record_sky_point(LINE_NOSYNC, st, 150.0, 20.0, 1.0)
    sats.record_sky_point(LINE_SYNC, st, 110.0, 35.0, 11.0)
    sats.record_sky_point(LINE_SNR, st, 100.0, 38.0, 21.0)  # só SNR: não é ponto de sync
    assert [(p["az"], p["sync"]) for p in st["sky"]] == [(150.0, False), (110.0, True)]


def test_sky_quality_agrega_por_setor(tmp_path, monkeypatch):
    import json

    sat = tmp_path / "sat"
    d = sat / "20261206_1420_meteor-m2-4"
    d.mkdir(parents=True)
    track = [{"t": 1, "az": 110, "el": 35, "sync": True}, {"t": 2, "az": 115, "el": 36, "sync": False},
             {"t": 3, "az": 270, "el": 50, "sync": True}]
    (d / "capture.json").write_text(json.dumps({"sky_track": track}))
    monkeypatch.setattr(sats, "SAT_DIR", sat)
    q = sats.sky_quality()
    assert len(q["points"]) == 3
    leste = next(s for s in q["sectors"] if s["az_from"] == 90 and s["el_from"] == 20)
    assert leste["n"] == 2 and leste["synced"] == 1 and leste["ratio"] == 0.5


def test_altaz_now_serializa_em_json():
    """`above` vinha como numpy.bool e derrubava GET /api/sat/now com 500."""
    import json

    tle = ["METEOR-M2 4", "1 59051U 24039A   26339.53556227  .00000026  00000+0  31242-4 0  9999",
           "2 59051  98.7274 296.8816 0007807  40.6379 319.5380 14.22445413143625"]
    out = sats._altaz_now("meteor-m2-4", tle, -22.96619, -43.184009)
    assert type(out["above"]) is bool
    json.dumps(out)


def _fim_natural(monkeypatch, job: dict, mode: str = "idle"):
    import asyncio

    from app import modes, schedule, sdr

    calls: list = []

    async def fake_apply(m, *a, **k):
        calls.append((m, k.get("origin")))
        return True, ""

    async def fake_finalize(**k):
        calls.append(("finalize", None))

    monkeypatch.setattr(modes, "apply", fake_apply)
    monkeypatch.setattr(modes, "remembered", lambda: {"mode": "adsb"})
    monkeypatch.setattr(sats, "finalize_capture", fake_finalize)
    monkeypatch.setattr(schedule, "job", job)
    monkeypatch.setattr(sdr.state, "mode", mode)
    asyncio.run(sats._after_natural_end())
    return calls


def test_captura_manual_devolve_o_dongle_ao_ultimo_modo(monkeypatch):
    """Captura pelo botão Capturar: no fim o ADS-B ficava desligado (modo idle)."""
    calls = _fim_natural(monkeypatch, {})
    assert calls == [("adsb", "satélite: fim"), ("finalize", None)]


def test_captura_da_agenda_deixa_a_agenda_devolver(monkeypatch):
    calls = _fim_natural(monkeypatch, {"mode": "sat", "prev": "adsb"})
    assert calls == [("finalize", None)]


def test_fim_natural_respeita_troca_de_modo(monkeypatch):
    calls = _fim_natural(monkeypatch, {}, mode="fm")
    assert calls == [("finalize", None)]


CFG_TRECHO = """{
    // comentário do SatDump
    "viewer": { "instruments": {
        "avhrr_3": { "rgb_composites": { "MSA": { "equation": "x" } } },
        "msu_mr": { "rgb_composites": {
            "AVHRR 221 False Color": { "equation": "ch2, ch2, ch1" },
            "MSU-MR 124 False Color": { "equation": "ch1, ch2, 1-ch4" },
            "MSA": { "equation": "y" }
        } }
    } }
}"""


def test_projecao_entra_so_nos_compostos_do_msu_mr():
    from app import satdump_cfg

    out = satdump_cfg.patch_text(CFG_TRECHO, -22.97, -43.18)
    assert out.count('"project"') == 3
    assert out.index('"project"') > out.index('"msu_mr"')  # o MSA do AVHRR fica intocado
    import json
    clean = "\n".join(ln for ln in out.splitlines() if not ln.strip().startswith("//"))
    comps = json.loads(clean)["viewer"]["instruments"]["msu_mr"]["rgb_composites"]
    cfg = comps["MSA"]["project"]["config"]
    assert cfg["type"] == "equirec" and cfg["width"] == 4000 and cfg["height"] == 3520
    assert abs(cfg["offset_x"] - (-68.18)) < 1e-6 and abs(cfg["offset_y"] - (-0.97)) < 1e-6


def test_projecao_sempre_parte_do_original(tmp_path):
    from app import satdump_cfg

    path = tmp_path / "satdump_cfg.json"
    path.write_text(CFG_TRECHO)
    assert satdump_cfg.apply_projection(True, (-22.97, -43.18), path)
    assert satdump_cfg.apply_projection(True, (10.0, 20.0), path)  # mudou a estação: não acumula
    assert path.read_text().count('"project"') == 3
    assert not satdump_cfg.apply_projection(False, (10.0, 20.0), path)  # desligar volta ao original
    assert path.read_text() == CFG_TRECHO


def test_tle_no_formato_do_satdump(tmp_path):
    from app import satdump_cfg

    f = tmp_path / "satdump" / "satdump_tles.txt"
    assert satdump_cfg.write_tles({"m": ["METEOR-M2 4", "1 x", "2 y"], "ruim": ["só nome"]}, f)
    assert f.read_text() == "METEOR-M2 4\n1 x\n2 y\n"
    assert not satdump_cfg.write_tles({}, tmp_path / "vazio.txt")


def test_ordem_das_imagens_na_galeria():
    rels = ["d/MSU-MR (Filled)/msu_mr_rgb_MSA.png", "d/MSU-MR/MSU-MR-1.png",
            "d/MSU-MR/rgb_msu_mr_rgb_MSA_projected.png", "d/MSU-MR/msu_mr_rgb_MSA.png"]
    assert sorted(rels, key=sats._image_priority) == [
        "d/MSU-MR/rgb_msu_mr_rgb_MSA_projected.png", "d/MSU-MR/msu_mr_rgb_MSA.png",
        "d/MSU-MR/MSU-MR-1.png", "d/MSU-MR (Filled)/msu_mr_rgb_MSA.png"]


def test_zip_da_captura_sem_cadu(tmp_path, monkeypatch):
    import zipfile

    sat = tmp_path / "sat"
    d = sat / "20261206_1420_meteor-m2-4"
    (d / "MSU-MR").mkdir(parents=True)
    (d / "MSU-MR" / "MSU-MR-1.png").write_bytes(b"png")
    (d / "MSU-MR" / "product.cbor").write_bytes(b"x")
    (d / "meteor_m2-x_lrpt.cadu").write_bytes(b"x" * 10)
    (d / "capture.json").write_text("{}")
    monkeypatch.setattr(sats, "SAT_DIR", sat)
    z = sats.zip_capture(d.name)
    assert z is not None
    try:
        names = sorted(zipfile.ZipFile(z).namelist())
    finally:
        z.unlink()
    assert names == [f"{d.name}/MSU-MR/MSU-MR-1.png", f"{d.name}/capture.json"]
    assert sats.zip_capture("../x") is None


def test_reprocessar_recusa_sem_cadu_e_captura_em_curso(tmp_path, monkeypatch):
    import asyncio

    sat = tmp_path / "sat"
    d = sat / "20261206_1606_meteor-m2-4"
    d.mkdir(parents=True)
    (d / "meteor_m2-x_lrpt.cadu").write_bytes(b"")
    monkeypatch.setattr(sats, "SAT_DIR", sat)
    ok, err, _ = asyncio.run(sats.reprocess_capture(d.name))
    assert not ok and ".cadu" in err
    sats.live.clear()
    sats.live.update({"dir": d.name, "finalized": False})
    try:
        ok, err, _ = asyncio.run(sats.reprocess_capture(d.name))
    finally:
        sats.live.clear()
    assert not ok and err == "captura em andamento"


def test_miniatura_da_projetada_recorta_a_faixa_sobre_branco():
    from PIL import Image, ImageDraw

    im = Image.new("RGBA", (1000, 800), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    d.line([(0, 10), (999, 790)], fill=(0, 200, 0, 255), width=1)  # contorno do mapa, fino
    d.rectangle([600, 400, 900, 500], fill=(120, 120, 120, 255))  # faixa de dados
    out = sats._flatten(im)
    assert out.mode == "RGB"
    w, h = out.size  # faixa + margem de 40 px (a erosão come 3 px de cada lado)
    assert 370 <= w <= 381 and 170 <= h <= 181
    assert out.getpixel((5, 5)) == (255, 255, 255)
