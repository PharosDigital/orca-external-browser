'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const dom = require('../../extension/dom-core.js');
const { h, doc } = require('./fake-dom');

test('B02 : editableCheck refuse les cibles non éditables', () => {
  const d = doc(
    h('h1', { id: 'h' }, 'Titre'),
    h('button', { id: 'b' }, 'OK'),
    h('select', { id: 's' }, h('option', 'a')),
    h('input', { id: 'c', type: 'checkbox' }),
    h('input', { id: 'r', type: 'radio' }),
    h('input', { id: 'f', type: 'file' }),
    h('input', { id: 'dis', disabled: true }),
    h('input', { id: 'ro', readonly: '' }),
    h('textarea', { id: 'tro', readonly: '' }),
    h('fieldset', { disabled: '' }, h('input', { id: 'fs' })),
    h('input', { id: 'ad', 'aria-disabled': 'true' }),
    h('label', { id: 'l0' }, 'sans champ'),
  );
  const g = (id) => d.getElementById(id);
  const codes = Object.fromEntries(['h', 'b', 's', 'c', 'r', 'f', 'dis', 'ro', 'tro', 'fs', 'ad', 'l0'].map((id) => [id, dom.editableCheck(g(id), id).code]));
  assert.deepEqual(codes, {
    h: 'not_editable', b: 'not_editable', s: 'not_editable', c: 'not_editable', r: 'not_editable', f: 'file_input',
    dis: 'disabled', ro: 'readonly', tro: 'readonly', fs: 'disabled', ad: 'disabled', l0: 'not_editable',
  });
  assert.match(dom.editableCheck(g('s'), 'e3').message, /browser_select_option/);
  assert.match(dom.editableCheck(g('c'), 'e4').message, /browser_click/);
});

test('B02 : editableCheck accepte champs texte, label associé, contenteditable', () => {
  const d = doc(
    h('input', { id: 'i', type: 'email' }),
    h('textarea', { id: 't' }),
    h('label', { id: 'l', for: 'i' }, 'Email'),
    h('div', { id: 'ce', contenteditable: 'true' }, h('p', { id: 'inner' }, 'x')),
    h('input', { id: 'dt', type: 'date' }),
  );
  const g = (id) => d.getElementById(id);
  assert.equal(dom.editableCheck(g('i')).kind, 'input');
  assert.equal(dom.editableCheck(g('t')).kind, 'textarea');
  const viaLabel = dom.editableCheck(g('l'));
  assert.equal(viaLabel.ok, true);
  assert.equal(viaLabel.el, g('i'));
  const inner = dom.editableCheck(g('inner'));
  assert.equal(inner.kind, 'contenteditable');
  assert.equal(inner.el, g('ce'));
  assert.equal(dom.editableCheck(g('dt')).type, 'date');
});

test('B03 : expectedValue (clear, ajout, maxlength)', () => {
  assert.equal(dom.expectedValue('pre@x.com', '.fr', false, null), 'pre@x.com.fr');
  assert.equal(dom.expectedValue('abc', 'xyz', true, null), 'xyz');
  assert.equal(dom.expectedValue('', '1234567890', true, 5), '12345');
  assert.equal(dom.expectedValue('12345', 'Z', false, 5), '12345');
});

test('B23 : selectPlan / applySelect', () => {
  const single = h('select', { id: 's' },
    h('option', { value: '', disabled: true }, 'Please select an option'),
    h('option', { value: '1' }, 'Option 1'),
    h('option', { value: '2' }, 'Option 2'));
  const multi = h('select', { id: 'm', multiple: true },
    h('option', { value: 'volvo', selected: true }, 'Volvo'),
    h('option', { value: 'opel', selected: true }, 'Opel'),
    h('option', { value: 'audi' }, 'Audi'),
    h('optgroup', { disabled: '' }, h('option', { value: 'x' }, 'X')));
  doc(single, multi);
  assert.match(dom.selectPlan(single, ['Option 1', 'Option 2']).error.message, /une seule valeur/);
  assert.match(dom.selectPlan(single, []).error.message, /une seule valeur/);
  assert.match(dom.selectPlan(single, ['Please select an option']).error.message, /désactivée/);
  assert.match(dom.selectPlan(single, ['Nope']).error.message, /introuvable/);
  const p = dom.selectPlan(single, ['2']);
  assert.deepEqual(dom.applySelect(single, p), { changed: true, selected: [{ label: 'Option 2', value: '2' }] });
  assert.equal(dom.applySelect(single, p).changed, false);
  // multi: replace, not add
  const r = dom.applySelect(multi, dom.selectPlan(multi, ['Audi']));
  assert.deepEqual(r.selected, [{ label: 'Audi', value: 'audi' }]);
  // [] clears a multi-select
  assert.deepEqual(dom.applySelect(multi, dom.selectPlan(multi, [])).selected, []);
  // option in a disabled optgroup
  assert.match(dom.selectPlan(multi, ['x']).error.message, /désactivée/);
  // disabled select
  const ds = h('select', { disabled: true }, h('option', 'a'));
  doc(ds);
  assert.equal(dom.selectPlan(ds, ['a']).error.code, 'disabled');
  assert.equal(dom.selectPlan(h('div'), ['a']).error.code, 'not_select');
});

