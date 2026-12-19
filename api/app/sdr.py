# Autor: Matheus C. Pestana
"""Controle do dongle: modos, processos rtl_* e decodificadores, containers ultrafeeder e radiosonde.

Toda troca de modo: `stop_proc()` (mata o grupo de processos e para a sonda) → `drain_audio()` →
ultrafeeder ligado/desligado → inicia o novo modo. Os processos nascem em sessão própria
(`start_new_session`), então um pipeline em shell (`rtl_fm | multimon-ng`) morre inteiro.

Com dois dongles (`URUTAU_ADSB_SERIAL` ≠ `URUTAU_SDR_SERIAL`), o ultrafeeder fica sempre ligado no
dongle de ADS-B e a API só mexe no de decodificadores.
"""
from __future__ import annotations

import asyncio
import os
import re
import shlex
import signal
import time
import wave
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any

import docker
import httpx

from . import datalink, decoders, usbrecover

MODES = ("idle", "adsb", "fm", "airband", "spectrum", "acars", "vdl2", "ais", "ism", "aprs", "sonde", "sat", "sstv")
DATALINK = ("acars", "vdl2")
# modos em que a API (ou a sonda) segura o USB: o ultrafeeder tem de ficar parado (exceto dual)
HOLDS_DONGLE = ("fm", "airband", "spectrum", "acars", "vdl2", "ais", "ism", "aprs", "sonde", "sat", "sstv")

SONDE_IMAGE = "ghcr.io/projecthorus/radiosonde_auto_rx:latest"
SONDE_NAME = os.environ.get("SONDE_CONTAINER", "urutau-radiosonde")
UF_NAME = os.environ.get("ULTRAFEEDER_CONTAINER", "urutau-ultrafeeder")
BIND = os.environ.get("URUTAU_BIND", "127.0.0.1")  # interface onde a UI do auto_rx (:5000) é publicada


@dataclass
class Runtime:
    mode: str = "idle"
    proc: asyncio.subprocess.Process | None = None  # processo principal (o que "segura" o modo)
    procs: list = field(default_factory=list)  # todos, para matar juntos
    # uma fila por ouvinte do WebSocket: o áudio é replicado (antes, uma fila só dividia os pedaços entre eles)
    audio_queues: set = field(default_factory=set)
    spectrum: list[dict[str, float]] = field(default_factory=list)
    spectrum_meta: dict[str, Any] = field(default_factory=dict)
    last_error: str = ""
    started_at: float = 0.0
    params: dict[str, Any] = field(default_factory=dict)


state = Runtime()


def _cfg_serial(key: str, env: str) -> str:
    """Serial do config.json, se houver; senão a variável de ambiente. Ambos vazios = dongle único."""
    try:
        from . import store
        v = store.load_config().get(key)
        if v is not None and str(v).strip():
            return str(v).strip()
    except Exception:
        pass
    return os.environ.get(env, "").strip()


def adsb_serial() -> str:
    return _cfg_serial("adsb_serial", "URUTAU_ADSB_SERIAL")


def sdr_serial() -> str:
    return _cfg_serial("sdr_serial", "URUTAU_SDR_SERIAL")


def dual() -> bool:
    """Dois dongles distintos: ADS-B permanente + decodificadores no outro."""
    a, s = adsb_serial(), sdr_serial()
    return bool(a and s and a != s)


def device_args(tool: str) -> list[str]:
    """Argumentos de seleção do dongle de decodificadores.

    Sintaxe confirmada no container (vazio / sem serial = índice 0, comportamento atual):
    - rtl_fm / rtl_power: ``-d SERIAL`` (librtlsdr aceita índice ou serial)
    - rtl_433: ``-d :SERIAL`` (dois args; o valor começa com ``:``)
    - AIS-catcher: ``-d:0`` = índice; ``-d SERIAL`` = serial (``-d:0`` com serial literal
      "0" seria índice — por isso o formulário com espaço quando há serial)
    - acarsdec: ``-r SERIAL`` (número ou S/N)
    - dumpvdl2: ``--rtlsdr SERIAL``
    - satdump: ``--source_id SERIAL``
    - sonde: um único elemento, o valor de ``device_idx`` na config do auto_rx
    """
    serial = sdr_serial()
    if tool in ("rtl_fm", "rtl_power"):
        return ["-d", serial] if serial else []
    if tool == "rtl_433":
        return ["-d", f":{serial}"] if serial else ["-d", "0"]
    if tool == "ais":
        return ["-d", serial] if serial else ["-d:0"]
    if tool == "acarsdec":
        return ["-r", serial or "0"]
    if tool == "dumpvdl2":
        return ["--rtlsdr", serial or "0"]
    if tool == "satdump":
        return ["--source_id", serial] if serial else []
    if tool == "sonde":
        return [serial or "0"]
    raise ValueError(f"ferramenta desconhecida para device_args: {tool}")


