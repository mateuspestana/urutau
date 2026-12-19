# Autor: Matheus C. Pestana
"""Recuperação do dongle quando o USB "cai" sem ninguém ter desconectado o cabo.

Política: houve sinal de queda → espera `WAIT_S` (o kernel costuma se recompor sozinho) → confere o
dongle; se não responde, faz o reset de porta (o equivalente a desligar e religar via driver) → confere
de novo. Falhou? Mais `RETRIES` tentativas. Continuou falhando: assume que foi desconectado de verdade.

O reset é o ioctl `USBDEVFS_RESET` em `/dev/bus/usb/BBB/DDD` (o mesmo do utilitário `usbreset`). Os
containers já recebem esse caminho; não precisa de privilégio extra, mas só funciona com o dispositivo ainda
enumerado. Se o kernel já o removeu do barramento (`error -71` na enumeração), não há nó para resetar:
aí o ciclo de porta pelo helper do host (`host/`, via /run/urutau) pede ao root que desligue e religue a
porta em /sys. Sem o helper instalado, a recuperação só espera o kernel enumerar de novo.
"""
from __future__ import annotations

import asyncio
import fcntl
import os
import re
import secrets
import time
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any

WAIT_S = 5.0  # espera antes de mexer, e entre tentativas
RETRIES = 2  # tentativas extras depois da primeira
SETTLE_S = 2.0  # tempo para o dongle reenumerar depois do reset
PROBE_TIMEOUT_S = 8.0
USBDEVFS_RESET = 0x5514  # _IO('U', 20)
RTL_IDS = {("0bda", "2838"), ("0bda", "2832")}
HELPER_DIR = Path(os.environ.get("URUTAU_HELPER_DIR", "/run/urutau"))
HELPER_TIMEOUT_S = 12.0

# Erros de libusb/librtlsdr de dongle que sumiu ou travou. `failed with -1` NÃO entra: aparece uma vez
# por abertura mesmo em captura boa (ver DIAGNOSTICO de 11/12).
_DROP = re.compile(
    r"Library error -(?:4|5)\b|failed with -(?:4|5|7|71)\b|LIBUSB_ERROR_(?:NO_DEVICE|IO|PIPE)"
    r"|No supported devices found|usb_open error|error -71\b|Failed to open rtlsdr",
    re.I,
)

_lock = asyncio.Lock()
status: dict[str, Any] = {"state": "ok", "since": 0.0, "attempts": 0, "detail": "", "resets": 0}

_last_port: dict[str, str] = {}  # serial → porta do kernel (3-1) onde foi visto; some do /sys quando cai
_helper_dead = False  # o helper não respondeu uma vez: não vale esperar de novo a cada tentativa

Probe = Callable[[str], Awaitable[bool]]
Cycle = Callable[[str], Awaitable[bool]]
Reset = Callable[[int, int], None]


def is_drop(text: str) -> bool:
    return bool(_DROP.search(text or ""))


def find_dongles(sys_root: str | Path = "/sys") -> list[dict[str, Any]]:
    """RTL-SDR no barramento, com bus/dev para achar o nó em /dev/bus/usb."""
    root = Path(sys_root) / "bus" / "usb" / "devices"
    out: list[dict[str, Any]] = []
    if not root.is_dir():
        return out

    def rd(p: Path) -> str:
        try:
            return p.read_text(errors="replace").strip()
        except OSError:
            return ""

    for d in sorted(root.iterdir()):
        if ":" in d.name or (rd(d / "idVendor").lower(), rd(d / "idProduct").lower()) not in RTL_IDS:
            continue
        try:
            bus, dev = int(rd(d / "busnum")), int(rd(d / "devnum"))
        except ValueError:
            continue
        out.append({"bus_path": d.name, "serial": rd(d / "serial"), "bus": bus, "dev": dev})
        _last_port[out[-1]["serial"]] = d.name  # lembra a porta: depois da queda ela já não está em /sys
    return out


def reset_node(bus: int, dev: int, dev_root: str | Path = "/dev/bus/usb") -> None:
    """Reset de porta do dispositivo: ele some e reaparece no barramento (processos com o USB aberto perdem o handle)."""
    fd = os.open(Path(dev_root) / f"{bus:03d}" / f"{dev:03d}", os.O_WRONLY)
    try:
        fcntl.ioctl(fd, USBDEVFS_RESET, 0)
    finally:
        os.close(fd)


