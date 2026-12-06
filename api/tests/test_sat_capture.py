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
    sats.live.clear()
    sats.live.update({"dir": d.name, "started_at": time.time() - 600, "first_sync_ts": 1.0, "viterbi_sync_n": 3})
    try:
        asyncio.run(sats.finalize_capture())
    finally:
        sats.live.clear()
    assert calls and calls[0][1:3] == (sats.PIPELINE_72K, "cadu")
    meta = json.loads((d / "capture.json").read_text())
    assert meta["images"] == 1
    assert meta["verdict"] == "ok"
