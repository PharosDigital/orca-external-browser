// Orca External Browser — pure DOM logic used by the page agent.
// Works on a small DOM subset so it can be unit-tested with a fake DOM
// (bridge/test/dom-core.test.js). Classic script: defines globalThis.__oebDomCore.
(function (global) {
  'use strict';

  const attr = (el, n) => (el && el.getAttribute ? el.getAttribute(n) : null);
  const tagOf = (el) => String((el && el.tagName) || '').toUpperCase();

  function parentOf(n) {
    return n.parentNode || n.host || null;
  }

  function closest(el, pred) {
    for (let n = el; n; n = parentOf(n)) if (n.nodeType === 1 && pred(n)) return n;
    return null;
  }

  /** Disabled per HTML (:disabled), including <fieldset disabled> ancestors (not in its first legend). */
  function isDisabled(el) {
    if (!el || el.nodeType !== 1) return false;
    if (typeof el.matches === 'function') {
      try { return el.matches(':disabled'); } catch { /* fake DOM */ }
    }
    if (el.disabled === true || attr(el, 'disabled') != null) {
      if (['INPUT', 'BUTTON', 'SELECT', 'TEXTAREA', 'OPTION', 'OPTGROUP', 'FIELDSET'].includes(tagOf(el))) return true;
    }
    if (tagOf(el) === 'OPTION') {
      const g = el.parentNode;
      if (g && tagOf(g) === 'OPTGROUP' && (g.disabled || attr(g, 'disabled') != null)) return true;
      return false;
    }
    for (let n = el.parentNode, prev = el; n && n.nodeType === 1; prev = n, n = n.parentNode) {
      if (tagOf(n) === 'FIELDSET' && (n.disabled || attr(n, 'disabled') != null)) {
        const firstLegend = (n.childNodes || []).find((c) => tagOf(c) === 'LEGEND');
        if (firstLegend && (prev === firstLegend)) continue;
        return true;
      }
    }
    return false;
  }

  const NON_TEXT_INPUTS = new Set(['checkbox', 'radio', 'file', 'button', 'submit', 'reset', 'image', 'range', 'color', 'hidden']);

  function editableRoot(el) {
    // contenteditable / plaintext-only (B36): the element itself or an ancestor.
    return closest(el, (n) => {
      const ce = attr(n, 'contenteditable');
      return ce === '' || ce === 'true' || ce === 'plaintext-only';
    });
  }

  /**
   * B02: can `el` receive typed text? Returns {ok:true, el, kind} or {ok:false, code, message}.
   * `ref` only feeds the message.
   */
  function editableCheck(el, ref = 'cet élément') {
    if (!el) return { ok: false, code: 'not_found', message: `Élément ${ref} introuvable.` };
    let t = el;
    if (tagOf(t) === 'LABEL') {
      const c = t.control || (attr(t, 'for') && t.ownerDocument && t.ownerDocument.getElementById(attr(t, 'for')));
      if (!c) return { ok: false, code: 'not_editable', message: `L'élément ${ref} est un libellé sans champ associé.` };
      t = c;
    }
    const tag = tagOf(t);
    if (tag === 'SELECT') return { ok: false, code: 'not_editable', message: `L'élément ${ref} est une liste déroulante : utilisez browser_select_option.` };
    if (tag === 'INPUT') {
      const type = String(attr(t, 'type') || 'text').toLowerCase();
      if (type === 'file') return { ok: false, code: 'file_input', message: `L'élément ${ref} est un champ d'envoi de fichier : non pris en charge.` };
      if (NON_TEXT_INPUTS.has(type)) return { ok: false, code: 'not_editable', message: `L'élément ${ref} est un champ « ${type} » : utilisez browser_click.` };
    }
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      if (isDisabled(t)) return { ok: false, code: 'disabled', message: `Le champ ${ref} est désactivé.` };
      if (t.readOnly || attr(t, 'readonly') != null) return { ok: false, code: 'readonly', message: `Le champ ${ref} est en lecture seule.` };
      if (attr(t, 'aria-disabled') === 'true') return { ok: false, code: 'disabled', message: `Le champ ${ref} est désactivé (aria-disabled).` };
      if (attr(t, 'aria-readonly') === 'true') return { ok: false, code: 'readonly', message: `Le champ ${ref} est en lecture seule (aria-readonly).` };
      return { ok: true, el: t, kind: tag === 'TEXTAREA' ? 'textarea' : 'input', type: tag === 'INPUT' ? String(attr(t, 'type') || 'text').toLowerCase() : 'textarea' };
    }
    const root = editableRoot(t);
    if (root) {
      if (attr(root, 'aria-disabled') === 'true' || attr(root, 'aria-readonly') === 'true') {
        return { ok: false, code: 'readonly', message: `La zone ${ref} est en lecture seule.` };
      }
      return { ok: true, el: root, kind: 'contenteditable', type: 'contenteditable' };
    }
    return { ok: false, code: 'not_editable', message: `L'élément ${ref} n'est pas un champ de saisie : faites browser_snapshot et choisissez un textbox.` };
  }

  /** B03: value expected after typing. */
  function expectedValue(before, text, clear, maxLength) {
    let v = clear ? text : String(before || '') + text;
    if (Number.isInteger(maxLength) && maxLength >= 0 && v.length > maxLength) v = v.slice(0, maxLength);
    return v;
  }

  function optionLabel(o) {
    return String(o.label || o.textContent || '').replace(/\s+/g, ' ').trim();
  }

  /**
   * B23: which options a select_option call must select. Returns {error} or {options}.
   * values: array of value or visible label.
   */
  function selectPlan(sel, values, ref = 'cet élément') {
    if (!sel || tagOf(sel) !== 'SELECT') return { error: { code: 'not_select', message: `L'élément ${ref} n'est pas un <select> : utilisez browser_click.` } };
    if (isDisabled(sel)) return { error: { code: 'disabled', message: `La liste ${ref} est désactivée.` } };
    const opts = Array.from(sel.options || []);
    const multiple = !!sel.multiple;
    if (!Array.isArray(values)) return { error: { code: 'bad_args', message: 'values doit être un tableau.' } };
    if (!multiple && values.length !== 1) {
      return { error: { code: 'bad_args', message: `La liste ${ref} n'accepte qu'une seule valeur (${values.length} fournie(s)).` } };
    }
    const chosen = [];
    for (const w of values.map(String)) {
      const o = opts.find((x) => x.value === w) || opts.find((x) => optionLabel(x) === w.replace(/\s+/g, ' ').trim());
      if (!o) {
        return { error: { code: 'no_option', message: `Option introuvable : « ${w} ». Options : ${opts.map(optionLabel).join(' | ').slice(0, 500)}` } };
      }
      if (isDisabled(o)) return { error: { code: 'disabled', message: `L'option « ${optionLabel(o)} » est désactivée.` } };
      if (!chosen.includes(o)) chosen.push(o);
    }
    return { options: chosen, multiple };
  }

  /** Apply a plan; returns {changed, selected:[{label,value}]}. */
  function applySelect(sel, plan) {
    const opts = Array.from(sel.options || []);
    const before = opts.map((o) => !!o.selected).join();
    opts.forEach((o) => { o.selected = plan.options.includes(o); });
    const after = opts.map((o) => !!o.selected).join();
    const selected = opts.filter((o) => o.selected).map((o) => ({ label: optionLabel(o), value: o.value }));
    return { changed: before !== after, selected };
  }

  function isNewContextTarget(t) {
    if (t == null) return false;
    const v = String(t).trim().toLowerCase();
    return v !== '' && v !== '_self' && v !== '_parent' && v !== '_top';
  }

  /**
   * B01: will activating `el` open a new tab/window?
   * Links/areas with target, <base target>, submit buttons with formtarget / form target.
   */
  function opensNewContext(el) {
    if (!el) return false;
    const doc = el.ownerDocument;
    const link = closest(el, (n) => (tagOf(n) === 'A' || tagOf(n) === 'AREA') && attr(n, 'href') != null);
    if (link) {
      if (attr(link, 'target') != null) return isNewContextTarget(attr(link, 'target'));
      const base = doc && doc.querySelector ? doc.querySelector('base[target]') : null;
      return !!(base && isNewContextTarget(attr(base, 'target')));
    }
    const btn = closest(el, (n) => tagOf(n) === 'BUTTON' || (tagOf(n) === 'INPUT' && ['submit', 'image'].includes(String(attr(n, 'type') || '').toLowerCase())));
    if (btn) {
      const type = String(attr(btn, 'type') || (tagOf(btn) === 'BUTTON' ? 'submit' : '')).toLowerCase();
      if (type !== 'submit' && type !== 'image') return false;
      if (attr(btn, 'formtarget') != null) return isNewContextTarget(attr(btn, 'formtarget'));
      const form = btn.form || closest(btn, (n) => tagOf(n) === 'FORM');
      if (form && attr(form, 'target') != null) return isNewContextTarget(attr(form, 'target'));
    }
    return false;
  }

  /** Form submission target of a field (used for Enter / submit:true). */
  function formOpensNewContext(el) {
    const form = el && (el.form || closest(el, (n) => tagOf(n) === 'FORM'));
    if (!form) return false;
    if (attr(form, 'target') != null) return isNewContextTarget(attr(form, 'target'));
    const doc = el.ownerDocument;
    const base = doc && doc.querySelector ? doc.querySelector('base[target]') : null;
    return !!(base && isNewContextTarget(attr(base, 'target')));
  }

  /** B46: nearest scrollable ancestor (including the element), crossing shadow roots. */
  function findScroller(el, getStyle) {
    for (let n = el; n && n.nodeType === 1; n = parentOf(n)) {
      const s = getStyle(n) || {};
      const oy = s.overflowY || s.overflow || '';
      const ox = s.overflowX || s.overflow || '';
      const canY = /(auto|scroll|overlay)/.test(oy) && n.scrollHeight > n.clientHeight + 1;
      const canX = /(auto|scroll|overlay)/.test(ox) && n.scrollWidth > n.clientWidth + 1;
      if (canY || canX) return n;
    }
    return null;
  }

  /**
   * Agent action tokens (B11, B67). A token lives until its action ends; the TTL is only
   * a safety net (service worker gone) and is renewed by heartbeats during long actions.
   */
  function actionTokens(now = () => Date.now()) {
    const live = new Map(); // id -> expiry
    let graceUntil = 0;
    const purge = () => { const t = now(); for (const [id, exp] of live) if (exp < t) live.delete(id); };
    return {
      begin(id, ttl = 30000) { live.set(String(id), now() + Math.max(1000, Number(ttl) || 30000)); },
      end(id, graceMs = 400) { live.delete(String(id)); graceUntil = Math.max(graceUntil, now() + graceMs); },
      pending() { purge(); return live.size; },
      active() { purge(); return live.size > 0 || now() < graceUntil; },
    };
  }

  // Keys that never mean "the owner works in this page": modifiers alone (Alt of Alt+Tab,
  // Ctrl of Ctrl+Tab, the Windows key…), locks, media/volume/brightness keys (waking a screen).
  const IGNORED_KEYS = new Set([
    'Alt', 'AltGraph', 'Control', 'Meta', 'OS', 'Super', 'Hyper', 'Shift', 'CapsLock', 'NumLock', 'ScrollLock',
    'Fn', 'FnLock', 'Symbol', 'SymbolLock', 'Dead', 'Unidentified', 'Process',
    'AudioVolumeUp', 'AudioVolumeDown', 'AudioVolumeMute', 'MediaPlayPause', 'MediaPlay', 'MediaPause',
    'MediaStop', 'MediaTrackNext', 'MediaTrackPrevious', 'BrightnessUp', 'BrightnessDown', 'Standby', 'WakeUp',
  ]);

  /**
   * B67: does this input event mean that the owner took over the tab? Returns a small,
   * privacy-safe description ({type, key?, button?}) or null. Never the typed character.
   */
  function takeoverEvent(e) {
    if (!e || e.isTrusted !== true) return null;
    if (e.type === 'keydown') {
      const key = String(e.key || '');
      if (e.repeat || e.isComposing || IGNORED_KEYS.has(key)) return null;
      if (e.metaKey) return null; // OS shortcuts (Windows key combos)
      if (key === 'Tab' && (e.ctrlKey || e.altKey)) return null; // tab / window switching
      return { type: 'keydown', key: key.length > 1 ? key : 'caractère' };
    }
    if (e.type === 'pointerdown') return { type: 'pointerdown', button: e.button, pointerType: e.pointerType || undefined };
    return null;
  }

  const normText = (t) => String(t || '').replace(/\s+/g, ' ').trim();

  function contains(a, b) {
    for (let n = b; n; n = parentOf(n)) if (n === a) return true;
    return false;
  }

  const OPTION_CLASSES = ['ant-select-item-option', 'rc-select-item-option', 'ant-cascader-menu-item', 'ant-dropdown-menu-item',
    'ant-menu-item', 'el-select-dropdown__item', 'el-dropdown-menu__item'];
  const classList = (el) => String(attr(el, 'class') || '').split(/\s+/).filter(Boolean);
  const isOptionLike = (el) => {
    const r = String(attr(el, 'role') || '').toLowerCase();
    return r === 'option' || r === 'menuitem' || r === 'treeitem' || classList(el).some((c) => OPTION_CLASSES.includes(c));
  };
  const POPUP_CLASS = /(^|[-_])(select|dropdown|menu|popover|popup|listbox|virtual-list|cascader|options?)([-_]|$)/i;
  const isPopupScope = (el) => {
    const r = String(attr(el, 'role') || '').toLowerCase();
    return ['listbox', 'menu', 'tree', 'grid', 'combobox', 'dialog'].includes(r) || classList(el).some((c) => POPUP_CLASS.test(c));
  };

  /** Lowest common ancestor (composed tree). */
  function commonAncestor(a, b) {
    const seen = new Set();
    for (let n = a; n; n = parentOf(n)) seen.add(n);
    for (let n = b; n; n = parentOf(n)) if (seen.has(n)) return n;
    return null;
  }

  /**
   * Hit test tolerance (problem 2): is `hit` (element under the target's centre) an
   * acceptable click target for `el`? OK when one contains the other, or when both carry
   * the same option text inside one list/popup (Ant Design virtual lists: the a11y option
   * and its visible label are siblings). textOf(el) -> visible text.
   */
  /** Names an option may be known by: aria-label, title, visible text (rc-select puts the value as text). */
  function namesOf(el, textOf) {
    return new Set([attr(el, 'aria-label'), attr(el, 'title'), textOf(el)].map(normText).filter(Boolean));
  }
  const shareName = (a, b) => { for (const x of a) if (b.has(x)) return true; return false; };

  function coverAcceptable(el, hit, textOf = (n) => n.textContent) {
    if (!el || !hit) return false;
    const tag = tagOf(hit);
    if (contains(el, hit)) return true;
    if (contains(hit, el)) return tag !== 'BODY' && tag !== 'HTML';
    const names = namesOf(el, textOf);
    if (!names.size) return false;
    const item = closest(hit, isOptionLike) || hit;
    const hitNames = namesOf(item, textOf);
    for (const n of namesOf(hit, textOf)) hitNames.add(n);
    if (!shareName(names, hitNames)) return false;
    const lca = commonAncestor(el, item);
    if (!lca || tagOf(lca) === 'BODY' || tagOf(lca) === 'HTML' || lca.nodeType !== 1) return false;
    return !!closest(lca, isPopupScope);
  }

  /**
   * Ant Design / rc-virtual-list (problem 2): the ARIA option nodes are hidden duplicates;
   * the visible items are `.ant-select-item-option`. Pick the visible twin of `el` (same text
   * or title) among `candidates`, preferring one in the same popup. sizeOf(n) -> {width,height}.
   */
  function pickVisibleTwin(el, candidates, { textOf = (n) => n.textContent, sizeOf } = {}) {
    if (!el) return null;
    const names = namesOf(el, textOf);
    if (!names.size) return null;
    let best = null, bestScore = -1;
    for (const c of candidates || []) {
      if (!c || c === el || contains(c, el) || contains(el, c)) continue;
      if (!shareName(names, namesOf(c, textOf))) continue;
      const sz = sizeOf ? sizeOf(c) : { width: 1, height: 1 };
      if (!sz || sz.width < 1 || sz.height < 1) continue;
      let score = 1;
      if (classList(c).some((x) => OPTION_CLASSES.includes(x))) score += 2;
      const lca = commonAncestor(el, c);
      if (lca && closest(lca, isPopupScope)) score += 2;
      if (score > bestScore) { best = c; bestScore = score; }
    }
    return best;
  }

  /**
   * Text locator (click text=…): elements whose visible text matches, innermost first.
   * exact: whole text equal (normalized, case-sensitive) else contains (case-insensitive).
   */
  function textMatches(text, needle, exact) {
    const a = normText(text);
    const b = normText(needle);
    if (!b) return false;
    return exact ? a === b : a.toLowerCase().includes(b.toLowerCase());
  }

  function findByText(root, needle, { exact = false, textOf = (n) => n.textContent, isVisible = () => true, children = (n) => Array.from(n.childNodes || []) } = {}) {
    const out = [];
    const low = normText(needle).toLowerCase();
    const walk = (n, depth) => {
      if (depth > 200 || !n) return false;
      if (n.nodeType === 1) {
        const tag = tagOf(n);
        if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD'].includes(tag)) return false;
        if (attr(n, 'data-oeb-overlay') != null) return false;
        if (!isVisible(n)) return false;
      } else if (n.nodeType !== 9 && n.nodeType !== 11) return false;
      // Cheap prune: no descendant text can match if the raw text does not contain the needle.
      if (!n.shadowRoot && !String(n.textContent || '').toLowerCase().includes(low)) return false;
      let childHit = false;
      for (const c of children(n)) if (walk(c, depth + 1)) childHit = true;
      if (n.nodeType !== 1) return childHit;
      if (!childHit && textMatches(textOf(n), needle, exact)) { out.push(n); return true; }
      return childHit;
    };
    walk(root, 0);
    return out;
  }

  /**
   * Problem 3: may the agent take a paused tab back? Only pauses caused by the owner's
   * own input (source 'owner'), and only after needSec seconds without any input.
   * pausedAt / lastInputAt: ms epoch (lastInputAt = max over the tab's frames).
   * Returns {ok, idleMs} or {ok:false, code: 'explicit_pause'|'user_active', idleMs}.
   */
  function resumeCheck({ source, pausedAt = 0, lastInputAt = 0, now = Date.now(), needSec = 5 } = {}) {
    const idleMs = Math.max(0, now - Math.max(Number(pausedAt) || 0, Number(lastInputAt) || 0));
    if (source && source !== 'owner') return { ok: false, code: 'explicit_pause', idleMs };
    if (idleMs < Math.max(0, Number(needSec) || 0) * 1000) return { ok: false, code: 'user_active', idleMs };
    return { ok: true, idleMs };
  }

  const api = { resumeCheck, coverAcceptable, pickVisibleTwin, findByText, textMatches, isOptionLike, actionTokens, takeoverEvent, isDisabled, editableCheck, expectedValue, selectPlan, applySelect, opensNewContext, formOpensNewContext, findScroller, closest, optionLabel };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else global.__oebDomCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