async def probe_open(serial: str) -> bool:
    """Abre o rádio de verdade (rtl_eeprom só lê e sai). Só vale com o dongle livre."""
    argv = ["rtl_eeprom", "-d", serial or "0"]
    try:
        proc = await asyncio.create_subprocess_exec(
            *argv, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL, stdin=asyncio.subprocess.DEVNULL)
        return await asyncio.wait_for(proc.wait(), PROBE_TIMEOUT_S) == 0
    except TimeoutError:
        if proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
        await proc.wait()
        return False
    except OSError:
        return False


async def host_port_cycle(port: str, *, helper_dir: Path = HELPER_DIR, timeout: float = HELPER_TIMEOUT_S,
                          sleep: Callable[[float], Awaitable[None]] = asyncio.sleep) -> bool:
    """Pede ao helper do host (root) para desligar e religar a porta USB. False se ele não está instalado,
    recusou ou não respondeu."""
    global _helper_dead
    if _helper_dead or not helper_dir.is_dir() or not port:
        return False
    nonce = secrets.token_hex(8)
    res = helper_dir / "usb-reset-result"
    tmp = helper_dir / f".req-{nonce}"
    try:
        tmp.write_text(f"{port} {nonce}\n")
        tmp.rename(helper_dir / "usb-reset-request")  # atômico: o systemd nunca vê o pedido pela metade
    except OSError:
        return False
    for _ in range(int(timeout / 0.5)):
        await sleep(0.5)
        try:
            got = res.read_text().split(None, 2)
        except OSError:
            continue
        if got and got[0] == nonce:
            status["detail"] = f"helper do host: {' '.join(got[1:])}".strip()
            return got[1:2] == ["ok"]
    _helper_dead = True
    status["detail"] = "o helper do host não respondeu (instalado? host/install-usb-helper.sh)"
    return False


def _pick(dongles: list[dict[str, Any]], serial: str) -> dict[str, Any] | None:
    if serial:
        dongles = [d for d in dongles if d["serial"] == serial]
    return dongles[0] if dongles else None


async def recover(serial: str = "", *, probe: Probe | None = probe_open, reset: Reset = reset_node,
                  sys_root: str | Path = "/sys", wait: float = WAIT_S, retries: int = RETRIES,
                  settle: float = SETTLE_S, sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
                  cycle: Cycle | None = host_port_cycle, reason: str = "") -> bool:
    """True se o dongle voltou. `probe=None` quando o dongle está com outro processo (ADS-B): basta ele
    estar no barramento depois do reset. Uma recuperação por vez; chamada concorrente devolve False."""
    if _lock.locked():
        return False
    async with _lock:
        status.update(state="recovering", since=time.time(), attempts=0, detail=reason[:200])
        for attempt in range(1, retries + 2):
            status["attempts"] = attempt
            await sleep(wait)
            d = _pick(find_dongles(sys_root), serial)
            port = _last_port.get(serial) or (next(iter(_last_port.values())) if not serial and len(_last_port) == 1 else "")
            if d is None and cycle is not None and port and await cycle(port):
                await sleep(settle)
                d = _pick(find_dongles(sys_root), serial)
            if d is None:
                status["detail"] = status["detail"] if "helper" in status["detail"] else "dongle fora do barramento (o kernel não enumerou)"
                continue
            if probe is not None and await probe(d["serial"]):
                break  # voltou sozinho durante a espera: não precisa resetar
            try:
                reset(d["bus"], d["dev"])
                status["resets"] += 1
            except OSError as e:
                status["detail"] = f"reset falhou: {e}"
                continue
            await sleep(settle)
            d = _pick(find_dongles(sys_root), serial)
            if d is not None and (probe is None or await probe(d["serial"])):
                break
            if cycle is not None and port and await cycle(port):  # o reset não bastou: liga e desliga a porta
                await sleep(settle)
                d = _pick(find_dongles(sys_root), serial)
                if d is not None and (probe is None or await probe(d["serial"])):
                    break
            status["detail"] = "reset feito, mas o dongle não respondeu"
        else:
            status.update(state="disconnected",
                          detail=f"sem resposta depois de {retries + 1} tentativas: tratado como desconectado")
            return False
        status.update(state="ok", detail=f"recuperado na tentativa {attempt}")
        return True
