'use strict';
// Installation Windows d'Orca External Browser (lancé par install.cmd).
//  - copie le bridge dans %LOCALAPPDATA%\orca-external-browser\bridge
//  - copie l'extension dans %USERPROFILE%\orca-external-browser\extension
//  - génère les tokens (config %APPDATA%\orca-external-browser\config.json, ACL restreinte)
//  - démarrage automatique à l'ouverture de session (clé HKCU Run -> node.exe, sans script host)
//  - seulement avec --tailscale-ip : règle de pare-feu limitée à cette IP (si droits admin)
//  - (re)démarre le bridge
// Options : --tailscale-ip <ip> (accès distant, désactivé par défaut)  --extension-dir <dir>
//           --rotate-tokens | --rotate-mcp-token | --rotate-extension-token
//           --allow-eval | --no-eval  --no-autostart  --no-firewall  --no-start
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync, spawn } = require('node:child_process');
const cfgLib = require('../src/config');

const TASK_NAME = 'Orca External Browser';
const RUN_VALUE = 'OrcaExternalBrowserBridge';
const FW_RULE = 'Orca External Browser MCP (Tailscale)';

function arg(name) {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}
const flag = (name) => process.argv.includes(name);

function run(cmd, args, { quiet = true } = {}) {
  try {
    const out = execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    return { ok: true, out };
  } catch (e) {
    if (!quiet) console.error(e.stderr || e.message);
    return { ok: false, out: String(e.stdout || '') + String(e.stderr || e.message) };
  }
}

function step(msg) { console.log(`• ${msg}`); }
function warn(msg) { console.log(`  ⚠ ${msg}`); }

/** fs.access ignores Windows ACLs: really open the file to check. */
function canOpen(target) {
  if (fs.statSync(target).isDirectory()) { try { fs.readdirSync(target); return true; } catch { return false; } }
  try { fs.closeSync(fs.openSync(target, 'r+')); return true; } catch { return false; }
}

function restrictAcl(target) {
  // Only the current user (and SYSTEM). Folders: inherited (OI)(CI); files: plain grant.
  const user = `${process.env.USERDOMAIN ? process.env.USERDOMAIN + '\\' : ''}${process.env.USERNAME}`;
  const perm = fs.statSync(target).isDirectory() ? '(OI)(CI)F' : 'F';
  const r = run('icacls', [target, '/grant:r', `${user}:${perm}`, '/grant:r', `*S-1-5-18:${perm}`, '/inheritance:r']);
  if (!r.ok) warn(`ACL non appliquée sur ${target} : ${r.out.trim()}`);
  // Never leave a file unreadable for its owner.
  if (!canOpen(target)) run('icacls', [target, '/grant', `${user}:F`]);
}

/** Is `pid` a running node.exe? (B60: never kill an unrelated process with a stale pid) */
function isNodePid(pid) {
  const r = run('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']);
  return r.ok && /^"node\.exe"/i.test(r.out.trim());
}

async function stopRunning(dataDir, port) {
  const pidFile = path.join(dataDir, 'bridge.pid');
  let pid = null;
  try {
    const h = await (await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) })).json();
    if (h && h.app === 'orca-external-browser' && h.pid) pid = h.pid;
  } catch { /* not running, or an old version without pid */ }
  if (!pid) { try { pid = Number(fs.readFileSync(pidFile, 'utf8')) || null; } catch { /* none */ } }
  if (pid && isNodePid(pid)) {
    if (run('taskkill', ['/PID', String(pid), '/F']).ok) step(`ancien bridge arrêté (pid ${pid})`);
    for (let i = 0; i < 20; i++) { // wait for the ports to be released
      try { await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(300) }); } catch { break; }
      await new Promise((r) => setTimeout(r, 150));
    }
  } else if (pid) {
    warn(`pid ${pid} (bridge.pid) n'est pas un processus node.exe : rien n'a été arrêté.`);
  }
  try { fs.unlinkSync(pidFile); } catch { /* ignore */ }
}

async function waitHealth(port, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      if (r.ok) return true;
    } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