def _docker() -> docker.DockerClient:
    return docker.from_env()


def ultrafeeder_status() -> dict[str, Any]:
    try:
        c = _docker().containers.get(UF_NAME)
        return {"running": c.status == "running", "status": c.status}
    except Exception as e:
        return {"running": False, "status": "missing", "error": str(e)}


async def set_ultrafeeder(running: bool) -> None:
    # em dual o ADS-B nunca cede o dongle: ignorar pedido de parar
    if dual() and not running:
        return
    try:
        c = _docker().containers.get(UF_NAME)
    except Exception as e:
        state.last_error = f"docker: {e}"
        return
    if running:
        if c.status != "running":
            await asyncio.to_thread(c.start)
            # espera API JSON
            for _ in range(30):
                try:
                    async with httpx.AsyncClient(timeout=2.0) as client:
                        r = await client.get("http://ultrafeeder/data/aircraft.json")
                        if r.status_code == 200:
                            break
                except Exception:
                    pass
                await asyncio.sleep(1)
    else:
        if c.status == "running":
            await asyncio.to_thread(c.stop, timeout=20)


# ---------- processos ----------

async def _spawn(*argv: str, stdin: Any = None, shell: bool = False) -> asyncio.subprocess.Process:
    kw: dict[str, Any] = dict(stdin=stdin, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
                              start_new_session=True, limit=1 << 20)
    if shell:
        proc = await asyncio.create_subprocess_shell(argv[0], **kw)
    else:
        proc = await asyncio.create_subprocess_exec(*argv, **kw)
    state.procs.append(proc)
    return proc


async def _kill(proc: asyncio.subprocess.Process) -> None:
    if proc.returncode is not None:
        return
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except (ProcessLookupError, PermissionError):
        return
    try:
        await asyncio.wait_for(proc.wait(), timeout=5)
    except TimeoutError:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass


async def stop_proc() -> None:
    if state.mode in DATALINK:
        datalink.reset_live(None)
    if state.mode == "sonde":
        await stop_sonde()
    procs, state.procs, state.proc = state.procs, [], None
    await asyncio.gather(*(_kill(p) for p in procs))


async def drain_audio() -> None:
    for q in list(state.audio_queues):
        while not q.empty():
            try:
                q.get_nowait()
            except asyncio.QueueEmpty:
                break


def _fanout_audio(chunk: bytes) -> None:
    for q in list(state.audio_queues):
        if q.full():  # ouvinte lento: descarta o pedaço mais antigo, nunca trava o rtl_fm
            try:
                q.get_nowait()
            except asyncio.QueueEmpty:
                pass
        try:
            q.put_nowait(chunk)
        except asyncio.QueueFull:
            pass


async def _pump_audio(proc: asyncio.subprocess.Process) -> None:
    assert proc.stdout
    while True:
        chunk = await proc.stdout.read(4096)
        if not chunk:
            break
        _fanout_audio(chunk)


async def _pump_log(proc: asyncio.subprocess.Process, sink: Any) -> None:
    """stderr → deque da UI. Também guarda o fim do texto para o caso de o processo morrer."""
    if not proc.stderr:
        return
    while True:
        line = await proc.stderr.readline()
        if not line:
            break
        text = re.sub(r"\x1b\[[0-9;]*m", "", line.decode(errors="replace")).strip()  # SatDump colore o log
        if text and "noninteger number of samples" not in text:  # aviso inofensivo do multimon-ng
            sink.append(text[:300])


