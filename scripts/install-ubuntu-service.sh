#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE_BIN="$(command -v node)"
SERVICE_DIR="${HOME}/.config/systemd/user"
SERVICE_FILE="${SERVICE_DIR}/hubfotos.service"

if [ -z "${NODE_BIN}" ]; then
  echo "Erro: Node.js não encontrado no PATH." >&2
  exit 1
fi

mkdir -p "${SERVICE_DIR}"
sed -e "s|__APP_DIR__|${APP_DIR}|g" -e "s|__NODE_BIN__|${NODE_BIN}|g" \
  "${APP_DIR}/deploy/hubfotos.service" > "${SERVICE_FILE}"

systemctl --user daemon-reload
systemctl --user enable --now hubfotos.service

echo "Serviço hubfotos.service instalado e iniciado em http://localhost:42020 (sem sudo)."
