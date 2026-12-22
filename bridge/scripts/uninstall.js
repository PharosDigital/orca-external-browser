'use strict';
// Désinstallation : arrête le bridge, retire le démarrage automatique et la règle
// de pare-feu, supprime les fichiers. --purge supprime aussi la config (tokens).
// --keep-extension garde le dossier de l'extension.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

const APP = 'orca-external-browser';
const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const dataDir = path.join(localAppData, APP);
const cfgDir = path.join(appData, APP);
const extDir = path.join(os.homedir(), 'orca-external-browser', 'extension');

function run(cmd, args) {
  try { execFileSync(cmd, args, { stdio: 'ignore', windowsHide: true }); return true; } catch { return false; }
}

const pidFile = path.join(dataDir, 'bridge.pid');
try {
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  // B60: only kill it if that pid really is a node.exe process.
  let image = '';
  try { image = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true }); } catch { /* ignore */ }
  if (pid && /^"node\.exe"/i.test(image.trim()) && run('taskkill', ['/PID', String(pid), '/F'])) console.log(`• bridge arrêté (pid ${pid})`);
  else if (pid) console.log(`  pid ${pid} : pas un bridge en cours (ignoré)`);
} catch { /* not running */ }

if (run('schtasks', ['/Delete', '/TN', 'Orca External Browser', '/F'])) console.log('• tâche planifiée supprimée');
if (run('reg', ['delete', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', 'OrcaExternalBrowserBridge', '/f'])) console.log('• clé Run supprimée');
if (run('netsh', ['advfirewall', 'firewall', 'delete', 'rule', 'name=Orca External Browser MCP (Tailscale)'])) console.log('• règle de pare-feu supprimée');
else console.log('  règle de pare-feu : absente, ou suppression impossible sans droits administrateur');

// The uninstaller may itself run from dataDir: remove everything but our own folder first.
for (const entry of fs.existsSync(dataDir) ? fs.readdirSync(dataDir) : []) {
  if (entry === 'bridge' && __dirname.startsWith(path.join(dataDir, 'bridge'))) continue;
  fs.rmSync(path.join(dataDir, entry), { recursive: true, force: true });
}
try { fs.rmSync(path.join(dataDir, 'bridge'), { recursive: true, force: true }); fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* in use */ }
console.log(`• fichiers supprimés : ${dataDir}`);

if (!process.argv.includes('--keep-extension')) {
  fs.rmSync(extDir, { recursive: true, force: true });
  try { fs.rmdirSync(path.dirname(extDir)); } catch { /* not empty (e.g. sources) */ }
  console.log(`• extension supprimée : ${extDir} (retirez-la aussi dans opera://extensions et/ou chrome://extensions)`);
}
if (process.argv.includes('--purge')) {
  fs.rmSync(cfgDir, { recursive: true, force: true });
  console.log(`• configuration et tokens supprimés : ${cfgDir}`);
} else {
  console.log(`  configuration conservée : ${cfgDir} (--purge pour la supprimer)`);
}
console.log('Désinstallation terminée.');
