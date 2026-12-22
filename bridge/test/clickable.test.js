'use strict';
// Problèmes 1 à 3 (Tuya, 2026-12-01) : éléments cliquables sans rôle, options Ant Design
// virtuelles recouvertes par leur libellé, reprise d'un onglet en pause.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSnapshotter, classHint } = require('../../extension/snapshot-core.js');
const dom = require('../../extension/dom-core.js');
const { h, doc, isVisible } = require('./fake-dom');

/** CSS cursor with inheritance: data-cursor on the element or an ancestor. */
function cursorOf(el) {
  for (let n = el; n && n.nodeType === 1; n = n.parentNode) {
    if (n.attrs['data-cursor']) return n.attrs['data-cursor'];
  }
  return 'auto';
}

function snapText(d, opts = {}) {
  const s = createSnapshotter({ isVisible, cursorOf });
  return { s, text: s.snapshot(d, opts).text };
}

test('problème 1 : span « Get Verification Code » (cursor:pointer) reçoit une ref', () => {
  const span = h('span', { class: 'getCode_btn__x1Y2z', 'data-cursor': 'pointer' }, 'Get Verification Code');
  const d = doc(h('div', h('input', { placeholder: 'Code' }), span));
  const { s, text } = snapText(d);
  const m = /- clickable \[ref=(e\d+)\]: Get Verification Code/.exec(text);
  assert.ok(m, text);
  assert.equal(s.resolve(m[1]), span);
  // compact mode keeps it
  assert.match(snapText(d, { interactive: true }).text, /clickable \[ref=e\d+\]: Get Verification Code/);
});

test('problème 1 : icône œil iconfont dans un wrapper cliquable, nommée par sa classe', () => {
  const icon = h('i', { class: 'iconfont icon-xianshi1 secretKey_actionIcon__33bSD' });
  const wrap = h('span', { class: 'secretKey_action__2ATtc', 'data-cursor': 'pointer' }, icon);
  const d = doc(h('div', h('span', 'Access Secret/Client Secret'), h('span', '********'), wrap));
  const { s, text } = snapText(d);
  const m = /- clickable "icon eye\/xianshi" \[ref=(e\d+)\]/.exec(text);
  assert.ok(m, text);
  assert.equal(s.resolve(m[1]), wrap, 'le wrapper (où commence cursor:pointer) est la cible');
  assert.equal((text.match(/clickable/g) || []).length, 1, "pas de ref en double pour l'icône elle-même");
});

test('problème 1 : icône seule cliquable (le parent ne l\'est pas) et SVG cliquable', () => {
  const icon = h('i', { class: 'iconfont icon-fuzhi', 'data-cursor': 'pointer' });
  const svg = h('svg', { class: 'close-icon', 'data-cursor': 'pointer' });
  const { text } = snapText(doc(h('div', icon), h('div', svg)));
  assert.match(text, /- clickable "icon copy\/fuzhi" \[ref=e\d+\]/);
  assert.match(text, /- clickable "icon close-icon" \[ref=e\d+\]/);
});