async def _watch_exit(proc: asyncio.subprocess.Process, label: str, sink: Any, ok_exit: bool = False,
                      after_ok: Callable[[], Awaitable[None]] | None = None) -> None:
    """Se o processo principal morre sozinho (não por troca de modo), o modo vira idle com o erro.
    `ok_exit`: sair com código 0 é o fim normal (captura de satélite com --timeout); `after_ok` roda em seguida."""
    await proc.wait()
    if state.proc is proc and ok_exit and proc.returncode == 0:
        await stop_proc()
        state.mode = "idle"
        state.params = {}
        sink.append(f"api: {label} terminou normalmente")
        if after_ok is not None:
            try:
                await after_ok()
            except Exception as e:  # o fim da captura nunca derruba o vigia
                sink.append(f"api: depois de {label}: {e}")
        return
    if state.proc is proc:
        tail = " | ".join(list(sink)[-4:])
        await stop_proc()
        state.mode = "idle"
        state.params = {}
        state.last_error = f"{label} terminou (código {proc.returncode}): {tail}"[:500]
        if usbrecover.is_drop(tail):
            _spawn_recovery(f"{label}: {tail}")


def _begin(mode: str, params: dict[str, Any]) -> None:
    state.mode = mode
    state.started_at = time.time()
    state.params = params
    state.last_error = ""


async def _release_for(mode: str) -> None:
    await stop_proc()
    await drain_audio()
    await set_ultrafeeder(False)


# ---------- FM / airband ----------

async def start_fm(freq_mhz: float, gain: float, am: bool = False) -> None:
    await _release_for("airband" if am else "fm")
    decoders.reset_rds()
    dev = device_args("rtl_fm")
    if am:
        # airband AM → 12 kHz
        proc = await _spawn("rtl_fm", *dev, "-f", f"{freq_mhz}M", "-M", "am", "-s", "12k", "-g", str(gain), "-")
        state.proc = proc
        _begin("airband", {"freq_mhz": freq_mhz, "gain": gain, "sample_rate": 12000, "am": True})
        asyncio.create_task(_pump_audio(proc))
        asyncio.create_task(_pump_log(proc, decoders.log["rds"]))
        asyncio.create_task(_watch_exit(proc, "rtl_fm", decoders.log["rds"]))
        return

    # WBFM: o rtl_fm entrega o MPX cru a 171 kHz (com piloto e subportadora RDS em 57 kHz).
    # A API divide: redsea decodifica o RDS; o sox filtra 15 kHz, aplica de-ênfase de 75 µs
    # (padrão das Américas; polo único em 2122 Hz) e reamostra para 48 kHz de áudio.
    rtl = await _spawn("rtl_fm", *dev, "-M", "fm", "-l", "0", "-A", "std", "-p", "0", "-s", "171k",
                       "-g", str(gain), "-F", "9", "-f", f"{freq_mhz}M", "-")
    sox = await _spawn("sox", "-t", "raw", "-r", "171000", "-e", "signed", "-b", "16", "-c", "1", "-",
                       "-t", "raw", "-r", "48000", "-e", "signed", "-b", "16", "-c", "1", "-",
                       "lowpass", "15000", "lowpass", "-1", "2122", "vol", "2", stdin=asyncio.subprocess.PIPE)
    rds = await _spawn("redsea", "-r", "171000", "--show-partial", stdin=asyncio.subprocess.PIPE)
    state.proc = rtl
    _begin("fm", {"freq_mhz": freq_mhz, "gain": gain, "sample_rate": 48000, "am": False, "rds": True})

    async def split() -> None:
        assert rtl.stdout
        while True:
            chunk = await rtl.stdout.read(8192)
            if not chunk:
                break
            for p in (sox, rds):
                if p.stdin and not p.stdin.is_closing():
                    try:
                        p.stdin.write(chunk)
                    except (BrokenPipeError, ConnectionResetError):
                        pass
            try:
                await asyncio.wait_for(sox.stdin.drain(), timeout=2) if sox.stdin else None
            except Exception:
                pass
            # o redsea nunca pode segurar o áudio: se ele atrasar, os bytes ficam no buffer dele
        for p in (sox, rds):
            if p.stdin:
                p.stdin.close()

    async def rds_lines() -> None:
        assert rds.stdout
        while True:
            line = await rds.stdout.readline()
            if not line:
                break
            decoders.rds_line(line.decode(errors="replace"))

    asyncio.create_task(split())
    asyncio.create_task(_pump_audio(sox))
    asyncio.create_task(rds_lines())
    for p, sink in ((rtl, decoders.log["rds"]), (sox, decoders.log["rds"]), (rds, decoders.log["rds"])):
        asyncio.create_task(_pump_log(p, sink))
    asyncio.create_task(_watch_exit(rtl, "rtl_fm", decoders.log["rds"]))


