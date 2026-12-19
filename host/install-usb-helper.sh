#!/usr/bin/env bash
# Autor: Matheus C. Pestana
# Instala o helper de reset de porta USB no host (precisa de sudo). Desfazer: ./install-usb-helper.sh --remove
set -euo pipefail
cd "$(dirname "$0")"
if [[ ${1:-} == --remove ]]; then
  sudo systemctl disable --now urutau-usb-reset.path 2>/dev/null || true
  sudo rm -f /etc/systemd/system/urutau-usb-reset.{path,service} /usr/local/libexec/urutau-usb-port-cycle
  sudo systemctl daemon-reload
  echo "helper removido"; exit 0
fi
sudo install -Dm755 urutau-usb-port-cycle /usr/local/libexec/urutau-usb-port-cycle
sudo install -m644 urutau-usb-reset.path urutau-usb-reset.service /etc/systemd/system/
sudo mkdir -p /run/urutau
sudo systemctl daemon-reload
sudo systemctl enable --now urutau-usb-reset.path
echo "helper instalado. Suba a API de novo para montar /run/urutau: docker compose up -d api"