test('problème 1 : pas de ref « clickable » sous un bouton/lien, ni pour un curseur hérité', () => {
  const d = doc(
    h('button', { 'data-cursor': 'pointer' }, h('span', { 'data-cursor': 'pointer' }, 'OK')),
    h('div', { 'data-cursor': 'pointer' }, h('span', 'Carte'), h('span', 'détail')),
  );
  const { text } = snapText(d);
  assert.equal((text.match(/\[ref=/g) || []).length, 2, text);
  assert.match(text, /- button "OK" \[ref=e\d+\]/);
  assert.match(text, /- clickable \[ref=e\d+\]: Carte détail/);
});

test('problème 1 : items de menu déroulant Ant Design (classe) => menuitem / option', () => {
  const d = doc(
    h('div', { class: 'ant-dropdown' },
      h('ul', { class: 'ant-dropdown-menu' },
        h('li', { class: 'ant-dropdown-menu-item', 'data-cursor': 'pointer' }, h('span', 'Tuya App Account Authorization')),
        h('li', { class: 'ant-dropdown-menu-item', 'data-cursor': 'pointer' }, h('span', 'Configure OAuth 2.0 Authorization')))),
    h('div', { class: 'rc-virtual-list' },
      h('div', { class: 'ant-select-item ant-select-item-option', title: 'Smart Home', 'data-cursor': 'pointer' },
        h('div', { class: 'ant-select-item-option-content' }, 'Smart Home'))),
  );
  const { text } = snapText(d);
  assert.match(text, /- menuitem "Tuya App Account Authorization" \[ref=e\d+\]/);
  assert.match(text, /- menuitem "Configure OAuth 2.0 Authorization" \[ref=e\d+\]/);
  assert.match(text, /- option "Smart Home" \[ref=e\d+\]/);
});

test('classHint : modules CSS, pinyin, rien', () => {
  assert.equal(classHint(h('span', { class: 'a' }, h('i', { class: 'anticon anticon-eye-invisible' }))), 'icon eye-off/eye-invisible');
  assert.equal(classHint(h('span', { class: 'toolbar_more__9xYz1' })), 'toolbar_more');
  assert.equal(classHint(h('span')), '');
});

/** Ant Design rc-select dropdown: hidden ARIA listbox + visible virtual list. */
function antDropdown() {
  const ariaOpt = h('div', { role: 'option', id: 'rc_select_1_list_0', 'aria-selected': 'false' }, 'Smart Home');
  const ariaOpt2 = h('div', { role: 'option', id: 'rc_select_1_list_1', 'aria-selected': 'false' }, 'Smart Life');
  const label = h('div', { class: 'ant-select-item-option-content' }, 'Smart Home');
  const item = h('div', { class: 'ant-select-item ant-select-item-option', title: 'Smart Home' }, label);
  const label2 = h('div', { class: 'ant-select-item-option-content' }, 'Smart Life');
  const item2 = h('div', { class: 'ant-select-item ant-select-item-option', title: 'Smart Life' }, label2);
  const other = h('div', { class: 'banner' }, 'Smart Home');
  const d = doc(
    other,
    h('div', { class: 'ant-select-dropdown' },
      h('div', { role: 'listbox', id: 'rc_select_1_list', style: 'height:0;width:0;overflow:hidden' }, ariaOpt, ariaOpt2),
      h('div', { class: 'rc-virtual-list' }, h('div', { class: 'rc-virtual-list-holder' }, item, item2))),
  );
  return { d, ariaOpt, ariaOpt2, label, item, item2, label2, other };
}

test('problème 2 : le libellé visible de la même option ne « recouvre » pas l\'option', () => {
  const { ariaOpt, label, item, label2, other } = antDropdown();
  assert.equal(dom.coverAcceptable(ariaOpt, label), true, 'même texte, même liste déroulante');
  assert.equal(dom.coverAcceptable(ariaOpt, item), true);
  assert.equal(dom.coverAcceptable(item, label), true, 'descendant');
  assert.equal(dom.coverAcceptable(label, item), true, 'ancêtre');
  assert.equal(dom.coverAcceptable(ariaOpt, label2), false, 'autre option (texte différent)');
  assert.equal(dom.coverAcceptable(ariaOpt, other), false, 'même texte mais hors de la liste (bannière)');
});

test('problème 2 : option rc-select nommée par aria-label (valeur en texte), comme sur 4x.ant.design', () => {
  const aria = h('div', { role: 'option', 'aria-label': '5.x', 'aria-selected': 'false' }, 'https://ant.design');
  const label = h('div', { class: 'ant-select-item-option-content' }, '5.x');
  const item = h('div', { class: 'ant-select-item ant-select-item-option', title: '5.x' }, label);
  const other = h('div', { class: 'ant-select-item ant-select-item-option', title: '3.x' }, h('div', '3.x'));
  doc(h('div', { class: 'ant-select-dropdown' }, h('div', { role: 'listbox' }, aria), h('div', { class: 'rc-virtual-list' }, item, other)));
  assert.equal(dom.coverAcceptable(aria, label), true);
  assert.equal(dom.coverAcceptable(aria, other.childNodes[0]), false);
  assert.equal(dom.pickVisibleTwin(aria, [item, other], { sizeOf: () => ({ width: 100, height: 30 }) }), item);
});

test('problème 2 : vrai recouvrement toujours refusé (popup, body)', () => {
  const btn = h('button', 'Envoyer');
  const modal = h('div', { class: 'cookie-banner' }, 'Accepter');
  const d = doc(btn, modal);
  assert.equal(dom.coverAcceptable(btn, modal), false);
  assert.equal(dom.coverAcceptable(btn, d.childNodes[0].childNodes[1]), false, 'body');
});

test('problème 2 : option ARIA cachée -> jumeau visible .ant-select-item-option', () => {
  const { d, ariaOpt, ariaOpt2, item, item2, other } = antDropdown();
  const size = new Map([[item, { width: 200, height: 32 }], [item2, { width: 200, height: 32 }], [other, { width: 300, height: 20 }]]);
  const sizeOf = (n) => size.get(n) || { width: 0, height: 0 };
  const cands = d.all().filter((e) => /ant-select-item-option(\s|$)/.test(e.attrs.class || '') || e.attrs.role === 'option');
  assert.equal(dom.pickVisibleTwin(ariaOpt, cands, { sizeOf }), item);
  assert.equal(dom.pickVisibleTwin(ariaOpt2, cands, { sizeOf }), item2);
  // option scrolled out of the virtual list: no twin
  size.delete(item2);
  assert.equal(dom.pickVisibleTwin(ariaOpt2, cands, { sizeOf }), null);
});

test('problème 1 : recherche par texte (le plus profond, exact/contient)', () => {
  const span = h('span', 'Get Verification Code');
  const d = doc(h('div', h('label', 'Code'), h('div', span)), h('p', 'Click Get verification code to continue'));
  const contains = dom.findByText(d, 'get verification code');
  assert.equal(contains.length, 2);
  assert.equal(contains[0], span);
  assert.deepEqual(dom.findByText(d, 'Get Verification Code', { exact: true }), [span]);
  assert.deepEqual(dom.findByText(d, 'absent'), []);
  assert.equal(dom.textMatches('  Smart   Home ', 'Smart Home', true), true);
});

test('problème 3 : reprise seulement après une inactivité suffisante, jamais pour une pause explicite', () => {
  const now = 1_000_000;
  // owner clicked 2 s ago -> refused
  let r = dom.resumeCheck({ source: 'owner', pausedAt: now - 30000, lastInputAt: now - 2000, now, needSec: 5 });
  assert.deepEqual(r, { ok: false, code: 'user_active', idleMs: 2000 });
  // idle 6 s -> ok
  r = dom.resumeCheck({ source: 'owner', pausedAt: now - 30000, lastInputAt: now - 6000, now, needSec: 5 });
  assert.equal(r.ok, true);
  assert.equal(r.idleMs, 6000);
  // no input since the pause: the pause time counts
  assert.equal(dom.resumeCheck({ source: 'owner', pausedAt: now - 3000, now, needSec: 5 }).ok, false);
  assert.equal(dom.resumeCheck({ source: 'owner', pausedAt: now - 21000, now, needSec: 20 }).ok, true);
  // Stop button / panel / debugger: never by the agent
  for (const source of ['stop', 'panel', 'debugger']) {
    assert.equal(dom.resumeCheck({ source, pausedAt: now - 600000, now }).code, 'explicit_pause');
  }
});

test('problème 3 : jetons d\'action — un clic de l\'utilisateur hors action est une reprise de main', () => {
  let t = 0;
  const tok = dom.actionTokens(() => t);
  const ev = { isTrusted: true, type: 'pointerdown', button: 0 };
  assert.ok(dom.takeoverEvent(ev));
  tok.begin('a1');
  assert.equal(tok.active(), true, 'pendant une action Orca External Browser : pas de pause');
  tok.end('a1', 400);
  t += 500;
  assert.equal(tok.active(), false);
  assert.equal(dom.takeoverEvent({ ...ev, isTrusted: false }), null, 'évènement synthétique de la page ignoré');
});