# ---------- SSTV ----------

SSTV_RATE = 12000


def sstv_rx_script(freq_mhz: float, gain: float, dur: int) -> str:
    """rtl_fm (NBFM largo: o Doppler de ±10 kHz em 437 MHz vira DC, que o -E dc tira) → sox (300–3000 Hz,
    12 kHz). O `timeout` encerra no fim da passagem; o sox sai com 0 no fim do áudio."""
    rtl = ["rtl_fm", *device_args("rtl_fm"), "-M", "fm", "-s", "48k", "-E", "dc", "-g", str(gain),
           "-f", f"{freq_mhz}M", "-"]
    sox = ["sox", "-t", "raw", "-r", "48000", "-e", "signed", "-b", "16", "-c", "1", "-",
           "-t", "raw", "-r", str(SSTV_RATE), "-e", "signed", "-b", "16", "-c", "1", "-",
           "highpass", "300", "lowpass", "3000"]
    return (f"timeout {int(dur)} {' '.join(shlex.quote(x) for x in rtl)} | "
            f"{' '.join(shlex.quote(x) for x in sox)}")


async def start_sstv(freq_mhz: float, gain: float, out: Any, dur: int, on_line: Callable[[str], Any],
                     params: dict[str, Any], after_ok: Callable[[], Awaitable[None]] | None = None) -> None:
    """Áudio do rádio → decodificador `urutau-sstv` + `audio.wav` na pasta da captura + player ao vivo.
    O processo vigiado é o decodificador: ele só sai depois de salvar a imagem incompleta do fim do áudio."""
    await _release_for("sstv")
    sink = decoders.log["sstv"]
    sink.clear()
    rx = await _spawn("sh", "-c", sstv_rx_script(freq_mhz, gain, dur))
    dec = await _spawn("urutau-sstv", "--rate", str(SSTV_RATE), "--out", str(out),
                       stdin=asyncio.subprocess.PIPE)
    state.proc = dec
    _begin("sstv", params | {"freq_mhz": freq_mhz, "gain": gain, "sample_rate": SSTV_RATE,
                             "until": time.time() + dur})

    async def split() -> None:
        assert rx.stdout
        wav = wave.open(str(out / "audio.wav"), "wb")
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(SSTV_RATE)
        try:
            while True:
                chunk = await rx.stdout.read(4096)
                if not chunk:
                    break
                wav.writeframesraw(chunk)
                _fanout_audio(chunk)
                if dec.stdin and not dec.stdin.is_closing():
                    try:
                        dec.stdin.write(chunk)
                        await asyncio.wait_for(dec.stdin.drain(), timeout=5)
                    except Exception:
                        pass
        finally:
            wav.close()
            if dec.stdin:
                dec.stdin.close()

    async def events() -> None:
        assert dec.stdout
        while True:
            line = await dec.stdout.readline()
            if not line:
                break
            try:
                on_line(line.decode(errors="replace"))
            except Exception as e:
                sink.append(f"api: {e}")

    asyncio.create_task(split())
    asyncio.create_task(events())
    asyncio.create_task(_pump_log(rx, sink))
    asyncio.create_task(_pump_log(dec, sink))
    asyncio.create_task(_watch_exit(dec, "urutau-sstv", sink, ok_exit=True, after_ok=after_ok))


# ---------- decodificadores de linha (um JSON/linha por mensagem) ----------

