'use strict';
// Links between the bridge and the browser extensions. Several browsers (or
// profiles) can be connected at once (B32): each connection is identified by the
// extension's instanceId and gets a short browser id ("neon", "opera", "chrome", "chrome-2").
//
// Handshake (the shared token never travels on the wire):
//   ext    -> {type:'hello', nonce, version, userAgent, instanceId, browser, browserLabel, extensionId}
//   bridge -> {type:'challenge', nonce: serverNonce, proof: HMAC(token, 'bridge:' + clientNonce)}
//   ext    -> {type:'auth', proof: HMAC(token, 'ext:' + serverNonce)}
//   bridge -> {type:'ready', browserId, policy}
// Then: bridge -> {type:'call', id, method, params}
//       ext    -> {type:'result', id, result} | {type:'error', id, error:{message, code, data}}
//       ext    -> {type:'event', event:'pause'|'resume', tabId, ...} (logged by the bridge)
// Keepalive: {type:'ping'} / {type:'pong'} both ways (keeps the MV3 service worker alive).

const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { resolveProfile } = require('./profiles');

const AUTHED_MAX_MESSAGE = 64 * 1024 * 1024;

function hmac(token, msg) {
  return crypto.createHmac('sha256', token).update(msg).digest('hex');
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

class BridgeError extends Error {
  constructor(message, code, data) {
    super(message);
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

/** One authenticated extension connection. */
class Connection {
  constructor(hub, ws, info, browserId) {
    this.hub = hub;
    this.ws = ws;
    this.info = info;
    this.browserId = browserId;
    this.pending = new Map();
    this.lastSeen = Date.now();
    this.connectedAt = Date.now();
    this.pingTimer = setInterval(() => this.send({ type: 'ping', t: Date.now() }), hub.pingIntervalMs);
    this.pingTimer.unref?.();
  }

  send(obj) {
    try { this.ws.send(JSON.stringify(obj)); return true; } catch { return false; }
  }

  onMessage(msg) {
    this.lastSeen = Date.now();
    if (msg.type === 'ping') { this.send({ type: 'pong' }); return; }
    if (msg.type === 'pong') return;
    if (msg.type === 'event') { this.hub.onEvent(this, msg); return; }
    if (msg.type === 'result' || msg.type === 'error') {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.type === 'result') p.resolve(msg.result);
      else {
        const e = msg.error || {};
        p.reject(new BridgeError(e.message || 'Erreur extension', e.code || 'extension_error', e.data));
      }
    }
  }

  drop(reason) {
    clearInterval(this.pingTimer);
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new BridgeError(`Navigateur ${this.browserId} déconnecté pendant l'action (${reason}).`, 'disconnected'));
    }
    this.pending.clear();
  }

  call(method, params, timeoutMs) {
    const id = this.hub.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new BridgeError(`Délai dépassé (${timeoutMs} ms) pour ${method}.`, 'timeout'));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      if (!this.send({ type: 'call', id, method, params: { ...params, _budgetMs: timeoutMs } })) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new BridgeError('Envoi impossible : navigateur déconnecté.', 'disconnected'));
      }
    });
  }
}

class ExtensionHub extends EventEmitter {
  constructor({ token, log = () => {}, pingIntervalMs = 20000, handshakeTimeoutMs = 2000, maxUnauthenticated = 4, policy = {}, allowedOrigins = null, profiles = null }) {
    super();
    this.profiles = profiles; // per-profile names (profiles.js), when the bridge runs beside the browser
    if (!token) throw new Error('token extension manquant');
    this.token = token;
    this.log = log;
    this.pingIntervalMs = pingIntervalMs;
    this.handshakeTimeoutMs = handshakeTimeoutMs;
    this.maxUnauthenticated = maxUnauthenticated;
    this.policy = policy;
    this.allowedOrigins = allowedOrigins;
    this.conns = new Map();      // browserId -> Connection
    this.byInstance = new Map(); // instanceId -> browserId (stable for the bridge lifetime)
    this.tabOwner = new Map();   // tabId -> browserId (learned from results)
    this.unauth = 0;
    this.nextId = 1;
  }

  get connected() { return this.conns.size > 0; }

  /** The browser a call without `browser` goes to when no tab decides it (one connection), else null. */
  soleBrowser() { return this.conns.size === 1 ? this.conns.keys().next().value : null; }

  /** Legacy single-browser info (first connection). */
  get info() {
    const c = this.conns.values().next().value;
    return c ? { ...c.info, browserId: c.browserId } : null;
  }

  browsers() {
    return [...this.conns.values()].map((c) => ({
      browser: c.browserId, label: c.info.browserLabel, version: c.info.version, connectedSince: new Date(c.connectedAt).toISOString(),
      ...(c.info.profileDir ? { profile: c.info.profileDir } : {}),
    }));
  }

  /** Accept (or refuse) a new WebSocket before authentication. */
  canAccept(origin) {
    if (this.allowedOrigins && origin && !this.allowedOrigins.includes(origin)) return false;
    return this.unauth < this.maxUnauthenticated;
  }

