# Autor: Matheus C. Pestana
"""Recuperação do USB: política de espera/reset/tentativas com /sys falso e sem dongle nem relógio de verdade."""
from __future__ import annotations

import asyncio
from pathlib import Path

from app import usbrecover


def _dongle(root: Path, name: str = "3-1", serial: str = "00000001", dev: int = 11) -> None:
    d = root / "bus" / "usb" / "devices" / name
    d.mkdir(parents=True, exist_ok=True)
    for k, v in {"idVendor": "0bda", "idProduct": "2838", "serial": serial, "busnum": "3", "devnum": str(dev)}.items():
        (d / k).write_text(v + "\n")


def _run(root: Path, *, probe_results, reset=None, serial="", retries=2, cycle=None):
    waits: list[float] = []
    resets: list[tuple[int, int]] = []
    results = iter(probe_results)

    async def sleep(s: float) -> None:
        waits.append(s)

    async def probe(_serial: str) -> bool:
        return next(results)

    def do_reset(bus: int, dev: int) -> None:
        resets.append((bus, dev))
        if reset:
            reset()

    ok = asyncio.run(usbrecover.recover(serial, probe=probe, reset=do_reset, sys_root=root, wait=5.0,
                                        settle=2.0, sleep=sleep, retries=retries, cycle=cycle))
    return ok, waits, resets


def test_is_drop_distingue_queda_de_falha_comum():
    assert usbrecover.is_drop("rtlsdr_write_reg failed with -4")
    assert usbrecover.is_drop("Library error -5")
    assert usbrecover.is_drop("usb 3-1: device not accepting address 5, error -71")
    assert not usbrecover.is_drop("rtlsdr_demod_write_reg failed with -1")  # uma por abertura, até em captura boa
    assert not usbrecover.is_drop("usb_claim_interface error -6")  # em uso, não caiu


def test_find_dongles_le_bus_e_dev(tmp_path: Path):
    _dongle(tmp_path, dev=12)
    (tmp_path / "bus" / "usb" / "devices" / "3-1:1.0").mkdir()
    assert usbrecover.find_dongles(tmp_path) == [{"bus_path": "3-1", "serial": "00000001", "bus": 3, "dev": 12}]


def test_volta_sozinho_durante_a_espera_nao_reseta(tmp_path: Path):
    _dongle(tmp_path)
    ok, waits, resets = _run(tmp_path, probe_results=[True])
    assert ok and resets == [] and waits == [5.0]


def test_reset_resolve_na_primeira(tmp_path: Path):
    _dongle(tmp_path)
    ok, waits, resets = _run(tmp_path, probe_results=[False, True])  # antes do reset falha; depois responde
    assert ok and resets == [(3, 11)] and waits == [5.0, 2.0]
    assert usbrecover.status["state"] == "ok"


def test_tres_tentativas_e_depois_desconectado(tmp_path: Path):
    _dongle(tmp_path)
    ok, waits, resets = _run(tmp_path, probe_results=[False] * 6)
    assert not ok and len(resets) == 3 and waits.count(5.0) == 3
    assert usbrecover.status["state"] == "disconnected"


def test_ausente_do_barramento_conta_tentativa_sem_reset(tmp_path: Path):
    (tmp_path / "bus" / "usb" / "devices").mkdir(parents=True)
    ok, waits, resets = _run(tmp_path, probe_results=[])
    assert not ok and resets == [] and waits == [5.0, 5.0, 5.0]


def test_kernel_enumera_de_novo_na_segunda_tentativa(tmp_path: Path):
    (tmp_path / "bus" / "usb" / "devices").mkdir(parents=True)
    # o dongle só aparece depois da primeira espera: simulado criando-o no 1º sleep
    waits: list[float] = []

    async def sleep(s: float) -> None:
        waits.append(s)
        if len(waits) == 2:
            _dongle(tmp_path)

    async def probe(_s: str) -> bool:
        return True

    ok = asyncio.run(usbrecover.recover("", probe=probe, reset=lambda b, d: None, sys_root=tmp_path, sleep=sleep, cycle=None))
    assert ok and len(waits) == 2


def test_probe_none_basta_estar_no_barramento(tmp_path: Path):
    _dongle(tmp_path)
    resets: list[tuple[int, int]] = []

    async def sleep(_s: float) -> None: ...

    ok = asyncio.run(usbrecover.recover("", probe=None, reset=lambda b, d: resets.append((b, d)), sys_root=tmp_path, sleep=sleep, cycle=None))
    assert ok and resets == [(3, 11)]