async def start_lines(mode: str, cmd: list[str] | str, on_line: Callable[[str], Any], params: dict[str, Any],
                      sink: Any, label: str, ok_exit: bool = False,
                      after_ok: Callable[[], Awaitable[None]] | None = None) -> None:
    """Roda `cmd` (lista = exec; str = shell, para pipelines) e entrega cada linha do stdout a `on_line`
    numa thread (o SQLite não pode travar o loop). stdbuf: sem TTY o stdout iria em blocos de 4 KB."""
    await _release_for(mode)
    sink.clear()
    if isinstance(cmd, str):
        proc = await _spawn(cmd, shell=True)
    else:
        proc = await _spawn("stdbuf", "-oL", "-eL", *cmd)
    state.proc = proc
    _begin(mode, params)

    async def pump() -> None:
        assert proc.stdout
        while True:
            line = await proc.stdout.readline()
            if not line:
                break
            try:
                await asyncio.to_thread(on_line, line.decode(errors="replace"))
            except Exception as e:  # nunca derruba a leitura por causa de uma linha
                sink.append(f"api: {e}")

    asyncio.create_task(pump())
    asyncio.create_task(_pump_log(proc, sink))
    asyncio.create_task(_watch_exit(proc, label, sink, ok_exit, after_ok))


async def start_datalink(source: str, freqs: list[float], gain: float) -> str:
    """ACARS (acarsdec) ou VDL2 (dumpvdl2): uma linha JSON por mensagem no stdout → SQLite.
    Devolve "" ou a mensagem de erro (frequências que não cabem na janela do dongle)."""
    freqs = sorted({round(float(f), 3) for f in freqs})
    err = datalink.check_freqs(source, freqs)
    if err:
        return err
    if source == "acars":
        cmd = ["acarsdec", "-o", "4", "-g", str(gain), *device_args("acarsdec"), *[f"{f:.3f}" for f in freqs]]
    else:
        cmd = ["dumpvdl2", "--output", "decoded:json:file:path=-", *device_args("dumpvdl2"), "--gain", str(gain),
               *[f"{f:.3f}M" for f in freqs]]

    def on_line(line: str) -> None:
        datalink.ingest_line(source, line)

    await start_lines(source, cmd, on_line, {"freqs": freqs, "gain": gain}, datalink.decoder_log,
                      cmd[0])
    datalink.reset_live(source)
    return ""


# ---------- radiossondas (container radiosonde_auto_rx) ----------

def _self_container() -> Any:
    return _docker().containers.get(os.environ.get("HOSTNAME", "urutau-api"))


def sonde_status() -> dict[str, Any]:
    try:
        c = _docker().containers.get(SONDE_NAME)
        return {"running": c.status == "running", "status": c.status}
    except Exception:
        return {"running": False, "status": "ausente"}


async def start_sonde(lat: float, lon: float, gain: float, min_mhz: float, max_mhz: float) -> str:
    await _release_for("sonde")
    decoders.log["sonde"].clear()

    def run() -> str:
        cli = _docker()
        try:
            cli.containers.get(SONDE_NAME).remove(force=True)
        except Exception:
            pass
        me = _self_container()
        net = next(iter(me.attrs["NetworkSettings"]["Networks"]))
        api_host = me.attrs["Config"]["Hostname"]
        try:
            api_host = me.name
        except Exception:
            pass
        # a config do auto_rx é gerada a partir do exemplo da própria imagem.
        # SondeHub (upload público da posição da estação) fica DESLIGADO: nada sai desta máquina.
        # device_idx aceita índice ou serial; o exemplo traz [sdr_2] — apagamos para não disputar o ADS-B.
        idx = device_args("sonde")[0]
        sets = {
            "station_lat": lat, "station_lon": lon, "station_alt": 20,
            "sondehub_enabled": "False", "uploader_callsign": "LOCAL",
            "min_freq": min_mhz, "max_freq": max_mhz, "gain": gain,
            "payload_summary_enabled": "True", "payload_summary_host": api_host,
            "payload_summary_port": 55673, "web_control": "False",
        }
        sed = " ".join(f"-e 's|^{k} = .*|{k} = {v}|'" for k, v in sets.items())
        script = (
            f"cp station.cfg.example station.cfg && sed -i {sed} station.cfg && "
            f"sed -i '0,/^device_idx = .*/s//device_idx = {idx}/' station.cfg && "
            f"sed -i '/^\\[sdr_2\\]/,/^##############################/{{ /^##############################/!d; }}' station.cfg && "
            f"exec python3 auto_rx.py"
        )
        cli.containers.run(
            SONDE_IMAGE,
            name=SONDE_NAME,
            entrypoint=["/usr/bin/tini", "--", "sh", "-c", script],
            working_dir="/opt/auto_rx",
            detach=True,
            network=net,
            ports={"5000/tcp": (BIND, 5000)},
            volumes={"/dev/bus/usb": {"bind": "/dev/bus/usb", "mode": "rw"}},
            device_cgroup_rules=["c 189:* rwm"],
            labels={"urutau": "radiosonde"},
        )
        return ""

    try:
        err = await asyncio.to_thread(run)
    except Exception as e:
        err = f"radiosonde: {e}"
    if err:
        state.mode = "idle"
        state.last_error = err
        return err
    _begin("sonde", {"min_mhz": min_mhz, "max_mhz": max_mhz, "gain": gain})
    return ""