  attach(ws) {
    this.unauth++;
    let state = 'hello';
    let serverNonce = null;
    let info = null;
    let conn = null;
    let counted = true;
    const uncount = () => { if (counted) { counted = false; this.unauth--; } };
    const timer = setTimeout(() => {
      if (state !== 'ready') { this.log('extension : délai de poignée de main dépassé'); ws.close(4001, 'handshake timeout'); }
    }, this.handshakeTimeoutMs);
    timer.unref?.();

    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return ws.close(4002, 'JSON invalide'); }
      if (state === 'hello') {
        if (msg.type !== 'hello' || typeof msg.nonce !== 'string' || msg.nonce.length < 16) return ws.close(4003, 'hello attendu');
        info = {
          version: String(msg.version || '?').slice(0, 20), userAgent: String(msg.userAgent || '?').slice(0, 300),
          instanceId: String(msg.instanceId || crypto.randomBytes(8).toString('hex')).slice(0, 64),
          browserKind: /^[a-z]{2,12}$/.test(msg.browser || '') ? msg.browser : 'chromium',
          browserLabel: String(msg.browserLabel || 'navigateur').slice(0, 40),
          extensionId: /^[a-p]{32}$/.test(msg.extensionId || '') ? msg.extensionId : null,
        };
        serverNonce = crypto.randomBytes(24).toString('hex');
        ws.send(JSON.stringify({ type: 'challenge', nonce: serverNonce, proof: hmac(this.token, 'bridge:' + msg.nonce) }));
        state = 'auth';
        return;
      }
      if (state === 'auth') {
        if (msg.type !== 'auth' || !safeEqual(msg.proof, hmac(this.token, 'ext:' + serverNonce))) {
          this.log('extension : authentification refusée');
          return ws.close(4004, 'authentification refusée');
        }
        state = 'ready';
        clearTimeout(timer);
        uncount();
        ws.maxMessage = AUTHED_MAX_MESSAGE;
        if (this.profiles) {
          // Only after authentication: the scan touches the disk.
          let p = null;
          try { p = resolveProfile(this.profiles, info); } catch (e) { this.log(`profil introuvable : ${e.message}`); }
          if (p) Object.assign(info, { profileDir: p.dir, profileId: p.id, browserLabel: p.label });
        }
        conn = this._register(ws, info);
        ws.send(JSON.stringify({ type: 'ready', browserId: conn.browserId, policy: this.policy }));
        return;
      }
      if (conn) conn.onMessage(msg);
    });
    ws.on('close', () => {
      clearTimeout(timer);
      uncount();
      if (conn && this.conns.get(conn.browserId) === conn) this._unregister(conn, 'déconnectée');
      else if (conn) conn.drop('remplacée');
    });
    ws.on('error', () => {});
  }

  _register(ws, info) {
    if (info.profileId) return this._registerAs(ws, info, info.profileId);
    let browserId = this.byInstance.get(info.instanceId);
    // B68: same instance, new identity (Opera One first taken for Neon): new id.
    if (browserId && browserId.replace(/-\d+$/, '') !== info.browserKind) {
      const stale = this.conns.get(browserId);
      if (stale && stale.info.instanceId === info.instanceId) {
        this._unregister(stale, `réidentifiée (${info.browserKind})`);
        try { stale.ws.close(4005, 'remplacée'); } catch { /* ignore */ }
      }
      this.byInstance.delete(info.instanceId);
      browserId = null;
    }
    if (!browserId) {
      const used = new Set(this.byInstance.values());
      browserId = info.browserKind;
      for (let i = 2; used.has(browserId); i++) browserId = `${info.browserKind}-${i}`;
      this.byInstance.set(info.instanceId, browserId);
    }
    return this._registerAs(ws, info, browserId);
  }

  _registerAs(ws, info, browserId) {
    const old = this.conns.get(browserId);
    if (old && info.profileId && old.info.instanceId !== info.instanceId) {
      // Two instances resolved to the same profile name (two dirs, same name): keep both.
      let i = 2;
      while (this.conns.has(`${info.profileId}-${i}`)) i++;
      browserId = `${info.profileId}-${i}`;
    } else if (old) {
      // Same browser instance reconnecting (service worker restart): replace it.
      old.drop('remplacée par une nouvelle connexion');
      try { old.ws.close(4005, 'remplacée'); } catch { /* ignore */ }
    }
    return this._addConn(ws, info, browserId);
  }

  _addConn(ws, info, browserId) {
    const conn = new Connection(this, ws, info, browserId);
    this.conns.set(browserId, conn);
    this.log(`extension connectée : ${browserId} (${info.browserLabel} v${info.version})`);
    this.emit('connected', { browserId, ...info });
    return conn;
  }

  _unregister(conn, reason) {
    conn.drop(reason);
    this.conns.delete(conn.browserId);
    for (const [tab, b] of this.tabOwner) if (b === conn.browserId) this.tabOwner.delete(tab);
    this.log(`extension ${conn.browserId} : ${reason}`);
    this.emit('disconnected', conn.browserId);
  }

  /** Event pushed by an extension (pause / resume of a tab): logged, never trusted further. */
  onEvent(conn, msg) {
    const tab = Number.isInteger(msg.tabId) ? msg.tabId : '?';
    const clip = (v, n) => String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').slice(0, n);
    if (msg.event === 'resume') {
      const by = { auto: 'reprise automatique', browser_resume: 'browser_resume', panel: 'panneau' }[msg.by] || clip(msg.by, 20);
      const idle = Number.isFinite(msg.idleMs) ? `, utilisateur inactif depuis ${Math.round(msg.idleMs / 1000)} s` : '';
      this.log(`[${conn.browserId}] Orca External Browser reprend la main sur l'onglet ${tab} (${by}${idle})`);
    } else if (msg.event === 'autoclose') {
      this.log(`[${conn.browserId}] onglet ${tab} fermé automatiquement (${clip(msg.why, 120)}) : ${clip(msg.url, 160)}${msg.at ? ` à ${clip(msg.at, 30)}` : ''}`);
    } else if (msg.event === 'release') {
      this.log(`[${conn.browserId}] onglet ${tab} rendu à l'utilisateur, sorti du groupe (${clip(msg.why, 120)}) : ${clip(msg.url, 160)}${msg.at ? ` à ${clip(msg.at, 30)}` : ''}`);
    } else if (msg.event === 'pause') {
      this.log(`[${conn.browserId}] pause de l'onglet ${tab} (${clip(msg.source, 12)}) : ${clip(msg.why, 160)}`);
    }
    this.emit('tab-event', { browserId: conn.browserId, ...msg });
  }

  _notConnected() {
    return new BridgeError(
      "L'extension Orca External Browser n'est connectée au bridge dans aucun navigateur (navigateur fermé, extension désactivée ou bouton Stop actif).",
      'not_connected',
    );
  }

  /** Pick the connection for a call (B32). */
  async route({ browser, tabId, needsBrowser = false }) {
    if (!this.conns.size) throw this._notConnected();
    if (browser) {
      const c = this.conns.get(browser);
      if (!c) throw new BridgeError(`Navigateur « ${browser} » non connecté (connectés : ${[...this.conns.keys()].join(', ')}).`, 'unknown_browser');
      return c;
    }
    if (this.conns.size === 1) return this.conns.values().next().value;
    if (tabId != null) {
      let owner = this.tabOwner.get(tabId);
      if (!owner) { await this.refreshTabs(); owner = this.tabOwner.get(tabId); }
      if (owner === '*ambiguous*') throw new BridgeError(`Onglet ${tabId} présent dans plusieurs navigateurs : précisez browser.`, 'browser_required');
      if (owner && this.conns.has(owner)) return this.conns.get(owner);
      throw new BridgeError(`Onglet ${tabId} introuvable dans les navigateurs connectés (${[...this.conns.keys()].join(', ')}).`, 'tab_not_found');
    }
    if (needsBrowser) {
      throw new BridgeError(`Plusieurs navigateurs connectés (${[...this.conns.keys()].join(', ')}) : précisez browser.`, 'browser_required');
    }
    throw new BridgeError(`Plusieurs navigateurs connectés : précisez browser ou tabId.`, 'browser_required');
  }

  learnTabs(browserId, result) {
    const add = (id) => {
      if (!Number.isInteger(id)) return;
      const cur = this.tabOwner.get(id);
      this.tabOwner.set(id, cur && cur !== browserId ? '*ambiguous*' : browserId);
    };
    if (!result || typeof result !== 'object') return;
    if (Number.isInteger(result.tabId)) add(result.tabId);
    if (Array.isArray(result.tabs)) result.tabs.forEach((t) => add(t.tabId));
    if (Array.isArray(result.newTabs)) result.newTabs.forEach((t) => add(t.tabId));
    if (Number.isInteger(result.closed)) this.tabOwner.delete(result.closed);
  }

  async refreshTabs() {
    await Promise.all([...this.conns.values()].map(async (c) => {
      try { this.learnTabs(c.browserId, await c.call('list_tabs', {}, 5000)); } catch { /* ignore */ }
    }));
  }

  /** Call one browser. */
  async call(method, params = {}, timeoutMs = 30000, { browser, needsBrowser = false } = {}) {
    const conn = await this.route({ browser, tabId: params.tabId, needsBrowser });
    const result = await conn.call(method, params, timeoutMs);
    this.learnTabs(conn.browserId, result);
    return { result, browserId: conn.browserId };
  }

  /** Call every browser (list_tabs, status). */
  async callAll(method, params = {}, timeoutMs = 10000) {
    if (!this.conns.size) throw this._notConnected();
    return Promise.all([...this.conns.values()].map(async (c) => {
      try {
        const result = await c.call(method, params, timeoutMs);
        this.learnTabs(c.browserId, result);
        return { browserId: c.browserId, label: c.info.browserLabel, result };
      } catch (e) {
        return { browserId: c.browserId, label: c.info.browserLabel, error: e.message };
      }
    }));
  }

  close() {
    for (const c of this.conns.values()) {
      c.drop('arrêt du bridge');
      try { c.ws.close(1001, 'arrêt du bridge'); } catch { /* ignore */ }
    }
    this.conns.clear();
  }
}

module.exports = { ExtensionHub, BridgeError, hmac };
