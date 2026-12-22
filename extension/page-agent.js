// Orca External Browser — agent injecté dans chaque frame des onglets pilotés
// (monde isolé de l'extension). Fournit : snapshot avec refs, résolution des refs,
// gardes de saisie, actions DOM de secours, repérage des frames, et (frame principale)
// l'overlay visuel : curseur, surbrillance, bulle, halo, bandeau Stop.
(function () {
  'use strict';
  const VERSION = 8;
  if (globalThis.__oeb && globalThis.__oeb.version === VERSION) return;

  const core = globalThis.__oebSnapshotCore;
  const dom = globalThis.__oebDomCore;
  const docId = Math.random().toString(36).slice(2, 10);
  const AVATAR = globalThis.__oebAvatar || '';
  const isTop = window === window.top;

  function isVisible(el) {
    try {
      if (typeof el.checkVisibility === 'function') {
        if (el.checkVisibility({ checkVisibilityCSS: true, visibilityProperty: true })) return true;
        return getComputedStyle(el).display === 'contents';
      }
      const cs = getComputedStyle(el);
      return cs.display !== 'none' && cs.visibility !== 'hidden';
    } catch {
      return true;
    }
  }

  /** B38: visually hidden but present text (kept, but marked). */
  function hiddenReason(el) {
    try {
      const cs = getComputedStyle(el);
      if (cs.display === 'contents') return null;
      if (Number(cs.opacity) === 0) return 'opacity';
      if (parseFloat(cs.fontSize) === 0) return 'tiny';
      if (cs.position === 'absolute' || cs.position === 'fixed') {
        const r = el.getBoundingClientRect();
        if (r.width <= 1 && r.height <= 1) return 'sr-only';
        const sx = window.scrollX, sy = window.scrollY;
        if (r.right + sx < 0 || r.bottom + sy < 0 || r.left > 20000) return 'offscreen';
      }
      if (cs.clipPath === 'inset(50%)' || /rect\(0(px)?,? 0(px)?,? 0(px)?,? 0(px)?\)/.test(cs.clip || '')) return 'sr-only';
    } catch { /* ignore */ }
    return null;
  }

    function cursorOf(el) {
    try { return getComputedStyle(el).cursor; } catch { return null; }
  }

  const snap = core.createSnapshotter({ isVisible, hiddenReason, cursorOf, baseUrl: location.href });
  const visibleText = (n) => (n && (n.innerText != null ? n.innerText : n.textContent)) || '';
  const TWIN_SELECTOR = '.ant-select-item-option, .rc-select-item-option, .ant-cascader-menu-item, .ant-dropdown-menu-item, ' +
    '.ant-menu-item, .el-select-dropdown__item, .el-dropdown-menu__item, [role=option], [role=menuitem]';

  /** Problem 2: visible duplicate of a hidden ARIA option (Ant Design virtual list). */
  function visibleTwin(el) {
    let cands = [];
    try { cands = Array.from(document.querySelectorAll(TWIN_SELECTOR)); } catch { return null; }
    return dom.pickVisibleTwin(el, cands, { textOf: visibleText, sizeOf: (n) => n.getBoundingClientRect() });
  }

  function el$(ref, expectedDoc) {
    if (expectedDoc && expectedDoc !== docId) {
      throw new Error('La page a changé depuis le dernier snapshot : refaites browser_snapshot.');
    }
    const el = snap.resolve(ref);
    if (!el) throw new Error(`Élément ${ref} introuvable (page modifiée ?) : refaites browser_snapshot.`);
    return el;
  }

  function describe(el) {
    if (!el || el.nodeType !== 1) return 'inconnu';
    const role = snap.effectiveRole(el) || el.tagName.toLowerCase();
    const name = core.norm(snap.nameOf(el, role)).slice(0, 60);
    return name ? `${role} "${name}"` : role;
  }

  /** Rect in this frame's viewport (CSS px). */
  function localRect(el) {
    const r = el.getBoundingClientRect();
    return { x: r.left, y: r.top, width: r.width, height: r.height };
  }

  function composedContains(ancestor, node) {
    while (node) {
      if (node === ancestor) return true;
      node = node.parentNode || node.host || null;
    }
    return false;
  }

  function deepElementFromPoint(x, y) {
    let el = document.elementsFromPoint(x, y).find((e) => !e.hasAttribute || !e.hasAttribute('data-oeb-overlay')) || null;
    for (let i = 0; el && el.shadowRoot && i < 10; i++) {
      const inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  }

  function deepActiveElement(doc) {
    let a = doc.activeElement;
    for (let i = 0; a && a.shadowRoot && a.shadowRoot.activeElement && i < 10; i++) a = a.shadowRoot.activeElement;
    return a;
  }

  // ---------------------------------------------------------------- action tokens (B11, B67)
  const tokens = dom.actionTokens();

  // ---------------------------------------------------------------- overlay (top frame)
  const overlay = {
    host: null, root: null, wrap: null, cursor: null, banner: null, bubble: null, hl: null, painter: null,
    state: 'idle', pos: null, enabled: true, hidden: false, bubbleTimer: 0, hlTimer: 0, observer: null, lastLabel: '',
    autoResumeSec: 0, resumedUntil: 0, resumedTimer: 0,
  };
  const HOST_ATTR = 'data-oeb-overlay';
  const HOST_STYLE = { all: 'initial', position: 'fixed', inset: '0', 'pointer-events': 'none', 'z-index': '2147483647', display: 'block', visibility: 'visible', opacity: '1' };

  const CSS = `
:host { all: initial; }
.wrap { position: fixed; inset: 0; pointer-events: none; z-index: 2147483647; font: 13px/1.3 system-ui, "Segoe UI", sans-serif; }
.halo { position: fixed; inset: 0; border: 3px solid rgba(139, 92, 246, .55); box-shadow: inset 0 0 18px rgba(139, 92, 246, .35); border-radius: 4px; transition: opacity .3s; }
.paused .halo { border-color: rgba(245, 158, 11, .6); box-shadow: inset 0 0 14px rgba(245, 158, 11, .3); }
.banner { position: fixed; bottom: 10px; left: 50%; transform: translateX(-50%); display: flex; align-items: center; gap: 8px;
  background: #2e1065; color: #f5f3ff; padding: 5px 6px 5px 10px; border-radius: 999px; box-shadow: 0 4px 16px rgba(0,0,0,.3);
  pointer-events: none; user-select: none; opacity: .93; max-width: 90vw; }
.banner img { width: 20px; height: 20px; }
.banner .dot { width: 8px; height: 8px; border-radius: 50%; background: #a78bfa; }
.working .banner .dot { animation: pulse 1s infinite; background: #c4b5fd; }
.paused .banner { background: #78350f; padding-right: 12px; }
.paused .banner .dot { background: #fbbf24; }
.paused .banner button { display: none; }
.banner.top { bottom: auto; top: 8px; }
.banner button { all: unset; pointer-events: auto; cursor: pointer; background: #f5f3ff; color: #2e1065; font-weight: 600; padding: 3px 10px; border-radius: 999px; font-size: 12px; }
.acting .banner button { pointer-events: none; }
.banner button:hover { background: #fff; }
@keyframes pulse { 50% { opacity: .3; } }
.cursor { position: fixed; left: 0; top: 0; width: 40px; height: 44px; transition: transform var(--move, 250ms) cubic-bezier(.3,.7,.3,1); will-change: transform; opacity: 0; }
.cursor.show { opacity: 1; }
.cursor svg { position: absolute; left: 0; top: 0; filter: drop-shadow(0 1px 2px rgba(0,0,0,.4)); }
.cursor img { position: absolute; left: 12px; top: 14px; width: 28px; height: 28px; filter: drop-shadow(0 1px 2px rgba(0,0,0,.35)); }
.ripple { position: fixed; width: 28px; height: 28px; margin: -14px 0 0 -14px; border-radius: 50%; border: 3px solid #8b5cf6; animation: rip .45s ease-out forwards; }
@keyframes rip { from { transform: scale(.3); opacity: 1; } to { transform: scale(1.6); opacity: 0; } }
.hl { position: fixed; border: 2px solid #8b5cf6; background: rgba(139, 92, 246, .10); border-radius: 4px; transition: opacity .4s; box-shadow: 0 0 0 3px rgba(139,92,246,.2); }
.bubble { position: fixed; background: #4c1d95; color: #fff; padding: 4px 9px; border-radius: 8px; font-size: 12px; white-space: nowrap; max-width: 320px; overflow: hidden; text-overflow: ellipsis; box-shadow: 0 2px 8px rgba(0,0,0,.25); transition: opacity .25s; }
.hide { opacity: 0 !important; }
.capture, .capture * { transition: none !important; animation: none !important; }
.wrap.off { display: none; }
.full .halo, .full .banner { display: none; }
.painter { position: fixed; left: 0; top: 0; width: 1px; height: 1px; opacity: .01; background: #000; pointer-events: none; }
`;

  function applyHostStyle(host) {
    for (const [k, v] of Object.entries(HOST_STYLE)) host.style.setProperty(k, v, 'important');
  }

  function ensureOverlay() {
    if (!isTop) return false;
    if (overlay.host && overlay.host.isConnected && overlay.wrap) return true;
    try {
      // A plain <div> (B20): the page cannot "upgrade" it like a custom element name.
      const host = document.createElement('div');
      host.setAttribute(HOST_ATTR, docId);
      applyHostStyle(host);
      const root = host.attachShadow({ mode: 'closed' });
      try {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(CSS);
        root.adoptedStyleSheets = [sheet];
      } catch {
        const st = document.createElement('style');
        st.textContent = CSS;
        root.appendChild(st);
      }
      const wrap = document.createElement('div');
      wrap.className = 'wrap';
      wrap.innerHTML = `
        <div class="halo"></div>
        <div class="hl hide"></div>
        <div class="bubble hide"></div>
        <div class="cursor">
          <svg width="22" height="26" viewBox="0 0 22 26"><path d="M2 2 L2 21 L7.5 16 L11 24 L14.5 22.5 L11 15 L18.5 15 Z" fill="#7c3aed" stroke="#fff" stroke-width="1.8" stroke-linejoin="round"/></svg>
          <img alt="">
        </div>
        <div class="banner"><img alt=""><span class="dot"></span><span class="label"></span><button type="button" class="btn">Stop</button></div>`;
      root.appendChild(wrap);
      const painter = document.createElement('div');
      painter.className = 'painter';
      root.appendChild(painter);
      wrap.querySelectorAll('img').forEach((i) => { if (AVATAR) i.src = AVATAR; else i.remove(); });
      Object.assign(overlay, {
        host, root, wrap, painter,
        cursor: wrap.querySelector('.cursor'), banner: wrap.querySelector('.banner'),
        bubble: wrap.querySelector('.bubble'), hl: wrap.querySelector('.hl'), pos: null,
      });
      wrap.querySelector('.btn').addEventListener('click', (e) => {
        e.stopPropagation();
        if (!e.isTrusted) return; // B20: the page cannot press Stop for the owner
        send({ type: 'oeb:stop' });
      });
      (document.documentElement || document.body).appendChild(host);
      if (overlay.observer) overlay.observer.disconnect();
      overlay.observer = new MutationObserver(() => {
        if (host.isConnected) applyHostStyle(host);
      });
      overlay.observer.observe(host, { attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
      renderState();
      return true;
    } catch {
      overlay.host = null;
      overlay.wrap = null;
      return false; // the overlay must never block an action
    }
  }

  function send(msg) {
    try { chrome.runtime.sendMessage({ ...msg, docId }).catch(() => {}); } catch { /* extension reloaded */ }
  }

  function renderState() {
    if (!overlay.wrap) return;
    overlay.wrap.classList.toggle('working', overlay.state === 'working');
    overlay.wrap.classList.toggle('paused', overlay.state === 'paused');
    overlay.wrap.classList.toggle('off', overlay.hidden);
    const label = overlay.banner.querySelector('.label');
    if (overlay.state === 'paused') {
      label.textContent = overlay.autoResumeSec > 0
        ? `Tu as la main — Orca External Browser reprendra après ${overlay.autoResumeSec} s sans activité (ou depuis le panneau)`
        : 'Tu as la main — reprise depuis le panneau Orca External Browser';
    } else if (overlay.resumedUntil > Date.now()) label.textContent = 'Orca External Browser reprend la main';
    else label.textContent = overlay.state === 'working' ? 'Orca External Browser travaille…' : 'Onglet piloté par Orca External Browser';
  }

  function setState(state) {
    if (!ensureOverlay()) return;
    overlay.state = state;
    renderState();
  }

  function showBubble(text, x, y) {
    if (!text || !overlay.bubble) return;
    const b = overlay.bubble;
    b.textContent = text;
    b.style.left = Math.min(Math.max(8, x + 30), window.innerWidth - 330) + 'px';
    b.style.top = Math.min(Math.max(8, y + 34), window.innerHeight - 30) + 'px';
    b.classList.remove('hide');
    clearTimeout(overlay.bubbleTimer);
    overlay.bubbleTimer = setTimeout(() => b.classList.add('hide'), 2500);
  }

  function highlight(rect) {
    const h = overlay.hl;
    if (!h) return;
    h.style.left = (rect.x - 3) + 'px';
    h.style.top = (rect.y - 3) + 'px';
    h.style.width = (rect.width + 6) + 'px';
    h.style.height = (rect.height + 6) + 'px';
    h.classList.remove('hide');
    clearTimeout(overlay.hlTimer);
    overlay.hlTimer = setTimeout(() => h.classList.add('hide'), 1500);
  }

  function moveCursor(x, y, ms) {
    const c = overlay.cursor;
    if (!c) return;
    if (!overlay.pos) {
      c.style.setProperty('--move', '0ms');
      c.style.transform = `translate(${window.innerWidth / 2}px, ${Math.min(120, window.innerHeight / 3)}px)`;
      void c.offsetWidth;
    }
    c.style.setProperty('--move', ms + 'ms');
    c.classList.add('show');
    c.style.transform = `translate(${x - 2}px, ${y - 2}px)`;
    overlay.pos = { x, y };
  }

  function avoidBanner(rect) {
    if (!overlay.banner) return;
    overlay.banner.classList.remove('top');
    const b = overlay.banner.getBoundingClientRect();
    const overlaps = !(rect.x > b.right || rect.x + rect.width < b.left || rect.y > b.bottom || rect.y + rect.height < b.top);
    if (overlaps) overlay.banner.classList.add('top');
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // Takeover detection (B11, B67): a trusted click / meaningful keypress that is not ours
  // (no live action token in this frame) = the owner.
  let controlled = false;
  let lastInputAt = 0; // problem 3: owner activity (any trusted input not ours), for browser_resume
  function onActivity(e) {
    if (!controlled || !e.isTrusted || tokens.active()) return;
    lastInputAt = Date.now();
  }
  function onUserInput(e) {
    if (!controlled) return;
    const info = dom.takeoverEvent(e);
    if (!info) return;
    if (tokens.active()) return;
    if (overlay.host && e.composedPath && e.composedPath().includes(overlay.host)) return;
    lastInputAt = Date.now();
    if (overlay.state === 'paused') return;
    if (isTop) setState('paused');
    let origin = '';
    try { origin = location.origin; } catch { /* ignore */ }
    send({ type: 'oeb:takeover', reason: e.type, detail: { ...info, frame: isTop ? 'principale' : 'iframe', origin } });
  }
  window.addEventListener('oeb-open', (e) => {
    if (!tokens.active()) return;
    try { send({ type: 'oeb:open', url: JSON.parse(e.detail).url }); } catch { /* ignore */ }
  });
  // Delivery check for clicks routed into frames (B14).
  let clickSeq = 0;
  window.addEventListener('click', (e) => { if (e.isTrusted) clickSeq++; }, true);
  window.addEventListener('pointerdown', onUserInput, true);
  window.addEventListener('keydown', onUserInput, true);
  for (const t of ['pointermove', 'wheel', 'pointerup', 'input']) window.addEventListener(t, onActivity, { capture: true, passive: true });

  // Frame tagging (B14): parent posts a nonce to each child frame window.
  let frameTag = null;
  window.addEventListener('message', (e) => {
    const d = e.data;
    if (d && typeof d === 'object' && d.__oebFrameTag && typeof d.__oebFrameTag === 'string' && e.source === window.parent) {
      frameTag = d.__oebFrameTag;
    }
  });

  function frameElements() {
    return Array.from(document.querySelectorAll('iframe, frame'));
  }

  // Order of frames as numbered by the snapshot: document order, flat tree. We
  // re-run a light walk so indices match snapshot-core's frameCounter.
  function snapshotFrameOrder() {
    const last = snap.lastFrames();
    if (last.length) return last;
    const out = [];
    const walk = (node) => {
      if (node.nodeType !== 1 && node.nodeType !== 9 && node.nodeType !== 11) return;
      if (node.nodeType === 1) {
        const tag = node.tagName.toUpperCase();
        if (tag === 'IFRAME' || tag === 'FRAME') { out.push(node); return; }
      }
      for (const c of snap.childrenOf(node)) walk(c);
    };
    walk(document);
    return out;
  }

  // ---------------------------------------------------------------- API
  const K = {
    version: VERSION,
    docId,
    isTop,

    info() {
      return {
        docId, isTop, url: location.href, title: document.title, contentType: document.contentType,
        readyState: document.readyState, viewport: { w: window.innerWidth, h: window.innerHeight }, dpr: window.devicePixelRatio || 1,
        frameset: !!(document.body && document.body.tagName === 'FRAMESET'),
      };
    },

    setControlled(on) {
      controlled = !!on;
      return true;
    },

    snapshot({ root, interactive = false } = {}) {
      const start = root ? el$(root) : document;
      const r = snap.snapshotLines(start, { interactive });
      let special = null;
      const ct = document.contentType || '';
      if (/pdf/i.test(ct)) special = 'document PDF : son texte n\'est pas lisible ici, utilisez browser_screenshot';
      else if (/^image\//i.test(ct)) {
        const img = document.querySelector('img');
        special = `document image ${ct}${img ? ` (${img.naturalWidth}×${img.naturalHeight})` : ''}`;
      } else if (!r.lines.length && document.body && document.body.tagName === 'FRAMESET') special = 'page en frames';
      return { docId, lines: r.lines, modals: r.modals, frames: r.frames, truncated: r.truncated, title: document.title, url: location.href, contentType: ct, special };
    },

    /** B14: tag child frames with nonce-index so the SW can map extension frameIds. */
    tagChildFrames(nonce) {
      const frames = snapshotFrameOrder();
      frames.forEach((f, i) => {
        try { f.contentWindow && f.contentWindow.postMessage({ __oebFrameTag: `${nonce}:${docId}:${i}` }, '*'); } catch { /* ignore */ }
      });
      return { docId, count: frames.length };
    },

    clickProbe() {
      return clickSeq;
    },

    getFrameTag() {
      return frameTag;
    },

    /** Rect of the i-th frame element (snapshot order), content box, in this frame's viewport. */
    frameRect(index) {
      const f = snapshotFrameOrder()[index];
      if (!f) throw new Error('Frame introuvable (page modifiée ?) : refaites browser_snapshot.');
      const r = f.getBoundingClientRect();
      return { x: r.left + f.clientLeft, y: r.top + f.clientTop, width: f.clientWidth, height: f.clientHeight };
    },

    showOverlay({ state = 'idle', enabled = true, autoResumeSec } = {}) {
      controlled = true;
      if (Number.isFinite(autoResumeSec)) overlay.autoResumeSec = autoResumeSec;
      overlay.enabled = enabled;
      overlay.hidden = false;
      if (isTop) setState(state);
      return true;
    },

    hideOverlay() {
      controlled = false;
      if (overlay.observer) overlay.observer.disconnect();
      if (overlay.host) overlay.host.remove();
      overlay.host = null;
      overlay.wrap = null;
      overlay.pos = null;
      return true;
    },

    setOverlayHidden(hidden) {
      overlay.hidden = !!hidden;
      renderState();
      return true;
    },

    /** B13: keep the compositor producing frames while a background capture waits. */
    keepPainting(on) {
      if (!isTop) return false;
      if (!ensureOverlay() || !overlay.painter) return false;
      if (overlay.paintAnim) { overlay.paintAnim.cancel(); overlay.paintAnim = null; }
      if (on) overlay.paintAnim = overlay.painter.animate([{ opacity: 0.01 }, { opacity: 0.02 }], { duration: 100, iterations: Infinity, direction: 'alternate' });
      return true;
    },

    /** Also used as a heartbeat (same id) while a long action runs (B67). */
    actionBegin(id, ttl = 30000) {
      tokens.begin(id, ttl);
      try { document.documentElement.setAttribute('data-oeb-acting', ''); } catch { /* ignore */ }
      return true;
    },

    actionEnd(id) {
      tokens.end(id);
      if (!tokens.pending()) setTimeout(() => { if (!tokens.pending()) try { document.documentElement.removeAttribute('data-oeb-acting'); } catch { /* ignore */ } }, 300);
      if (isTop && overlay.wrap) {
        overlay.wrap.classList.remove('acting');
        if (!tokens.pending() && overlay.state === 'working') setState('idle');
      }
      return true;
    },

    /**
     * Locate `ref` for an input action in this frame: scroll into view, hit test,
     * new-tab detection, optional editability check. Coordinates are frame-local.
     */
    locate(ref, { expectedDoc, requireEditable = false } = {}) {
      let el = el$(ref, expectedDoc);
      if (requireEditable) {
        const chk = dom.editableCheck(el, ref);
        if (!chk.ok) return { error: { code: chk.code, message: chk.message } };
      }
      const vw = window.innerWidth, vh = window.innerHeight;
      if (!vw || !vh) return { error: { code: 'no_viewport', message: 'La fenêtre du navigateur est réduite ou sans taille : impossible de viser un élément (essayez plus tard).' } };
      const aim = (target) => {
        target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        const rect = localRect(target);
        const x = Math.round(Math.min(Math.max(rect.x + rect.width / 2, 1), vw - 2));
        const y = Math.round(Math.min(Math.max(rect.y + rect.height / 2, 1), vh - 2));
        const hitEl = rect.width === 0 && rect.height === 0 ? null : deepElementFromPoint(x, y);
        return { rect, x, y, hitEl, hit: !!hitEl && dom.coverAcceptable(target, hitEl, visibleText) };
      };
      const original = describe(el);
      let a = aim(el);
      let retargeted;
      if (!a.hit && !requireEditable) {
        // Problem 2: hidden ARIA option -> its visible twin (.ant-select-item-option).
        const twin = visibleTwin(el);
        if (twin) {
          const b = aim(twin);
          if (b.hit || (a.rect.width === 0 && a.rect.height === 0)) { el = twin; a = b; retargeted = describe(twin); }
        }
      }
      if (a.rect.width === 0 && a.rect.height === 0) return { error: { code: 'no_size', message: `Élément ${ref} sans taille (masqué ?). S'il s'agit d'une option de liste virtuelle, faites défiler la liste puis refaites browser_snapshot.` } };
      const type = el.tagName === 'INPUT' ? String(el.getAttribute('type') || 'text').toLowerCase() : null;
      return {
        x: a.x, y: a.y, rect: a.rect, hit: a.hit, cover: a.hit ? null : describe(a.hitEl), element: retargeted ? `${original} → ${retargeted}` : original,
        retargeted, targetRef: snap.refFor(el), newContext: dom.opensNewContext(el), isFile: type === 'file', tag: el.tagName, type,
      };
    },

    /**
     * Problem 1: find elements by CSS selector or visible text in this frame. Returns the
     * matches (visible ones only, document order) as refs usable by the other actions.
     */
    findTarget({ selector, text, exact = false, limit = 50 } = {}) {
      let els = [];
      if (selector) {
        try { els = Array.from(document.querySelectorAll(selector)); } catch (e) {
          return { error: { code: 'bad_selector', message: `Sélecteur CSS invalide : ${selector}` } };
        }
      } else if (text) {
        els = dom.findByText(document, text, { exact, textOf: (n) => visibleText(n), isVisible, children: (n) => snap.childrenOf(n) });
        // innerText of an element includes its descendants: keep innermost matches only.
        els = els.filter((e) => !els.some((o) => o !== e && composedContains(e, o)));
        if (!els.length) {
          // Icon buttons: aria-label / title / value.
          els = Array.from(document.querySelectorAll('[aria-label], [title], input[type=button], input[type=submit]'))
            .filter((e) => dom.textMatches(e.getAttribute('aria-label') || e.getAttribute('title') || e.value || '', text, exact));
        }
      }
      const out = [];
      for (const el of els) {
        if (el.nodeType !== 1 || (el.hasAttribute && el.hasAttribute(HOST_ATTR))) continue;
        if (!isVisible(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) continue;
        out.push({ ref: snap.refFor(el), element: describe(el) });
        if (out.length >= limit) break;
      }
      return { docId, matches: out };
    },

    /** Problem 1: element at viewport point (x/y click). */
    refAt(x, y) {
      const vw = window.innerWidth, vh = window.innerHeight;
      if (x < 0 || y < 0 || x >= vw || y >= vh) return { error: { code: 'out_of_viewport', message: `Point (${x}, ${y}) hors de la zone visible (${vw}×${vh}).` } };
      const el = deepElementFromPoint(x, y);
      if (!el) return { error: { code: 'not_found', message: `Aucun élément au point (${x}, ${y}).` } };
      const type = el.tagName === 'INPUT' ? String(el.getAttribute('type') || 'text').toLowerCase() : null;
      return { docId, ref: snap.refFor(el), element: describe(el), rect: localRect(el), newContext: dom.opensNewContext(el), isFile: type === 'file' };
    },

    /** browser_wait_for: does a selector / ref match a visible element here? */
    probe({ selector, ref } = {}) {
      let el = null;
      if (ref) el = snap.resolve(ref);
      else if (selector) {
        try { el = Array.from(document.querySelectorAll(selector)).find((e) => isVisible(e) && (() => { const r = e.getBoundingClientRect(); return r.width > 0 || r.height > 0; })()) || null; } catch {
          return { error: { code: 'bad_selector', message: `Sélecteur CSS invalide : ${selector}` } };
        }
      }
      if (!el || !isVisible(el)) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 || r.height > 0;
    },

    /** Problem 3: last trusted owner input seen in this frame (ms epoch, 0 = none). */
    activity() {
      return { lastInputAt };
    },

    /** Top frame: animate cursor/highlight/bubble at top-level coordinates. */
    async pointer({ x, y, rect, label = '', animate = true, visible = false, maxMoveMs = 250 } = {}) {
      if (!isTop) return true;
      if (!overlay.enabled || !ensureOverlay()) return true;
      overlay.wrap.classList.add('acting');
      setState('working');
      avoidBanner(rect || { x, y, width: 1, height: 1 });
      const from = overlay.pos;
      const dist = from ? Math.hypot(from.x - x, from.y - y) : 400;
      const ms = animate && visible ? Math.round(Math.min(maxMoveMs, 80 + dist / 4)) : 0;
      if (rect) highlight(rect);
      moveCursor(x, y, ms);
      overlay.lastLabel = label;
      showBubble(label, x, y);
      if (ms) await sleep(ms);
      return true;
    },

    clickEffect(x, y) {
      if (!isTop || !overlay.enabled || !overlay.wrap) return true;
      const r = document.createElement('div');
      r.className = 'ripple';
      r.style.left = x + 'px';
      r.style.top = y + 'px';
      overlay.wrap.appendChild(r);
      setTimeout(() => r.remove(), 500);
      return true;
    },

    working(label) {
      if (!isTop || !overlay.enabled) return true;
      setState('working');
      if (label) showBubble(label, overlay.pos ? overlay.pos.x : window.innerWidth / 2 - 100, overlay.pos ? overlay.pos.y : 40);
      return true;
    },

    setPaused(paused, { autoResumeSec, resumed = false } = {}) {
      if (Number.isFinite(autoResumeSec)) overlay.autoResumeSec = autoResumeSec;
      if (!paused) lastInputAt = 0;
      if (!isTop) return true;
      if (!paused && resumed) {
        // Problem 3: tell the owner that Orca External Browser has the tab again.
        overlay.resumedUntil = Date.now() + 4000;
        clearTimeout(overlay.resumedTimer);
        overlay.resumedTimer = setTimeout(() => renderState(), 4100);
      }
      setState(paused ? 'paused' : 'idle');
      return true;
    },

    /**
     * Capture mode (B45): show the last action only if it belongs to this document.
     */
    captureOverlay({ on = true, last = null, fullPage = false } = {}) {
      if (!isTop) return true;
      if (!on) {
        if (overlay.wrap) {
          overlay.wrap.classList.remove('capture', 'full');
          overlay.hl.classList.add('hide');
          overlay.bubble.classList.add('hide');
        }
        return true;
      }
      overlay.hidden = false;
      if (!ensureOverlay()) return false;
      overlay.wrap.classList.add('capture');
      overlay.wrap.classList.toggle('full', !!fullPage);
      overlay.wrap.classList.remove('acting');
      renderState();
      if (last && last.docId !== docId) last = null;
      if (!last) {
        overlay.hl.classList.add('hide');
        overlay.bubble.classList.add('hide');
        return { cursor: overlay.pos };
      }
      let { x, y } = last;
      if (last.ref) {
        const el = snap.resolve(last.ref);
        if (el) {
          const r = localRect(el);
          const inView = r.width > 0 && r.y + r.height > 0 && r.y < window.innerHeight && r.x + r.width > 0 && r.x < window.innerWidth;
          if (inView) {
            highlight(r);
            clearTimeout(overlay.hlTimer);
            x = Math.round(Math.min(Math.max(r.x + r.width / 2, 1), window.innerWidth - 2));
            y = Math.round(Math.min(Math.max(r.y + r.height / 2, 1), window.innerHeight - 2));
          }
        }
      }
      const c = overlay.cursor;
      c.style.setProperty('--move', '0ms');
      c.classList.add('show');
      c.style.transform = `translate(${x - 2}px, ${y - 2}px)`;
      overlay.pos = { x, y };
      if (last.label) {
        showBubble(last.label, x, y);
        clearTimeout(overlay.bubbleTimer);
      }
      void overlay.wrap.offsetWidth;
      return { cursor: { x, y } };
    },

    /**
     * B02/B03: focus an editable target and report its state. mode 'type' refuses
     * non-editable elements; mode 'key' only needs focus.
     */
    focusField(ref, { expectedDoc, clear = true, mode = 'type' } = {}) {
      let el = el$(ref, expectedDoc);
      let kind = 'other';
      if (mode === 'type') {
        const chk = dom.editableCheck(el, ref);
        if (!chk.ok) return { error: { code: chk.code, message: chk.message } };
        el = chk.el;
        kind = chk.kind;
      }
      const doc = el.ownerDocument;
      try { doc.getSelection().removeAllRanges(); } catch { /* ignore */ }
      el.focus({ preventScroll: true });
      const active = deepActiveElement(doc);
      const focused = active === el || composedContains(el, active);
      if (!focused) return { error: { code: 'focus_failed', message: `Impossible de donner le focus à ${ref} (${describe(el)}).` } };
      let before = null, caretAtEnd = true, maxLength = null, type = null;
      if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
        if (mode === 'type') kind = el.tagName === 'TEXTAREA' ? 'textarea' : 'input';
        type = el.tagName === 'INPUT' ? String(el.getAttribute('type') || 'text').toLowerCase() : 'textarea';
        before = String(el.value);
        maxLength = el.maxLength >= 0 ? el.maxLength : null;
        let selectable = true;
        try { void el.selectionStart; if (el.selectionStart == null) selectable = false; } catch { selectable = false; }
        if (clear) {
          try { el.select(); } catch { /* ignore */ }
        } else if (selectable) {
          try { el.setSelectionRange(el.value.length, el.value.length); } catch { /* ignore */ }
        }
        try {
          caretAtEnd = clear || (el.selectionStart != null && el.selectionStart === el.value.length && el.selectionEnd === el.value.length);
        } catch { caretAtEnd = false; }
      } else if (el.isContentEditable || (mode === 'type' && kind === 'contenteditable')) {
        before = el.innerText;
        const sel = doc.getSelection();
        const range = doc.createRange();
        range.selectNodeContents(el);
        if (!clear) range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      // Observe trusted input events (CDP insertText) and cancellations.
      const st = { trusted: false, prevented: false };
      const onBI = (e) => { if (e.isTrusted) { st.trusted = true; setTimeout(() => { if (e.defaultPrevented) st.prevented = true; }, 0); } };
      const onIn = (e) => { if (e.isTrusted) st.trusted = true; };
      el.addEventListener('beforeinput', onBI, true);
      el.addEventListener('input', onIn, true);
      K._fieldWatch = { el, st, off: () => { el.removeEventListener('beforeinput', onBI, true); el.removeEventListener('input', onIn, true); } };
      return { kind, type, before, caretAtEnd, maxLength, focused: true, element: describe(el) };
    },

    /** Value + observed events since focusField. */
    fieldState(ref) {
      const w = K._fieldWatch;
      const el = w ? w.el : el$(ref);
      const value = (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') ? String(el.value) : el.innerText;
      const res = { value, trusted: w ? w.st.trusted : false, prevented: w ? w.st.prevented : false, badInput: !!(el.validity && el.validity.badInput) };
      return res;
    },

    endFieldWatch() {
      if (K._fieldWatch) { K._fieldWatch.off(); K._fieldWatch = null; }
      return true;
    },

    /** DOM fallback (B03): write the expected value, respecting maxlength; report back. */
    domFill(ref, expected) {
      const w = K._fieldWatch;
      const el = w ? w.el : el$(ref);
      el.focus({ preventScroll: true });
      if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
        let v = expected;
        if (el.maxLength >= 0 && v.length > el.maxLength) v = v.slice(0, el.maxLength);
        const proto = el.tagName === 'INPUT' ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
        el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: v }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { value: String(el.value), badInput: !!(el.validity && el.validity.badInput) };
      }
      const doc = el.ownerDocument;
      const sel = doc.getSelection();
      const range = doc.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
      doc.execCommand('insertText', false, expected);
      return { value: el.innerText, badInput: false };
    },

    restoreValue(ref, before) {
      const w = K._fieldWatch;
      const el = w ? w.el : el$(ref);
      if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
        const proto = el.tagName === 'INPUT' ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, before);
        el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true }));
      }
      return true;
    },

    domClick(ref) {
      const el = el$(ref);
      el.focus?.({ preventScroll: true });
      const opts = { bubbles: true, cancelable: true, composed: true, view: window };
      el.dispatchEvent(new PointerEvent('pointerdown', opts));
      el.dispatchEvent(new MouseEvent('mousedown', opts));
      el.dispatchEvent(new PointerEvent('pointerup', opts));
      el.dispatchEvent(new MouseEvent('mouseup', opts));
      el.click();
      return true;
    },

    domHover(ref) {
      const el = el$(ref);
      const opts = { bubbles: true, cancelable: true, composed: true, view: window };
      el.dispatchEvent(new PointerEvent('pointerover', opts));
      el.dispatchEvent(new MouseEvent('mouseover', opts));
      el.dispatchEvent(new MouseEvent('mouseenter', { ...opts, bubbles: false }));
      el.dispatchEvent(new MouseEvent('mousemove', opts));
      return true;
    },

    /** Synthetic key press (DOM mode). `k` is the parsed key from the SW. */
    domKey(k, ref) {
      const el = ref ? el$(ref) : (deepActiveElement(document) || document.body);
      if (ref) el.focus({ preventScroll: true });
      const init = {
        key: k.key, code: k.code, keyCode: k.vk, bubbles: true, cancelable: true, composed: true,
        ctrlKey: !!(k.modifiers & 2), altKey: !!(k.modifiers & 1), shiftKey: !!(k.modifiers & 8), metaKey: !!(k.modifiers & 4),
      };
      const go = el.dispatchEvent(new KeyboardEvent('keydown', init));
      if (go && k.text && k.key !== 'Enter' && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) {
        el.setRangeText(k.text, el.selectionStart, el.selectionEnd, 'end');
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: k.text }));
      }
      if (go && k.key === 'Enter' && el.tagName !== 'TEXTAREA') {
        const form = el.form || (el.closest && el.closest('form'));
        if (form) form.requestSubmit ? form.requestSubmit() : form.submit();
      }
      if (go && init.ctrlKey && k.key.toLowerCase() === 'a' && el.select) el.select();
      el.dispatchEvent(new KeyboardEvent('keyup', init));
      return true;
    },

    /** Submit the field's form (textarea/contenteditable submit, B48). */
    domSubmit(ref) {
      const el = el$(ref);
      const form = el.form || el.closest('form');
      if (!form) return false;
      if (form.requestSubmit) form.requestSubmit(); else form.submit();
      return true;
    },

    fieldInfo(ref) {
      const el = el$(ref);
      return { tag: el.tagName, newContextOnSubmit: dom.formOpensNewContext(el), hasForm: !!(el.form || el.closest('form')) };
    },

    selectOption(ref, values, { expectedDoc } = {}) {
      const el = el$(ref, expectedDoc);
      const plan = dom.selectPlan(el, values, ref);
      if (plan.error) return { error: plan.error };
      const r = dom.applySelect(el, plan);
      if (r.changed) {
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
      return { changed: r.changed, selected: r.selected };
    },

    scroll({ ref, direction = 'down', amount = 0.8, expectedDoc } = {}) {
      const vert = direction === 'down' || direction === 'up';
      const sign = direction === 'down' || direction === 'right' ? 1 : -1;
      let target = null;
      let isWindow = false;
      if (ref) {
        const el = el$(ref, expectedDoc);
        if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
          let win = null;
          try { win = el.contentWindow && el.contentWindow.document && el.contentWindow; } catch { win = null; }
          if (!win) {
            const r = localRect(el);
            return { needsWheel: true, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
          }
          const before = win.scrollY;
          const px = amount > 5 ? amount : Math.round(win.innerHeight * amount);
          win.scrollBy(vert ? { top: sign * px, behavior: 'instant' } : { left: sign * px, behavior: 'instant' });
          return { scrolled: 'iframe', moved: Math.round(win.scrollY - before), scrollTop: Math.round(win.scrollY) };
        }
        target = dom.findScroller(el, (n) => getComputedStyle(n));
        if (!target) isWindow = true;
      } else isWindow = true;
      const s = isWindow ? (document.scrollingElement || document.documentElement) : target;
      const size = vert ? (isWindow ? window.innerHeight : target.clientHeight) : (isWindow ? window.innerWidth : target.clientWidth);
      const px = amount > 5 ? amount : Math.round(size * amount);
      const beforeTop = s.scrollTop, beforeLeft = s.scrollLeft;
      const opts = vert ? { top: sign * px, behavior: 'instant' } : { left: sign * px, behavior: 'instant' };
      if (isWindow) window.scrollBy(opts); else target.scrollBy(opts);
      const moved = vert ? s.scrollTop - beforeTop : s.scrollLeft - beforeLeft;
      return {
        scrolled: isWindow ? 'page' : describe(target), moved: Math.round(moved),
        scrollTop: Math.round(s.scrollTop), scrollLeft: Math.round(s.scrollLeft), scrollHeight: s.scrollHeight, clientHeight: s.clientHeight,
        warning: moved === 0 ? (isWindow && ref ? `Aucun conteneur défilable autour de ${ref} : c'est la page qui a été visée, sans effet (bord atteint ?).` : 'Rien n\'a défilé (bord atteint ou zone non défilable).') : undefined,
      };
    },

    getText({ ref, maxChars = 20000 } = {}) {
      const el = ref ? el$(ref) : (document.body && document.body.tagName !== 'FRAMESET' ? document.body : document.documentElement);
      if (ref && (el.tagName === 'IFRAME' || el.tagName === 'FRAME')) {
        try {
          const d = el.contentDocument;
          if (d && d.body) return K._text(d.body.innerText || '', maxChars);
        } catch { /* cross-origin */ }
        return { frameIndex: snapshotFrameOrder().indexOf(el) };
      }
      return K._text(el ? (el.innerText || el.textContent || '') : '', maxChars);
    },

    _text(t, maxChars) {
      return { text: t.slice(0, maxChars), truncated: t.length > maxChars, total: t.length };
    },

    /** B30: cleaned clone; styles/scripts replaced by a placeholder unless asked. */
    getHtml({ ref, maxChars = 20000, includeStyles = false, includeScripts = false } = {}) {
      const el = ref ? el$(ref) : document.documentElement;
      if (!el) return K._text('', maxChars);
      const clone = el.cloneNode(true);
      const all = clone.querySelectorAll ? clone.querySelectorAll('*') : [];
      for (const n of all) {
        if (n.hasAttribute(HOST_ATTR)) { n.remove(); continue; }
        const t = n.tagName;
        if (!includeStyles && t === 'STYLE') n.textContent = `/* ${n.textContent.length} caractères omis */`;
        if (!includeScripts && t === 'SCRIPT' && n.textContent) n.textContent = `/* ${n.textContent.length} caractères omis */`;
      }
      return K._text(clone.outerHTML, maxChars);
    },

    hasText(text) {
      const body = document.body;
      if (!body) return false;
      if ((body.innerText || '').includes(text)) return true;
      return false;
    },

    textGoneCheck(text) {
      return !K.hasText(text);
    },
  };

  globalThis.__oeb = K;
})();
