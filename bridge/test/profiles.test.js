'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveProfile, slug, profileDirs } = require('../src/profiles');
const { ExtensionHub } = require('../src/extension-link');
const { validateConfig, withDefaults } = require('../src/config');

const EXT = 'abcdefghijklmnopabcdefghijklmnop';

/** Fake Chrome user data dir: each profile stores its instanceId in the extension's LevelDB log. */
function fakeUserData(profiles) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-prof-'));
  const cache = {};
  for (const [dir, { name, instanceId }] of Object.entries(profiles)) {
    cache[dir] = { name };
    const d = path.join(root, dir, 'Local Extension Settings', EXT);
    fs.mkdirSync(d, { recursive: true });
    if (instanceId) fs.writeFileSync(path.join(d, '000003.log'), Buffer.concat([Buffer.from([1, 2, 3]), Buffer.from(`instanceId"${instanceId}"`)]));
    fs.writeFileSync(path.join(d, 'LOCK'), instanceId || 'x'); // not a .log/.ldb: ignored
  }
  fs.writeFileSync(path.join(root, 'Local State'), JSON.stringify({ profile: { info_cache: cache } }));
  return root;
}

test('profils : slug', () => {
  assert.equal(slug('Alice'), 'alice');
  assert.equal(slug('Élodie Lefèvre'), 'elodie-lefevre');
  assert.equal(slug('  '), 'profil');
});

test('profils : instanceId retrouvé dans le bon dossier, nom de la config ou de Local State', () => {
  const root = fakeUserData({
    Default: { name: 'Bruno', instanceId: '1111aaaa2222bbbb' },
    'Profile 1': { name: 'Personne 1', instanceId: '3333cccc4444dddd' },
    'Profile 2': { name: 'Chloe' },
  });
  const opts = { userDataDir: root, idPrefix: 'pc', labelPrefix: 'PC', names: { 'Profile 1': 'Alice' } };
  assert.deepEqual(profileDirs(root).sort(), ['Default', 'Profile 1', 'Profile 2']);
  assert.deepEqual(resolveProfile(opts, { extensionId: EXT, instanceId: '3333cccc4444dddd' }),
    { dir: 'Profile 1', name: 'Alice', id: 'pc-alice', label: 'PC · Alice' });
  assert.equal(resolveProfile(opts, { extensionId: EXT, instanceId: '1111aaaa2222bbbb' }).id, 'pc-bruno');
  // Inconnu, id d'extension invalide, ou pas de config : null.
  assert.equal(resolveProfile(opts, { extensionId: EXT, instanceId: '9999999999999999' }), null);
  assert.equal(resolveProfile(opts, { extensionId: '../../etc', instanceId: '1111aaaa2222bbbb' }), null);
  assert.equal(resolveProfile(null, { extensionId: EXT, instanceId: '1111aaaa2222bbbb' }), null);
  // Le fichier LOCK contient aussi l'instanceId mais n'est pas lu.
  fs.rmSync(path.join(root, 'Default', 'Local Extension Settings', EXT, '000003.log'));
  assert.equal(resolveProfile(opts, { extensionId: EXT, instanceId: '1111aaaa2222bbbb' }), null);
  fs.rmSync(root, { recursive: true, force: true });
});

test('profils : profil copié (même instanceId dans deux dossiers) = ambigu, pas de nom', () => {
  const root = fakeUserData({ Default: { name: 'A', instanceId: '1111aaaa2222bbbb' }, 'Profile 3': { name: 'B', instanceId: '1111aaaa2222bbbb' } });
  assert.equal(resolveProfile({ userDataDir: root }, { extensionId: EXT, instanceId: '1111aaaa2222bbbb' }), null);
  fs.rmSync(root, { recursive: true, force: true });
});

test('profils : le hub nomme chaque connexion par profil (pc-alice, pc-chloe), repli sur chrome', () => {
  const root = fakeUserData({
    'Profile 1': { name: 'Alice', instanceId: 'aaaa000011112222' },
    'Profile 2': { name: 'Chloe', instanceId: 'bbbb000011112222' },
  });
  const hub = new ExtensionHub({ token: 'x', pingIntervalMs: 1e9, profiles: { userDataDir: root, idPrefix: 'pc', labelPrefix: 'PC' } });
  const ws = () => ({ sent: [], send(m) { this.sent.push(m); }, close() {} });
  const reg = (instanceId) => {
    const info = { instanceId, browserKind: 'chrome', browserLabel: 'Google Chrome', version: 't', extensionId: EXT };
    const p = resolveProfile(hub.profiles, info);
    if (p) Object.assign(info, { profileDir: p.dir, profileId: p.id, browserLabel: p.label });
    return hub._register(ws(), info);
  };
  assert.equal(reg('aaaa000011112222').browserId, 'pc-alice');
  assert.equal(reg('bbbb000011112222').browserId, 'pc-chloe');
  assert.equal(reg('cccc000011112222').browserId, 'chrome'); // profil introuvable
  assert.equal(reg('aaaa000011112222').browserId, 'pc-alice'); // reconnexion : même id, remplace
  const b = hub.browsers().sort((x, y) => x.browser.localeCompare(y.browser));
  assert.deepEqual(b.map((x) => [x.browser, x.label, x.profile]), [
    ['chrome', 'Google Chrome', undefined], ['pc-alice', 'PC · Alice', 'Profile 1'], ['pc-chloe', 'PC · Chloe', 'Profile 2']]);
  for (const c of hub.conns.values()) c.drop('fin');
  fs.rmSync(root, { recursive: true, force: true });
});

test('profils : validation de la config', () => {
  const base = { mcpToken: 'a', extensionToken: 'b' };
  assert.doesNotThrow(() => validateConfig(withDefaults({ ...base, profiles: { userDataDir: '/home/x/.config/google-chrome', names: { Default: 'A' } } })));
  assert.throws(() => validateConfig(withDefaults({ ...base, profiles: { userDataDir: 'relatif' } })), /absolu/);
  assert.throws(() => validateConfig(withDefaults({ ...base, profiles: { userDataDir: '/x', names: { Default: 3 } } })), /names/);
});
