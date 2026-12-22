'use strict';
// Entry point: node src/main.js
const fs = require('node:fs');
const path = require('node:path');
const { loadConfig, configPath, dataDir } = require('./config');
const { createBridge, makeLogger } = require('./server');

/**
 * --background: re-launch ourselves detached with no console window and exit at once.
 * Used by the logon entry (HKCU Run -> node.exe main.js --background), so that no
 * script host (wscript/VBS/PowerShell) is involved.
 */
function relaunchInBackground() {
  const { spawn } = require('node:child_process');
  const child = spawn(process.execPath, [__filename], { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
  process.exit(0);
}

async function main() {
  if (process.argv.includes('--background')) return relaunchInBackground();
  const cfg = loadConfig();
  const log = makeLogger(process.env.OEB_LOG_STDERR ? null : cfg.logFile);
  if (process.env.OEB_LOG_STDERR) process.env.OEB_VERBOSE = '1';
  log(`démarrage du bridge (config ${configPath()}, pid ${process.pid})`);
  const bridge = createBridge(cfg, { log });
  try {
    await bridge.start();
  } catch (e) {
    log(`échec du démarrage: ${e.message}`);
    console.error(`Orca External Browser: échec du démarrage: ${e.message}`);
    process.exit(1);
  }
  const pidFile = path.join(dataDir(), 'bridge.pid');
  try { fs.mkdirSync(dataDir(), { recursive: true }); fs.writeFileSync(pidFile, String(process.pid)); } catch { /* ignore */ }
  const shutdown = async () => {
    log('arrêt');
    await bridge.stop();
    try { if (fs.readFileSync(pidFile, 'utf8') === String(process.pid)) fs.unlinkSync(pidFile); } catch { /* ignore */ }
    process.exit(0);
  };
  process.on('exit', () => {
    try { if (fs.readFileSync(pidFile, 'utf8') === String(process.pid)) fs.unlinkSync(pidFile); } catch { /* ignore */ }
  });
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('uncaughtException', (e) => log(`exception: ${e.stack || e}`));
  process.on('unhandledRejection', (e) => log(`rejet non géré: ${e && e.stack || e}`));
}

main();
