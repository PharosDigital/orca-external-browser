'use strict';
// Scripts Windows lancés par double-clic : la fenêtre doit rester ouverte pour lire le résultat
// (y compris si Node manque ou si l'installation échoue). Pas de Windows ici : vérification du texte.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { connectHelp } = require('../scripts/connect-help');

const root = path.join(__dirname, '..', '..');
const CMDS = ['install.cmd', 'uninstall.cmd', 'reload-extension.cmd'];

for (const name of CMDS) {
  test(`${name} : pause seulement en cas de double-clic, aussi en cas d'échec`, () => {
    const s = fs.readFileSync(path.join(root, name), 'utf8').replace(/\r\n/g, '\n');
    const lines = s.split('\n');
    assert.match(s, /^@echo off\n/);
    // Double-clic = cmd.exe /c "<script>" : détecté via %cmdcmdline%.
    assert.ok(lines.includes('set "OEB_CCL=%cmdcmdline:"=%"'), 'lecture de cmdcmdline');
    assert.ok(lines.includes('if /i not "%OEB_CCL: /c =%"=="%OEB_CCL%" set "OEB_PAUSE=1"'), 'détection du double-clic');
    // Node absent : message, code 1, et on continue jusqu'à la pause (pas de exit immédiat).
    const nodeCheck = s.indexOf('where node >nul 2>nul || (');
    assert.ok(nodeCheck > 0, 'vérification de Node');
    assert.match(s.slice(nodeCheck), /nodejs\.org[\s\S]*set "OEB_RC=1"/);
    // Une seule sortie, après la pause ; la pause n'a lieu que si OEB_PAUSE est défini.
    assert.equal((s.match(/exit \/b/g) || []).length, 1, 'une seule sortie');
    const pause = s.indexOf('if defined OEB_PAUSE (\n  echo.\n  pause\n)');
    assert.ok(pause > 0, 'pause conditionnelle');
    assert.ok(s.indexOf('exit /b %OEB_RC%') > pause, 'sortie après la pause');
    assert.equal((s.match(/\bpause\b/g) || []).length, 1, 'aucune autre pause');
    // Le code de sortie de node est conservé.
    assert.ok(lines.includes('if not defined OEB_RC set "OEB_RC=%ERRORLEVEL%"'));
    // Texte ASCII seulement (page de code de la console) et parenthèses équilibrées.
    assert.ok(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(s), 'ASCII seulement');
    let depth = 0;
    for (const ch of s.replace(/\^[()|]/g, '').replace(/"[^"\n]*"/g, '')) { if (ch === '(') depth++; if (ch === ')') depth--; assert.ok(depth >= 0); }
    assert.equal(depth, 0, 'parenthèses équilibrées');
  });
}

test('.gitattributes : fichiers .cmd en CRLF à l\'extraction', () => {
  assert.match(fs.readFileSync(path.join(root, '.gitattributes'), 'utf8'), /^\*\.cmd text eol=crlf$/m);
});

test('fin d\'installation : consignes Orca (Réglages > MCP servers) et Claude Code avec la clé locale', () => {
  const t = connectHelp({ port: 47811, token: 'TOKEN-123' }).join('\n');
  assert.match(t, /MCP servers > Add a server/);
  assert.match(t, /orca-external-browser/);
  assert.match(t, /http:\/\/127\.0\.0\.1:47811\/mcp/);
  assert.match(t, /Authorization/);
  assert.match(t, /Bearer TOKEN-123/);
  assert.match(t, /claude mcp add --scope user --transport http orca-external-browser http:\/\/127\.0\.0\.1:47811\/mcp --header "Authorization: Bearer TOKEN-123"/);
});
