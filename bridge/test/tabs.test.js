'use strict';
// B69 : règles pures du ménage des onglets (extension/lib/tabs.js).
const test = require('node:test');
const assert = require('node:assert/strict');

let T;
test.before(async () => { T = await import('../../extension/lib/tabs.js'); });

test('B69 : liste protégée — domaine (sous-domaines compris) ou fragment ; vide par défaut', () => {
  const L = ['social.example', 'crm-tool'];
  const P = (u) => T.isProtectedUrl(u, L);
  assert.equal(T.isProtectedUrl('https://www.social.example/'), false, 'rien de protégé par défaut');
  assert.equal(P('https://www.social.example/sales/search/people?query=x'), true);
  assert.equal(P('https://social.example/in/someone'), true);
  assert.equal(P('https://fr.social.example/company/x'), true);
  assert.equal(P('https://app.crm-tool.com/dashboard'), true);
  assert.equal(P('https://example.com/?ref=CRM-Tool'), true, 'fragment insensible à la casse');
  assert.equal(P('https://notsocial.example/'), false, 'pas un sous-domaine');
  assert.equal(P('https://social.example.evil.example/'), false);
  assert.equal(P('https://example.com/social.example'), false, 'domaine : comparé à l\'hôte seulement');
  assert.equal(P(''), false);
  assert.equal(P(undefined), false);
  // liste configurable
  assert.equal(T.isProtectedUrl('https://crm.example/app/1', ['crm.example/app']), true);
  assert.equal(T.isProtectedUrl('https://crm.example/other', ['crm.example/app']), false);
  assert.equal(T.isProtectedUrl('https://www.social.example/', []), false, 'liste vide : rien de protégé');
  // onglet : url, pendingUrl, titre (fragments sans point)
  assert.equal(T.isProtectedTab({ url: 'about:blank', pendingUrl: 'https://www.social.example/sales' }, L), true);
  assert.equal(T.isProtectedTab({ url: 'chrome-extension://abc/index.html', title: 'crm-tool — export' }, L), true);
  assert.equal(T.isProtectedTab({ url: 'https://example.com/', title: 'Social.example clone' }, L), false);
});

test('B69 : décision de nettoyage (fermer, rendre, garder)', () => {
  const now = 1_000_000_000;
  const D = (o) => T.cleanupDecision({ now, idleMin: 10, ...o }).action;
  assert.equal(D({ lastUse: now - 11 * 60000 }), 'close');
  assert.equal(D({ lastUse: now - 9 * 60000 }), 'keep');
  assert.equal(D({ lastUse: now - 11 * 60000, paused: true }), 'release', 'repris en main : rendu, jamais fermé');
  assert.equal(D({ lastUse: now - 99 * 60000, keep: true }), 'keep');
  assert.equal(D({ lastUse: now - 99 * 60000, protectedTab: true }), 'keep');
  assert.equal(D({ lastUse: now - 99 * 60000, protectedTab: true, paused: true }), 'keep', 'protégé : même pas sorti du groupe');
  assert.equal(D({ lastUse: now - 99 * 60000, busy: true }), 'keep');
  assert.equal(D({ lastUse: now - 99 * 60000, active: true }), 'keep', "onglet actif : l'onglet actif de la fenêtre ne change jamais");
  assert.equal(D({ lastUse: null }), 'keep');
  assert.equal(T.cleanupDecision({ now, idleMin: 0, lastUse: 0 }).action, 'keep', '0 = désactivé');
  // onglet inconnu (déploiement, redémarrage) : 30 min de grâce au total
  const lu = T.firstSeenLastUse(now, 10);
  assert.equal(T.cleanupDecision({ now: now + 29 * 60000, idleMin: 10, lastUse: lu }).action, 'keep');
  assert.equal(T.cleanupDecision({ now: now + 31 * 60000, idleMin: 10, lastUse: lu }).action, 'close');
});

