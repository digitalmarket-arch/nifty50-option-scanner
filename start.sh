#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
PORT="${PORT:-8850}"
echo "[1/2] Building v4.2 production frontend bundle..."
node build.mjs
echo "[2/2] Starting Nifty 50 v4.2 32-Factor Pro Quant Option Scanner on http://127.0.0.1:${PORT} ..."
exec python3 app_server.py --host "${HOST:-0.0.0.0}" --port "${PORT}" --broker "${BROKER:-sim}" --regime "${REGIME:-adaptive}"
