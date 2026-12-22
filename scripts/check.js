// Syntax check of the extension scripts (classic scripts + ES modules).
'use strict';
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = path.join(__dirname, '..', 'extension');
const classic = ['page-agent.js', 'snapshot-core.js', 'dom-core.js', 'panel.js', 'avatar-data.js'];
const modules = ['background.js', 'lib/util.js', 'lib/tabs.js'];
for (const f of classic) execFileSync(process.execPath, ['--check', path.join(root, f)], { stdio: 'inherit' });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kk-check-'));
for (const f of modules) {
  const dst = path.join(tmp, path.basename(f).replace(/\.js$/, '.mjs'));
  fs.copyFileSync(path.join(root, f), dst);
  execFileSync(process.execPath, ['--check', dst], { stdio: 'inherit' });
}
fs.rmSync(tmp, { recursive: true, force: true });
JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
console.log('extension : syntaxe OK');
