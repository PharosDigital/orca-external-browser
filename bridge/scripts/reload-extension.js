'use strict';
// Recharge l'extension Orca External Browser dans le(s) navigateur(s) connecté(s), après une
// mise à jour de ses fichiers. Passe par l'endpoint d'administration du bridge,
// joignable uniquement depuis ce PC (127.0.0.1) avec le jeton MCP de la config.
// Options : --browser <id> (ex. neon, chrome)   --force (même si des onglets sont en pause)
const fs = require('node:fs');
const path = require('node:path');
const cfgLib = require(fs.existsSync(path.join(__dirname, '..', 'src', 'config.js')) ? '../src/config' : '../src/config.js');

(async () => {
  const cfg = cfgLib.loadConfig();
  const i = process.argv.indexOf('--browser');
  const body = { force: process.argv.includes('--force'), ...(i > 0 ? { browser: process.argv[i + 1] } : {}) };
  const r = await fetch(`http://127.0.0.1:${cfg.mcpPort}/admin/reload-extension`, {
    method: 'POST', headers: { Authorization: `Bearer ${cfg.mcpToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.ok) { console.error(`Échec : ${j.error || r.status}`); process.exit(1); }
  for (const x of j.results) console.log(`• ${x.browserId || x.label || '?'} : ${x.error ? 'erreur — ' + x.error : 'extension rechargée'}`);
})().catch((e) => { console.error(`Échec : ${e.message}`); process.exit(1); });
