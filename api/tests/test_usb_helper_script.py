# Autor: Matheus C. Pestana
"""host/urutau-usb-port-cycle contra um /sys falso: valida a porta, só mexe em RTL-SDR e liga/desliga `disable`."""
from __future__ import annotations

import subprocess
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[2] / "host" / "urutau-usb-port-cycle"


def _port(sys_root: Path, rel: str) -> Path:
    d = sys_root / "bus" / "usb" / "devices" / rel
    d.mkdir(parents=True)
    (d / "disable").write_text("0\n")
    return d / "disable"


def _run(tmp_path: Path, pedido: str) -> str:
    (tmp_path / "req").write_text(pedido)
    subprocess.run([str(SCRIPT)], check=True, env={
        "URUTAU_REQ": str(tmp_path / "req"), "URUTAU_RES": str(tmp_path / "res"),
        "URUTAU_SYS": str(tmp_path / "sys"), "URUTAU_DELAY": "0", "PATH": "/usr/bin:/bin"})
    assert not (tmp_path / "req").exists()  # o pedido é consumido sempre
    return (tmp_path / "res").read_text().strip()


def test_ciclo_porta_raiz_sem_dispositivo(tmp_path: Path):
    _port(tmp_path / "sys", "3-0:1.0/usb3-port1")
    assert _run(tmp_path, "3-1 abc123\n") == "abc123 ok"


def test_ciclo_porta_atras_de_hub(tmp_path: Path):
    _port(tmp_path / "sys", "3-1:1.0/3-1-port2")
    assert _run(tmp_path, "3-1.2 ff\n") == "ff ok"


def test_recusa_dispositivo_que_nao_e_rtl(tmp_path: Path):
    _port(tmp_path / "sys", "3-0:1.0/usb3-port4")
    dev = tmp_path / "sys" / "bus" / "usb" / "devices" / "3-4"
    dev.mkdir()
    (dev / "idVendor").write_text("30c9\n")
    (dev / "idProduct").write_text("0050\n")
    assert _run(tmp_path, "3-4 1\n").startswith("1 refused")


def test_recusa_porta_invalida_e_sem_controle(tmp_path: Path):
    assert _run(tmp_path, "../../etc 1\n").startswith("1 refused")
    assert _run(tmp_path, "3-9 2\n").startswith("2 error")
