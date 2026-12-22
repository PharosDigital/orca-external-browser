'use strict';
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');

const APP = 'orca-external-browser';

function configDir() {
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), APP);
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), APP);
}

function dataDir() {
  if (process.platform === 'win32') return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), APP);
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), APP);
}

function configPath() {
  return process.env.OEB_CONFIG || path.join(configDir(), 'config.json');
}

function newToken() {
  return crypto.randomBytes(32).toString('base64url');
}

const DEFAULTS = {
  mcpPort: 47811,
  extensionPort: 47812,
  hosts: ['127.0.0.1'],
  allowEval: false,           // B21: off unless the owner enables it
  allowPrivateNetwork: false, // B19: loopback / LAN / Tailscale destinations refused
  resumeIdleSec: 5,           // browser_resume: owner idle on the tab for at least N s
  autoResumeAfterIdleSec: 20, // paused tab (owner click/keypress) resumes alone after N s idle (0 = never)
  // B69: housekeeping of the Orca External Browser tabs
  tabIdleCloseMin: 10,        // Orca External Browser tab closed after N min without a tool call (0 = never)
  sessionCloseGraceSec: 60,   // tabs of an ended MCP session closed after N s (if unused meanwhile)
  reuseTabAfterSec: 90,       // browser_new_tab navigates a tab of the same session idle for N s (0 = never)
  maxTabsPerSession: 4,       // ... or as soon as the session has N tabs (0 = no cap)
  protectedUrls: [], // e.g. ["mail.example.com"]: tabs never closed / navigated / reused / released
};

// B56: listen only on loopback or Tailscale (CGNAT 100.64/10, Tailscale ULA).
const LISTEN_ALLOW = new net.BlockList();
LISTEN_ALLOW.addSubnet('127.0.0.0', 8, 'ipv4');
LISTEN_ALLOW.addSubnet('100.64.0.0', 10, 'ipv4');
LISTEN_ALLOW.addAddress('::1', 'ipv6');
LISTEN_ALLOW.addSubnet('fd7a:115c:a1e0::', 48, 'ipv6');

/** Is `h` an acceptable listen address? */
function isAllowedListenHost(h) {
  if (typeof h !== 'string') return false;
  const fam = net.isIP(h);
  if (!fam) return false;
  return LISTEN_ALLOW.check(h, fam === 6 ? 'ipv6' : 'ipv4');
}

function withDefaults(cfg) {
  const c = { ...DEFAULTS, ...cfg };
  c.screenshotDir = c.screenshotDir || path.join(dataDir(), 'screenshots');
  c.logFile = c.logFile || path.join(dataDir(), 'logs', 'bridge.log');
  return c;
}

function validateConfig(cfg, file = 'config') {
  if (!cfg.mcpToken || !cfg.extensionToken) throw new Error(`Tokens manquants dans ${file} : relancez l'installation.`);
  if (!Array.isArray(cfg.hosts) || !cfg.hosts.length) throw new Error(`"hosts" doit être une liste non vide d'adresses IP (${file}).`);
  for (const h of cfg.hosts) {
    if (!isAllowedListenHost(h)) {
      throw new Error(`Adresse d'écoute refusée : "${h}". Seules 127.0.0.1, ::1 et les adresses Tailscale (100.64.0.0/10) sont permises.`);
    }
  }
  for (const k of ['resumeIdleSec', 'autoResumeAfterIdleSec']) {
    if (cfg[k] != null && (typeof cfg[k] !== 'number' || !Number.isFinite(cfg[k]) || cfg[k] < 0 || cfg[k] > 86400)) throw new Error(`${k} invalide dans ${file} (secondes, 0 à 86400).`);
  }
  for (const [k, max] of [['tabIdleCloseMin', 10080], ['sessionCloseGraceSec', 86400], ['reuseTabAfterSec', 86400], ['maxTabsPerSession', 100]]) {
    if (cfg[k] != null && (typeof cfg[k] !== 'number' || !Number.isFinite(cfg[k]) || cfg[k] < 0 || cfg[k] > max)) throw new Error(`${k} invalide dans ${file} (0 à ${max}).`);
  }
  if (cfg.protectedUrls != null && (!Array.isArray(cfg.protectedUrls) || cfg.protectedUrls.length > 200
      || !cfg.protectedUrls.every((u) => typeof u === 'string' && u.trim().length > 0 && u.length <= 200))) {
    throw new Error(`"protectedUrls" : liste de domaines ou de fragments d'URL attendue (${file}).`);
  }
  for (const k of ['mcpPort', 'extensionPort']) {
    if (!Number.isInteger(cfg[k]) || cfg[k] < 0 || cfg[k] > 65535) throw new Error(`${k} invalide dans ${file}.`);
  }
  if (cfg.extraHostHeaders != null && (!Array.isArray(cfg.extraHostHeaders)
      || !cfg.extraHostHeaders.every((h) => /^(127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/.test(h)))) {
    throw new Error(`"extraHostHeaders" : liste de "127.0.0.1:<port>" ou "localhost:<port>" (bouts de tunnel SSH) attendue (${file}).`);
  }
  require('./profiles').validateProfilesConfig(cfg.profiles, file);
  return cfg;
}

function loadConfig(file = configPath()) {
  const raw = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
  return validateConfig(withDefaults(JSON.parse(raw)), file);
}

/** Write JSON without BOM. */
function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
}

module.exports = { APP, configDir, dataDir, configPath, newToken, loadConfig, validateConfig, writeJson, withDefaults, isAllowedListenHost, DEFAULTS };