def test_reset_node_usa_o_ioctl(tmp_path: Path, monkeypatch):
    node = tmp_path / "003"
    node.mkdir()
    (node / "011").write_text("")
    calls = []
    monkeypatch.setattr(usbrecover.fcntl, "ioctl", lambda fd, req, arg: calls.append((req, arg)))
    usbrecover.reset_node(3, 11, tmp_path)
    assert calls == [(usbrecover.USBDEVFS_RESET, 0)]


def test_ciclo_de_porta_traz_de_volta_dongle_que_o_kernel_largou(tmp_path: Path):
    usbrecover._last_port["00000001"] = "3-1"
    (tmp_path / "bus" / "usb" / "devices").mkdir(parents=True)
    pedidos: list[str] = []

    async def cycle(port: str) -> bool:
        pedidos.append(port)
        _dongle(tmp_path)  # depois do ciclo o kernel enumera
        return True

    ok, waits, resets = _run(tmp_path, probe_results=[True], serial="00000001", cycle=cycle)
    assert ok and pedidos == ["3-1"] and resets == []


def test_ciclo_de_porta_quando_o_reset_nao_basta(tmp_path: Path):
    _dongle(tmp_path)
    usbrecover._last_port["00000001"] = "3-1"
    pedidos: list[str] = []

    async def cycle(port: str) -> bool:
        pedidos.append(port)
        return True

    # probe: antes do reset (falha), depois do reset (falha), depois do ciclo (ok)
    ok, _, resets = _run(tmp_path, probe_results=[False, False, True], serial="00000001", cycle=cycle)
    assert ok and len(resets) == 1 and pedidos == ["3-1"]


def _helper(tmp_path: Path, resposta: str | None):
    """Helper falso: responde ao pedido (ou não) assim que o pedido aparece."""
    async def sleep(_s: float) -> None:
        req = tmp_path / "usb-reset-request"
        if req.exists() and resposta is not None:
            nonce = req.read_text().split()[1]
            (tmp_path / "usb-reset-result").write_text(f"{nonce} {resposta}\n")
            req.unlink()
    return sleep


def test_host_port_cycle_protocolo(tmp_path: Path):
    usbrecover._helper_dead = False
    assert asyncio.run(usbrecover.host_port_cycle("3-1", helper_dir=tmp_path, sleep=_helper(tmp_path, "ok")))
    assert not asyncio.run(usbrecover.host_port_cycle("3-1", helper_dir=tmp_path, sleep=_helper(tmp_path, "refused x")))


def test_host_port_cycle_sem_helper_nao_insiste(tmp_path: Path):
    usbrecover._helper_dead = False
    assert not asyncio.run(usbrecover.host_port_cycle("3-1", helper_dir=tmp_path / "nao-existe"))
    assert not asyncio.run(usbrecover.host_port_cycle("3-1", helper_dir=tmp_path, timeout=1.0, sleep=_helper(tmp_path, None)))
    assert usbrecover._helper_dead  # a próxima chamada nem espera
    usbrecover._helper_dead = False


def test_probe_reaps_timeout(monkeypatch):
    from unittest.mock import AsyncMock, Mock

    proc = Mock(returncode=None, wait=AsyncMock(side_effect=[TimeoutError, -9]))
    monkeypatch.setattr(asyncio, "create_subprocess_exec", AsyncMock(return_value=proc))
    assert not asyncio.run(usbrecover.probe_open("abc"))
    proc.kill.assert_called_once()
    assert proc.wait.await_count == 2


def test_dual_adsb_drop_preserves_fm(monkeypatch):
    from unittest.mock import AsyncMock, Mock

    from app import flightlog, sdr
    monkeypatch.setattr(sdr, "dual", lambda: True)
    monkeypatch.setattr(sdr, "adsb_serial", lambda: "adsb")
    monkeypatch.setattr(sdr, "sdr_serial", lambda: "fm")
    monkeypatch.setattr(sdr.state, "mode", "fm")
    monkeypatch.setattr(sdr, "stop_proc", AsyncMock())
    monkeypatch.setattr(sdr, "_docker", Mock())
    monkeypatch.setattr(flightlog, "log_event", Mock())
    monkeypatch.setattr(usbrecover, "recover", AsyncMock(return_value=True))
    asyncio.run(sdr.usb_recover("test", "adsb"))
    sdr.stop_proc.assert_not_called()
    sdr._docker().containers.get.return_value.restart.assert_called_once()