async def stop_sonde() -> None:
    def run() -> None:
        try:
            c = _docker().containers.get(SONDE_NAME)
        except Exception:
            return
        try:
            tail = c.logs(tail=30).decode(errors="replace").splitlines()
            decoders.log["sonde"].extend(t[:300] for t in tail)
        except Exception:
            pass
        c.remove(force=True)

    await asyncio.to_thread(run)


def sonde_logs(n: int = 30) -> list[str]:
    try:
        c = _docker().containers.get(SONDE_NAME)
        return [t[:300] for t in c.logs(tail=n).decode(errors="replace").splitlines()]
    except Exception:
        return list(decoders.log["sonde"])


# ---------- ADS-B / idle / espectro ----------

async def start_adsb() -> None:
    await stop_proc()
    await drain_audio()
    await set_ultrafeeder(True)
    _begin("adsb", {})


async def start_idle() -> None:
    await stop_proc()
    await drain_audio()
    await set_ultrafeeder(False)
    _begin("idle", {})


async def run_spectrum(start_mhz: float, end_mhz: float, bin_khz: float, gain: float, seconds: int = 12) -> list[dict[str, float]]:
    await stop_proc()
    await set_ultrafeeder(False)
    # limpa os parâmetros do modo anterior (senão o status seguia mostrando a freq. do FM/airband)
    _begin("spectrum", {"start_mhz": start_mhz, "end_mhz": end_mhz})
    out = f"/tmp/spectrum_{int(time.time())}.csv"
    bin_hz = int(bin_khz * 1000)
    proc = await asyncio.create_subprocess_exec(
        "rtl_power", *device_args("rtl_power"),
        "-f", f"{start_mhz}M:{end_mhz}M:{bin_hz}", "-g", str(gain), "-i", "1", "-e", f"{seconds}s", out,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    state.proc = proc
    state.procs = [proc]
    stderr = await proc.stderr.read() if proc.stderr else b""
    await proc.wait()
    state.proc = None
    state.procs = []
    if proc.returncode not in (0, -15) and not os.path.exists(out):
        state.last_error = stderr.decode(errors="replace")[-400:]
        state.mode = "idle"
        return []

    points: dict[float, list[float]] = {}
    with open(out) as f:
        for line in f:
            parts = line.strip().split(",")
            if len(parts) < 7:
                continue
            try:
                low = float(parts[2])
                step = float(parts[4])
                for i, v in enumerate(parts[6:]):
                    hz = low + i * step
                    points.setdefault(hz, []).append(float(v))
            except ValueError:
                continue
    try:
        os.remove(out)
    except OSError:
        pass
    series = [
        {"hz": hz, "mhz": hz / 1e6, "db": sum(vals) / len(vals)}
        for hz, vals in sorted(points.items())
    ]
    state.spectrum = series
    state.spectrum_meta = {
        "start_mhz": start_mhz,
        "end_mhz": end_mhz,
        "bin_khz": bin_khz,
        "gain": gain,
        "seconds": seconds,
        "points": len(series),
        "ts": time.time(),
    }
    state.mode = "idle"
    state.params = {}
    state.last_error = ""
    return series


_bg_tasks: set[asyncio.Task] = set()


def _spawn_recovery(reason: str, serial: str = "") -> None:
    if _bg_tasks or usbrecover._lock.locked():
        return
    t = asyncio.create_task(usb_recover(reason, serial))
    _bg_tasks.add(t)
    t.add_done_callback(_bg_tasks.discard)


async def usb_recover(reason: str, serial: str = "") -> None:
    """Sinal de queda do USB: espera, reseta a porta e tenta de novo (política em `usbrecover`).
    Dá certo → volta ao que estava rodando; falha 3x → o dongle é tratado como desconectado."""
    from . import flightlog, modes  # import tardio: modes importa sdr
    if not serial and dual():
        serial = sdr_serial()
    if dual() and serial not in (adsb_serial(), sdr_serial()):
        return
    was_adsb = serial == adsb_serial() if dual() else state.mode == "adsb"
    held_by_us = not was_adsb and state.mode in HOLDS_DONGLE
    if held_by_us:
        await stop_proc()  # o handle do processo já é inútil depois da queda
        state.mode = "idle"
        state.params = {}
    # o dongle do ultrafeeder fica com ele: não dá para abrir para testar, basta voltar ao barramento
    probe = None if (was_adsb or (dual() and serial and serial == adsb_serial())) else usbrecover.probe_open
    flightlog.log_event("usb", f"queda detectada, tentando reset: {reason[:160]}")
    ok = await usbrecover.recover(serial, probe=probe, reason=reason)
    flightlog.log_event("usb", usbrecover.status["detail"] if ok else "dongle desconectado: " + usbrecover.status["detail"])
    if not ok:
        state.last_error = "dongle USB sem resposta depois de 3 tentativas de reset: parece desconectado"
        return
    state.last_error = ""
    if was_adsb:
        try:
            await asyncio.to_thread(_docker().containers.get(UF_NAME).restart)
        except Exception as e:
            state.last_error = f"docker: {e}"
    elif state.mode == "idle":
        st = modes.remembered()
        await modes.apply(st["mode"], st.get("freq"), st.get("gain"), st.get("freqs"), origin="usb: recuperado")


async def guard_loop() -> None:
    """Enquanto a API (ou a sonda) segura o dongle, o ultrafeeder tem de ficar parado.
    Um `docker compose up` de qualquer serviço o religa pela cadeia de depends_on, e aí o readsb
    disputa o USB. Este laço o derruba de novo. Em dual não age (cada um no seu dongle).
    Também percebe a sonda morrendo sozinha."""
    present: set[str] = set()
    missing: set[str] = set()
    while True:
        await asyncio.sleep(5)
        try:
            now = {d["serial"] for d in await asyncio.to_thread(usbrecover.find_dongles)}
            gone = present - now
            present = now
            if gone and not _bg_tasks:
                missing = gone
                _spawn_recovery("dongle saiu do barramento USB", sorted(gone)[0])
            if missing and missing <= now and not _bg_tasks:
                missing.clear()
                if usbrecover.status["state"] == "disconnected":
                    usbrecover.status.update(state="ok", detail="USB reconectado")
                    if state.last_error.startswith("dongle USB"):
                        state.last_error = ""
            if state.mode in HOLDS_DONGLE and not dual():
                uf = await asyncio.to_thread(ultrafeeder_status)
                if uf.get("running"):
                    datalink.decoder_log.append("api: ultrafeeder religado por fora; parando para liberar o dongle")
                    decoders.log.get(state.mode, decoders.log["rds"]).append(
                        "api: ultrafeeder religado por fora; parando para liberar o dongle")
                    await set_ultrafeeder(False)
            if state.mode == "sonde":
                st = await asyncio.to_thread(sonde_status)
                if not st["running"]:
                    logs = await asyncio.to_thread(sonde_logs, 6)
                    await stop_proc()
                    state.mode = "idle"
                    state.last_error = f"radiosonde parou ({st['status']}): {' | '.join(logs[-4:])}"[:500]
        except Exception:
            pass


def status() -> dict[str, Any]:
    is_dual = dual()
    return {
        "mode": state.mode,
        "params": state.params,
        "listeners": len(state.audio_queues),
        "started_at": state.started_at,
        "last_error": state.last_error,
        "ultrafeeder": ultrafeeder_status(),
        "spectrum_meta": state.spectrum_meta,
        "has_spectrum": bool(state.spectrum),
        "dual": is_dual,
        "usb_recovery": dict(usbrecover.status),
        "adsb_serial": adsb_serial(),
        "sdr_serial": sdr_serial(),
        "dongle_hint": (
            "Dois dongles: ADS-B permanente + decodificadores no outro"
            if is_dual
            else "RTL-SDR V4 via USB (um modo por vez)"
        ),
    }
