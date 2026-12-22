'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mergeConfig } = require('../scripts/install-linux');

let n = 0;
const tok = () => `t${++n}`;

test('install-linux : nouvelle config (ports, hôtes, jetons, eval coupé)', () => {
  const c = mergeConfig({}, { mcpPort: 47812, extensionPort: 47813, tailscaleIp: '100.64.0.10' }, tok);
  assert.equal(c.mcpPort, 47812);
  assert.equal(c.extensionPort, 47813);
  assert.deepEqual(c.hosts, ['127.0.0.1', '100.64.0.10']);
  assert.ok(c.mcpToken && c.extensionToken && c.mcpToken !== c.extensionToken);
  assert.equal(c.allowEval, false);
  assert.equal(c.allowPrivateNetwork, false);
});

test('install-linux : réinstallation garde jetons et réglages, --rotate-tokens les change', () => {
  const old = { mcpToken: 'a', extensionToken: 'b', mcpPort: 1000, extensionPort: 1001, hosts: ['127.0.0.1'], allowEval: true };
  const same = mergeConfig(old, {}, tok);
  assert.deepEqual([same.mcpToken, same.extensionToken, same.mcpPort, same.allowEval], ['a', 'b', 1000, true]);
  const rot = mergeConfig(old, { rotate: true }, tok);
  assert.notEqual(rot.mcpToken, 'a');
  assert.notEqual(rot.extensionToken, 'b');
  assert.deepEqual(mergeConfig(old, { tailscaleIp: null }, tok).hosts, ['127.0.0.1']);
});

test('install-linux : adresses publiques et ports identiques refusés', () => {
  assert.throws(() => mergeConfig({}, { tailscaleIp: '62.83.151.25' }, tok), /refusée/);
  assert.throws(() => mergeConfig({}, { tailscaleIp: '0.0.0.0' }, tok), /refusée/);
  assert.throws(() => mergeConfig({}, { mcpPort: 5, extensionPort: 5 }, tok), /différents/);
});
