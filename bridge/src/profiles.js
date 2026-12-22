'use strict';
// Per-profile identity for a bridge that runs on the same machine as a multi-profile
// browser (e.g. one Google Chrome with several profiles, one extension per profile).
//
// An extension cannot learn the name or directory of its own profile. But it keeps a
// random `instanceId` in chrome.storage.local, which Chrome stores in
//   <userDataDir>/<profileDir>/Local Extension Settings/<extensionId>/  (LevelDB)
// The bridge (running as the same OS user) finds which profile directory holds that
// instanceId, then names the connection from the config (or from Chrome's "Local State").
//
// Config (optional, bridge config.json):
//   "profiles": {
//     "userDataDir": "/home/alice/.config/google-chrome",
//     "idPrefix": "pc",            -> browser id  "pc-travail"
//     "labelPrefix": "PC",         -> label       "PC · Travail"
//     "names": { "Profile 1": "Travail" }   (else Local State info_cache[dir].name, else dir)
//   }
const fs = require('node:fs');
const path = require('node:path');

const MAX_FILE = 8 * 1024 * 1024;

/** "Profile 1" / "Mon Profil" -> "mon-profil" (ASCII, lower case, <= 24 chars). */
function slug(s) {
  return String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24).replace(/-+$/, '') || 'profil';
}

function readLocalState(userDataDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(userDataDir, 'Local State'), 'utf8'));
  } catch { return null; }
}

/** Profile directories of a user data dir ("Default", "Profile N", plus any in Local State). */
function profileDirs(userDataDir, localState = readLocalState(userDataDir)) {
  const dirs = new Set(Object.keys(localState?.profile?.info_cache || {}));
  try {
    for (const e of fs.readdirSync(userDataDir, { withFileTypes: true })) {
      if (e.isDirectory() && (e.name === 'Default' || /^Profile \d+$/.test(e.name))) dirs.add(e.name);
    }
  } catch { /* missing dir */ }
  return [...dirs];
}

/** Does the extension's storage in `profileDir` contain `needle`? */
function storageContains(userDataDir, profileDir, extensionId, needle) {
  const dir = path.join(userDataDir, profileDir, 'Local Extension Settings', extensionId);
  let files;
  try { files = fs.readdirSync(dir); } catch { return false; }
  const n = Buffer.from(needle);
  for (const f of files) {
    if (!/\.(log|ldb)$/.test(f)) continue;
    try {
      const p = path.join(dir, f);
      if (fs.statSync(p).size > MAX_FILE) continue;
      if (fs.readFileSync(p).includes(n)) return true;
    } catch { /* file rotated meanwhile */ }
  }
  return false;
}

/**
 * Find the profile of an extension instance. Returns {dir, name, id, label} or null.
 * `opts` = config.profiles; `info` = {extensionId, instanceId} from the extension hello.
 */
function resolveProfile(opts, info) {
  if (!opts || !opts.userDataDir) return null;
  const { extensionId, instanceId } = info || {};
  if (!/^[a-p]{32}$/.test(extensionId || '') || !/^[A-Za-z0-9_-]{8,64}$/.test(instanceId || '')) return null;
  const ls = readLocalState(opts.userDataDir);
  const hits = profileDirs(opts.userDataDir, ls).filter((d) => storageContains(opts.userDataDir, d, extensionId, instanceId));
  if (hits.length !== 1) return null; // none, or ambiguous (copied profile)
  const dir = hits[0];
  const name = opts.names?.[dir] || ls?.profile?.info_cache?.[dir]?.name || dir;
  const id = (opts.idPrefix ? slug(opts.idPrefix) + '-' : '') + slug(name);
  const label = (opts.labelPrefix ? `${opts.labelPrefix} · ` : '') + name;
  return { dir, name, id, label: label.slice(0, 40) };
}

function validateProfilesConfig(p, file = 'config') {
  if (p == null) return;
  if (typeof p !== 'object' || typeof p.userDataDir !== 'string' || !path.isAbsolute(p.userDataDir)) {
    throw new Error(`"profiles.userDataDir" doit être un chemin absolu (${file}).`);
  }
  if (p.names != null && (typeof p.names !== 'object' || Object.values(p.names).some((v) => typeof v !== 'string'))) {
    throw new Error(`"profiles.names" doit associer un dossier de profil à un nom (${file}).`);
  }
}

module.exports = { resolveProfile, profileDirs, storageContains, slug, validateProfilesConfig };
