'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSnapshotter, implicitRole, paginate, compactUrl } = require('../../extension/snapshot-core.js');
const { h, doc, isVisible, shadow, Text } = require('./fake-dom');

function snap(d, opts, env = {}) {
  const s = createSnapshotter({ isVisible, ...env });
  return { s, out: s.snapshot(d, opts) };
}

test('rôles, noms et refs de base', () => {
  const d = doc(
    h('h1', 'Example Domain'),
    h('p', 'This domain is for use in examples.'),
    h('a', { href: 'https://iana.org/domains' }, 'More information...'),
  );
  const { out } = snap(d);
  assert.equal(out.truncated, false);
  assert.deepEqual(out.text.split('\n'), [
    '- heading "Example Domain" [level=1] [ref=e1]',
    '- paragraph [ref=e2]: This domain is for use in examples.',
    '- link "More information..." [ref=e3] -> iana.org/domains',
  ]);
});

test('les refs sont stables entre deux snapshots et résolvables', () => {
  const btn = h('button', 'OK');
  const d = doc(h('div', h('span', 'intro')), btn);
  const s = createSnapshotter({ isVisible });
  const a = s.snapshot(d).text;
  d.childNodes[0].childNodes[1].appendChild(h('button', 'Nouveau'));
  const b = s.snapshot(d).text;
  const refA = /button "OK" \[ref=(e\d+)\]/.exec(a)[1];
  const refB = /button "OK" \[ref=(e\d+)\]/.exec(b)[1];
  assert.equal(refA, refB);
  assert.equal(s.resolve(refA), btn);
  assert.match(b, /button "Nouveau" \[ref=e\d+\]/);
  assert.equal(s.resolve('e999'), null);
});

test('éléments cachés, aria-hidden, script, style, noframes ignorés', () => {
  const d = doc(
    h('div', { css: 'hidden' }, h('button', 'Caché')),
    h('div', { 'aria-hidden': 'true' }, 'invisible'),
    h('script', 'var x = 1;'),
    h('style', '.a{}'),
    h('noframes', 'Frames are not rendering.'),
    h('input', { type: 'hidden', value: 'secret' }),
    h('button', 'Visible'),
  );
  const { out } = snap(d);
  assert.equal(out.text, '- button "Visible" [ref=e1]');
});

test('champs : label, placeholder, valeur, mot de passe masqué, états', () => {
  const d = doc(
    h('label', { for: 'email' }, 'Adresse e-mail'),
    h('input', { id: 'email', type: 'email', value: 'a@b.c' }),
    h('input', { type: 'password', placeholder: 'Mot de passe', value: 'hunter2' }),
    h('input', { type: 'checkbox', 'aria-label': 'Se souvenir', checked: true }),
    h('button', { disabled: true }, 'Envoyer'),
    h('select', { 'aria-label': 'Pays' },
      h('option', { value: 'fr', selected: true }, 'France'),
      h('option', { value: 'ma', disabled: true }, 'Maroc')),
    h('input', { type: 'text', readonly: '', 'aria-label': 'Fixe', value: 'x' }),
    h('textarea', { 'aria-label': 'Notes' }),
  );
  const lines = snap(d).out.text.split('\n');
  const has = (l) => assert.ok(lines.includes(l), `${l}\n---\n${lines.join('\n')}`);
  has('- textbox "Adresse e-mail" [ref=e2]: a@b.c');
  has('- textbox "Mot de passe" [password] [ref=e3]: ••••');
  assert.ok(!lines.join('\n').includes('hunter2'));
  has('- checkbox "Se souvenir" [checked] [ref=e4]');
  has('- button "Envoyer" [disabled] [ref=e5]');
  has('- combobox "Pays" [ref=e6]: France');
  has('  - option "France" [selected]');
  has('  - option "Maroc" [disabled]');
  has('- textbox "Fixe" [readonly] [ref=e7]: x');
  has('- textbox "Notes" [multiline] [ref=e8]');
});

test('B36 : file, date, color, plaintext-only, <p contenteditable>, header dans main', () => {
  const d = doc(
    h('input', { type: 'file', 'aria-label': 'Pièce jointe' }),
    h('input', { type: 'date', 'aria-label': 'Date' }),
    h('input', { type: 'color', 'aria-label': 'Couleur' }),
    h('div', { contenteditable: 'plaintext-only', 'aria-label': 'Zone' }, 'abc'),
    h('p', { contenteditable: 'true' }, 'éditable'),
    h('main', h('header', h('h2', 'Article'))),
    h('header', 'Haut de page'),
  );
  const t = snap(d).out.text;
  assert.match(t, /- button "Pièce jointe" \[file\] \[ref=e\d+\]/);
  assert.match(t, /- textbox "Date" \[type=date\]/);
  assert.match(t, /- textbox "Couleur" \[type=color\]/);
  assert.match(t, /- textbox "Zone" \[multiline\] \[ref=e\d+\]: abc/);
  assert.match(t, /- textbox \[multiline\] \[ref=e\d+\]: éditable/);
  assert.doesNotMatch(t, /banner[^\n]*\n\s*- heading "Article"/);
  assert.match(t, /- main \[ref=e\d+\]\n {2}- heading "Article"/);
  assert.match(t, /- banner \[ref=e\d+\]: Haut de page/);
});

