// Orca External Browser — pure helpers shared by the service worker (ES module).
// No chrome.* here: everything is unit-tested in Node (bridge/test/util.test.js).

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Error meant for the agent (French message, stable code, optional data). */
export class UserError extends Error {
  constructor(message, code = 'error', data = undefined) {
    super(message);
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

/** Race a promise against a timer. The rejection carries `timeout: true`. */
export function withTimeout(p, ms, what) {
  let t;
  return Promise.race([
    Promise.resolve(p).finally(() => clearTimeout(t)),
    new Promise((_, rej) => {
      t = setTimeout(() => rej(Object.assign(new UserError(`Délai dépassé (${ms} ms) : ${what}`, 'timeout'), { timeout: true })), ms);
    }),
  ]);
}

/**
 * Per-key FIFO lock (B10). run(key, fn) waits for the previous holder of `key`.
 * maxQueue bounds the number of waiters (the bridge deadline counts the wait).
 */
export function createLock({ maxQueue = 8 } = {}) {
  const tails = new Map();
  const depth = new Map();
  return {
    depth: (key) => depth.get(key) || 0,
    async run(key, fn) {
      const d = depth.get(key) || 0;
      if (d >= maxQueue) throw new UserError(`Onglet ${key} occupé : ${d} actions déjà en attente.`, 'busy');
      depth.set(key, d + 1);
      const prev = tails.get(key) || Promise.resolve();
      const run = prev.then(() => fn());
      const tail = run.then(() => {}, () => {});
      tails.set(key, tail);
      try {
        return await run;
      } finally {
        const n = (depth.get(key) || 1) - 1;
        if (n <= 0) depth.delete(key); else depth.set(key, n);
        if (tails.get(key) === tail) tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
      }
    },
  };
}

// ---------------------------------------------------------------- keyboard (B35)
const NAMED = {
  enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', vk: 9 },
  escape: { key: 'Escape', code: 'Escape', vk: 27 },
  esc: { key: 'Escape', code: 'Escape', vk: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  delete: { key: 'Delete', code: 'Delete', vk: 46 },
  del: { key: 'Delete', code: 'Delete', vk: 46 },
  insert: { key: 'Insert', code: 'Insert', vk: 45 },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  up: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  down: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  right: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  home: { key: 'Home', code: 'Home', vk: 36 },
  end: { key: 'End', code: 'End', vk: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', vk: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  shift: { key: 'Shift', code: 'ShiftLeft', vk: 16, modifierBit: 8 },
  control: { key: 'Control', code: 'ControlLeft', vk: 17, modifierBit: 2 },
  ctrl: { key: 'Control', code: 'ControlLeft', vk: 17, modifierBit: 2 },
  alt: { key: 'Alt', code: 'AltLeft', vk: 18, modifierBit: 1 },
  meta: { key: 'Meta', code: 'MetaLeft', vk: 91, modifierBit: 4 },
};
for (let i = 1; i <= 12; i++) NAMED['f' + i] = { key: 'F' + i, code: 'F' + i, vk: 111 + i };

// US layout: unshifted char -> [code, vk, shifted char]
const US = {
  '`': ['Backquote', 192, '~'], '-': ['Minus', 189, '_'], '=': ['Equal', 187, '+'], '[': ['BracketLeft', 219, '{'],
  ']': ['BracketRight', 221, '}'], '\\': ['Backslash', 220, '|'], ';': ['Semicolon', 186, ':'], "'": ['Quote', 222, '"'],
  ',': ['Comma', 188, '<'], '.': ['Period', 190, '>'], '/': ['Slash', 191, '?'], ' ': ['Space', 32, ' '],
};
const DIGIT_SHIFT = ')!@#$%^&*(';
const SHIFTED = {};
for (const [base, [code, vk, sh]] of Object.entries(US)) SHIFTED[sh] = { base, code, vk };
for (let d = 0; d <= 9; d++) SHIFTED[DIGIT_SHIFT[d]] = { base: String(d), code: 'Digit' + d, vk: 48 + d };

const MODIFIER_NAMES = { shift: 8, control: 2, ctrl: 2, alt: 1, meta: 4, cmd: 4, command: 4 };

export const KEY_NAMES = ['Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'Insert', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'Home', 'End', 'PageUp', 'PageDown', 'Space', 'Shift', 'Control', 'Alt', 'Meta', 'F1…F12', 'un caractère (a, Z, 1, /, …)'];

/** Parse 'Control+Shift+a', 'Enter', '/', 'Shift'... into a CDP key description. */
export function parseKey(combo) {
  if (typeof combo !== 'string' || combo === '') throw new UserError('Touche vide : précisez une touche (ex. Enter, a, Control+a).', 'bad_key');
  let parts;
  if (combo === '+') parts = ['+'];
  else if (combo.endsWith('++')) parts = [...combo.slice(0, -2).split('+'), '+'];
  else parts = combo.split('+');
  if (parts.some((p) => p === '')) throw new UserError(`Combinaison invalide : « ${combo} ».`, 'bad_key');
  const keyName = parts.pop();
  let modifiers = 0;
  for (const p of parts) {
    const bit = MODIFIER_NAMES[p.toLowerCase()];
    if (!bit) throw new UserError(`Modificateur inconnu : ${p} (Shift, Control, Alt, Meta).`, 'bad_key');
    modifiers |= bit;
  }
  const named = NAMED[keyName.toLowerCase()];
  let def;
  if (named) {
    def = { key: named.key, code: named.code, vk: named.vk, text: named.text };
    if (named.modifierBit) modifiers |= named.modifierBit;
  } else if ([...keyName].length === 1) {
    let ch = keyName;
    if (/^[a-z]$/i.test(ch)) {
      const up = ch.toUpperCase();
      if (ch === up) modifiers |= 8; // 'A' means Shift+a
      def = { key: ch, code: 'Key' + up, vk: up.charCodeAt(0), text: ch };
    } else if (/^[0-9]$/.test(ch)) {
      def = { key: ch, code: 'Digit' + ch, vk: ch.charCodeAt(0), text: ch };
    } else if (US[ch]) {
      def = { key: ch, code: US[ch][0], vk: US[ch][1], text: ch };
    } else if (SHIFTED[ch]) {
      modifiers |= 8;
      def = { key: ch, code: SHIFTED[ch].code, vk: SHIFTED[ch].vk, text: ch };
    } else {
      def = { key: ch, code: '', vk: 0, text: ch }; // accented / non-US char: text only
    }
    // Apply Shift to the produced character.
    if ((modifiers & 8) && def.text) {
      if (/^[a-z]$/.test(def.text)) def.text = def.key = def.text.toUpperCase();
      else if (/^[0-9]$/.test(def.text)) def.text = def.key = DIGIT_SHIFT[Number(def.text)];
      else if (US[def.text]) def.text = def.key = US[def.text][2];
    }
  } else {
    throw new UserError(`Touche inconnue : « ${keyName} ». Touches possibles : ${KEY_NAMES.join(', ')}.`, 'bad_key');
  }
  // Control/Alt/Meta combos produce no text (shortcuts).
  const text = modifiers & (1 | 2 | 4) ? undefined : def.text;
  return { key: def.key, code: def.code, vk: def.vk, text, modifiers };
}

// ---------------------------------------------------------------- URL policy (B19, B62)
function ipv4ToInt(ip) {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3];
}

function inV4(ip, base, bits) {
  const a = ipv4ToInt(ip), b = ipv4ToInt(base);
  if (a == null || b == null) return false;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return ((a & mask) >>> 0) === ((b & mask) >>> 0);
}

const V4_PRIVATE = [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.168.0.0', 16], ['192.0.0.0', 24], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]];

/** True for loopback, LAN, link-local, CGNAT/Tailscale, multicast and local-only names. */
export function isPrivateHost(hostname) {
  let h = String(hostname || '').toLowerCase().replace(/\.$/, '');
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') ||
      h.endsWith('.home.arpa') || h.endsWith('.lan') || h.endsWith('.intranet')) return true;
  if (/^\d+$/.test(h)) return true; // decimal IP form (http://2130706433/)
  if (/^[\d.]+$/.test(h)) return V4_PRIVATE.some(([b, n]) => inV4(h, b, n));
  if (h.includes(':')) {
    if (h === '::1' || h === '::') return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h);
    if (mapped) return isPrivateHost(mapped[1]);
    if (/^::ffff:/.test(h)) return true;
    const first = parseInt(h.split(':')[0] || '0', 16);
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10
    if ((first & 0xff00) === 0xff00) return true; // multicast
    return false;
  }
  return false;
}

export function hostOf(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}

export function siteMatches(host, site) {
  host = String(host).toLowerCase().replace(/^www\./, '');
  site = String(site).toLowerCase().replace(/^www\./, '');
  return host === site || host.endsWith('.' + site);
}

/** Check a destination URL. Throws UserError. */
export function checkUrlPolicy(url, { pausedSites = [], allowPrivateNetwork = false } = {}) {
  let u;
  try { u = new URL(url); } catch { throw new UserError(`URL invalide : ${url}`, 'bad_url'); }
  if (!['http:', 'https:'].includes(u.protocol)) {
    throw new UserError(`Schéma non autorisé : ${u.protocol} (http et https uniquement).`, 'bad_url');
  }
  if (!allowPrivateNetwork && isPrivateHost(u.hostname)) {
    throw new UserError(`Destination refusée : ${u.hostname} est une adresse locale ou privée (réseau local, loopback, Tailscale). ` +
      'Activez "allowPrivateNetwork" dans la config du bridge si c\'est voulu.', 'private_network');
  }
  const p = pausedSites.find((s) => siteMatches(u.hostname, s));
  if (p) throw new UserError(`Le site ${p} est en pause dans Orca External Browser (panneau) : action refusée.`, 'site_paused');
  return u;
}

/** Keep origin + path; hide query and fragment (B52). */
export function safeUrl(url) {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname.length > 60 ? u.pathname.slice(0, 59) + '…' : u.pathname}${u.search ? '?…' : ''}${u.hash ? '#…' : ''}`;
  } catch {
    return String(url).slice(0, 60);
  }
}

/** One-line summary of a call for the panel log, without secrets (B52). */
export function summarize(method, p = {}) {
  const parts = [];
  if (p.tabId != null) parts.push(`#${p.tabId}`);
  if (p.url) parts.push(safeUrl(p.url));
  if (p.ref) parts.push(p.element ? `${p.ref} (${String(p.element).slice(0, 40)})` : p.ref);
  if (typeof p.selector === 'string') parts.push(`« ${p.selector.slice(0, 60)} »`);
  if (Number.isFinite(p.x) && Number.isFinite(p.y)) parts.push(`@(${Math.round(p.x)}, ${Math.round(p.y)})`);
  if (Array.isArray(p.fields)) parts.push(`(${p.fields.length} champ(s))`);
  if (p.key) parts.push(String(p.key).slice(0, 20));
  if (typeof p.text === 'string') parts.push(`(${p.text.length} car.)`);
  if (typeof p.expression === 'string') parts.push(`« ${p.expression.replace(/\s+/g, ' ').slice(0, 80)}${p.expression.length > 80 ? '…' : ''} »`);
  if (Array.isArray(p.values)) parts.push(`(${p.values.length} valeur(s))`);
  return method + (parts.length ? ' ' + parts.join(' ') : '');
}

export const BROWSER_KINDS = {
  neon: 'Opera Neon', opera: 'Opera One', operagx: 'Opera GX', edge: 'Microsoft Edge',
  brave: 'Brave', chrome: 'Google Chrome', chromium: 'le navigateur',
};

/**
 * Browser identity (B32, B66, B68). Opera One and Opera Neon share the same reduced
 * user agent (… OPR/140.0.0.0), so the Client Hints brands decide: « Opera Neon »,
 * « Opera GX », or plain « Opera » (Opera One). `override` is the per-install choice
 * from the panel ('auto' or a key of BROWSER_KINDS), for a browser the brands get wrong.
 */
export function detectBrowser({ ua = '', brands = [], override = 'auto' } = {}) {
  if (override && override !== 'auto' && BROWSER_KINDS[override]) {
    return { kind: override, label: BROWSER_KINDS[override], how: 'panel' };
  }
  const names = (brands || []).map((b) => String(typeof b === 'string' ? b.split('/')[0] : (b && b.brand) || ''));
  const has = (re) => names.some((n) => re.test(n));
  const pick = (kind, how) => ({ kind, label: BROWSER_KINDS[kind], how });
  if (has(/^Opera Neon$/i)) return pick('neon', 'brand');
  if (has(/^Opera GX$/i)) return pick('operagx', 'brand');
  if (has(/^Opera$/i)) return pick('opera', 'brand');
  return { ...browserFromUA(ua), how: 'ua' };
}

/** Browser identity from the user agent alone (B32, B66), when Client Hints are missing. */
export function browserFromUA(ua = '') {
  if (/\bOPR\//.test(ua)) return { kind: 'neon', label: 'Opera Neon' };
  if (/\bEdg\//.test(ua)) return { kind: 'edge', label: 'Microsoft Edge' };
  if (/\bBrave\b/.test(ua)) return { kind: 'brave', label: 'Brave' };
  if (/\bChrome\//.test(ua)) return { kind: 'chrome', label: 'Google Chrome' };
  return { kind: 'chromium', label: 'le navigateur' };
}

/**
 * Classify a chrome.scripting / chrome.debugger error message (B26, B44).
 * Returns {code, message} with a French message for the agent.
 */
export function classifyAccessError(msg, browserLabel = 'le navigateur') {
  const m = String(msg || '');
  if (/extensions gallery|web store|chromewebstore/i.test(m)) {
    return { code: 'store_blocked', message: 'Page du Web Store : aucune extension ne peut la lire ni y agir (règle de Chromium).' };
  }
  if (/ExtensionsSettings policy|cannot be scripted due to/i.test(m)) {
    return {
      code: 'policy_blocked',
      message: `${browserLabel} interdit aux extensions de lire ou piloter ce site (politique du navigateur, ex. moteurs de recherche dans Opera Neon). ` +
        'Utilisez un autre site, par ex. search.brave.com, www.startpage.com ou www.ecosia.org pour une recherche.',
    };
  }
  if (/showing error page/i.test(m)) return { code: 'error_page', message: "La page affiche une erreur du navigateur (site injoignable, erreur réseau ou HTTP) : rien à lire." };
  if (/Frame with ID \d+ was removed|No frame with id|No tab with id|tab was closed/i.test(m)) {
    return { code: 'tab_gone', message: "L'onglet a été fermé ou a changé de page pendant l'action." };
  }
  if (/about:blank|chrome-extension:\/\//i.test(m)) return { code: 'blank_page', message: 'Page vide : naviguez d\'abord vers une URL http(s).' };
  if (/Cannot access contents of url|chrome:\/\/|opera:\/\/|edge:\/\/|Cannot access a chrome/i.test(m)) {
    return { code: 'internal_page', message: 'Page interne du navigateur ou d\'une autre extension : inaccessible.' };
  }
  return { code: 'browser_error', message: `Erreur du navigateur : ${m}` };
}

/** Expected input format, for value errors (B03). */
export function formatHint(type) {
  return {
    number: 'nombre avec un point décimal (ex. 12.5)', date: 'AAAA-MM-JJ (ex. 2024-12-31)', time: 'HH:MM (ex. 19:30)',
    month: 'AAAA-MM', week: 'AAAA-Www (ex. 2024-W05)', 'datetime-local': 'AAAA-MM-JJTHH:MM', color: '#rrggbb', range: 'nombre',
  }[type] || null;
}

/** Bound a numeric argument (defence in depth, B43). */
export function clampInt(v, min, max, dflt) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, Math.round(n)));
}