async function main() {
  if (process.platform !== 'win32') {
    console.error("Ce script d'installation est prévu pour Windows. Ailleurs : node bridge/src/main.js avec OEB_CONFIG.");
    process.exit(1);
  }
  const repo = path.resolve(__dirname, '..', '..');
  const dataDir = cfgLib.dataDir();
  const installDir = path.join(dataDir, 'bridge');
  const extDir = path.resolve(arg('--extension-dir') || path.join(os.homedir(), 'orca-external-browser', 'extension'));
  const cfgFile = cfgLib.configPath();

  console.log('Installation d\'Orca External Browser\n');

  // 1. Copie du bridge
  let oldPort = cfgLib.DEFAULTS.mcpPort;
  try { oldPort = JSON.parse(fs.readFileSync(cfgFile, 'utf8').replace(/^\uFEFF/, '')).mcpPort || oldPort; } catch { /* new install */ }
  await stopRunning(dataDir, oldPort);
  fs.rmSync(installDir, { recursive: true, force: true });
  fs.mkdirSync(installDir, { recursive: true });
  fs.cpSync(path.join(repo, 'bridge', 'src'), path.join(installDir, 'src'), { recursive: true });
  fs.copyFileSync(path.join(repo, 'bridge', 'package.json'), path.join(installDir, 'package.json'));
  fs.mkdirSync(path.join(installDir, 'scripts'), { recursive: true });
  for (const f of ['uninstall.js', 'reload-extension.js']) fs.copyFileSync(path.join(__dirname, f), path.join(installDir, 'scripts', f));
  step(`bridge copié dans ${installDir}`);

  // 2. Config + tokens
  for (const f of [cfgFile, path.join(extDir, 'bridge-config.json')]) {
    // Repair access left by an earlier install (owner can always rewrite the DACL).
    if (fs.existsSync(f) && !canOpen(f)) run('icacls', [f, '/grant', `${process.env.USERNAME}:F`]);
  }
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8').replace(/^\uFEFF/, '')); } catch { /* new install */ }
  const rotateMcp = flag('--rotate-tokens') || flag('--rotate-mcp-token');
  const rotateExt = flag('--rotate-tokens') || flag('--rotate-extension-token');
  if (!cfg.mcpToken || rotateMcp) cfg.mcpToken = cfgLib.newToken();
  if (!cfg.extensionToken || rotateExt) cfg.extensionToken = cfgLib.newToken();
  const rotate = rotateMcp || rotateExt;
  cfg.mcpPort = cfg.mcpPort || cfgLib.DEFAULTS.mcpPort;
  cfg.extensionPort = cfg.extensionPort || cfgLib.DEFAULTS.extensionPort;
  // B21: eval is off unless the owner explicitly asks for it (old installs had it on by default).
  if (flag('--allow-eval')) { cfg.allowEval = true; cfg.allowEvalConfirmed = true; }
  else if (flag('--no-eval') || !cfg.allowEvalConfirmed) {
    if (cfg.allowEval) warn('browser_eval désactivé (nouveau défaut). Pour le garder : install.cmd --allow-eval');
    cfg.allowEval = false;
    delete cfg.allowEvalConfirmed;
  }
  if (cfg.allowPrivateNetwork === undefined) cfg.allowPrivateNetwork = false;
  // Local only by default. Remote access (Tailscale) only if the owner asks for it explicitly.
  let tsIp = flag('--no-tailscale') ? null : (arg('--tailscale-ip') || null);
  if (tsIp && !(cfgLib.isAllowedListenHost(tsIp) && tsIp.startsWith('100.'))) {
    throw new Error(`--tailscale-ip ${tsIp} refusée : une adresse Tailscale 100.64.0.0/10 est attendue.`);
  }
  cfg.hosts = ['127.0.0.1', ...(tsIp ? [tsIp] : [])];
  cfgLib.writeJson(cfgFile, cfg);
  restrictAcl(path.dirname(cfgFile));
  restrictAcl(cfgFile);
  step(`configuration : ${cfgFile}${rotate ? ' (nouveaux tokens)' : ''} — accès limité à ${process.env.USERNAME}`);
  if (rotateMcp) warn('Jeton MCP changé : mettez à jour vos clients MCP.');
  if (rotateExt) warn("Jeton de l'extension changé : rechargez l'extension (ou cliquez « Reconnecter » dans son panneau)."); 

  // 3. Extension
  fs.mkdirSync(extDir, { recursive: true });
  fs.cpSync(path.join(repo, 'extension'), extDir, { recursive: true, force: true });
  const extCfg = path.join(extDir, 'bridge-config.json');
  cfgLib.writeJson(extCfg, { port: cfg.extensionPort, token: cfg.extensionToken });
  restrictAcl(extCfg);
  step(`extension prête dans ${extDir}`);

  // 4. Démarrage automatique : une simple entrée HKCU\…\Run qui lance node.exe
  //    (pas de wscript/VBS/PowerShell caché, pas de tâche planifiée : Defender les
  //    classe comme suspects). main.js --background se relance lui-même sans fenêtre.
  const mainJs = path.join(installDir, 'src', 'main.js');
  const runKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
  // Nettoyage des anciennes versions (lanceur VBS, tâche planifiée).
  try { fs.unlinkSync(path.join(installDir, 'run-hidden.vbs')); } catch { /* absent */ }
  if (run('schtasks', ['/Query', '/TN', TASK_NAME]).ok) run('schtasks', ['/Delete', '/TN', TASK_NAME, '/F']);
  if (!flag('--no-autostart')) {
    const cmdline = `"${process.execPath}" "${mainJs}" --background`;
    const r = run('reg', ['add', runKey, '/v', RUN_VALUE, '/t', 'REG_SZ', '/d', cmdline, '/f']);
    if (r.ok) step(`démarrage automatique : HKCU\\…\\Run\\${RUN_VALUE} → node.exe main.js --background`);
    else warn(`démarrage automatique non configuré : ${r.out.trim()}`);
  } else {
    run('reg', ['delete', runKey, '/v', RUN_VALUE, '/f']);
  }

  // 6. Pare-feu (uniquement l'IP Tailscale, uniquement depuis le réseau Tailscale)
  if (tsIp && !flag('--no-firewall')) {
    run('netsh', ['advfirewall', 'firewall', 'delete', 'rule', `name=${FW_RULE}`]);
    const fw = run('netsh', ['advfirewall', 'firewall', 'add', 'rule', `name=${FW_RULE}`, 'dir=in', 'action=allow', 'protocol=TCP',
      `localport=${cfg.mcpPort}`, `localip=${tsIp}`, 'remoteip=100.64.0.0/10', `program=${process.execPath}`, 'profile=any']);
    if (fw.ok) step(`pare-feu : port ${cfg.mcpPort} ouvert uniquement sur ${tsIp} depuis 100.64.0.0/10`);
    else {
      warn('règle de pare-feu non créée (droits administrateur requis). Si le MCP est injoignable depuis Tailscale, lancez en administrateur :');
      console.log(`    netsh advfirewall firewall add rule name="${FW_RULE}" dir=in action=allow protocol=TCP localport=${cfg.mcpPort} localip=${tsIp} remoteip=100.64.0.0/10 program="${process.execPath}" profile=any`);
    }
  }

  // 7. Démarrage (processus détaché, sans fenêtre)
  if (!flag('--no-start')) {
    const child = spawn(process.execPath, [mainJs], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    if (await waitHealth(cfg.mcpPort)) step('bridge démarré');
    else warn(`le bridge ne répond pas : voir ${path.join(dataDir, 'logs', 'bridge.log')}`);
  }

  console.log('\nTerminé.');
  console.log(`  MCP (local)     : http://127.0.0.1:${cfg.mcpPort}/mcp`);
  if (tsIp) console.log(`  MCP (Tailscale) : http://${tsIp}:${cfg.mcpPort}/mcp`);
  console.log(`  Token MCP       : dans ${cfgFile} (clé "mcpToken")`);
  console.log(`  Extension       : ${extDir}`);
  console.log('\nRelier Claude Code (et les agents Claude Code lancés par Orca) — commande à copier une fois :');
  console.log(`  claude mcp add --scope user --transport http orca-external-browser http://127.0.0.1:${cfg.mcpPort}/mcp --header "Authorization: Bearer ${cfg.mcpToken}"`);
  console.log(`  browser_eval    : ${cfg.allowEval ? 'activé' : 'désactivé (--allow-eval pour l\'activer)'}`);
  console.log("\nPremière installation de l'extension (une fois par navigateur) :");
  console.log('  Opera Neon    : opera://extensions → « Mode développeur » → « Charger l\'extension non empaquetée » → dossier ci-dessus.');
  console.log('  Google Chrome : chrome://extensions → « Mode développeur » → « Charger l\'extension non empaquetée » → dossier ci-dessus.');
  console.log("Mise à jour d'une extension déjà chargée : bouton « Recharger » de la carte Orca External Browser, ou");
  console.log(`  node "${path.join(installDir, 'scripts', 'reload-extension.js')}"`);
}

main().catch((e) => { console.error(`Échec : ${e.stack || e.message}`); process.exit(1); });
