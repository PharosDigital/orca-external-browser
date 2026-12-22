#!/bin/sh
# Orca External Browser - installation Linux / macOS (sans droits administrateur).
# Copie le serveur et l'extension, génère les jetons de CETTE machine.
set -e
command -v node >/dev/null 2>&1 || { echo "Node.js introuvable : installez Node 20 ou plus récent (https://nodejs.org)."; exit 1; }
node "$(dirname "$0")/bridge/scripts/install-linux.js" "$@"
