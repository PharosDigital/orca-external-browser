'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

let U;
test.before(async () => { U = await import('../../extension/lib/util.js'); });

test('B35 : parseKey (Shift, ponctuation, combinaisons, erreurs)', () => {
  assert.deepEqual(U.parseKey('Enter'), { key: 'Enter', code: 'Enter', vk: 13, text: '\r', modifiers: 0 });
  const sa = U.parseKey('Shift+a');
  assert.equal(sa.text, 'A'); assert.equal(sa.modifiers, 8); assert.equal(sa.code, 'KeyA');
  assert.equal(U.parseKey('Shift+1').text, '!');
  const slash = U.parseKey('/');
  assert.deepEqual([slash.code, slash.vk, slash.text], ['Slash', 191, '/']);
  assert.deepEqual([U.parseKey('-').code, U.parseKey('.').vk], ['Minus', 190]);
  const ctrl = U.parseKey('Control+/');
  assert.equal(ctrl.modifiers, 2); assert.equal(ctrl.text, undefined); assert.equal(ctrl.code, 'Slash');
  assert.equal(U.parseKey('arrowleft').key, 'ArrowLeft');
  assert.equal(U.parseKey('Shift').key, 'Shift');
  assert.equal(U.parseKey('Control+Shift+Tab').modifiers, 10);
  assert.equal(U.parseKey('+').text, '+');
  assert.equal(U.parseKey('Control++').key, '+');
  assert.equal(U.parseKey('é').text, 'é');
  assert.throws(() => U.parseKey(''), /Touche vide/);
  assert.throws(() => U.parseKey('Foo'), /Touche inconnue.*Enter/);
  assert.throws(() => U.parseKey('Hyper+a'), /Modificateur inconnu/);
});

test('B19 : isPrivateHost et politique de destination', () => {
  for (const h of ['127.0.0.1', 'localhost', 'a.localhost', 'nas.local', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.1.1',
    '100.64.0.1', '0.0.0.0', '[::1]', 'fd00::1', 'fe80::1', '::ffff:192.168.0.1', '2130706433', 'router.home.arpa']) {
    assert.equal(U.isPrivateHost(h), true, h);
  }
  for (const h of ['example.com', '8.8.8.8', '172.32.0.1', '100.128.0.1', '2a00:1450::1']) assert.equal(U.isPrivateHost(h), false, h);
  assert.throws(() => U.checkUrlPolicy('http://127.0.0.1:47811/health'), /adresse locale ou privée/);
  assert.doesNotThrow(() => U.checkUrlPolicy('http://127.0.0.1:8080/', { allowPrivateNetwork: true }));
  assert.throws(() => U.checkUrlPolicy('about:blank'), /http et https/);
  assert.throws(() => U.checkUrlPolicy('file:///C:/x'), /http et https/);
  assert.throws(() => U.checkUrlPolicy('https://mail.google.com/x', { pausedSites: ['google.com'] }), /en pause/);
  assert.equal(U.checkUrlPolicy('https://example.com/a').hostname, 'example.com');
});

test('B52 : journal sans secrets', () => {
  const s = U.summarize('type', { tabId: 4, ref: 'e2', element: 'Password', text: 'SuperSecretPassword!' });
  assert.equal(s, 'type #4 e2 (Password) (20 car.)');
  assert.doesNotMatch(s, /Secret/);
  assert.equal(U.safeUrl('https://site.fr/reset?token=abc#frag'), 'https://site.fr/reset?…#…');
  assert.match(U.summarize('eval', { expression: 'document.title' }), /« document.title »/);
});

test('B44/B66 : classification des erreurs et nom du navigateur', () => {
  assert.equal(U.browserFromUA('Mozilla/5.0 … Chrome/157.0.0.0 Safari/537.36 OPR/140.0.0.0').kind, 'neon');
  assert.equal(U.browserFromUA('Mozilla/5.0 … Chrome/158.0.0.0 Safari/537.36').label, 'Google Chrome');
  // B68 : Opera One et Opera Neon ont le même user agent ; les marques Client Hints tranchent.
  const ua = 'Mozilla/5.0 … Chrome/157.0.0.0 Safari/537.36 OPR/140.0.0.0';
  const one = ['Not-A.Brand/99.0.0.0', 'Opera/140.0.6074.36', 'Chromium/157.0.8103.79'];
  assert.deepEqual(U.detectBrowser({ ua, brands: one }), { kind: 'opera', label: 'Opera One', how: 'brand' });
  assert.equal(U.detectBrowser({ ua, brands: [{ brand: 'Opera Neon', version: '140' }, { brand: 'Chromium', version: '157' }] }).kind, 'neon');
  assert.equal(U.detectBrowser({ ua, brands: ['Opera GX/140'] }).label, 'Opera GX');
  assert.equal(U.detectBrowser({ ua, brands: one, override: 'neon' }).how, 'panel');
  assert.equal(U.detectBrowser({ ua, brands: one, override: 'bogus' }).kind, 'opera');
  assert.equal(U.detectBrowser({ ua }).kind, 'neon');
  assert.equal(U.detectBrowser({ ua: 'Chrome/158.0.0.0', brands: ['Google Chrome/158', 'Chromium/158'] }).kind, 'chrome');
  const p = U.classifyAccessError('This page cannot be scripted due to an ExtensionsSettings policy.', 'Opera Neon');
  assert.equal(p.code, 'policy_blocked');
  assert.match(p.message, /Opera Neon interdit.*search\.brave\.com/);
  assert.equal(U.classifyAccessError('The extensions gallery cannot be scripted.').code, 'store_blocked');
  assert.equal(U.classifyAccessError('Frame with ID 0 is showing error page').code, 'error_page');
  assert.equal(U.classifyAccessError('Frame with ID 0 was removed.').code, 'tab_gone');
  assert.equal(U.classifyAccessError('Cannot access contents of url "about:blank"').code, 'blank_page');
  assert.match(U.classifyAccessError('weird').message, /^Erreur du navigateur : weird/);
  assert.equal(U.formatHint('date'), 'AAAA-MM-JJ (ex. 2024-12-31)');
});

test('B10 : verrou par onglet (FIFO, profondeur bornée)', async () => {
  const lock = U.createLock({ maxQueue: 2 });
  const order = [];
  const job = (n, ms) => () => new Promise((r) => setTimeout(() => { order.push(n); r(n); }, ms));
  const p = [lock.run(1, job('a', 30)), lock.run(1, job('b', 5)), lock.run(2, job('c', 1))];
  await assert.rejects(lock.run(1, job('d', 1)), /occupé/);
  assert.deepEqual(await Promise.all(p), ['a', 'b', 'c']);
  assert.deepEqual(order, ['c', 'a', 'b']);
  // errors do not break the queue
  await assert.rejects(lock.run(1, () => Promise.reject(new Error('x'))), /x/);
  assert.equal(await lock.run(1, async () => 'ok'), 'ok');
  assert.equal(lock.depth(1), 0);
});

test('withTimeout indique la durée', async () => {
  await assert.rejects(U.withTimeout(new Promise(() => {}), 20, 'capture'), /Délai dépassé \(20 ms\) : capture/);
  assert.equal(U.clampInt(-5, 0, 10, 3), 0);
  assert.equal(U.clampInt('x', 0, 10, 3), 3);
});
