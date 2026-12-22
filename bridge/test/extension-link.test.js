'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { ExtensionHub } = require('../src/extension-link');

const fakeWs = () => ({ sent: [], closed: null, send(m) { this.sent.push(m); }, close(code) { this.closed = code; } });
const info = (instanceId, browserKind) => ({ instanceId, browserKind, browserLabel: browserKind, version: 't' });

test('B68 : identifiants par navigateur, réidentification d\'une instance', () => {
  const hub = new ExtensionHub({ token: 'x', pingIntervalMs: 1e9 });
  const neon = hub._register(fakeWs(), info('aaa', 'neon'));
  assert.equal(neon.browserId, 'neon');
  // Opera One d'abord prise pour Neon (même user agent) : neon-2…
  const ws1 = fakeWs();
  assert.equal(hub._register(ws1, info('bbb', 'neon')).browserId, 'neon-2');
  // …puis reconnue comme Opera One : nouvel identifiant, l'ancien est libéré.
  const one = hub._register(fakeWs(), info('bbb', 'opera'));
  assert.equal(one.browserId, 'opera');
  assert.equal(ws1.closed, 4005);
  assert.deepEqual(hub.browsers().map((b) => b.browser).sort(), ['neon', 'opera']);
  // Même instance, même identité : même identifiant (reconnexion du service worker).
  assert.equal(hub._register(fakeWs(), info('aaa', 'neon')).browserId, 'neon');
  for (const c of hub.conns.values()) c.drop('fin');
});