test('B69 : choix de la fenêtre — jamais une nouvelle s\'il en existe une, évite les fenêtres protégées', () => {
  const W = (id, o = {}) => ({ id, type: 'normal', incognito: false, focused: false, protectedTab: false, ...o });
  assert.equal(T.pickWindow([]), null, 'aucune fenêtre : en créer une (réduite)');
  assert.equal(T.pickWindow([{ id: 1, type: 'popup' }, W(2, { incognito: true })]), null);
  assert.equal(T.pickWindow([W(1), W(2)], { groupWindowId: 2, lastFocusedId: 1 }), 2, 'fenêtre du groupe d\'abord');
  assert.equal(T.pickWindow([W(1), W(2)], { looseWindowId: 1, ownWindowId: 2 }), 1);
  assert.equal(T.pickWindow([W(1), W(2)], { ownWindowId: 2, lastFocusedId: 1 }), 2, 'fenêtre déjà créée par Orca External Browser');
  assert.equal(T.pickWindow([W(1), W(2)], { groupWindowId: 9, lastFocusedId: 1 }), 1, 'groupe disparu : dernière fenêtre active');
  assert.equal(T.pickWindow([W(1), W(2, { focused: true })]), 2);
  // fenêtre portant un onglet protégé évitée, même si elle porte le groupe ou a le focus
  assert.equal(T.pickWindow([W(1, { protectedTab: true, focused: true }), W(2)], { groupWindowId: 1, lastFocusedId: 1 }), 2);
  // toutes protégées : fenêtre Orca External Browser à part, réduite
  assert.equal(T.pickWindow([W(1, { protectedTab: true }), W(2, { protectedTab: true })], { groupWindowId: 2 }), null);
  assert.equal(T.pickWindow([W(1, { protectedTab: true }), W(3)], { groupWindowId: 1, ownWindowId: 3 }), 3, 'puis réutilisée');
});

test('B69 : onglet réutilisable par browser_new_tab', () => {
  const now = 10_000_000;
  const C = (id, ageSec, o = {}) => ({ id, lastUse: now - ageSec * 1000, ...o });
  assert.equal(T.pickReuse([], { now }), null);
  assert.equal(T.pickReuse([C(1, 30)], { now, reuseAfterSec: 90, maxTabs: 4 }), null, 'trop récent');
  assert.equal(T.pickReuse([C(1, 100), C(2, 300)], { now, reuseAfterSec: 90 }).id, 2, 'le plus ancien');
  assert.equal(T.pickReuse([C(1, 10), C(2, 20), C(3, 30)], { now, reuseAfterSec: 90, maxTabs: 3 }).id, 3, 'plafond atteint');
  assert.equal(T.pickReuse([C(1, 999, { keep: true }), C(2, 999, { paused: true }), C(3, 999, { protectedTab: true }), C(4, 999, { busy: true }), C(5, 999, { active: true })], { now }), null);
  assert.equal(T.pickReuse([C(1, 999)], { now, reuseAfterSec: 0, maxTabs: 0 }), null, '0/0 = jamais');
});

test('browser_close_tab : onglet mis en pause par le propriétaire jamais fermé par le bot', () => {
  const R = (o) => T.closeTabRefusal(o);
  assert.equal(R({ exists: true, owned: true, paused: false }), null);
  assert.equal(R({ exists: true, owned: true, paused: true }), 'paused');
  assert.equal(R({ exists: true, owned: false, paused: false }), 'tab_not_found', 'rendu / sorti du groupe pendant l\'attente du verrou');
  assert.equal(R({ exists: false, owned: false, paused: false }), 'tab_not_found');
});

test('B70 : pages vides / nouvel onglet reconnues', () => {
  for (const u of ['', undefined, 'about:blank', 'chrome://newtab/', 'chrome://new-tab-page/', 'opera://startpage/', 'edge://newtab/', 'chrome-search://local-ntp/local-ntp.html']) {
    assert.equal(T.isBlankUrl(u), true, String(u));
  }
  for (const u of ['https://example.com/', 'chrome://settings/', 'chrome://newtab.evil/', 'https://www.social.example/sales/home', 'about:blankx']) {
    assert.equal(T.isBlankUrl(u), false, u);
  }
});

test('B70 : fenêtre propre fermée seulement s\'il n\'y reste que des onglets vides', () => {
  const D = (tabs) => T.ownWindowDisposable(tabs);
  assert.equal(D([{ url: 'chrome://newtab/' }]), true, 'le « New Tab » laissé par close_tab');
  assert.equal(D([{ url: 'about:blank' }, { url: '', pendingUrl: 'chrome://newtab/' }]), true);
  assert.equal(D([]), false, 'déjà en train de se fermer');
  assert.equal(D(null), false);
  assert.equal(D([{ url: 'chrome://newtab/' }, { url: 'https://example.com/' }]), false, 'une page de l\'utilisateur');
  assert.equal(D([{ url: 'https://www.social.example/sales/search/people' }]), false, 'une page (protégée ou non)');
  assert.equal(D([{ url: 'about:blank', owned: true }]), false, 'encore un onglet Orca External Browser');
  assert.equal(D([{ url: 'chrome://newtab/', pendingUrl: 'https://example.com/' }]), false, 'en train de charger une page');
});
