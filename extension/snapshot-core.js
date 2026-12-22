// Orca External Browser — snapshot core.
// Builds a compact accessibility-like tree of a DOM and renders it as text lines
// with stable element refs ([ref=eN]). Pure logic over a small DOM subset so it can
// be unit-tested with a fake DOM (bridge/test/snapshot.test.js).
// Injected in the page's isolated world by the extension (classic script).
(function (global) {
  'use strict';

  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'NOFRAMES', 'TEMPLATE', 'HEAD', 'META', 'LINK', 'TITLE', 'BASE']);
  const NAME_FROM_CONTENT = new Set([
    'button', 'link', 'heading', 'cell', 'columnheader', 'rowheader', 'option', 'tab', 'menuitem',
    'menuitemcheckbox', 'menuitemradio', 'treeitem', 'checkbox', 'radio', 'switch', 'tooltip', 'gridcell', 'label',
  ]);
  const NO_ROLE = new Set(['none', 'presentation', 'generic']);
  const TEXT_TYPES = new Set(['', 'text', 'email', 'tel', 'url', 'password', 'search']);
  const INLINE = new Set(['SPAN', 'B', 'I', 'EM', 'STRONG', 'A', 'CODE', 'SMALL', 'SUB', 'SUP', 'U', 'MARK', 'ABBR', 'FONT', 'S', 'Q', 'CITE', 'KBD', 'VAR', 'TIME', 'DATA', 'BDI', 'BDO', 'INS', 'DEL', 'LABEL']);
  const CONTROLS = new Set(['SELECT', 'TEXTAREA', 'INPUT', 'BUTTON', 'OPTION', 'DATALIST']);
  const LANDMARK_SCOPES = new Set(['ARTICLE', 'ASIDE', 'MAIN', 'NAV', 'SECTION']);
  const MODAL_ROLES = new Set(['dialog', 'alertdialog']);
  const INTERACTIVE = new Set(['button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'checkbox', 'radio', 'switch', 'slider',
    'spinbutton', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'treeitem', 'clickable', 'iframe', 'heading', 'dialog', 'alertdialog']);
  const MAX_OPTIONS = 10;
  // Roles whose descendants never get an extra "clickable" ref (the ancestor is the target).
  const ACTION_ROLES = new Set(['button', 'link', 'option', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'treeitem',
    'checkbox', 'radio', 'switch', 'clickable', 'textbox', 'searchbox', 'combobox', 'slider', 'spinbutton']);
  // Implicit roles replaced by "clickable" when the element is clickable in practice.
  const UPGRADABLE = new Set(['listitem', 'paragraph', 'cell', 'row', 'group']);
  // Visible items of component libraries (Ant Design / rc-*) that carry no ARIA role.
  const CLASS_ROLES = [
    ['ant-select-item-option', 'option'], ['rc-select-item-option', 'option'], ['ant-cascader-menu-item', 'option'],
    ['ant-dropdown-menu-item', 'menuitem'], ['ant-menu-item', 'menuitem'], ['el-select-dropdown__item', 'option'],
    ['el-dropdown-menu__item', 'menuitem'],
  ];
  // Icon font names (often pinyin on Chinese sites) -> readable hint.
  const ICON_WORDS = {
    xianshi: 'eye', chakan: 'eye', yincang: 'eye-off', 'eye-invisible': 'eye-off', fuzhi: 'copy', bianji: 'edit',
    shanchu: 'delete', guanbi: 'close', sousuo: 'search', tianjia: 'add', gengduo: 'more', shezhi: 'settings',
    shuaxin: 'refresh', xiazai: 'download', shangchuan: 'upload', bangzhu: 'help', xiala: 'dropdown', jiantou: 'arrow',
  };

  function norm(s) {
    return String(s || '').replace(/\s+/g, ' ').trim();
  }

  function cap(s, n) {
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
  }

  function attr(el, name) {
    return el && el.getAttribute ? el.getAttribute(name) : null;
  }

  function tagOf(el) {
    return String((el && el.tagName) || '').toUpperCase();
  }

  function isEditableAttr(el) {
    const ce = attr(el, 'contenteditable');
    return ce === '' || ce === 'true' || ce === 'plaintext-only';
  }

  function isDisabledEl(el) {
    if (typeof el.matches === 'function') {
      try { return el.matches(':disabled'); } catch { /* fake DOM */ }
    }
    if (el.disabled === true) return true;
    for (let n = el.parentNode; n && n.nodeType === 1; n = n.parentNode) {
      if (tagOf(n) === 'FIELDSET' && (n.disabled || attr(n, 'disabled') != null)) return true;
      if (tagOf(n) === 'OPTGROUP' && tagOf(el) === 'OPTION' && (n.disabled || attr(n, 'disabled') != null)) return true;
    }
    return false;
  }

  function insideLandmarkScope(el) {
    for (let n = el.parentNode; n && n.nodeType === 1; n = n.parentNode) {
      if (LANDMARK_SCOPES.has(tagOf(n))) return true;
    }
    return false;
  }

  function implicitRole(el) {
    const tag = tagOf(el);
    if (isEditableAttr(el) && !(el.parentNode && el.parentNode.nodeType === 1 && isEditableAttr(el.parentNode))) return 'textbox';
    switch (tag) {
      case 'A': case 'AREA': return attr(el, 'href') != null ? 'link' : null;
      case 'BUTTON': case 'SUMMARY': return 'button';
      case 'INPUT': {
        const t = String(attr(el, 'type') || '').toLowerCase();
        if (t === 'hidden') return 'none';
        if (['button', 'submit', 'reset', 'image', 'file'].includes(t)) return 'button';
        if (t === 'checkbox') return 'checkbox';
        if (t === 'radio') return 'radio';
        if (t === 'range') return 'slider';
        if (t === 'number') return 'spinbutton';
        if (t === 'search') return 'searchbox';
        return 'textbox';
      }
      case 'TEXTAREA': return 'textbox';
      case 'SELECT': return (el.multiple || Number(attr(el, 'size')) > 1) ? 'listbox' : 'combobox';
      case 'OPTION': return 'option';
      case 'IMG': return attr(el, 'alt') === '' ? 'presentation' : 'img';
      case 'H1': case 'H2': case 'H3': case 'H4': case 'H5': case 'H6': return 'heading';
      case 'UL': case 'OL': case 'MENU': return 'list';
      case 'LI': return 'listitem';
      case 'NAV': return 'navigation';
      case 'MAIN': return 'main';
      case 'HEADER': return insideLandmarkScope(el) ? null : 'banner';
      case 'FOOTER': return insideLandmarkScope(el) ? null : 'contentinfo';
      case 'ASIDE': return 'complementary';
      case 'FORM': return 'form';
      case 'TABLE': return 'table';
      case 'TR': return 'row';
      case 'TD': return 'cell';
      case 'TH': return attr(el, 'scope') === 'row' ? 'rowheader' : 'columnheader';
      case 'P': return 'paragraph';
      case 'DIALOG': return 'dialog';
      case 'ARTICLE': return 'article';
      case 'DETAILS': case 'FIELDSET': return 'group';
      case 'LEGEND': case 'LABEL': return 'label';
      case 'PROGRESS': return 'progressbar';
      case 'HR': return 'separator';
      case 'IFRAME': case 'FRAME': return 'iframe';
      case 'CANVAS': return 'canvas';
      case 'EMBED': case 'OBJECT': return 'embed';
      case 'SECTION': return (attr(el, 'aria-label') || attr(el, 'aria-labelledby')) ? 'region' : null;
      default: return null;
    }
  }

  function roleOf(el) {
    const explicit = attr(el, 'role');
    if (explicit) return explicit.trim().split(/\s+/)[0].toLowerCase();
    const r = implicitRole(el);
    if (r) return r;
    const ti = attr(el, 'tabindex');
    if ((ti != null && Number(ti) >= 0) || attr(el, 'onclick') != null) return 'clickable';
    return null;
  }

  function linkTarget(el) {
    const t = attr(el, 'target');
    if (t != null) {
      const v = t.trim().toLowerCase();
      return v !== '' && v !== '_self' && v !== '_parent' && v !== '_top';
    }
    const doc = el.ownerDocument;
    const base = doc && typeof doc.querySelector === 'function' ? doc.querySelector('base[target]') : null;
    if (!base) return false;
    const v = String(attr(base, 'target') || '').trim().toLowerCase();
    return v !== '' && v !== '_self' && v !== '_parent' && v !== '_top';
  }

  function classTokens(el) {
    const c = attr(el, 'class');
    return c ? String(c).split(/\s+/).filter(Boolean) : [];
  }

  /** Role implied by a component-library class (Ant Design virtual lists, menus). */
  function classRole(el) {
    const toks = classTokens(el);
    if (!toks.length) return null;
    for (const [cls, role] of CLASS_ROLES) if (toks.includes(cls)) return role;
    return null;
  }

  /**
   * Readable hint for a nameless clickable element, from its classes and those of its
   * first descendants: "icon eye/xianshi" for <i class="iconfont icon-xianshi1">.
   */
  function classHint(el) {
    const toks = [];
    const visit = (n, d) => {
      if (!n || n.nodeType !== 1 || d > 3 || toks.length > 16) return;
      toks.push(...classTokens(n));
      for (const ch of n.childNodes || []) visit(ch, d + 1);
    };
    visit(el, 0);
    const icons = [], others = [];
    for (const t of toks) {
      const m = /^(?:icon|anticon|fa|bi|mdi|ri|el-icon|ti|glyphicon|iconfont)[-_](.+)$/i.exec(t);
      if (m) {
        const w = m[1].replace(/\d+$/, '').toLowerCase();
        if (w && !icons.includes(w)) icons.push(w);
        continue;
      }
      if (/^(iconfont|anticon|icon|fa|fas|far|svg-icon|material-icons)$/i.test(t)) continue;
      const clean = t.replace(/__[A-Za-z0-9_-]{4,}$/, '');
      if (clean.length >= 3 && clean.length <= 40 && !others.includes(clean) && others.length < 2) others.push(clean);
    }
    if (icons.length) return 'icon ' + icons.slice(0, 2).map((w) => (ICON_WORDS[w] ? `${ICON_WORDS[w]}/${w}` : w)).join(' ');
    if (String(tagOf(el)) === 'SVG' || String(tagOf(el)) === 'I') return others.length ? `icon ${others.join(' ')}` : 'icon';
    return others.join(' ');
  }

  /** Compact a link URL (B29): path only for same origin, decoded tracking redirects. */
  function compactUrl(href, baseUrl) {
    if (href == null) return null;
    if (/^\s*javascript:/i.test(href)) return null;
    let u;
    try { u = new URL(href, baseUrl || undefined); } catch { return cap(String(href), 100); }
    if (u.protocol === 'mailto:' || u.protocol === 'tel:') return cap(u.href, 100);
    for (const k of ['url', 'u', 'q', 'dest', 'destination', 'redirect', 'redirect_uri', 'target']) {
      const v = u.searchParams.get(k);
      if (v && /^https?:\/\//i.test(v) && /\/(url|redirect|click|out|go|r|l)\b/i.test(u.pathname)) return compactUrl(v, baseUrl);
    }
    let base = null;
    try { base = baseUrl ? new URL(baseUrl) : null; } catch { /* ignore */ }
    const sameOrigin = base && base.origin === u.origin;
    const q = u.search.length > 41 ? '?…' : u.search;
    const out = (sameOrigin ? '' : u.host) + u.pathname + q + (u.hash && u.hash.length < 30 ? u.hash : '');
    return cap(out || '/', 100);
  }

  /**
   * createSnapshotter(env):
   *   env.isVisible(el) -> bool (default: always true)
   *   env.hiddenReason(el) -> null | 'opacity' | 'offscreen' | 'tiny' | 'same-color' (text visually hidden)
   *   env.imgBroken(el) -> bool
   *   env.baseUrl -> string (link compaction)
   *   env.cursorOf(el) -> computed CSS cursor (clickable elements without a role)
   */
  function createSnapshotter(env = {}) {
    const isVisible = env.isVisible || (() => true);
    const hiddenReason = env.hiddenReason || (() => null);
    const imgBroken = env.imgBroken || ((el) => el.complete === true && el.naturalWidth === 0);
    const cursorOf = env.cursorOf || (() => null);
    let cursorMemo = new Map();
    function cursor(el) {
      if (!el || el.nodeType !== 1) return null;
      if (!cursorMemo.has(el)) {
        let c = null;
        try { c = cursorOf(el); } catch { c = null; }
        cursorMemo.set(el, c);
      }
      return cursorMemo.get(el);
    }
    /**
     * Role shown by the snapshot (problem 1): explicit ARIA role, else a component-library
     * class (Ant Design items), else the implicit role; elements without an actionable role
     * where cursor:pointer starts become "clickable" (unless inside an actionable ancestor).
     */
    function practicalRole(el, inAction) {
      const explicit = attr(el, 'role');
      let role = roleOf(el);
      if (!explicit) {
        const cr = classRole(el);
        if (cr) return cr;
      }
      if ((!role || NO_ROLE.has(role) || (!explicit && UPGRADABLE.has(role))) && !inAction && pointerStart(el)) return 'clickable';
      return role;
    }

    /** Clickable in practice (cursor:pointer starts here, not inherited from the parent). */
    function pointerStart(el) {
      const tag = tagOf(el);
      if (tag === 'BODY' || tag === 'HTML') return false;
      if (cursor(el) !== 'pointer') return false;
      const p = el.parentNode && el.parentNode.nodeType === 1 ? el.parentNode : (el.parentNode && el.parentNode.host) || null;
      return !p || cursor(p) !== 'pointer';
    }
    const elToRef = new WeakMap();
    const refToEl = new Map();
    let counter = 0;

    function refFor(el) {
      let r = elToRef.get(el);
      if (!r) {
        r = 'e' + (++counter);
        elToRef.set(el, r);
        refToEl.set(r, typeof WeakRef === 'function' ? new WeakRef(el) : { deref: () => el });
      }
      return r;
    }

    function resolve(ref) {
      const w = refToEl.get(String(ref));
      const el = w && w.deref();
      if (!el || (el.isConnected === false)) return null;
      return el;
    }

    /** Children in flat-tree order (B34): shadow root replaces light children; slots show assigned nodes. */
    function childrenOf(node) {
      if (node.shadowRoot) return Array.from(node.shadowRoot.childNodes || []);
      if (tagOf(node) === 'SLOT' && typeof node.assignedNodes === 'function') {
        const assigned = node.assignedNodes({ flatten: true });
        if (assigned && assigned.length) return Array.from(assigned);
      }
      return Array.from(node.childNodes || []);
    }

    /** Visible text in flat-tree order (B34, B36): skips aria-hidden/hidden, spaces around blocks and <br>. */
    function flatText(node, opts = {}, depth = 0) {
      if (depth > 60) return '';
      if (node.nodeType === 3) return node.nodeValue || '';
      if (node.nodeType !== 1 && node.nodeType !== 9 && node.nodeType !== 11) return '';
      if (node.nodeType === 1) {
        const tag = tagOf(node);
        if (SKIP_TAGS.has(tag)) return '';
        if (tag === 'BR') return ' ';
        if (attr(node, 'aria-hidden') === 'true' || attr(node, 'hidden') != null) return '';
        if (opts.skipControls && CONTROLS.has(tag)) return '';
        if (!isVisible(node)) return '';
        if (hiddenReason(node)) return '';
      }
      const sep = node.nodeType === 1 && INLINE.has(tagOf(node)) ? '' : ' ';
      const inner = childrenOf(node).map((c) => flatText(c, opts, depth + 1)).join('');
      return sep + inner + sep;
    }

    function textOf(node, opts) {
      return norm(flatText(node, opts));
    }

    function nameOf(el, role) {
      const labelledby = attr(el, 'aria-labelledby');
      const doc = el.ownerDocument;
      if (labelledby && doc && doc.getElementById) {
        const t = labelledby.split(/\s+/).map((id) => {
          const n = doc.getElementById(id);
          return n ? (textOf(n) || norm(attr(n, 'title'))) : '';
        }).filter(Boolean).join(' ');
        if (t) return t;
      }
      const al = norm(attr(el, 'aria-label'));
      if (al) return al;
      const tag = tagOf(el);
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
        const t = String(attr(el, 'type') || '').toLowerCase();
        if (tag === 'INPUT' && ['button', 'submit', 'reset'].includes(t)) {
          return norm(el.value || attr(el, 'value') || (t === 'submit' ? 'Submit' : t === 'reset' ? 'Reset' : ''));
        }
        if (el.labels && el.labels.length) {
          const t2 = Array.from(el.labels).map((l) => textOf(l, { skipControls: true })).filter(Boolean).join(' ');
          if (t2) return t2;
        }
        const ph = norm(attr(el, 'placeholder'));
        if (ph) return ph;
        return norm(attr(el, 'title'));
      }
      if (tag === 'IMG' || (tag === 'INPUT' && attr(el, 'type') === 'image')) {
        const n = norm(attr(el, 'alt') || attr(el, 'title'));
        if (n) return n;
        const src = attr(el, 'src');
        return src ? cap(String(src).split(/[?#]/)[0].split('/').pop() || '', 60) : '';
      }
      if (tag === 'SVG') {
        const title = el.querySelector ? el.querySelector('title') : null;
        const t = norm(title ? title.textContent : '');
        return t || role !== 'clickable' ? t : classHint(el);
      }
      if (tag === 'IFRAME' || tag === 'FRAME') return norm(attr(el, 'title') || attr(el, 'name') || '');
      if (tag === 'CANVAS') return `${el.width || attr(el, 'width') || '?'}×${el.height || attr(el, 'height') || '?'}`;
      if (tag === 'EMBED' || tag === 'OBJECT') {
        const src = attr(el, 'src') || attr(el, 'data') || '';
        return norm([attr(el, 'type'), src.split(/[?#]/)[0].split('/').pop()].filter(Boolean).join(' '));
      }
      if (NAME_FROM_CONTENT.has(role)) {
        const t = textOf(el);
        if (t) return t;
      }
      const title = norm(attr(el, 'title'));
      if (title || role !== 'clickable') return title;
      return textOf(el) ? '' : classHint(el);
    }

    function stateAttrs(el, role) {
      const out = [];
      const tag = tagOf(el);
      if (role === 'heading') {
        const lvl = attr(el, 'aria-level') || (/^H([1-6])$/.exec(tag) || [])[1];
        if (lvl) out.push(`level=${lvl}`);
      }
      if (tag === 'INPUT') {
        const t = String(attr(el, 'type') || '').toLowerCase();
        if (t === 'file') out.push('file');
        else if (role === 'textbox' && !TEXT_TYPES.has(t)) out.push(`type=${t}`);
        else if (t === 'password') out.push('password');
      }
      if (tag === 'TEXTAREA' || (role === 'textbox' && isEditableAttr(el))) out.push('multiline');
      if (['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio'].includes(role)) {
        const ac = attr(el, 'aria-checked');
        const checked = ac != null ? ac : (el.checked ? 'true' : 'false');
        if (checked === 'true') out.push('checked');
        else if (checked === 'mixed') out.push('checked=mixed');
      }
      if (isDisabledEl(el) || attr(el, 'aria-disabled') === 'true') out.push('disabled');
      if ((tag === 'INPUT' || tag === 'TEXTAREA') && (el.readOnly || attr(el, 'readonly') != null)) out.push('readonly');
      else if (attr(el, 'aria-readonly') === 'true') out.push('readonly');
      const exp = attr(el, 'aria-expanded');
      if (exp === 'true') out.push('expanded');
      else if (exp === 'false') out.push('collapsed');
      if (attr(el, 'aria-selected') === 'true' || (tag === 'OPTION' && el.selected)) out.push('selected');
      if (attr(el, 'aria-pressed') === 'true') out.push('pressed');
      if (attr(el, 'aria-current') && attr(el, 'aria-current') !== 'false') out.push('current');
      if (attr(el, 'required') != null || attr(el, 'aria-required') === 'true') out.push('required');
      if (attr(el, 'aria-modal') === 'true' || (tag === 'DIALOG' && el.open && attr(el, 'open') != null)) out.push('modal');
      if (role === 'link' && linkTarget(el)) out.push('new-tab');
      if (tag === 'IMG' && imgBroken(el)) out.push('cassée');
      return out;
    }

    function valueOf(el, role) {
      const tag = tagOf(el);
      if (['textbox', 'searchbox', 'spinbutton', 'combobox', 'slider'].includes(role)) {
        if (tag === 'INPUT' || tag === 'TEXTAREA') {
          const v = String(el.value == null ? '' : el.value);
          if (String(attr(el, 'type') || '').toLowerCase() === 'password') return v ? '••••' : '';
          return norm(v);
        }
        if (tag === 'SELECT') {
          const opts = Array.from(el.options || []).filter((o) => o.selected);
          return norm(opts.map((o) => o.textContent).join(', '));
        }
        if (role === 'textbox') return textOf(el);
      }
      return '';
    }

    function mergeText(items) {
      const out = [];
      for (const it of items) {
        const last = out[out.length - 1];
        if (it.text != null && !it.role && last && last.text != null && !last.role && last.hidden === it.hidden) last.text = norm(last.text + ' ' + it.text);
        else out.push(it);
      }
      return out;
    }

    let frameCounter = 0;
    let modals = [];
    let frameEls = [];

    function selectChildren(el) {
      const opts = Array.from(el.options || []);
      const items = opts.map((o) => ({
        role: 'option', name: cap(norm(o.label || o.textContent), 120),
        attrs: [o.selected ? 'selected' : null, isDisabledEl(o) ? 'disabled' : null].filter(Boolean), children: [],
      }));
      if (items.length <= MAX_OPTIONS) return items;
      const keep = items.slice(0, MAX_OPTIONS - 2);
      const sel = items.filter((it, i) => i >= keep.length && it.attrs.includes('selected'));
      return [...keep, ...sel, { text: `… ${items.length - keep.length - sel.length} autres options (browser_select_option accepte valeur ou libellé)` }];
    }

    function build(node, depth, hidden, inAction = false) {
      if (depth > 200) return [];
      if (node.nodeType === 3) {
        const t = norm(node.nodeValue);
        return t ? [hidden ? { text: t, hidden } : { text: t }] : [];
      }
      if (node.nodeType === 9 || node.nodeType === 11) {
        return mergeText(childrenOf(node).flatMap((c) => build(c, depth + 1, hidden, inAction)));
      }
      if (node.nodeType !== 1) return [];
      const el = node;
      const tag = tagOf(el);
      if (SKIP_TAGS.has(tag)) return [];
      if (attr(el, 'aria-hidden') === 'true') return [];
      if (attr(el, 'hidden') != null && tag !== 'INPUT') return [];
      if (attr(el, 'data-oeb-overlay') != null) return [];
      if (!isVisible(el)) return [];
      if (tag === 'INPUT' && String(attr(el, 'type') || '').toLowerCase() === 'hidden') return [];
      const hr = hidden || hiddenReason(el);

      const role = practicalRole(el, inAction);
      const ref = role && !NO_ROLE.has(role) && tag !== 'SVG' ? refFor(el) : null;

      if (tag === 'SVG') {
        if (role === 'clickable') {
          return [{ role, name: nameOf(el, role), attrs: hr ? [`hidden=${hr}`] : [], ref: refFor(el), children: [] }];
        }
        if (role === 'img' || attr(el, 'aria-label')) {
          return [{ role: 'img', name: nameOf(el, 'img'), attrs: hr ? [`hidden=${hr}`] : [], ref: refFor(el), children: [] }];
        }
        return [];
      }
      const childAction = inAction || (!!role && ACTION_ROLES.has(role));

      let children;
      let frameIndex = null;
      if (tag === 'SELECT') children = selectChildren(el);
      else if (tag === 'IFRAME' || tag === 'FRAME') { frameIndex = frameCounter++; frameEls.push(el); children = []; }
      else children = mergeText(childrenOf(el).flatMap((c) => build(c, depth + 1, hr, childAction)));

      if (!role || NO_ROLE.has(role)) return children;

      const attrs = stateAttrs(el, role);
      if (hr) attrs.push(`hidden=${hr}`);
      const item = { role, name: cap(nameOf(el, role), 150), attrs, ref, children };
      if (frameIndex != null) item.frame = frameIndex;
      if (role === 'link') {
        const u = compactUrl(attr(el, 'href'), env.baseUrl);
        if (u) item.url = u;
      }
      const value = valueOf(el, role);
      if (value && value !== item.name) item.value = cap(value, 200);

      const onlyText = children.every((c) => c.text != null && !c.role);
      if (onlyText && children.length) {
        const joined = norm(children.map((c) => c.text).join(' '));
        if (NAME_FROM_CONTENT.has(role) && (joined === item.name || item.name.startsWith(joined.slice(0, 140)))) {
          item.children = [];
        } else if (!item.value && tag !== 'SELECT') {
          item.inlineText = cap(joined, 500);
          item.children = [];
        }
      } else if (NAME_FROM_CONTENT.has(role) && !attr(el, 'aria-label') && !attr(el, 'aria-labelledby')) {
        item.children = children.filter((c) => c.role);
      }
      if (MODAL_ROLES.has(role) || attrs.includes('modal')) modals.push(item);
      return [item];
    }

    function quote(s) {
      return '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
    }

    function lineOf(it, pad) {
      if (!it.role) return `${pad}- text${it.hidden ? ` [hidden=${it.hidden}]` : ''}: ${cap(it.text, 1000)}`;
      let line = `${pad}- ${it.role}`;
      if (it.name) line += ' ' + quote(it.name);
      for (const a of it.attrs || []) line += ` [${a}]`;
      if (it.ref) line += ` [ref=${it.ref}]`;
      if (it.frame != null) line += ` [frame=${it.frame}]`;
      if (it.url) line += ` -> ${it.url}`;
      const tail = it.value != null ? it.value : it.inlineText;
      if (tail) line += ': ' + tail;
      return line;
    }

    /** Render to lines. interactive=true keeps only actionable items and headings, flattened. */
    function renderLines(items, { interactive = false, maxTotal = 3000000 } = {}) {
      const lines = [];
      let size = 0;
      let truncated = false;
      function walk(list, indent) {
        for (const it of list) {
          if (truncated) return;
          const keep = !interactive || (it.role && (INTERACTIVE.has(it.role) || it.frame != null));
          if (keep) {
            const line = lineOf(it, '  '.repeat(interactive ? 0 : indent));
            size += line.length + 1;
            if (size > maxTotal) { truncated = true; return; }
            lines.push(line);
          }
          if (it.children && it.children.length) walk(it.children, keep && !interactive ? indent + 1 : indent);
        }
      }
      walk(items, 0);
      return { lines, truncated };
    }

    function snapshotLines(root, opts = {}) {
      frameCounter = 0;
      modals = [];
      frameEls = [];
      cursorMemo = new Map();
      const items = build(root, 0, null);
      const r = renderLines(items, opts);
      const modalLines = modals.slice(0, 10).map((m) => lineOf({ ...m, children: [], inlineText: undefined }, ''));
      return { lines: r.lines, truncated: r.truncated, modals: modalLines, frames: frameCounter };
    }

    /** Legacy helper (tests): render with a char budget. */
    function snapshot(root, { maxChars = 20000, interactive = false } = {}) {
      const r = snapshotLines(root, { interactive });
      const p = paginate(r.lines, 0, maxChars);
      return { text: p.text, truncated: p.truncated, modals: r.modals, frames: r.frames, nextOffset: p.nextOffset };
    }

        /** Role used by the snapshot for `el` (ARIA, library class, or "clickable" by cursor). */
    function effectiveRole(el) {
      return practicalRole(el, false);
    }

    return { snapshot, snapshotLines, build, refFor, resolve, roleOf, effectiveRole, nameOf, textOf, childrenOf, lastFrames: () => frameEls };
  }

  const SECTION_RE = /^\s*- (heading|navigation|main|banner|complementary|contentinfo|region|dialog|alertdialog|form|table|list|iframe)\b/;

  /** B29: page through rendered lines. offset = first line index. */
  function paginate(lines, offset = 0, maxChars = 20000) {
    const out = [];
    let size = 0;
    let i = Math.max(0, offset | 0);
    for (; i < lines.length; i++) {
      const l = lines[i];
      if (size + l.length + 1 > maxChars && out.length) break;
      out.push(l.length > maxChars ? l.slice(0, maxChars - 1) + '…' : l);
      size += l.length + 1;
    }
    const truncated = i < lines.length;
    let text = out.join('\n');
    if (truncated) {
      const rest = lines.slice(i);
      const sections = rest.filter((l) => SECTION_RE.test(l) && /\[ref=/.test(l)).slice(0, 25)
        .map((l) => '  ' + l.trim().slice(0, 120));
      text += `\n… [suite : ${rest.length} lignes restantes — browser_snapshot avec offset=${i}` +
        ' (ou root=<ref> pour une section)]' + (sections.length ? '\nSections suivantes :\n' + sections.join('\n') : '');
    }
    return { text, truncated, nextOffset: truncated ? i : null, totalLines: lines.length };
  }

  const api = { createSnapshotter, paginate, compactUrl, norm, roleOf, implicitRole, classHint, classRole };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else global.__oebSnapshotCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
