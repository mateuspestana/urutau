# Autor: Matheus C. Pestana
"""Prepara o SatDump antes de cada processamento: órbitas (TLE) e projeção regional das imagens Meteor.

- TLE: o SatDump guarda as órbitas em ~/.config/satdump, que some quando o container é recriado, e baixa a
  lista "active" inteira do CelesTrak, que costuma recusar. Sem TLE ele não georreferencia: não desenha o
  mapa nem projeta. Gravamos ali as órbitas que a API já mantém em /data/tle.json.
- Projeção: o SatDump só projeta compostos com bloco `project` no satdump_cfg.json, e a projeção que vem de
  fábrica é o mundo inteiro em 4096 px (~10 km/px). Inserimos uma equiretangular centrada na estação, a
  0,0125°/px (~1,4 km/px), nos compostos que saem com os canais 1, 2 e 4 do LRPT diurno.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

SATDUMP_CFG = Path(os.environ.get("SATDUMP_CFG", "/opt/satdump/share/satdump/satdump_cfg.json"))
ORIG_SUFFIX = ".urutau-orig"
TLE_FILE = Path.home() / ".config" / "satdump" / "satdump_tles.txt"

PROJECT_COMPOSITES = ("MSA", "AVHRR 221 False Color", "MSU-MR 124 False Color")
PROJECT_SCALE_DEG = 0.0125
PROJECT_HALF_LON = 25.0
PROJECT_HALF_LAT = 22.0


def tle_text(tle: dict[str, list[str]]) -> str:
    return "".join("\n".join(lines[:3]) + "\n" for lines in tle.values() if len(lines) >= 3)


def write_tles(tle: dict[str, list[str]], path: Path = TLE_FILE) -> bool:
    text = tle_text(tle)
    if not text:
        return False
    path.parent.mkdir(parents=True, exist_ok=True)
    if not path.exists() or path.read_text() != text:
        path.write_text(text)
    return True


def projection(lat: float, lon: float) -> dict[str, Any]:
    """Equiretangular de ±25° de longitude e ±22° de latitude em volta da estação."""
    top = min(90.0, lat + PROJECT_HALF_LAT)
    bottom = max(-90.0, lat - PROJECT_HALF_LAT)
    return {
        "draw_map_overlay": True,
        "individual_equalize": True,
        "config": {
            "type": "equirec",
            "offset_x": round(lon - PROJECT_HALF_LON, 4),
            "offset_y": round(top, 4),
            "scalar_x": PROJECT_SCALE_DEG,
            "scalar_y": -PROJECT_SCALE_DEG,
            "width": int(round(2 * PROJECT_HALF_LON / PROJECT_SCALE_DEG)),
            "height": int(round((top - bottom) / PROJECT_SCALE_DEG)),
        },
    }


def patch_text(orig: str, lat: float, lon: float) -> str:
    """Insere o bloco `project` nos compostos do MSU-MR. Trabalha no texto: o arquivo tem comentários //,
    que o json do Python não lê (o SatDump lê)."""
    base = orig.find('"msu_mr": {')
    if base < 0:
        return orig
    block = '"project": ' + json.dumps(projection(lat, lon)) + ","
    out = orig
    for name in PROJECT_COMPOSITES:
        key = f'"{name}": {{'
        i = out.find(key, base)
        if i < 0:
            continue
        j = i + len(key)
        out = out[:j] + block + out[j:]
    return out


def apply_projection(enabled: bool, rx: tuple[float, float] | None, path: Path = SATDUMP_CFG) -> bool:
    """Grava o satdump_cfg.json com (ou sem) a projeção. O original fica ao lado, com sufixo, e é sempre a
    base: a configuração nunca é remendada duas vezes."""
    if not path.is_file():
        return False
    orig_path = path.with_name(path.name + ORIG_SUFFIX)
    if not orig_path.exists():
        orig_path.write_text(path.read_text())
    orig = orig_path.read_text()
    want = patch_text(orig, rx[0], rx[1]) if enabled and rx else orig
    if path.read_text() != want:
        path.write_text(want)
    return want != orig


def prepare(cfg: dict[str, Any], tle: dict[str, list[str]], rx: tuple[float, float] | None) -> None:
    try:
        write_tles(tle)
    except OSError as e:
        print(f"satdump: TLE não gravado ({e})", flush=True)
    try:
        apply_projection(bool(cfg.get("sat_project", True)), rx)
    except OSError as e:
        print(f"satdump: projeção não configurada ({e})", flush=True)
