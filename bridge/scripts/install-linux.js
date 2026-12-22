'use strict';
// Installation Linux / macOS d'Orca External Browser — sans droits root.
//  - copie le bridge dans <data>/bridge et l'extension dans <data>/extension
//    (<data> = $XDG_DATA_HOME/orca-external-browser, par défaut ~/.local/share/orca-external-browser)
//  - écrit la config (mode 600) : ports, adresse d'écoute (127.0.0.1 ; IP Tailscale seulement avec --tailscale-ip), jetons
//  - écrit le jeton MCP dans un fichier à part (mode 600) pour les clients MCP
//  - écrit bridge-config.json (port + jeton de l'extension) dans le dossier de l'extension
// Options : --config <fichier>  --token-file <fichier>  --mcp-port <n>  --extension-port <n>
//           --tailscale-ip <ip> | --no-tailscale  --extension-dir <dir>  --install-dir <dir>
//           --rotate-tokens  --allow-eval | --no-eval
const fs = require('node:fs');
const path = require('node:path');
const cfgLib = require('../src/config');

function arg(argv, name) {
  const i = argv.indexOf(name);
  return i === -1 ? undefined : argv[i + 1];
}

/** Merge an existing config with the command-line options. Pure (tested). */
function mergeConfig(existing, { mcpPort, extensionPort, tailscaleIp, rotate = false, allowEval } = {}, newToken = cfgLib.newToken) {
  const cfg = { ...existing };
  if (!cfg.mcpToken || rotate) cfg.mcpToken = newToken();
  if (!cfg.extensionToken || rotate) cfg.extensionToken = newToken();
  cfg.mcpPort = mcpPort ?? cfg.mcpPort ?? cfgLib.DEFAULTS.mcpPort;
  cfg.extensionPort = extensionPort ?? cfg.extensionPort ?? cfgLib.DEFAULTS.extensionPort;
  if (cfg.mcpPort === cfg.extensionPort) throw new Error('mcpPort et extensionPort doivent être différents.');
  if (allowEval !== undefined) cfg.allowEval = !!allowEval;
  if (cfg.allowEval === undefined) cfg.allowEval = false;
  if (cfg.allowPrivateNetwork === undefined) cfg.allowPrivateNetwork = false;
  if (tailscaleIp !== undefined) {
    if (tailscaleIp && !(cfgLib.isAllowedListenHost(tailscaleIp) && tailscaleIp.startsWith('100.'))) {
      throw new Error(`--tailscale-ip ${tailscaleIp} refusée : une adresse Tailscale 100.64.0.0/10 est attendue.`);
    }
    cfg.hosts = ['127.0.0.1', ...(tailscaleIp ? [tailscaleIp] : [])];
  }
  if (!Array.isArray(cfg.hosts) || !cfg.hosts.length) cfg.hosts = ['127.0.0.1'];
  return cfgLib.validateConfig(cfgLib.withDefaults(cfg));
}

function writePrivate(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, text, { mode: 0o600 });
  fs.chmodSync(file, 0o600); // the mode option is ignored for an existing file
}

function main(argv = process.argv) {
  if (process.platform === 'win32') {
    console.error('Sous Windows, utilisez install.cmd.');
    process.exit(1);
  }
  const repo = path.resolve(__dirname, '..', '..');
  const dataDir = cfgLib.dataDir();
  const cfgFile = path.resolve(arg(argv, '--config') || cfgLib.configPath());
  const installDir = path.resolve(arg(argv, '--install-dir') || path.join(dataDir, 'bridge'));
  const extDir = path.resolve(arg(argv, '--extension-dir') || path.join(dataDir, 'extension'));
  const tokenFile = arg(argv, '--token-file');
  const num = (n) => { const v = arg(argv, n); return v === undefined ? undefined : Number(v); };

  let existing = {};
  try { existing = JSON.parse(fs.readFileSync(cfgFile, 'utf8').replace(/^﻿/, '')); } catch { /* new install */ }
  const allowEval = argv.includes('--allow-eval') ? true : argv.includes('--no-eval') ? false : undefined;
  const tailscaleIp = argv.includes('--no-tailscale') ? null : arg(argv, '--tailscale-ip');
  const cfg = mergeConfig(existing, {
    mcpPort: num('--mcp-port'), extensionPort: num('--extension-port'),
    tailscaleIp, rotate: argv.includes('--rotate-tokens'), allowEval,
  });
  // Only persist what the owner sets (paths derived by withDefaults stay implicit).
  const { screenshotDir, logFile, ...persist } = cfg;
  if (existing.screenshotDir) persist.screenshotDir = existing.screenshotDir;
  if (existing.logFile) persist.logFile = existing.logFile;
  cfgLib.writeJson(cfgFile, persist);
  fs.chmodSync(cfgFile, 0o600);
  console.log(`• configuration : ${cfgFile} (mode 600)`);
  if (tokenFile) {
    writePrivate(path.resolve(tokenFile), cfg.mcpToken + '\n');
    console.log(`• jeton MCP : ${path.resolve(tokenFile)} (mode 600)`);
  }

  fs.rmSync(installDir, { recursive: true, force: true });
  fs.mkdirSync(installDir, { recursive: true });
  fs.cpSync(path.join(repo, 'bridge', 'src'), path.join(installDir, 'src'), { recursive: true });
  fs.copyFileSync(path.join(repo, 'bridge', 'package.json'), path.join(installDir, 'package.json'));
  console.log(`• bridge copié dans ${installDir}`);

  fs.mkdirSync(extDir, { recursive: true });
  fs.cpSync(path.join(repo, 'extension'), extDir, { recursive: true, force: true });
  writePrivate(path.join(extDir, 'bridge-config.json'), JSON.stringify({ port: cfg.extensionPort, token: cfg.extensionToken }, null, 2) + '\n');
  console.log(`• extension prête dans ${extDir}`);

  console.log(`\nMCP : ${cfg.hosts.map((h) => `http://${h}:${cfg.mcpPort}/mcp`).join('  ')}`);
  const envPrefix = cfgFile === cfgLib.configPath() ? '' : `OEB_CONFIG="${cfgFile}" `;
  console.log(`Lancer : ${envPrefix}node "${path.join(installDir, 'src', 'main.js')}"`);
  console.log('\nRelier Claude Code (et les agents Claude Code lancés par Orca) — commande à copier une fois :');
  console.log(`  claude mcp add --scope user --transport http orca-external-browser http://127.0.0.1:${cfg.mcpPort}/mcp --header "Authorization: Bearer ${cfg.mcpToken}"`);
}

if (require.main === module) {
  try { main(); } catch (e) { console.error(`Échec : ${e.message}`); process.exit(1); }
}

module.exports = { mergeConfig };
