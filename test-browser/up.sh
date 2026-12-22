#!/bin/bash
# Suite de fumée Chrome : fixtures (2 origines) + bridge isolé + Chrome for Testing (Xvfb) avec l'extension.
# Usage : CHROME=/chemin/chrome test-browser/up.sh && node test-browser/smoke.js [filtre]
# KK_PROTECTED='["/owner.html"]' : liste protégée du bridge (test-browser/own-window.js).
set -e
REPO=$(cd "$(dirname "$0")/.." && pwd)
K=${KK_DIR:-/tmp/oeb-smoke}
CHROME=${CHROME:?indiquez CHROME=/chemin/vers/chrome (Chrome for Testing)}
mkdir -p $K
for p in $(cat $K/pids 2>/dev/null); do kill $p 2>/dev/null || true; done
rm -rf $K/ext $K/prof $K/pids && cp -r $REPO/extension $K/ext
cat > $K/cfg.json <<J
{"mcpToken":"mcp-local-token-0123456789","extensionToken":"ext-local-token-0123456789","mcpPort":47911,"extensionPort":47912,"hosts":["127.0.0.1"],"allowEval":true,"allowPrivateNetwork":true,"screenshotDir":"$K/shots","logFile":"$K/bridge.log"${KK_PROTECTED:+,\"protectedUrls\":$KK_PROTECTED}}
J
echo '{"port":47912,"token":"ext-local-token-0123456789"}' > $K/ext/bridge-config.json
rm -f $K/bridge.log
node $REPO/test-browser/fixtures-server.js > $K/fx.log 2>&1 & echo $! >> $K/pids
OEB_CONFIG=$K/cfg.json node $REPO/bridge/src/main.js > $K/bridge.out 2>&1 & echo $! >> $K/pids
xvfb-run -a -s "-screen 0 1600x1000x24" $CHROME --user-data-dir=$K/prof --no-first-run --no-default-browser-check \
  --disable-gpu --no-sandbox --load-extension=$K/ext --disable-extensions-except=$K/ext --remote-debugging-port=9333 \
  --window-size=1400,900 http://127.0.0.1:8765/owner.html > $K/chrome.log 2>&1 & echo $! >> $K/pids
for i in $(seq 1 40); do sleep 0.5; grep -q "extension connectée" $K/bridge.log 2>/dev/null && { echo "UP"; exit 0; }; done
echo "NON CONNECTÉ"; tail -5 $K/bridge.log; exit 1
