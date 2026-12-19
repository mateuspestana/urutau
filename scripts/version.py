"""Valida a versão ou fecha [Não lançado] com --set X.Y.Z."""
import argparse
import datetime as dt
import json
import re
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
NUM = r"(?:0|[1-9][0-9]*)"
VERSION = rf"{NUM}\.{NUM}\.{NUM}(?:-(?:alpha|beta|rc)\.{NUM})?"
FIELDS = {
    "api/app/__init__.py": r'^__version__ = "([^"]+)"$',
    "api/pyproject.toml": r'^version = "([^"]+)"$',
    "web/package.json": r'^  "version": "([^"]+)",$',
    "web/package-lock.json": r'^ {2}(?: {4})?"version": "([^"]+)",$',
    "web/public/sw.js": r"^const APP_VERSION = '([^']+)'$",
    "CITATION.cff": r'^version: "([^"]+)"$',
}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    args = parser.add_mutually_exclusive_group()
    args.add_argument("--set", metavar="VERSION")
    args.add_argument("--tag")
    opts = parser.parse_args()
    version = opts.set or tomllib.loads((ROOT / "api/pyproject.toml").read_text())["project"]["version"]
    if not re.fullmatch(VERSION, version) or (opts.tag and opts.tag != f"v{version}"):
        parser.error(f"versão ou tag inválida: {version} / {opts.tag}")
    changes = {}
    for name, pattern in FIELDS.items():
        content = (ROOT / name).read_text()
        matches = list(re.finditer(pattern, content, re.M))
        # No lock, só o pacote raiz e packages[""], nunca dependências.
        if name.endswith("lock.json"):
            matches = matches[:2]
        if len(matches) != (2 if name.endswith("lock.json") else 1):
            parser.error(f"{name}: campo ausente ou duplicado")
        for match in reversed(matches):
            content = content[:match.start(1)] + version + content[match.end(1):]
        if name.endswith("lock.json"):
            lock = json.loads(content)
            if lock["version"] != version or lock["packages"][""]["version"] != version:
                parser.error("package-lock inesperado")
        changes[name] = content

    log = (ROOT / "CHANGELOG.md").read_text()
    heading = "## [Não lançado]"
    if opts.set:
        today = dt.date.today().isoformat()
        if f"## [{version}]" in log or not log.partition(heading)[2].split("\n## ")[0].strip():
            parser.error("versão já registrada ou sem notas novas")
        log = log.replace(heading, f"{heading}\n\n## [{version}] - {today}", 1)
        changes["CHANGELOG.md"] = log
    first = re.search(r"^## \[([0-9][^\]]*)\] - (\d{4}-\d\d-\d\d)$", log, re.M)
    if not first or first[1] != version:
        parser.error("CHANGELOG incompatível")
    if opts.tag and log.partition(heading)[2].split("\n## ")[0].strip():
        parser.error("notas ainda não lançadas")
    changes["CITATION.cff"], count = re.subn(
        r'^date-released: .*$', f'date-released: "{first[2]}"', changes["CITATION.cff"], flags=re.M)
    if count != 1:
        parser.error("data ausente em CITATION.cff")
    for name, content in changes.items():
        if content != (ROOT / name).read_text():
            if not opts.set:
                parser.error(f"{name}: divergência para {version}")
            (ROOT / name).write_text(content)
    print(f"Urutau {version}")


if __name__ == "__main__":
    main()