test('aria-labelledby (avec repli sur title), role explicite, role=none aplati', () => {
  const d = doc(
    h('span', { id: 'lbl' }, 'Instances de serveurs'),
    h('div', { role: 'grid', 'aria-labelledby': 'lbl' },
      h('div', { role: 'row' },
        h('div', { role: 'gridcell' }, 'srv-demo'),
        h('div', { role: 'gridcell' }, 'zone-a'))),
    h('table', { role: 'presentation' }, h('tr', { role: 'none' }, h('td', { role: 'none' }, 'mise en page'))),
    h('span', { id: 'vide', title: 'Titre de repli' }),
    h('button', { 'aria-labelledby': 'vide' }),
  );
  const text = snap(d).out.text;
  assert.match(text, /- grid "Instances de serveurs" \[ref=e\d+\]\n {2}- row "?.*\[ref=e\d+\]\n {4}- gridcell "srv-demo" \[ref=e\d+\]\n {4}- gridcell "zone-a"/);
  assert.match(text, /- text: mise en page/);
  assert.match(text, /- button "Titre de repli"/);
});

test('noms : <br> et blocs séparés, aria-hidden exclu (B36)', () => {
  const d = doc(
    h('button', '50 % of', h('br'), 'world'),
    h('a', { href: '/p' }, h('span', '190,99 €'), h('span', { 'aria-hidden': 'true' }, '190,99€')),
    h('label', 'Multi ', h('select', { 'aria-label': 'x' }, h('option', 'Alpha'), h('option', 'Beta'))),
  );
  const t = snap(d).out.text;
  assert.match(t, /button "50 % of world"/);
  assert.match(t, /link "190,99 €"/);
  assert.doesNotMatch(t, /AlphaBeta"/);
});

test('tableau HTML : lignes et cellules', () => {
  const d = doc(h('table',
    h('tr', h('th', 'Nom'), h('th', 'Zone')),
    h('tr', h('td', 'srv-demo'), h('td', 'zone-a'))));
  const text = snap(d).out.text;
  assert.match(text, /- table \[ref=e1\]/);
  assert.match(text, /- columnheader "Nom"/);
  assert.match(text, /- cell "srv-demo" \[ref=e\d+\]/);
});

test('texte générique fusionné et bouton avec icône', () => {
  const d = doc(
    h('div', 'Bonjour', h('span', ' le '), 'monde'),
    h('button', h('svg', {}), h('span', 'Créer')),
  );
  const text = snap(d).out.text;
  assert.equal(text, '- text: Bonjour le monde\n- button "Créer" [ref=e1]');
});

test('B29 : pagination par offset, sections suivantes listées', () => {
  const items = [];
  for (let i = 0; i < 300; i++) items.push(h('li', `Élément numéro ${i}`));
  const d = doc(h('ul', ...items), h('nav', { 'aria-label': 'Pied' }, h('a', { href: '/x' }, 'X')));
  const s = createSnapshotter({ isVisible });
  const r = s.snapshotLines(d);
  const p1 = paginate(r.lines, 0, 1000);
  assert.equal(p1.truncated, true);
  assert.match(p1.text, /suite : \d+ lignes restantes — browser_snapshot avec offset=\d+/);
  assert.match(p1.text, /Sections suivantes :\n {2}- navigation "Pied"/);
  const p2 = paginate(r.lines, p1.nextOffset, 1000);
  assert.ok(p2.text.startsWith('  - listitem'));
  assert.ok(!p2.text.includes('numéro 0\n'));
  const all = paginate(r.lines, 0, 1e7);
  assert.equal(all.truncated, false);
  assert.equal(all.nextOffset, null);
});

test('snapshot d\'un sous-arbre (root)', () => {
  const nav = h('nav', h('a', { href: '/a' }, 'A'), h('a', { href: '/b' }, 'B'));
  const d = doc(h('h1', 'Titre'), nav);
  const s = createSnapshotter({ isVisible });
  s.snapshot(d);
  const sub = s.snapshot(nav).text;
  assert.ok(sub.startsWith('- navigation'));
  assert.ok(!sub.includes('Titre'));
});

test('éléments cliquables sans rôle (tabindex / onclick)', () => {
  const d = doc(h('div', { tabindex: '0' }, 'Ouvrir le menu'), h('div', { onclick: 'x()' }, 'Clic'));
  const text = snap(d).out.text;
  assert.match(text, /- clickable \[ref=e1\]: Ouvrir le menu/);
  assert.match(text, /- clickable \[ref=e2\]: Clic/);
});

test('B14/B28 : iframe et frame marquées pour l\'assemblage', () => {
  const d = doc(
    h('iframe', { title: 'SP Consent Message', src: 'https://cmp.example/' }),
    h('frame', { name: 'gauche' }),
  );
  const s = createSnapshotter({ isVisible });
  const r = s.snapshotLines(d);
  assert.equal(r.frames, 2);
  assert.match(r.lines[0], /^- iframe "SP Consent Message" \[ref=e1\] \[frame=0\]$/);
  assert.match(r.lines[1], /^- iframe "gauche" \[ref=e2\] \[frame=1\]$/);
  assert.equal(s.lastFrames().length, 2);
});

test('B14 : fenêtres modales relevées', () => {
  const d = doc(h('p', 'fond'), h('div', { role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Cookies' }, h('button', 'Tout accepter')));
  const r = createSnapshotter({ isVisible }).snapshotLines(d);
  assert.equal(r.modals.length, 1);
  assert.match(r.modals[0], /^- dialog "Cookies" \[modal\] \[ref=e\d+\]$/);
});

test('B34 : shadow DOM et slots (contenu assigné, pas le repli)', () => {
  const slot = h('slot', 'My default text');
  const host = shadow(h('my-button'), h('button', slot));
  const save = new Text('Save');
  host.appendChild(save);
  slot.assignedNodes = () => [save];
  const fallbackSlot = h('slot', 'Défaut visible');
  const host2 = shadow(h('my-card'), h('p', fallbackSlot));
  fallbackSlot.assignedNodes = () => [];
  const t = snap(doc(host, host2)).out.text;
  assert.match(t, /- button "Save" \[ref=e\d+\]/);
  assert.doesNotMatch(t, /My default text/);
  assert.match(t, /paragraph \[ref=e\d+\]: Défaut visible/);
});

test('B01 : liens qui ouvrent un nouvel onglet marqués [new-tab]', () => {
  const t = snap(doc(h('a', { href: '/w', target: '_blank' }, 'Nouvelle'), h('a', { href: '/s', target: '_self' }, 'Même'))).out.text;
  assert.match(t, /link "Nouvelle" \[new-tab\]/);
  assert.doesNotMatch(t, /link "Même" \[new-tab\]/);
});

test('B37/B38 : images cassées, canvas, texte masqué marqué', () => {
  const img = h('img', { src: '/img/logo.png' });
  img.complete = true; img.naturalWidth = 0;
  const hiddenP = h('p', 'secret');
  const d = doc(img, h('canvas', { width: '300', height: '150' }), hiddenP);
  const t = snap(d, {}, { hiddenReason: (el) => (el === hiddenP ? 'opacity' : null) }).out.text;
  assert.match(t, /- img "logo.png" \[cassée\]/);
  assert.match(t, /- canvas "300×150"/);
  assert.match(t, /- paragraph \[hidden=opacity\] \[ref=e\d+\]: secret/);
});

test('B29 : options repliées au-delà de 10, sélection conservée', () => {
  const opts = [];
  for (let i = 0; i < 40; i++) opts.push(h('option', { value: String(i), selected: i === 30 }, `Pays ${i}`));
  const t = snap(doc(h('select', { 'aria-label': 'Pays' }, ...opts))).out.text;
  assert.match(t, /option "Pays 30" \[selected\]/);
  assert.match(t, /… 31 autres options/);
  assert.doesNotMatch(t, /Pays 20"/);
});

test('compactUrl : chemin seul, redirections de suivi décodées', () => {
  assert.equal(compactUrl('/a/b?x=1', 'https://site.fr/p'), '/a/b?x=1');
  assert.equal(compactUrl('https://autre.com/z', 'https://site.fr/'), 'autre.com/z');
  assert.equal(compactUrl('https://www.google.com/url?q=https://cible.org/page&sa=U', 'https://www.google.com/'), 'cible.org/page');
  assert.equal(compactUrl('/p?' + 'x'.repeat(80), 'https://site.fr/'), '/p?…');
  assert.equal(compactUrl('javascript:void(0)', 'https://site.fr/'), null);
});

test('implicitRole', () => {
  assert.equal(implicitRole(h('a')), null);
  assert.equal(implicitRole(h('a', { href: '#' })), 'link');
  assert.equal(implicitRole(h('input', { type: 'submit' })), 'button');
  assert.equal(implicitRole(h('input', { type: 'search' })), 'searchbox');
  assert.equal(implicitRole(h('img', { alt: '' })), 'presentation');
  assert.equal(implicitRole(h('div', { contenteditable: 'true' })), 'textbox');
  assert.equal(implicitRole(h('frame')), 'iframe');
});
