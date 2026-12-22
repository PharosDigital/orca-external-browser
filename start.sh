#!/bin/sh
# Orca External Browser - lance le serveur MCP local (laisser cette fenêtre ouverte ; Ctrl+C pour l'arrêter).
DATA="${XDG_DATA_HOME:-$HOME/.local/share}/orca-external-browser"
[ -f "$DATA/bridge/src/main.js" ] || { echo "Pas encore installé : lancez d'abord ./install.sh"; exit 1; }
echo "Orca External Browser : serveur MCP sur http://127.0.0.1:47811/mcp (Ctrl+C pour arrêter)"
OEB_LOG_STDERR=1 exec node "$DATA/bridge/src/main.js"