test('B01 : opensNewContext (target, formtarget, form target)', () => {
  const a1 = h('a', { href: '/x', target: '_blank' }, h('span', { id: 'in' }, 'X'));
  const a2 = h('a', { href: '/y', target: '_self' }, 'Y');
  const a3 = h('a', { href: '/z' }, 'Z');
  const b1 = h('button', { formtarget: '_blank' }, 'Go');
  const f = h('form', { target: 'popup' }, h('input', { id: 'q' }), h('button', { id: 'sb' }, 'Envoyer'), h('button', { type: 'button', id: 'bb' }, 'Neutre'));
  const d = doc(a1, a2, a3, b1, f);
  assert.equal(dom.opensNewContext(d.getElementById('in')), true);
  assert.equal(dom.opensNewContext(a2), false);
  assert.equal(dom.opensNewContext(a3), false);
  assert.equal(dom.opensNewContext(b1), true);
  assert.equal(dom.opensNewContext(d.getElementById('sb')), true);
  assert.equal(dom.opensNewContext(d.getElementById('bb')), false);
  assert.equal(dom.formOpensNewContext(d.getElementById('q')), true);
});

test('B46 : findScroller remonte jusqu\'au conteneur défilable', () => {
  const inner = h('p', 'texte');
  const box = h('div', inner);
  const d = doc(box);
  box.scrollHeight = 900; box.clientHeight = 300; inner.scrollHeight = 20; inner.clientHeight = 20;
  const style = (n) => (n === box ? { overflowY: 'auto' } : { overflowY: 'visible' });
  assert.equal(dom.findScroller(inner, style), box);
  assert.equal(dom.findScroller(d.childNodes[0], () => ({})), null);
});

test('B67 : jetons d\'action — valables jusqu\'à la fin de l\'action, renouvelables, grâce après la fin', () => {
  let t = 0;
  const tk = dom.actionTokens(() => t);
  assert.equal(tk.active(), false);
  tk.begin('a1', 30000);
  t = 25000; assert.equal(tk.active(), true);
  tk.begin('a1', 30000); // battement
  t = 50000; assert.equal(tk.active(), true, 'renouvelé : toujours actif après 50 s');
  tk.end('a1');
  assert.equal(tk.pending(), 0);
  t = 50300; assert.equal(tk.active(), true, 'grâce de 400 ms');
  t = 50500; assert.equal(tk.active(), false);
  tk.begin('a2', 30000);
  t = 81000; assert.equal(tk.active(), false, 'filet de sécurité : expire sans battement');
});

test('B67 : takeoverEvent — seules les vraies entrées du propriétaire comptent', () => {
  const k = (key, o = {}) => ({ isTrusted: true, type: 'keydown', key, ...o });
  assert.equal(dom.takeoverEvent({ ...k('a'), isTrusted: false }), null, 'non trusted');
  for (const key of ['Alt', 'Control', 'Shift', 'Meta', 'OS', 'CapsLock', 'AltGraph', 'AudioVolumeUp', 'MediaPlayPause', 'Unidentified']) {
    assert.equal(dom.takeoverEvent(k(key)), null, key);
  }
  assert.equal(dom.takeoverEvent(k('Tab', { altKey: true })), null, 'Alt+Tab');
  assert.equal(dom.takeoverEvent(k('Tab', { ctrlKey: true })), null, 'Ctrl+Tab');
  assert.equal(dom.takeoverEvent(k('d', { metaKey: true })), null, 'Win+D');
  assert.equal(dom.takeoverEvent(k('a', { repeat: true })), null, 'répétition');
  assert.equal(dom.takeoverEvent({ isTrusted: true, type: 'mousemove' }), null);
  assert.deepEqual(dom.takeoverEvent(k('a')), { type: 'keydown', key: 'caractère' }, 'jamais le caractère tapé');
  assert.deepEqual(dom.takeoverEvent(k('Enter')), { type: 'keydown', key: 'Enter' });
  assert.deepEqual(dom.takeoverEvent(k('Tab')), { type: 'keydown', key: 'Tab' });
  assert.deepEqual(dom.takeoverEvent({ isTrusted: true, type: 'pointerdown', button: 0, pointerType: 'mouse' }), { type: 'pointerdown', button: 0, pointerType: 'mouse' });
});
