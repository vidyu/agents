#!/bin/sh
# Startet den Mail-MCP (stdio). Installiert die Abhängigkeiten vorher selbst,
# wenn node_modules fehlt oder package-lock.json neuer ist als der letzte `npm ci`.
# npm-Ausgaben gehen nach stderr: stdout gehört dem MCP-Protokoll.
set -e
cd "$(dirname "$0")"
if [ ! -f node_modules/.package-lock.json ] || [ package-lock.json -nt node_modules/.package-lock.json ]; then
  npm ci --omit=dev --no-audit --no-fund 1>&2
fi
exec node src/cli.js serve "$@"
