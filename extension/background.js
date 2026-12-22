// Orca External Browser — service worker (ES module).
// Connexion WebSocket au bridge local, groupe d'onglets « Orca External Browser », actions
// (CDP via chrome.debugger + chrome.scripting), garde du focus, journal, badge.
import {
  sleep, UserError, withTimeout, createLock, parseKey, checkUrlPolicy, hostOf, siteMatches, safeUrl, summarize,
  browserFromUA, detectBrowser, BROWSER_KINDS, classifyAccessError, formatHint, clampInt, isPrivateHost,
} from './lib/util.js';
import {
  DEFAULT_PROTECTED, DEFAULT_IDLE_CLOSE_MIN, isProtectedTab, cleanupDecision, firstSeenLastUse, pickWindow, pickReuse, ownWindowDisposable,
  closeTabRefusal,
} from './lib/tabs.js';
import './snapshot-core.js';
import './dom-core.js';

const { paginate } = globalThis.__oebSnapshotCore;
const { expectedValue, resumeCheck } = globalThis.__oebDomCore;

const GROUP_TITLE = 'Orca External Browser';
const GROUP_COLOR = 'purple';
const VERSION = chrome.runtime.getManifest().version;
let BROWSER = browserFromUA(navigator.userAgent);
let BROWSER_PROBE = null; // what the detection saw (browser_status), filled in detectIdentity()
const AGENT_VERSION = 8;
const PAGE_FILES = ['avatar-data.js', 'snapshot-core.js', 'dom-core.js', 'page-agent.js'];
const IDLE_DETACH_MS = 10 * 60 * 1000;
const SCRIPT_TIMEOUT_MS = 6000;
const CAPTURE_ATTEMPT_MS = 8000;
const CTRL = /Mac/.test(navigator.platform || '') ? 4 : 2; // modifier that opens links in a background tab

const S = {
  bridge: null,            // {port, token} from bridge-config.json
  ws: null,
  wsState: 'disconnected', // disconnected | connecting | connected | unconfigured | stopped | standby
  lastError: '',
  enabled: true,
  pausedSites: [],
  animations: true,
  pausedTabs: new Set(),   // persisted in storage.local (B22)
  groupTabs: new Set(),    // B68: tabs last seen in our group (to tell a dissolved island from a drag-out)
  looseTabs: new Set(),    // B68: owned tabs outside any group (Opera One: one-tab islands), storage.local
  browserOverride: 'auto', // B68: browser identity chosen in the panel (storage.local)
  pauseInfo: new Map(),    // tabId -> {why, source, at, detail} (B67), persisted with pausedTabs
  perFrame: new Set(),     // tabs with a frozen frame: pageAll calls frame by frame
  lateInput: new Map(),    // tabId -> Set<Promise> of CDP inputs still queued after a timeout (B67)
  docs: new Map(),         // tabId -> {frameId: docId} of the last snapshot
  frameTree: new Map(),    // tabId -> Map(childFrameId -> {parent, index})
  attached: new Map(),     // tabId -> last use (ms)
  lastAction: new Map(),   // tabId -> {x, y, label, ref, docId}
  busyTabs: new Map(),     // tabId -> count
  busy: 0,
  log: [],
  errLog: [],
  retry: 0,
  reconnectTimer: null,
  pingTimer: null,
  instanceId: null,
  policy: {
    allowPrivateNetwork: false, resumeIdleSec: 5, autoResumeAfterIdleSec: 20,
    tabIdleCloseMin: DEFAULT_IDLE_CLOSE_MIN, protectedUrls: DEFAULT_PROTECTED, // B69 (persisted in storage.local)
  },
  tabUse: new Map(),       // B69: tabId -> ms of the last tool call on it (storage.local)
  keepTabs: new Set(),     // B69: tabs marked keep (never auto-closed), storage.local
  ownWindowId: null,       // B69: window Orca External Browser had to create (reused afterwards), storage.local
  pendingEvents: [],       // B69: events for the bridge log while disconnected
  dialogs: new Map(),      // tabId -> {type, message, defaultPrompt, url, t}
  dialogWaiters: new Map(),// tabId -> Set(fn)
  downloads: new Map(),    // tabId -> [{file, url}] blocked downloads (to report)
  pendingDl: [],           // [{tabId, url, file, t}] from Page.downloadWillBegin
  fileChoosers: new Map(), // tabId -> count
  windowOpens: [],         // [{tabId, url, t}] from Page.windowOpen
  newTabSinks: new Map(),  // tabId (source) -> array collecting new tabs during an action
  lastUserTab: {},         // windowId -> tabId (owner's tab, outside the group)
  guardDepth: 0,
  guardUntil: 0,
  guardWindows: null,      // window states before the current agent input
  nav: new Map(),          // tabId -> navigation state (B15/B16/B17)
  cdpCanceled: false,
  focusTimers: new Map(),
};

const lock = createLock({ maxQueue: 8 });
let groupLock = Promise.resolve();

// ------------------------------------------------------------------ crypto
function hex(buf) {
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}
async function hmac(token, msg) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(token), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg)));
}
function randomHex(n) {
  return hex(crypto.getRandomValues(new Uint8Array(n)));
}

// ------------------------------------------------------------------ log & state (B52)
let persistTimer = null;
function persist() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    chrome.storage.session.set({
      status: publicState(),
      log: S.log.slice(-150),
      errLog: S.errLog.slice(-60),
      runtime: {
        docs: [...S.docs], lastUserTab: S.lastUserTab, frameTree: [...S.frameTree].map(([k, v]) => [k, [...v]]),
      },
    }).catch(() => {});
    // B68: survives an extension reload (storage.session does not); cleared at browser startup.
    chrome.storage.local.set({
      looseTabs: [...S.looseTabs], tabUse: Object.fromEntries(S.tabUse), keepTabs: [...S.keepTabs], ownWindowId: S.ownWindowId,
    }).catch(() => {});
  }, 150);
}

function publicState() {
  return {
    wsState: S.wsState, lastError: S.lastError, enabled: S.enabled, pausedSites: S.pausedSites,
    animations: S.animations, pausedTabs: [...S.pausedTabs], busy: S.busy, version: VERSION,
    browser: BROWSER.label, browserKind: BROWSER.kind, browserHow: BROWSER.how, browserOverride: S.browserOverride,
    browserKinds: BROWSER_KINDS, cdpCanceled: S.cdpCanceled,
  };
}

function log(msg, level = 'info', extra = {}) {
  const buf = level === 'error' ? S.errLog : S.log;
  const last = buf[buf.length - 1];
  if (last && last.msg === msg && last.level === level) {
    last.count = (last.count || 1) + 1;
    last.t = Date.now();
    Object.assign(last, extra);
  } else {
    buf.push({ t: Date.now(), msg, level, ...extra });
  }
  const max = level === 'error' ? 100 : 300;
  if (buf.length > max) buf.splice(0, buf.length - max);
  persist();
}

function updateBadge() {
  let text = '', color = '#6b7280';
  if (!S.enabled) text = 'OFF';
  else if (S.cdpCanceled) { text = '!'; color = '#b45309'; }
  else if (S.wsState === 'connected') { text = S.busy ? '•••' : 'ON'; color = '#7c3aed'; }
  else if (S.wsState === 'unconfigured') { text = '!'; color = '#b45309'; }
  chrome.action.setBadgeText({ text }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color }).catch(() => {});
  chrome.action.setTitle({ title: `Orca External Browser — ${stateLabel()}` }).catch(() => {});
  persist();
}

function stateLabel() {
  if (!S.enabled) return 'arrêté';
  return { connected: 'connecté', connecting: 'connexion…', disconnected: 'déconnecté', unconfigured: 'non configuré', standby: 'en attente' }[S.wsState] || S.wsState;
}

// ------------------------------------------------------------------ bridge connection
async function loadBridgeConfig() {
  try {
    const r = await fetch(chrome.runtime.getURL('bridge-config.json'), { cache: 'no-store' });
    const c = await r.json();
    if (!c.port || !c.token) throw new Error('port/token manquants');
    S.bridge = c;
  } catch {
    S.bridge = null;
    S.wsState = 'unconfigured';
    S.lastError = "bridge-config.json absent : lancez install.cmd (il le crée dans le dossier de l'extension).";
    updateBadge();
  }
}

function scheduleReconnect(delay) {
  clearTimeout(S.reconnectTimer);
  if (!S.enabled) return;
  if (delay == null) delay = [1000, 2000, 5000, 10000][Math.min(S.retry, 3)];
  S.retry++;
  S.reconnectTimer = setTimeout(connect, delay);
}

async function connect() {
  clearTimeout(S.reconnectTimer);
  if (!S.enabled) return;
  if (S.ws && (S.ws.readyState === WebSocket.OPEN || S.ws.readyState === WebSocket.CONNECTING)) return;
  if (!S.bridge) await loadBridgeConfig(); // B61: re-read after an auth failure
  if (!S.bridge) return;
  if (S.wsState !== 'standby') S.wsState = 'connecting';
  updateBadge();
  let ws;
  try {
    ws = new WebSocket(`ws://127.0.0.1:${S.bridge.port}/extension`);
  } catch (e) {
    S.wsState = 'disconnected';
    S.lastError = e.message;
    updateBadge();
    return scheduleReconnect();
  }
  S.ws = ws;
  const nonce = randomHex(24);
  let phase = 'challenge';
  let authFailed = false;
  ws.onopen = () => {
    ws.send(JSON.stringify({
      type: 'hello', nonce, version: VERSION, userAgent: navigator.userAgent,
      instanceId: S.instanceId, browser: BROWSER.kind, browserLabel: BROWSER.label, extensionId: chrome.runtime.id,
    }));
  };
  ws.onmessage = async (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (phase === 'challenge') {
      if (msg.type !== 'challenge' || msg.proof !== await hmac(S.bridge.token, 'bridge:' + nonce)) {
        authFailed = true;
        S.bridge = null;
        S.lastError = "Le bridge n'a pas prouvé qu'il connaît le token (jetons changés ?) : relancez install.cmd puis « Reconnecter ».";
        log(S.lastError, 'error');
        ws.close();
        return;
      }
      ws.send(JSON.stringify({ type: 'auth', proof: await hmac(S.bridge.token, 'ext:' + msg.nonce) }));
      phase = 'ready';
      return;
    }
    if (msg.type === 'ready') {
      S.wsState = 'connected';
      S.retry = 0;
      S.lastError = '';
      if (msg.policy) {
        S.policy = { ...S.policy, ...msg.policy };
        chrome.storage.local.set({ policy: { tabIdleCloseMin: S.policy.tabIdleCloseMin, protectedUrls: S.policy.protectedUrls } }).catch(() => {});
      }
      flushEvents();
      log(`Connecté au bridge (${msg.browserId || BROWSER.label})`);
      updateBadge();
      clearInterval(S.pingTimer);
      S.pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'ping' }));
      }, 20000);
      return;
    }
    if (msg.type === 'ping') { ws.send(JSON.stringify({ type: 'pong' })); return; }
    if (msg.type === 'call') handleCall(ws, msg);
  };
  ws.onclose = (ev) => {
    clearInterval(S.pingTimer);
    if (S.ws === ws) S.ws = null;
    const was = S.wsState;
    if (!S.enabled) return updateBadge();
    if (ev.code === 4009) {
      S.wsState = 'standby';
      S.lastError = 'Une autre instance de cette extension (même profil) est déjà connectée.';
      updateBadge();
      return scheduleReconnect(60000);
    }
    S.wsState = 'disconnected';
    if (was === 'connected') log(`Déconnecté du bridge (${ev.code})`, 'warn');
    if (ev.code >= 4000 && ev.code !== 4005) {
      S.bridge = null; // B61: tokens may have changed — re-read the config next time
      S.lastError = `Refusé par le bridge (${ev.code} ${ev.reason || ''}) : jetons changés ? Relancez install.cmd puis « Reconnecter ».`;
    } else if (!authFailed && was !== 'connected') {
      S.lastError = 'Bridge injoignable (service arrêté ?)';
    }
    updateBadge();
    scheduleReconnect();
  };
  ws.onerror = () => {};
}

async function handleCall(ws, msg) {
  const { id, method } = msg;
  const params = { ...(msg.params || {}) };
  const budget = clampInt(params._budgetMs, 1000, 120000, 30000);
  delete params._budgetMs;
  const started = Date.now();
  const fn = COMMANDS[method];
  S.busy++;
  updateBadge();
  let reply;
  try {
    if (!fn) throw new UserError(`Méthode inconnue : ${method}`, 'unknown_method');
    if (!S.enabled) throw new UserError('Orca External Browser est arrêté (bouton Stop du panneau).', 'stopped');
    // B04: always answer before the bridge gives up, so S.busy comes back down.
    touchTab(params.tabId);
    const result = await withTimeout(fn(params), Math.max(500, budget - 700), method);
    touchResult(result);
    reply = { type: 'result', id, result };
    log(summarize(method, params), 'ok', { ms: Date.now() - started });
  } catch (e) {
    const ue = e instanceof UserError;
    const message = ue ? e.message : `Erreur du navigateur : ${e.message || e}`;
    reply = { type: 'error', id, error: { message, code: ue ? e.code : 'browser_error', data: ue ? e.data : undefined } };
    log(`${summarize(method, params)} : ${message.slice(0, 160)}`, 'error', { ms: Date.now() - started });
  } finally {
    S.busy--;
    updateBadge();
  }
  try { ws.send(JSON.stringify(reply)); } catch { /* connection lost */ }
}

// ------------------------------------------------------------------ tab ownership
async function oebGroups(windowId) {
  const q = { title: GROUP_TITLE };
  if (windowId != null) q.windowId = windowId;
  try { return await chrome.tabGroups.query(q); } catch { return []; }
}

async function isOwned(tab) {
  if (tab && S.looseTabs.has(tab.id)) return true;
  if (!tab || tab.groupId == null || tab.groupId === -1) return false;
  try {
    const g = await chrome.tabGroups.get(tab.groupId);
    return g.title === GROUP_TITLE;
  } catch { return false; }
}

async function ownedTabs() {
  const groups = await oebGroups();
  const tabs = [];
  for (const g of groups) tabs.push(...await chrome.tabs.query({ groupId: g.id }));
  S.groupTabs = new Set(tabs.map((t) => t.id));
  for (const id of [...S.looseTabs]) {
    if (tabs.some((t) => t.id === id)) continue;
    const t = await tryGetTab(id);
    if (t) tabs.push(t); else S.looseTabs.delete(id);
  }
  return tabs;
}

/** B68: own a tab without a group (Opera One, or grouping failed). */
function ownLoose(tab, why) {
  if (!S.looseTabs.has(tab.id)) log(`Onglet #${tab.id} piloté hors groupe (${why})`, 'warn');
  S.looseTabs.add(tab.id);
  persist();
}

/**
 * B63: serialized group creation, recreated if it vanished; color re-applied (B64).
 * B68: Opera One answers chrome.tabs.group() with an id but never groups the tab
 * (tab islands are not exposed to extensions): the tab is then owned without a group.
 * Any other grouping failure also falls back to an ungrouped owned tab, never an error.
 */
function addToGroup(tab) {
  const run = groupLock.then(async () => {
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const [existing] = await oebGroups(tab.windowId);
      try {
        let gid;
        if (existing) {
          gid = await chrome.tabs.group({ groupId: existing.id, tabIds: [tab.id] });
          S.groupTabs.add(tab.id);
          if (existing.color !== GROUP_COLOR) chrome.tabGroups.update(existing.id, { color: GROUP_COLOR }).catch(() => {});
        } else {
          gid = await chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId } });
          await chrome.tabGroups.update(gid, { title: GROUP_TITLE, color: GROUP_COLOR });
          S.groupTabs.add(tab.id);
        }
        S.looseTabs.delete(tab.id);
        return;
      } catch (e) {
        lastErr = e;
        const t = await tryGetTab(tab.id);
        if (!t) throw e; // tab closed meanwhile
        if (!existing && /No group with id/i.test(e.message) && t.groupId === -1) {
          // Phantom group (Opera One: a one-tab island dissolves at once). Try with our other ungrouped tabs.
          const mates = [];
          for (const id of S.looseTabs) { const x = await tryGetTab(id); if (x && x.windowId === t.windowId && x.id !== t.id) mates.push(x.id); }
          if (mates.length) {
            try {
              const g2 = await chrome.tabs.group({ tabIds: [...mates, t.id], createProperties: { windowId: t.windowId } });
              await chrome.tabGroups.update(g2, { title: GROUP_TITLE, color: GROUP_COLOR });
              for (const id of [...mates, t.id]) { S.looseTabs.delete(id); S.groupTabs.add(id); }
              log(`Groupe « ${GROUP_TITLE} » créé avec ${mates.length + 1} onglets`);
              persist();
              return;
            } catch (e2) { log(`Groupe à plusieurs onglets impossible : ${e2.message}`, 'warn'); }
          }
          return ownLoose(tab, 'groupe d\'un seul onglet refusé par le navigateur');
        }
        if (!/No group with id/i.test(e.message)) break;
      }
    }
    ownLoose(tab, `groupe impossible : ${lastErr ? lastErr.message : '?'}`);
  });
  groupLock = run.catch(() => {});
  return run;
}

function parseRef(ref) {
  const m = /^(?:f(\d+):)?(e\d+)$/.exec(String(ref || '').trim());
  if (!m) throw new UserError(`Référence invalide : « ${ref} » (attendu eN ou fN:eN, issue de browser_snapshot).`, 'bad_ref');
  return { frameId: m[1] ? Number(m[1]) : 0, local: m[2] };
}

const UNKNOWN_TAB = (id) => new UserError(`Onglet ${id} introuvable ou non contrôlé : seuls les onglets du groupe « ${GROUP_TITLE} » sont accessibles (voir browser_tabs).`, 'tab_not_found', { tabId: id });

async function tryGetTab(id) {
  if (!Number.isInteger(id) || id < 0 || id > 2147483647) return null;
  try { return await chrome.tabs.get(id); } catch { return null; }
}

/**
 * Resolve the target tab (B18: default only when exactly one tab is owned) and
 * check it may be controlled.
 */
async function resolveTab(tabId, { allowPaused = false, allowDialog = false } = {}) {
  let tab;
  if (tabId == null) {
    const tabs = await ownedTabs();
    if (tabs.length === 1) tab = tabs[0];
    else if (!tabs.length) throw new UserError("Aucun onglet Orca External Browser ouvert : utilisez d'abord browser_new_tab.", 'no_tab');
    else throw new UserError(`Plusieurs onglets Orca External Browser ouverts : précisez tabId (${tabs.map((t) => t.id).join(', ')}).`, 'tab_required');
  } else {
    tab = await tryGetTab(tabId);
    if (!tab || !await isOwned(tab)) throw UNKNOWN_TAB(tabId);
  }
  if (!allowPaused && S.pausedTabs.has(tab.id)) {
    throw new UserError(`${pauseText(tab.id)} (${resumeHint(tab.id)}).`, 'paused', { tabId: tab.id, pausedReason: S.pauseInfo.get(tab.id) });
  }
  const url = tab.url || tab.pendingUrl || '';
  if (url && !/^https?:/i.test(url) && url !== 'about:blank') {
    throw new UserError(`L'onglet ${tab.id} affiche une page non web (${url.split(':')[0]}:) : non pilotable.`, 'bad_url');
  }
  const p = S.pausedSites.find((s) => siteMatches(hostOf(url), s));
  if (p) throw new UserError(`Le site ${p} est en pause dans Orca External Browser (panneau) : action refusée.`, 'site_paused');
  if (!allowDialog && S.dialogs.has(tab.id)) {
    const d = S.dialogs.get(tab.id);
    throw new UserError(`Un dialogue JS ${d.type} (« ${String(d.message).slice(0, 120)} ») bloque l'onglet ${tab.id} : utilisez browser_handle_dialog.`, 'dialog_open', { tabId: tab.id, dialog: d });
  }
  const nav = S.nav.get(tab.id);
  if (nav && nav.privateIp && !S.policy.allowPrivateNetwork) {
    throw new UserError(`L'onglet ${tab.id} a abouti sur une adresse privée (${nav.privateIp}) : action refusée.`, 'private_network');
  }
  return tab;
}

/** Run fn(tab) with the per-tab lock (B10). */
async function withTab(params, fn, opts = {}) {
  const first = await resolveTab(params.tabId, opts);
  return lock.run(first.id, async () => {
    const tab = await resolveTab(first.id, opts); // re-check after waiting
    S.busyTabs.set(tab.id, (S.busyTabs.get(tab.id) || 0) + 1);
    try { return await fn(tab); } finally {
      const n = (S.busyTabs.get(tab.id) || 1) - 1;
      if (n <= 0) S.busyTabs.delete(tab.id); else S.busyTabs.set(tab.id, n);
      S.attached.has(tab.id) && S.attached.set(tab.id, Date.now());
    }
  });
}

const sameDoc = (a, b) => String(a || '').split('#')[0] === String(b || '').split('#')[0];

function tabInfo(t) {
  const nav = S.nav.get(t.id) || {};
  const info = {
    tabId: t.id, title: t.title || '', url: t.url || '', status: t.status, active: !!t.active,
    paused: S.pausedTabs.has(t.id), groupId: t.groupId, windowId: t.windowId,
  };
  if (info.paused && S.pauseInfo.has(t.id)) info.pausedReason = S.pauseInfo.get(t.id);
  if (t.pendingUrl && t.pendingUrl !== t.url) info.pendingUrl = t.pendingUrl;
  if (nav.httpStatus && sameDoc(nav.httpStatusUrl, t.url)) info.httpStatus = nav.httpStatus;
  if (nav.netError) info.netError = nav.netError;
  if (S.dialogs.has(t.id)) info.dialog = S.dialogs.get(t.id);
  return info;
}

// ------------------------------------------------------------------ navigation state (B15, B16, B17, B39, B41, B49)
function navState(tabId) {
  let n = S.nav.get(tabId);
  if (!n) { n = { gen: 0, committedGen: 0, completedGen: 0, url: '', transition: '', error: null, httpStatus: null, netError: null }; S.nav.set(tabId, n); }
  return n;
}

chrome.webNavigation.onBeforeNavigate.addListener((d) => {
  if (d.frameId !== 0) return;
  const n = navState(d.tabId);
  n.gen++;
  n.pendingUrl = d.url;
  n.error = null;
  n.netError = null;
  n.privateIp = null;
  n.startedAt = Date.now();
});
chrome.webNavigation.onCommitted.addListener((d) => {
  if (d.frameId !== 0) return;
  const n = navState(d.tabId);
  n.committedGen = n.gen;
  n.url = d.url;
  n.transition = d.transitionType;
  n.qualifiers = d.transitionQualifiers || [];
  n.committedAt = Date.now();
  S.lastAction.delete(d.tabId);
  S.perFrame.delete(d.tabId);
  if (S.docs.has(d.tabId)) S.docs.delete(d.tabId);
});
chrome.webNavigation.onHistoryStateUpdated.addListener((d) => {
  if (d.frameId !== 0) return;
  const n = navState(d.tabId);
  n.url = d.url;
  n.spaAt = Date.now();
});
chrome.webNavigation.onCompleted.addListener((d) => {
  if (d.frameId !== 0) return;
  const n = navState(d.tabId);
  n.completedGen = n.gen;
  n.completedAt = Date.now();
});
chrome.webNavigation.onErrorOccurred.addListener((d) => {
  if (d.frameId !== 0) return;
  const n = navState(d.tabId);
  n.error = d.error;
  if (d.error !== 'net::ERR_ABORTED') n.netError = d.error;
  n.errorGen = n.gen;
});
if (chrome.webRequest) {
  chrome.webRequest.onHeadersReceived.addListener((d) => {
    if (d.frameId === 0 && d.tabId >= 0) { const n = navState(d.tabId); n.httpStatus = d.statusCode; n.httpStatusUrl = d.url; }
  }, { urls: ['http://*/*', 'https://*/*'], types: ['main_frame'] });
  chrome.webRequest.onResponseStarted.addListener((d) => {
    if (d.frameId === 0 && d.tabId >= 0 && d.ip && isPrivateHost(d.ip) && !isPrivateHost(hostOf(d.url))) {
      navState(d.tabId).privateIp = d.ip; // DNS rebinding to a private address (B19)
    }
  }, { urls: ['http://*/*', 'https://*/*'], types: ['main_frame'] });
}

/**
 * Wait for the tab to settle. afterNav: a navigation is expected (gen must move).
 * Quiet period (B49): complete and no new navigation for 400 ms.
 */
async function waitLoad(tabId, { timeoutMs = 30000, afterNav = false, startGen = null, startMs = 1500 } = {}) {
  const t0 = Date.now();
  const n = navState(tabId);
  const gen0 = startGen != null ? startGen : n.gen;
  let quietSince = null;
  let lastUrl = null;
  for (;;) {
    const t = await tryGetTab(tabId);
    if (!t) throw new UserError(`Onglet ${tabId} fermé pendant le chargement.`, 'tab_gone');
    if (S.dialogs.has(tabId)) {
      const d = S.dialogs.get(tabId);
      return { tab: t, timedOut: false, dialog: d, navigated: n.gen > gen0 };
    }
    const started = n.gen > gen0;
    if (afterNav && !started && Date.now() - t0 > startMs && t.status === 'complete') {
      return { tab: t, timedOut: false, navigated: false };
    }
    const errored = started && n.errorGen === n.gen && n.error && n.error !== 'net::ERR_ABORTED';
    if (errored) return { tab: t, timedOut: false, navigated: true, netError: n.error };
    const committed = n.committedGen > gen0;
    if (t.status === 'complete' && (!afterNav || started)) {
      if (lastUrl !== t.url) { quietSince = Date.now(); lastUrl = t.url; }
      if (quietSince == null) quietSince = Date.now();
      if (Date.now() - quietSince >= 400) return { tab: t, timedOut: false, navigated: afterNav ? committed : started };
    } else {
      quietSince = null;
    }
    if (Date.now() - t0 > timeoutMs) return { tab: t, timedOut: true, navigated: started };
    await sleep(100);
  }
}

// ------------------------------------------------------------------ page agent (B04, B14, B26, B44)
const AGENT_CALL = async (fn, args, ver) => {
  const K = globalThis.__oeb;
  if (!K || K.version !== ver) return { missing: true };
  try {
    const v = await K[fn](...args);
    if (v && typeof v === 'object' && v.error && v.error.code) return { uerror: v.error };
    return { ok: true, value: v };
  } catch (e) {
    return { error: (e && e.message) || String(e) };
  }
};

function accessError(e) {
  if (e instanceof UserError) return e;
  const c = classifyAccessError(e && e.message, BROWSER.label);
  return new UserError(c.message, c.code);
}

async function execBounded(details, timeoutMs, what) {
  try {
    return await withTimeout(chrome.scripting.executeScript({ ...details, injectImmediately: true }), timeoutMs, what);
  } catch (e) {
    if (e.timeout) {
      throw new UserError("La page ne répond pas aux scripts d'Orca External Browser (document JSON ou image, ou page figée ?) : " +
        'utilisez browser_screenshot, browser_eval ou browser_reload.', 'unresponsive');
    }
    throw accessError(e);
  }
}

/** Call a page-agent method in one frame. */
async function pageF(tabId, frameId, fn, ...args) {
  const target = { tabId, frameIds: [frameId || 0] };
  const call = () => execBounded({ target, func: AGENT_CALL, args: [fn, args, AGENT_VERSION] }, SCRIPT_TIMEOUT_MS, fn);
  let [res] = await call();
  if (res && res.result && res.result.missing) {
    await execBounded({ target, files: PAGE_FILES }, SCRIPT_TIMEOUT_MS, 'injection');
    [res] = await call();
  }
  const r = res && res.result;
  if (!r) throw new UserError('Pas de réponse de la page (frame fermée ?).', 'no_response');
  if (r.uerror) throw new UserError(r.uerror.message, r.uerror.code);
  if (r.error) throw new UserError(r.error, 'page_error');
  return r.value;
}

const page = (tabId, fn, ...args) => pageF(tabId, 0, fn, ...args);

/**
 * Call a page-agent method in every frame. Returns [{frameId, value, error}].
 * One frozen frame (Tuya: hidden wujie sandbox iframes stop answering after a click) must
 * not block the whole tab: on timeout, fall back to one call per frame with a short timeout,
 * and keep doing so for this tab until its next main-frame navigation.
 */
async function pageAll(tabId, fn, args = [], timeoutMs = SCRIPT_TIMEOUT_MS) {
  if (S.perFrame.has(tabId)) return pageEach(tabId, fn, args, timeoutMs);
  try {
    return await pageAllOnce(tabId, fn, args, timeoutMs);
  } catch (e) {
    if (!(e instanceof UserError) || e.code !== 'unresponsive') throw e;
    S.perFrame.add(tabId);
    log(`Onglet ${tabId} : une frame ne répond plus, appels frame par frame`, 'warn');
    return pageEach(tabId, fn, args, timeoutMs);
  }
}

async function pageEach(tabId, fn, args, timeoutMs) {
  const frames = (await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null)) || [{ frameId: 0 }];
  const per = Math.max(500, Math.min(timeoutMs, 2500));
  const res = await Promise.all(frames.map(async (f) => {
    try {
      return { frameId: f.frameId, value: await withTimeout(pageF(tabId, f.frameId, fn, ...args), per, fn) };
    } catch (e) {
      const unresponsive = e.timeout || (e instanceof UserError && e.code === 'unresponsive');
      return { frameId: f.frameId, error: e instanceof UserError && e.code && !unresponsive ? { code: e.code, message: e.message } : (unresponsive ? 'frame figée (ne répond pas)' : String(e.message || e)), unresponsive };
    }
  }));
  const top = res.find((r) => r.frameId === 0);
  if (top && top.unresponsive) {
    throw new UserError("La page ne répond pas aux scripts d'Orca External Browser (page figée ?) : utilisez browser_screenshot ou browser_reload.", 'unresponsive');
  }
  return res;
}

async function pageAllOnce(tabId, fn, args, timeoutMs) {
  const run = (target) => execBounded({ target, func: AGENT_CALL, args: [fn, args, AGENT_VERSION] }, timeoutMs, fn);
  let res = await run({ tabId, allFrames: true });
  const missing = res.filter((r) => r.result && r.result.missing).map((r) => r.frameId);
  if (missing.length) {
    await execBounded({ target: { tabId, frameIds: missing }, files: PAGE_FILES }, timeoutMs, 'injection').catch(() => {});
    const res2 = await run({ tabId, frameIds: missing }).catch(() => []);
    res = res.filter((r) => !missing.includes(r.frameId)).concat(res2);
  }
  return res.map((r) => ({
    frameId: r.frameId,
    value: r.result && r.result.ok ? r.result.value : undefined,
    error: r.result && (r.result.uerror || r.result.error || (r.result.missing ? 'agent absent' : null)),
  }));
}

/** Non-blocking overlay refresh (B04). */
function showOverlay(tabId, state) {
  withTimeout(page(tabId, 'showOverlay', { state: state || (S.pausedTabs.has(tabId) ? 'paused' : 'idle'), enabled: S.animations, autoResumeSec: autoResumeSecFor(tabId) }), 1500, 'overlay').catch(() => {});
}

/** Bounded overlay helper that never blocks an action. */
function overlayCall(tabId, fn, ...args) {
  return withTimeout(page(tabId, fn, ...args), 1200, fn).catch(() => null);
}

/**
 * Agent-tab guard, main world (B06, B01): no beforeunload prompts, and window.open()
 * never creates a separate popup window (features dropped -> a tab we can group).
 */
const NEUTRALIZE_SRC = `(() => {
  if (window.__oebNoBeforeUnload) return; window.__oebNoBeforeUnload = true;
  try {
    const wo = window.open;
    window.open = function (url, name) {
      if (document.documentElement && document.documentElement.hasAttribute('data-oeb-acting')) {
        try { window.dispatchEvent(new CustomEvent('oeb-open', { detail: JSON.stringify({ url: new URL(String(url == null ? '' : url), location.href).href }) })); } catch (e) {}
        return null;
      }
      return wo.call(this, url, name === undefined ? '_blank' : name);
    };
  } catch (e) {}
  const pd = Event.prototype.preventDefault;
  Event.prototype.preventDefault = function () { if (this && this.type === 'beforeunload') return; return pd.call(this); };
  try {
    const d = Object.getOwnPropertyDescriptor(BeforeUnloadEvent.prototype, 'returnValue');
    Object.defineProperty(BeforeUnloadEvent.prototype, 'returnValue', { configurable: true, get() { return d.get.call(this); }, set() {} });
  } catch (e) {}
  try { Object.defineProperty(window, 'onbeforeunload', { configurable: true, get() { return null; }, set() {} }); } catch (e) {}
})();`;

async function neutralizeBeforeUnload(tabId) {
  try {
    await withTimeout(chrome.scripting.executeScript({
      target: { tabId, allFrames: true }, world: 'MAIN', injectImmediately: true,
      func: (src) => { (0, eval)(src); }, args: [NEUTRALIZE_SRC],
    }), 1500, 'beforeunload');
  } catch {
    // CSP may forbid eval in the main world: fall back to a direct function body.
    await withTimeout(chrome.scripting.executeScript({
      target: { tabId, allFrames: true }, world: 'MAIN', injectImmediately: true,
      func: () => {
        if (window.__oebNoBeforeUnload) return;
        window.__oebNoBeforeUnload = true;
        try {
    const wo = window.open;
    window.open = function (url, name) {
      if (document.documentElement && document.documentElement.hasAttribute('data-oeb-acting')) {
        try { window.dispatchEvent(new CustomEvent('oeb-open', { detail: JSON.stringify({ url: new URL(String(url == null ? '' : url), location.href).href }) })); } catch (e) {}
        return null;
      }
      return wo.call(this, url, name === undefined ? '_blank' : name);
    };
        } catch (e) { /* ignore */ }
        const pd = Event.prototype.preventDefault;
        Event.prototype.preventDefault = function () { if (this && this.type === 'beforeunload') return; return pd.call(this); };
        try {
          const d = Object.getOwnPropertyDescriptor(BeforeUnloadEvent.prototype, 'returnValue');
          Object.defineProperty(BeforeUnloadEvent.prototype, 'returnValue', { configurable: true, get() { return d.get.call(this); }, set() {} });
        } catch (e) { /* ignore */ }
        try { Object.defineProperty(window, 'onbeforeunload', { configurable: true, get() { return null; }, set() {} }); } catch (e) { /* ignore */ }
      },
    }), 1500, 'beforeunload').catch(() => {});
  }
}

// ------------------------------------------------------------------ CDP (B05, B07, B24, B31, B33, B59)
async function attach(tabId) {
  if (S.attached.has(tabId)) { S.attached.set(tabId, Date.now()); return; }
  if (S.cdpCanceled) {
    throw new UserError("Le débogage a été annulé dans le navigateur (bouton « Annuler » de la barre) : Orca External Browser est en pause. Réactivez-le depuis le panneau.", 'cdp_canceled');
  }
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
  } catch (e) {
    if (/cannot be scripted|policy|extensions gallery|Cannot access/i.test(e.message)) {
      const c = classifyAccessError(e.message, BROWSER.label);
      throw Object.assign(new UserError(c.message, c.code), { cdpBlocked: true });
    }
    if (!/already attached/i.test(e.message)) throw new UserError(`Impossible d'attacher le débogueur : ${e.message}`, 'cdp_error');
    try { await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', { expression: '1' }); } catch {
      throw new UserError('Un autre débogueur (DevTools ?) est attaché à cet onglet : fermez-le.', 'cdp_busy');
    }
  }
  S.attached.set(tabId, Date.now());
  const send = (m, p) => chrome.debugger.sendCommand({ tabId }, m, p).catch(() => {});
  await send('Page.enable');
  await send('Page.setInterceptFileChooserDialog', { enabled: true });
  await send('Page.addScriptToEvaluateOnNewDocument', { source: NEUTRALIZE_SRC });
}

async function cdp(tabId, method, params = {}) {
  await attach(tabId);
  try {
    return await chrome.debugger.sendCommand({ tabId }, method, params);
  } catch (e) {
    // B31: never resend a command interrupted by a detach (it may have run already).
    if (/not attached/i.test(e.message) && !/while handling/i.test(e.message) && !S.cdpCanceled) {
      S.attached.delete(tabId);
      await attach(tabId);
      return chrome.debugger.sendCommand({ tabId }, method, params);
    }
    throw new UserError(`Erreur du navigateur (${method}) : ${e.message}`, 'cdp_error');
  }
}

async function detach(tabId) {
  S.attached.delete(tabId);
  await chrome.debugger.detach({ tabId }).catch(() => {}); // B59: always try
}

async function detachAll() {
  for (const id of [...S.attached.keys()]) await detach(id);
  try {
    for (const t of await chrome.debugger.getTargets()) if (t.attached && t.tabId != null) await chrome.debugger.detach({ tabId: t.tabId }).catch(() => {});
  } catch { /* ignore */ }
}

async function detachIdle() {
  const now = Date.now();
  const owned = new Set((await ownedTabs()).map((t) => t.id));
  for (const [tabId, t] of S.attached) {
    if (S.busyTabs.has(tabId)) continue;
    if (!owned.has(tabId) || now - t > IDLE_DETACH_MS) detach(tabId);
  }
}

/** B33: focus emulation only around inputs (released 3 s after the last one). */
async function withFocus(tabId, fn) {
  const wasOn = S.focusTimers.has(tabId);
  clearTimeout(S.focusTimers.get(tabId));
  await cdp(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch((e) => { if (e.cdpBlocked) throw e; });
  if (!wasOn) {
    // Let the renderer apply the (emulated) page focus before the first input event.
    await sleep(50);
    await cdp(tabId, 'Runtime.evaluate', { expression: '0' }).catch(() => {});
  }
  try { return await fn(); } finally {
    S.focusTimers.set(tabId, setTimeout(() => {
      S.focusTimers.delete(tabId);
      if (S.attached.has(tabId)) chrome.debugger.sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {});
    }, 3000));
  }
}

chrome.debugger.onDetach.addListener((src, reason) => {
  if (src.tabId == null) return;
  S.attached.delete(src.tabId);
  S.dialogs.delete(src.tabId);
  if (reason === 'canceled_by_user') {
    // B31: "Annuler" on the debugging bar = Stop.
    S.cdpCanceled = true;
    chrome.storage.local.set({ cdpCanceled: true }).catch(() => {});
    log('Débogage annulé depuis la barre du navigateur : Orca External Browser se met en pause (réactivation depuis le panneau).', 'warn');
    ownedTabs().then((tabs) => tabs.forEach((t) => pauseTab(t.id, 'débogage annulé depuis la barre du navigateur', 'debugger'))).catch(() => {});
    updateBadge();
  }
});

chrome.debugger.onEvent.addListener((src, method, params) => {
  const tabId = src.tabId;
  if (tabId == null) return;
  switch (method) {
    case 'Page.javascriptDialogOpening': {
      if (params.type === 'beforeunload') {
        // B06: never let a "leave site?" prompt reach the owner.
        chrome.debugger.sendCommand({ tabId }, 'Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
        log(`Dialogue « quitter la page » accepté automatiquement (onglet ${tabId})`, 'warn');
        return;
      }
      const d = { type: params.type, message: params.message, defaultPrompt: params.defaultPrompt, url: safeUrl(params.url), t: Date.now() };
      S.dialogs.set(tabId, d);
      log(`Dialogue JS ${d.type} ouvert (onglet ${tabId})`, 'warn');
      for (const fn of S.dialogWaiters.get(tabId) || []) fn(d);
      return;
    }
    case 'Page.javascriptDialogClosed':
      S.dialogs.delete(tabId);
      return;
    case 'Page.downloadWillBegin':
      S.pendingDl.push({ tabId, url: params.url, file: params.suggestedFilename, t: Date.now() });
      if (S.pendingDl.length > 50) S.pendingDl.shift();
      return;
    case 'Page.fileChooserOpened':
      S.fileChoosers.set(tabId, (S.fileChoosers.get(tabId) || 0) + 1);
      log(`Sélecteur de fichiers bloqué (onglet ${tabId})`, 'warn');
      return;
    case 'Page.windowOpen':
      S.windowOpens.push({ tabId, url: params.url, t: Date.now() });
      if (S.windowOpens.length > 50) S.windowOpens.shift();
      return;
    default:
  }
});

function waitDialog(tabId) {
  let fn;
  const p = new Promise((resolve) => { fn = resolve; });
  if (!S.dialogWaiters.has(tabId)) S.dialogWaiters.set(tabId, new Set());
  S.dialogWaiters.get(tabId).add(fn);
  return { promise: p, cancel: () => S.dialogWaiters.get(tabId)?.delete(fn) };
}

/**
 * Run a CDP input; if a JS dialog opens meanwhile, return {dialog} at once (B05).
 * No DOM fallback is ever run while the CDP command may still execute.
 */
async function inputRace(tabId, fn, what, timeoutMs = 6000) {
  const w = waitDialog(tabId);
  try {
    const p = fn();
    const r = await Promise.race([
      p.then(() => ({ done: true })),
      w.promise.then((d) => ({ dialog: d })),
      sleep(timeoutMs).then(() => ({ timeout: true })),
    ]);
    if (r.timeout) {
      trackLateInput(tabId, p); // B67: keep the action token until it is delivered
      const d = S.dialogs.get(tabId);
      if (d) return { dialog: d };
      throw new UserError(`Délai dépassé (${timeoutMs} ms) : ${what} (la page ne répond pas).`, 'timeout');
    }
    return r;
  } finally {
    w.cancel();
  }
}

async function pressKeyCdp(tabId, k) {
  const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk, modifiers: k.modifiers };
  await cdp(tabId, 'Input.dispatchKeyEvent', { type: k.text ? 'keyDown' : 'rawKeyDown', text: k.text, unmodifiedText: k.text, ...base });
  await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}

/** B47: mouseMoved is not awaited on its own (aligned on rAF ≈ 1 Hz in background). */
async function mouseClick(tabId, x, y, { button = 'left', clickCount = 1, modifiers = 0 } = {}) {
  const buttons = { left: 1, right: 2, middle: 4 }[button];
  const all = [cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, modifiers })];
  for (let i = 1; i <= clickCount; i++) {
    all.push(cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, buttons, clickCount: i, modifiers }));
    all.push(cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, buttons: 0, clickCount: i, modifiers }));
  }
  await Promise.all(all);
}

// ------------------------------------------------------------------ focus guard (B01, B06, B08, B09)
async function guardBegin() {
  S.guardDepth++;
  if (S.guardDepth === 1) {
    try {
      const wins = await chrome.windows.getAll({ windowTypes: ['normal', 'popup'] });
      S.guardWindows = { states: new Map(wins.map((w) => [w.id, w.state])), focused: (wins.find((w) => w.focused) || {}).id ?? null };
    } catch { S.guardWindows = null; }
  }
}

function guardEnd() {
  S.guardDepth = Math.max(0, S.guardDepth - 1);
  S.guardUntil = Date.now() + 1500;
  const snapshot = S.guardWindows;
  // Re-minimize windows our action restored (checked twice: right away and a bit later).
  const check = async () => {
    if (!snapshot) return;
    try {
      for (const w of await chrome.windows.getAll({ windowTypes: ['normal'] })) {
        if (snapshot.states.get(w.id) === 'minimized' && w.state !== 'minimized') {
          await chrome.windows.update(w.id, { state: 'minimized' });
          log('Fenêtre réduite à nouveau (restaurée par une action de la page)', 'warn');
        }
      }
    } catch { /* ignore */ }
  };
  check();
  setTimeout(check, 900);
}

const guardActive = () => S.guardDepth > 0 || Date.now() < S.guardUntil;

async function restoreUserTab(windowId) {
  const id = S.lastUserTab[windowId];
  const t = id != null ? await tryGetTab(id) : null;
  if (t && !await isOwned(t)) {
    await chrome.tabs.update(t.id, { active: true }).catch(() => {});
    return true;
  }
  // No remembered tab: most recently used tab outside the group.
  const cands = [];
  for (const x of await chrome.tabs.query({ windowId })) if (!await isOwned(x)) cands.push(x);
  cands.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  if (cands[0]) { await chrome.tabs.update(cands[0].id, { active: true }).catch(() => {}); return true; }
  return false;
}

chrome.tabs.onActivated.addListener(async ({ tabId, windowId }) => {
  const t = await tryGetTab(tabId);
  if (!t) return;
  if (!await isOwned(t)) {
    S.lastUserTab[windowId] = tabId;
    persist();
    return;
  }
  if (guardActive()) {
    // Activated by an agent action (dialog, repost warning, new tab…): give it back.
    if (await restoreUserTab(windowId)) log(`Onglet ${tabId} activé par la page : focus rendu à l'utilisateur`, 'warn');
  }
});

function matchExpectedPopup(tab) {
  const url = tab.pendingUrl || tab.url || '';
  const now = Date.now();
  const i = S.windowOpens.findIndex((w) => now - w.t < 5000 && (w.url === url || (url && w.url && url.startsWith(w.url.split('#')[0]))));
  if (i >= 0) return S.windowOpens.splice(i, 1)[0];
  return null;
}

async function claimNewTab(tab, sourceTabId) {
  try {
    const [g] = await oebGroups();
    let target = g ? g.windowId : null;
    if (target == null && sourceTabId != null) { const src = await tryGetTab(sourceTabId); if (src) target = src.windowId; } // B69: Opera One (no group)
    if (target != null && target !== tab.windowId) {
      await chrome.tabs.move(tab.id, { windowId: target, index: -1 });
      tab = await chrome.tabs.get(tab.id);
    }
    touchTab(tab.id);
    await addToGroup(tab);
  } catch (e) {
    log(`Nouvel onglet ${tab.id} non regroupé : ${e.message}`, 'warn');
  }
  const sink = sourceTabId != null ? S.newTabSinks.get(sourceTabId) : null;
  if (sink) sink.push(tab.id);
  else for (const s of S.newTabSinks.values()) { s.push(tab.id); break; }
  log(`Nouvel onglet ${tab.id} ouvert par la page, ajouté au groupe`, 'info');
}

chrome.tabs.onCreated.addListener(async (tab) => {
  if (!S.enabled) return;
  const opener = tab.openerTabId != null ? await tryGetTab(tab.openerTabId) : null;
  const openerOwned = opener ? await isOwned(opener) : false;
  let expected = matchExpectedPopup(tab);
  const duringAction = () => guardActive() && S.newTabSinks.size > 0;
  if (!openerOwned && !expected && duringAction()) {
    // The url and the Page.windowOpen event may arrive a little later.
    for (let i = 0; i < 6 && !expected; i++) {
      await sleep(80);
      const t = await tryGetTab(tab.id);
      if (!t) return;
      tab = t;
      expected = matchExpectedPopup(tab);
    }
  }
  // Chrome reports the owner's active tab as opener of a tab opened by our CDP click.
  const webUrl = /^https?:/i.test(tab.pendingUrl || tab.url || '');
  const quirk = duringAction() && webUrl && (!opener || S.lastUserTab[tab.windowId] === opener.id);
  if (!(openerOwned || expected || quirk)) return;
  const source = expected ? expected.tabId : (openerOwned ? opener.id : null);
  if (tab.active) await restoreUserTab(tab.windowId);
  await claimNewTab(tab, source);
});

chrome.windows.onCreated.addListener(async (win) => {
  if (!S.enabled || win.type !== 'popup' || !guardActive()) return;
  await sleep(50);
  const tabs = await chrome.tabs.query({ windowId: win.id }).catch(() => []);
  for (const t of tabs) {
    if (await isOwned(t)) continue;
    const expected = matchExpectedPopup(t);
    const opener = t.openerTabId != null ? await tryGetTab(t.openerTabId) : null;
    if (expected || (opener && await isOwned(opener)) || S.newTabSinks.size > 0) {
      await claimNewTab(t, expected ? expected.tabId : opener && opener.id); // moving the only tab closes the popup
    }
  }
  const prev = S.guardWindows && S.guardWindows.focused;
  if (prev != null && prev !== win.id) chrome.windows.update(prev, { focused: true }).catch(() => {});
});

// ------------------------------------------------------------------ downloads (B07)
chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  (async () => {
    const now = Date.now();
    const i = S.pendingDl.findIndex((d) => now - d.t < 30000 && (d.url === item.url || d.url === item.finalUrl));
    let src = i >= 0 ? S.pendingDl.splice(i, 1)[0] : null;
    if (!src && item.referrer) {
      for (const t of await ownedTabs()) if (t.url === item.referrer) { src = { tabId: t.id }; break; }
    }
    if (!src && guardActive() && S.newTabSinks.size) src = { tabId: [...S.newTabSinks.keys()][0] };
    if (!src) { suggest(); return; }
    suggest();
    await chrome.downloads.cancel(item.id).catch(() => {});
    chrome.downloads.erase({ id: item.id }).catch(() => {});
    const file = item.filename ? item.filename.split(/[\\/]/).pop() : (src.file || 'fichier');
    if (!S.downloads.has(src.tabId)) S.downloads.set(src.tabId, []);
    S.downloads.get(src.tabId).push({ file, url: safeUrl(item.finalUrl || item.url) });
    log(`Téléchargement bloqué : ${file} (onglet ${src.tabId})`, 'warn');
  })().catch(() => suggest());
  return true;
});

// ------------------------------------------------------------------ frames (B14, B28)
async function frameOffset(tabId, frameId) {
  let x = 0, y = 0;
  const tree = S.frameTree.get(tabId);
  let fid = frameId;
  for (let i = 0; fid && i < 10; i++) {
    const node = tree && tree.get(fid);
    if (!node) throw new UserError(`Frame ${fid} inconnue : refaites browser_snapshot.`, 'stale_ref');
    const r = await pageF(tabId, node.parent, 'frameRect', node.index);
    x += r.x; y += r.y;
    fid = node.parent;
  }
  return { x, y };
}

const prefixRefs = (line, fid) => (fid ? line.replace(/\[ref=(e\d+)\]/g, `[ref=f${fid}:$1]`) : line);

/** B14: map extension frameIds to (parent frame, index) through nonce tags. docs: {frameId: docId}. */
async function mapFrames(tab, docs) {
  const tree = new Map();
  const nonce = randomHex(6);
  await pageAll(tab.id, 'tagChildFrames', [nonce]).catch(() => []);
  await sleep(80);
  const tags = await pageAll(tab.id, 'getFrameTag', []).catch(() => []);
  const docToFrame = new Map(Object.entries(docs).map(([f, d]) => [d, Number(f)]));
  for (const t of tags) {
    if (!t.value || typeof t.value !== 'string') continue;
    const [n, parentDoc, idx] = t.value.split(':');
    if (n !== nonce || !docToFrame.has(parentDoc)) continue;
    tree.set(t.frameId, { parent: docToFrame.get(parentDoc), index: Number(idx) });
  }
  return tree;
}

/** Build the whole-tab snapshot: every frame, stitched under its iframe line. */
async function snapshotTab(tab, { root, interactive = false }) {
  if (root) {
    const { frameId, local } = parseRef(root);
    const r = await pageF(tab.id, frameId, 'snapshot', { root: local, interactive });
    return { lines: r.lines.map((l) => prefixRefs(l, frameId)), modals: [], title: r.title, url: r.url, special: r.special };
  }
  const results = await pageAll(tab.id, 'snapshot', [{ interactive }]);
  const top = results.find((r) => r.frameId === 0);
  if (!top || !top.value) throw new UserError(typeof top?.error === 'string' ? top.error : (top?.error?.message || 'Page illisible.'), 'page_error');
  const byFrame = new Map(results.map((r) => [r.frameId, r]));
  const docs = {};
  for (const r of results) if (r.value) docs[r.frameId] = r.value.docId;
  S.docs.set(tab.id, docs);
  const tree = results.length > 1 ? await mapFrames(tab, docs) : new Map();
  S.frameTree.set(tab.id, tree);
  const childAt = new Map(); // `${parent}:${index}` -> frameId
  for (const [fid, n] of tree) childAt.set(`${n.parent}:${n.index}`, fid);
  let frameErrors = 0;
  const stitch = (fid, depth) => {
    const r = byFrame.get(fid);
    const out = [];
    for (const line of r.value.lines) {
      const m = /\[frame=(\d+)\]/.exec(line);
      const clean = prefixRefs(line.replace(/ \[frame=\d+\]/, ''), fid);
      out.push(clean);
      if (!m || depth > 5) continue;
      const indent = (/^\s*/.exec(line)[0]) + '  ';
      const child = childAt.get(`${fid}:${m[1]}`);
      const cr = child != null ? byFrame.get(child) : null;
      if (cr && cr.value) {
        if (cr.value.special) out.push(`${indent}- text: [${cr.value.special}]`);
        for (const l of stitch(child, depth + 1)) out.push(indent + l);
      } else {
        frameErrors++;
        out.push(`${indent}- text: [contenu de frame non lisible${cr && cr.error ? ' : ' + String(cr.error.message || cr.error).slice(0, 80) : ''}]`);
      }
    }
    return out;
  };
  const lines = stitch(0, 0);
  const modals = [];
  for (const r of results) if (r.value) for (const m of r.value.modals || []) modals.push(prefixRefs(m, r.frameId));
  pageAll(tab.id, 'setControlled', [true]).catch(() => {});
  return { lines, modals, title: top.value.title, url: top.value.url, special: top.value.special, frameErrors };
}

// ------------------------------------------------------------------ actions helpers
/** B17: never act on the previous document while a main-frame navigation is in flight. */
async function ensureSettled(tab) {
  const n = navState(tab.id);
  const inFlight = () => n.gen > n.committedGen && n.errorGen !== n.gen && Date.now() - (n.startedAt || 0) < 60000;
  if (!inFlight()) return;
  const t0 = Date.now();
  while (inFlight() && Date.now() - t0 < 5000) await sleep(100);
  if (inFlight()) {
    throw new UserError(`Navigation en cours vers ${safeUrl(n.pendingUrl)} : attendez avec browser_wait_for puis refaites browser_snapshot.`, 'nav_pending');
  }
  if (n.committedGen === n.gen && n.errorGen !== n.gen) {
    S.docs.delete(tab.id);
    throw new UserError("La page vient de changer (navigation terminée) : refaites browser_snapshot avant d'agir.", 'stale_ref');
  }
}

async function locate(tab, ref, opts = {}) {
  await ensureSettled(tab);
  const { frameId, local } = parseRef(ref);
  const docs = S.docs.get(tab.id) || {};
  const loc = await pageF(tab.id, frameId, 'locate', local, { expectedDoc: docs[frameId], ...opts });
  if (!loc.hit && loc.cover) {
    throw new UserError(`L'élément ${ref} (${loc.element}) est recouvert par ${loc.cover} : fermez d'abord ce qui le masque (popup, bannière…) ou faites défiler.`, 'covered');
  }
  let x = loc.x, y = loc.y, rect = loc.rect;
  if (frameId) {
    const off = await frameOffset(tab.id, frameId);
    x += off.x; y += off.y;
    rect = { ...rect, x: rect.x + off.x, y: rect.y + off.y };
  }
  return { ...loc, x: Math.round(x), y: Math.round(y), rect, frameId, local, targetLocal: loc.targetRef || local };
}

/**
 * Problem 1: resolve a CSS selector or a visible text to a ref (any frame, top frame first).
 * index picks among the visible matches (document order). The ref is valid for locate().
 */
async function findRef(tab, { selector, text, exact = false, index = 0 }) {
  await ensureSettled(tab);
  const what = selector != null ? `au sélecteur « ${selector} »` : `au texte « ${text} »${exact ? ' (exact)' : ''}`;
  const res = (await pageAll(tab.id, 'findTarget', [{ selector, text, exact, limit: index + 20 }])).sort((a, b) => a.frameId - b.frameId);
  const bad = res.find((r) => r.error && r.error.code === 'bad_selector');
  if (bad) throw new UserError(bad.error.message, 'bad_selector');
  const all = [];
  for (const r of res) if (r.value) for (const m of r.value.matches) all.push({ ...m, frameId: r.frameId, docId: r.value.docId });
  if (!all.length) throw new UserError(`Aucun élément visible ne correspond ${what} : vérifiez avec browser_snapshot (ou faites défiler).`, 'not_found');
  if (index >= all.length) throw new UserError(`index ${index} hors limites : ${all.length} élément(s) visible(s) correspondent ${what}.`, 'not_found');
  const m = all[index];
  const docs = { ...(S.docs.get(tab.id) || {}) };
  if (docs[m.frameId] !== m.docId) {
    docs[m.frameId] = m.docId;
    S.docs.set(tab.id, docs);
  }
  if (m.frameId && !(S.frameTree.get(tab.id) || new Map()).has(m.frameId)) {
    const allDocs = {};
    for (const r of res) if (r.value) allDocs[r.frameId] = r.value.docId;
    S.frameTree.set(tab.id, await mapFrames(tab, allDocs));
  }
  return { ref: m.frameId ? `f${m.frameId}:${m.ref}` : m.ref, matches: all.length, element: m.element };
}

/** Number of locators given among ref / selector / text / x+y. */
function locatorCount(p, { allowText = true, allowXY = true } = {}) {
  const xy = p.x != null || p.y != null;
  if (xy && (p.x == null || p.y == null)) throw new UserError('x et y vont ensemble (coordonnées dans la zone visible de l\'onglet, en px CSS).', 'bad_args');
  if (xy && !allowXY) throw new UserError('x/y non pris en charge ici.', 'bad_args');
  if (p.text != null && !allowText) throw new UserError('text non pris en charge ici.', 'bad_args');
  return [p.ref != null, p.selector != null, allowText && p.text != null, xy].filter(Boolean).length;
}

/** Problem 1: target of a click — ref, selector, text or viewport coordinates. */
async function clickTarget(tab, p) {
  const n = locatorCount(p);
  if (n !== 1) throw new UserError('Indiquez exactement une cible : ref, selector, text, ou x+y.', 'bad_args');
  if (p.x != null) {
    await ensureSettled(tab);
    const r = await page(tab.id, 'refAt', p.x, p.y);
    const docs = { ...(S.docs.get(tab.id) || {}) };
    docs[0] = r.docId;
    S.docs.set(tab.id, docs);
    return {
      x: Math.round(p.x), y: Math.round(p.y), rect: r.rect, frameId: 0, local: r.ref, targetLocal: r.ref, ref: r.ref, hit: true,
      element: `${r.element} @(${Math.round(p.x)}, ${Math.round(p.y)})`, newContext: r.newContext, isFile: r.isFile,
    };
  }
  let ref = p.ref, found = null;
  if (ref == null) { found = await findRef(tab, p); ref = found.ref; }
  const loc = await locate(tab, ref);
  return { ...loc, ref, matches: found ? found.matches : undefined };
}

async function tabVisible(tab) {
  if (!tab.active) return false;
  try { return (await chrome.windows.get(tab.windowId)).state !== 'minimized'; } catch { return false; }
}

let actionSeq = 0;
const TOKEN_TTL_MS = 30000;      // safety net only: renewed every TOKEN_RENEW_MS while the action runs
const TOKEN_RENEW_MS = 5000;

/** CDP inputs abandoned by inputRace on timeout may still be delivered later (B67). */
function trackLateInput(tabId, p) {
  let set = S.lateInput.get(tabId);
  if (!set) S.lateInput.set(tabId, set = new Set());
  set.add(p);
  p.catch(() => {}).finally(() => set.delete(p));
}

async function waitLateInput(tabId, maxMs = 20000) {
  const set = S.lateInput.get(tabId);
  if (!set || !set.size) return;
  await Promise.race([Promise.allSettled([...set]), sleep(maxMs)]);
}

/**
 * Begin an agent action in the page (tokens for takeover detection, B11). B67: the token
 * goes to EVERY frame of the tab (keys go to the focused frame, which may be any iframe),
 * is renewed while the action runs (slow typing can last minutes), and is only released
 * once the CDP inputs of the action have really been delivered.
 */
async function actionBegin(tab, frameId) {
  const id = `a${++actionSeq}`;
  const everyFrame = (fn, ...args) => withTimeout(pageAll(tab.id, fn, args, 1500), 2500, 'jeton').catch(() => null);
  await overlayCall(tab.id, 'actionBegin', id, TOKEN_TTL_MS);
  if (frameId) await withTimeout(pageF(tab.id, frameId, 'actionBegin', id, TOKEN_TTL_MS), 1200, 'jeton').catch(() => {});
  await everyFrame('actionBegin', id, TOKEN_TTL_MS);
  const renew = setInterval(() => { everyFrame('actionBegin', id, TOKEN_TTL_MS); }, TOKEN_RENEW_MS);
  return async () => {
    try { await waitLateInput(tab.id); } finally {
      clearInterval(renew);
      await everyFrame('actionEnd', id);
      await overlayCall(tab.id, 'actionEnd', id); // the overlay state even if pageAll failed
    }
  };
}

/** Observe what an input caused (B01, B07, B39): navigation, new tabs, downloads. */
async function observe(tab, before, newTabs, { windowMs = 400, expectNewTab = false } = {}) {
  const t0 = Date.now();
  const n = navState(tab.id);
  let navigated = false;
  for (;;) {
    await sleep(120);
    if (S.dialogs.has(tab.id)) break;
    if (n.gen > before.gen) { navigated = true; break; }
    const el = Date.now() - t0;
    if (el > windowMs && (!expectNewTab || newTabs.length || el > 1500)) break;
  }
  let res = {};
  if (navigated) {
    const w = await waitLoad(tab.id, { timeoutMs: 15000, startGen: before.gen, afterNav: true });
    res = { navigated: true, url: w.tab.url, title: w.tab.title, timedOut: w.timedOut || undefined, netError: w.netError };
    S.docs.delete(tab.id);
  } else {
    const t = await tryGetTab(tab.id);
    const spa = n.spaAt && n.spaAt > before.t;
    res = { navigated: false, url: t && t.url, title: t && t.title };
    if (spa || (t && t.url !== before.url)) res.urlChanged = true;
  }
  if (newTabs.length) {
    const infos = [];
    for (const id of new Set(newTabs)) { const t = await tryGetTab(id); if (t) infos.push({ tabId: t.id, url: t.pendingUrl || t.url, title: t.title }); }
    res.newTabs = infos;
  }
  const dl = S.downloads.get(tab.id);
  if (dl && dl.length) { res.downloads = dl.map((d) => ({ ...d, blocked: true })); S.downloads.delete(tab.id); res.warning = `Téléchargement bloqué : ${dl.map((d) => d.file).join(', ')} (Orca External Browser n'enregistre aucun fichier).`; }
  if (S.dialogs.has(tab.id)) res.dialog = S.dialogs.get(tab.id);
  if (S.fileChoosers.get(tab.id)) { res.fileChooser = 'blocked'; S.fileChoosers.delete(tab.id); }
  if (S.pausedTabs.has(tab.id)) {
    res.paused = true;
    res.pausedReason = S.pauseInfo.get(tab.id);
    res.warning = (res.warning ? res.warning + ' ' : '') + `Pause pendant l'action (action effectuée) : ${pauseText(tab.id)}.`;
  }
  return res;
}

/** Common wrapper for input actions: guard, tokens, observation. */
async function inputAction(tab, frameId, run, { expectNewTab = false } = {}) {
  const n = navState(tab.id);
  const before = { gen: n.gen, url: tab.url, t: Date.now() };
  const newTabs = [];
  S.newTabSinks.set(tab.id, newTabs);
  await neutralizeBeforeUnload(tab.id).catch(() => {}); // guard script in the current document too
  await guardBegin();
  const end = await actionBegin(tab, frameId);
  try {
    const r = await run();
    if (r && r.dialog) {
      return { ...r.result, dialog: r.dialog, warning: `Un dialogue JS ${r.dialog.type} s'est ouvert : répondez avec browser_handle_dialog.` };
    }
    const o = await observe(tab, before, newTabs, { expectNewTab });
    return { ...(r && r.result), ...o, warning: [r && r.result && r.result.warning, o.warning].filter(Boolean).join(' ') || undefined };
  } finally {
    S.newTabSinks.delete(tab.id);
    guardEnd();
    end();
  }
}

function mods(list = []) {
  const m = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
  return list.reduce((a, k) => a | (m[k] || 0), 0);
}

/** One field of browser_type (ref or selector). Text is inserted at once, never key by key. */
async function typeOne(tab, { ref, selector, text, element, clear = true, submit = false }) {
  if ((ref == null) === (selector == null)) throw new UserError('Indiquez ref ou selector pour le champ.', 'bad_args');
  if (ref == null) ref = (await findRef(tab, { selector })).ref;
  const { frameId, local } = parseRef(ref);
  const docs = S.docs.get(tab.id) || {};
  const loc = await locate(tab, ref, { requireEditable: true });
  if (loc.error) throw new UserError(loc.error.message, loc.error.code);
  const label = `Saisie dans ${element || loc.element}…`;
  S.lastAction.set(tab.id, { x: loc.x, y: loc.y, label, ref, docId: docs[0] });
  await overlayCall(tab.id, 'pointer', { x: loc.x, y: loc.y, rect: loc.rect, label, animate: S.animations, visible: await tabVisible(tab) });
  return inputAction(tab, frameId, async () => {
    const f = await pageF(tab.id, frameId, 'focusField', local, { expectedDoc: docs[frameId], clear, mode: 'type' });
    const isPassword = f.type === 'password';
    let via = 'cdp', blocked = false, dialog = null;
    const domOnly = ['date', 'time', 'month', 'week', 'datetime-local', 'color', 'range'].includes(f.type);
    if (domOnly) { blocked = true; via = 'dom'; }
    if (!domOnly) try {
      await withFocus(tab.id, async () => {
        if (!clear && !f.caretAtEnd) await pressKeyCdp(tab.id, parseKey('End'));
        if (text) {
          const r = await inputRace(tab.id, () => cdp(tab.id, 'Input.insertText', { text }), 'saisie');
          if (r.dialog) dialog = r.dialog;
        } else if (clear && f.before) {
          await pressKeyCdp(tab.id, parseKey('Backspace'));
        }
      });
    } catch (e) {
      if (!e.cdpBlocked) throw e;
      blocked = true;
      via = 'dom';
    }
    if (dialog) return { dialog, result: { ok: true, element: loc.element, via } };
    const st = await pageF(tab.id, frameId, 'fieldState', local);
    let value = st.value;
    let warning;
    if (f.kind === 'input' || f.kind === 'textarea') {
      const expected = expectedValue(f.before, text, clear, f.maxLength);
      if (blocked || (text && !st.trusted && value !== expected)) {
        // B03: DOM fallback only when CDP did not reach the field.
        const r = await pageF(tab.id, frameId, 'domFill', local, expected);
        value = r.value;
        via = 'dom';
        if (r.badInput || (text && value === '' && expected !== '')) {
          await pageF(tab.id, frameId, 'restoreValue', local, f.before);
          const hint = formatHint(f.type);
          throw new UserError(`Valeur refusée par le champ ${f.type} : « ${text} »${hint ? ` (format attendu : ${hint})` : ''}. Ancienne valeur restaurée.`, 'bad_value');
        }
      } else if (st.prevented && value !== expected) {
        warning = 'La page a refusé la saisie (évènement annulé) : valeur non modifiée par Orca External Browser.';
      } else if (st.badInput || (text && value === '' && expected !== '')) {
        await pageF(tab.id, frameId, 'restoreValue', local, f.before);
        const hint = formatHint(f.type);
        throw new UserError(`Valeur refusée par le champ ${f.type} : « ${text} »${hint ? ` (format attendu : ${hint})` : ''}. Ancienne valeur restaurée.`, 'bad_value');
      } else if (value !== expected) {
        warning = 'Valeur transformée par la page (masque, majuscules ou maxlength) : voir value.';
      }
    } else if (text && !String(value).includes(text.split('\n')[0])) {
      if (blocked || !st.trusted) {
        const r = await pageF(tab.id, frameId, 'domFill', local, clear ? text : `${f.before || ''}${text}`);
        value = r.value;
        via = 'dom';
      } else warning = 'Le texte ne figure pas tel quel dans la zone (transformé par la page ?).';
    }
    await pageF(tab.id, frameId, 'endFieldWatch').catch(() => {});
    if (submit) {
      const fi = await pageF(tab.id, frameId, 'fieldInfo', local);
      if (f.kind === 'textarea' || f.kind === 'contenteditable') {
        // B48: Enter would add a newline; submit the form instead.
        if (!await pageF(tab.id, frameId, 'domSubmit', local)) warning = (warning ? warning + ' ' : '') + 'submit ignoré : aucun formulaire autour de ce champ.';
      } else if (blocked) {
        await pageF(tab.id, frameId, 'domKey', parseKey('Enter'), local);
      } else {
        const k = parseKey('Enter');
        if (fi.newContextOnSubmit) k.modifiers |= CTRL;
        const r = await withFocus(tab.id, () => inputRace(tab.id, () => pressKeyCdp(tab.id, k), 'Entrée'));
        if (r.dialog) return { dialog: r.dialog, result: { ok: true, element: loc.element, via, value: isPassword ? '••••' : value } };
      }
    }
    return { result: { ok: true, element: loc.element, ref, via, value: isPassword ? (value ? '••••' : '') : value, warning } };
  });
}

// ------------------------------------------------------------------ commands
/**
 * B69 (browser_status): every window with its active tab id (to check Orca External Browser never changes it),
 * whether it holds a protected tab, and its Orca External Browser tabs with their idle time.
 */
async function tabsByWindow(tabs) {
  const now = Date.now();
  const wins = await chrome.windows.getAll({ windowTypes: ['normal', 'popup'], populate: true }).catch(() => []);
  const owned = new Set(tabs.map((t) => t.id));
  const out = wins.map((w) => {
    const active = (w.tabs || []).find((t) => t.active);
    return {
      windowId: w.id, type: w.type, state: w.state, focused: !!w.focused, activeTabId: active ? active.id : null,
      activeIsOeb: active ? owned.has(active.id) : undefined,
      protectedTab: (w.tabs || []).some((t) => !owned.has(t.id) && isProtectedTab(t, protectedList())) || undefined,
      oeb: S.ownWindowId === w.id || undefined, tabCount: (w.tabs || []).length, tabs: [],
    };
  });
  for (const t of tabs) {
    let w = out.find((x) => x.windowId === t.windowId);
    if (!w) { w = { windowId: t.windowId, tabs: [] }; out.push(w); }
    w.tabs.push(housekeepingInfo(t, now));
  }
  return { windows: out };
}

const COMMANDS = {
  async status() {
    const tabs = await ownedTabs();
    let color = null;
    try { const [g] = await oebGroups(); color = g ? g.color : null; } catch { /* ignore */ }
    return {
      extensionVersion: VERSION, browserName: BROWSER.label, enabled: S.enabled, ownedTabs: tabs.length,
      pausedSites: S.pausedSites, pausedTabs: [...S.pausedTabs], animations: S.animations, groupColor: color,
      userAgent: navigator.userAgent, sidePanel: !!chrome.sidePanel, cdpCanceled: S.cdpCanceled,
      detection: { ...BROWSER_PROBE, looseTabs: S.looseTabs.size },
      housekeeping: { tabIdleCloseMin: idleCloseMin(), protectedUrls: protectedList(), ownWindowId: S.ownWindowId },
      ...await tabsByWindow(tabs),
    };
  },

  async list_tabs() {
    const tabs = await ownedTabs();
    return { tabs: tabs.map(tabInfo) };
  },

  async new_tab({ url, waitUntil = 'load', keep = false, reuseTabIds, reuseAfterSec = 90, maxTabs = 4 }) {
    checkUrlPolicy(url, { pausedSites: S.pausedSites, allowPrivateNetwork: S.policy.allowPrivateNetwork });
    // B69: reuse an idle tab of the same MCP session (ids given by the bridge) rather than pile up tabs.
    if (Array.isArray(reuseTabIds) && reuseTabIds.length) {
      const now = Date.now();
      const cands = [];
      for (const id of reuseTabIds.slice(0, 50)) {
        const t = await tryGetTab(id);
        if (!t || !await isOwned(t)) continue;
        cands.push({
          id, tab: t, lastUse: S.tabUse.get(id) ?? 0, keep: S.keepTabs.has(id), paused: S.pausedTabs.has(id), busy: tabBusy(id),
          active: !!t.active, protectedTab: isProtectedTab(t, protectedList()) || S.dialogs.has(id) || !/^https?:|^about:blank/.test(t.url || ''),
        });
      }
      const pick = pickReuse(cands, { now, reuseAfterSec: clampInt(reuseAfterSec, 0, 86400, 90), maxTabs: clampInt(maxTabs, 0, 100, 4) });
      if (pick) {
        try {
          const out = await COMMANDS.navigate({ tabId: pick.id, url, waitUntil });
          if (keep) S.keepTabs.add(pick.id);
          log(`Onglet ${pick.id} de la session réutilisé (au lieu d'un nouvel onglet)`);
          return { ...out, reused: true, previousUrl: safeUrl(pick.tab.url || ''), keep: S.keepTabs.has(pick.id) };
        } catch (e) {
          log(`Réutilisation de l'onglet ${pick.id} impossible (${e.message}) : nouvel onglet`, 'warn');
        }
      }
    }
    const tab = await createOwnedTab(url);
    touchTab(tab.id);
    if (keep) S.keepTabs.add(tab.id);
    try {
      await addToGroup(tab);
    } catch (e) {
      await chrome.tabs.remove(tab.id).catch(() => {}); // B63: never leave an orphan
      throw new UserError(`Impossible de ranger le nouvel onglet dans le groupe : ${e.message}`, 'group_error');
    }
    // From here the tabId is always returned (B04).
    return lock.run(tab.id, async () => {
      let res = { tab, timedOut: false };
      if (waitUntil !== 'none') res = await waitLoad(tab.id, { afterNav: false, timeoutMs: 30000 });
      else res.tab = (await tryGetTab(tab.id)) || tab;
      const out = await probeScriptable(navResult(res, url, { tab: res.tab }));
      if (keep && out && typeof out === 'object') out.keep = true;
      if (S.looseTabs.has(tab.id) && out && typeof out === 'object') {
        out.grouped = false;
        out.note = `Onglet piloté hors groupe : ${BROWSER.label} ne permet pas aux extensions de créer le groupe « ${GROUP_TITLE} ».`;
      }
      return out;
    });
  },

  async navigate({ tabId, url, waitUntil = 'load' }) {
    checkUrlPolicy(url, { pausedSites: S.pausedSites, allowPrivateNetwork: S.policy.allowPrivateNetwork });
    return withTab({ tabId }, async (tab) => {
      await neutralizeBeforeUnload(tab.id);
      const gen0 = navState(tab.id).gen;
      const updated = await chrome.tabs.update(tab.id, { url });
      S.docs.delete(tab.id);
      if (waitUntil === 'none') {
        // Keep the lock until the navigation started (B10/B17).
        const t0 = Date.now();
        while (navState(tab.id).gen === gen0 && Date.now() - t0 < 2000) await sleep(50);
        const t = (await tryGetTab(tab.id)) || updated;
        return { ...tabInfo(t), requestedUrl: url, pendingUrl: t.pendingUrl || url, status: 'loading', navigationPending: true };
      }
      const res = await waitLoad(tab.id, { afterNav: true, startGen: gen0, timeoutMs: 30000, startMs: 2500 });
      return probeScriptable(navResult(res, url, { gen0 }));
    });
  },

  async wait_for({ tabId, text, textGone, selector, selectorGone, ref, time, timeoutMs = 15000 }) {
    const conds = [text, textGone, selector, selectorGone, ref].filter((v) => v != null).length;
    if (time != null && conds) throw new UserError('time ne se combine pas avec text/textGone/selector/ref.', 'bad_args');
    if (conds > 1) throw new UserError('Une seule condition à la fois : text, textGone, selector, selectorGone ou ref.', 'bad_args');
    const first = await resolveTab(tabId, { allowDialog: false });
    if (time != null) {
      const ms = clampInt(time * 1000, 0, 30000, 0);
      await sleep(ms);
      return { ok: true, waited: ms / 1000 };
    }
    timeoutMs = clampInt(timeoutMs, 0, 60000, 15000);
    const deadline = Date.now() + timeoutMs;
    if (!conds) {
      const r = await waitLoad(first.id, { timeoutMs });
      return { ok: !r.timedOut, status: r.tab.status, timedOut: r.timedOut || undefined };
    }
    const parsedRef = ref != null ? parseRef(ref) : null;
    // true when the awaited condition holds.
    const check = async (tab, budget) => {
      if (parsedRef) {
        const v = await withTimeout(pageF(tab.id, parsedRef.frameId, 'probe', { ref: parsedRef.local }), budget, 'recherche');
        return v === true;
      }
      if (selector != null || selectorGone != null) {
        const res = await withTimeout(pageAll(tab.id, 'probe', [{ selector: selector != null ? selector : selectorGone }], budget), budget, 'recherche');
        const bad = res.find((r) => r.error && r.error.code === 'bad_selector');
        if (bad) throw new UserError(bad.error.message, 'bad_selector');
        const found = res.some((r) => r.value === true);
        return selector != null ? found : !found;
      }
      const res = await withTimeout(pageAll(tab.id, 'hasText', [text != null ? text : textGone], budget), budget, 'recherche');
      const found = res.some((r) => r.value === true);
      return text != null ? found : !found;
    };
    let lastErr = null;
    for (let i = 0; ; i++) {
      const tab = await resolveTab(first.id); // B27: closed / ungrouped / paused / dialog -> immediate error
      const remaining = Math.max(300, Math.min(SCRIPT_TIMEOUT_MS, deadline - Date.now()));
      try {
        if (await check(tab, remaining)) return { ok: true, ms: timeoutMs - (deadline - Date.now()) };
        lastErr = null;
      } catch (e) {
        if (e instanceof UserError && e.code === 'bad_selector') throw e;
        const permanent = e instanceof UserError && ['policy_blocked', 'store_blocked', 'internal_page', 'blank_page', 'error_page'].includes(e.code) && tab.status === 'complete';
        if (permanent) throw e;
        lastErr = e;
      }
      if (Date.now() >= deadline) break;
      await sleep(Math.min(250, Math.max(0, deadline - Date.now())));
    }
    const what = text != null ? `l'apparition de « ${text} »` : textGone != null ? `la disparition de « ${textGone} »`
      : selector != null ? `un élément visible « ${selector} »` : selectorGone != null ? `la disparition de « ${selectorGone} »` : `l'élément ${ref}`;
    throw new UserError(`Délai dépassé (${timeoutMs} ms) en attendant ${what}${lastErr ? ` (dernière erreur : ${lastErr.message})` : ''}.`, 'timeout');
  },

  async snapshot({ tabId, root, maxChars = 20000, offset = 0, interactive = false }) {
    return withTab({ tabId }, async (tab) => {
      maxChars = clampInt(maxChars, 1000, 200000, 20000);
      const r = await snapshotTab(tab, { root, interactive });
      const p = paginate(r.lines, clampInt(offset, 0, 1e7, 0), maxChars);
      showOverlay(tab.id);
      const nav = navState(tab.id);
      const head = [];
      if (r.modals.length) head.push('Fenêtres modales ouvertes :', ...r.modals.map((m) => '  ' + m), '---');
      if (r.special) head.push(`[${r.special}]`);
      if (!r.lines.length && !r.special) head.push('[page vide ou sans contenu lisible]');
      return {
        tabId: tab.id, title: r.title || tab.title, url: r.url, snapshot: head.concat(p.text ? [p.text] : []).join('\n'),
        truncated: p.truncated, nextOffset: p.nextOffset, totalLines: p.totalLines, maxChars,
        navigationPending: tab.status === 'loading' || undefined, httpStatus: nav.httpStatus || undefined,
      };
    });
  },

  async click({ tabId, ref, selector, text, exact = false, index = 0, x, y, element, button = 'left', doubleClick = false, modifiers = [] }) {
    return withTab({ tabId }, async (tab) => {
      if (modifiers.includes('Shift')) throw new UserError('Shift+clic ouvrirait une nouvelle fenêtre au premier plan : refusé.', 'bad_args');
      const loc = await clickTarget(tab, { ref, selector, text, exact, index, x, y });
      ref = loc.ref;
      if (loc.isFile) throw new UserError(`L'élément ${ref} est un champ d'envoi de fichier : non pris en charge (aucun sélecteur de fichiers ne sera ouvert).`, 'file_input');
      let m = mods(modifiers);
      let background = false;
      if (loc.newContext && button === 'left' && !m) { m = CTRL; background = true; } // B01: open in a background tab
      const label = `Clic sur ${element || loc.element}`;
      S.lastAction.set(tab.id, { x: loc.x, y: loc.y, label, ref, docId: (S.docs.get(tab.id) || {})[0] });
      await overlayCall(tab.id, 'pointer', { x: loc.x, y: loc.y, rect: loc.rect, label, animate: S.animations, visible: await tabVisible(tab) });
      return inputAction(tab, loc.frameId, async () => {
        let via = 'cdp';
        let r;
        const probe0 = loc.frameId ? await pageF(tab.id, loc.frameId, 'clickProbe').catch(() => null) : null;
        try {
          r = await withFocus(tab.id, () => inputRace(tab.id, () => mouseClick(tab.id, loc.x, loc.y, { button, clickCount: doubleClick ? 2 : 1, modifiers: m }), 'clic'));
        } catch (e) {
          if (!e.cdpBlocked) throw e;
          via = 'dom';
          await pageF(tab.id, loc.frameId, 'domClick', loc.targetLocal);
          r = {};
        }
        if (probe0 != null && via === 'cdp' && !r.dialog && button === 'left') {
          // Background tabs may not route input into out-of-process iframes: check delivery.
          await sleep(60);
          const probe1 = await pageF(tab.id, loc.frameId, 'clickProbe').catch(() => null);
          if (probe1 === probe0) { await pageF(tab.id, loc.frameId, 'domClick', loc.targetLocal); via = 'dom (iframe)'; }
        }
        overlayCall(tab.id, 'clickEffect', loc.x, loc.y);
        return {
          dialog: r.dialog,
          result: {
            ok: true, element: loc.element, ref, via, openedInBackground: background || undefined,
            retargeted: loc.retargeted || undefined, matches: loc.matches > 1 ? loc.matches : undefined,
          },
        };
      }, { expectNewTab: background });
    });
  },

  async hover({ tabId, ref, element }) {
    return withTab({ tabId }, async (tab) => {
      const loc = await locate(tab, ref);
      const label = `Survol de ${element || loc.element}`;
      await overlayCall(tab.id, 'pointer', { x: loc.x, y: loc.y, rect: loc.rect, label, animate: S.animations, visible: await tabVisible(tab) });
      const end = await actionBegin(tab, loc.frameId);
      try {
        let via = 'cdp', pending;
        try {
          const p = cdp(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: loc.x, y: loc.y });
          const r = await Promise.race([p.then(() => 'ok'), sleep(150).then(() => 'pending')]);
          pending = r === 'pending' || undefined; // B47
          p.catch(() => {});
        } catch (e) {
          if (!e.cdpBlocked) throw e;
          via = 'dom';
          await pageF(tab.id, loc.frameId, 'domHover', loc.local);
        }
        return { ok: true, element: loc.element, via, pending };
      } finally { end(); }
    });
  },

  async type({ tabId, ref, selector, text, element, clear = true, submit = false, fields }) {
    // The owner forbids slow typing: text is always inserted at once (Input.insertText).
    if (fields) {
      if (ref != null || selector != null || text != null) throw new UserError('fields ne se combine pas avec ref/selector/text.', 'bad_args');
      if (!fields.length) throw new UserError('fields est vide.', 'bad_args');
      return withTab({ tabId }, async (tab) => {
        const done = [];
        for (let i = 0; i < fields.length; i++) {
          const f = fields[i];
          try {
            done.push(await typeOne(tab, { ...f, clear: f.clear != null ? f.clear : clear, submit: submit && i === fields.length - 1 }));
          } catch (e) {
            const where = f.ref || f.selector || '?';
            throw new UserError(`Champ ${i + 1}/${fields.length} (${where}) : ${e.message}`, e.code || 'error', { done });
          }
        }
        return { ok: true, fields: done, warning: done.map((d) => d.warning).filter(Boolean).join(' ') || undefined };
      });
    }
    if (text == null) throw new UserError('text requis (ou fields).', 'bad_args');
    return withTab({ tabId }, (tab) => typeOne(tab, { ref, selector, text, element, clear, submit }));
  },

  async press_key({ tabId, key, ref }) {
    const k = parseKey(key); // B35: validate before acting
    return withTab({ tabId }, async (tab) => {
      let frameId = 0, local = null, loc = null;
      if (ref) {
        ({ frameId, local } = parseRef(ref));
        loc = await locate(tab, ref);
        if (loc.isFile && (k.key === 'Enter' || k.key === ' ')) throw new UserError(`L'élément ${ref} est un champ d'envoi de fichier : non pris en charge.`, 'file_input');
        await overlayCall(tab.id, 'pointer', { x: loc.x, y: loc.y, rect: loc.rect, label: `Touche ${key}`, animate: S.animations, visible: await tabVisible(tab) });
        await pageF(tab.id, frameId, 'focusField', local, { expectedDoc: (S.docs.get(tab.id) || {})[frameId], clear: false, mode: 'key' });
        if (loc.newContext && (k.key === 'Enter') && !k.modifiers) k.modifiers = CTRL; // B01
      } else {
        await overlayCall(tab.id, 'working', `Touche ${key}`);
      }
      return inputAction(tab, frameId, async () => {
        let via = 'cdp', r = {};
        try {
          r = await withFocus(tab.id, () => inputRace(tab.id, () => pressKeyCdp(tab.id, k), 'touche'));
        } catch (e) {
          if (!e.cdpBlocked) throw e;
          via = 'dom';
          await pageF(tab.id, frameId, 'domKey', k, local);
        }
        return { dialog: r.dialog, result: { ok: true, key, via } };
      });
    });
  },

  async select_option({ tabId, ref, values, element }) {
    return withTab({ tabId }, async (tab) => {
      const loc = await locate(tab, ref);
      await overlayCall(tab.id, 'pointer', { x: loc.x, y: loc.y, rect: loc.rect, label: `Choix dans ${element || loc.element}`, animate: S.animations, visible: await tabVisible(tab) });
      const end = await actionBegin(tab, loc.frameId);
      try {
        const r = await pageF(tab.id, loc.frameId, 'selectOption', loc.local, values, { expectedDoc: (S.docs.get(tab.id) || {})[loc.frameId] });
        return { ok: true, changed: r.changed, selected: r.selected };
      } finally { end(); }
    });
  },

  async scroll({ tabId, ref, direction = 'down', amount = 0.8 }) {
    return withTab({ tabId }, async (tab) => {
      let frameId = 0, local;
      if (ref) ({ frameId, local } = parseRef(ref));
      overlayCall(tab.id, 'working', 'Défilement');
      const end = await actionBegin(tab, frameId);
      try {
        const r = await pageF(tab.id, frameId, 'scroll', { ref: local, direction, amount, expectedDoc: ref ? (S.docs.get(tab.id) || {})[frameId] : undefined });
        if (r.needsWheel) {
          const off = frameId ? await frameOffset(tab.id, frameId) : { x: 0, y: 0 };
          const vert = direction === 'down' || direction === 'up';
          const sign = direction === 'down' || direction === 'right' ? 1 : -1;
          const px = amount > 5 ? amount : 400 * amount;
          await cdp(tab.id, 'Input.dispatchMouseEvent', {
            type: 'mouseWheel', x: r.x + off.x, y: r.y + off.y, deltaX: vert ? 0 : sign * px, deltaY: vert ? sign * px : 0,
          });
          return { scrolled: 'iframe (molette)', ok: true };
        }
        return r;
      } finally { end(); }
    });
  },

  async screenshot({ tabId, fullPage = false, quality = 60, maxWidth = 1280, showOverlay: withOverlay = true }) {
    return withTab({ tabId }, async (tab) => {
      quality = clampInt(quality, 20, 90, 60);
      maxWidth = clampInt(maxWidth, 100, 4096, 1280);
      const overlayOn = withOverlay && S.animations;
      const info = await withTimeout(page(tab.id, 'info'), 2000, 'info').catch(() => null);
      if (overlayOn) await overlayCall(tab.id, 'captureOverlay', { on: true, last: S.lastAction.get(tab.id) || null, fullPage });
      else await overlayCall(tab.id, 'setOverlayHidden', true);
      await overlayCall(tab.id, 'keepPainting', true);
      let probe = null;
      try {
        const m = await cdp(tab.id, 'Page.getLayoutMetrics').catch((e) => {
          if (e.cdpBlocked) throw new UserError(`Capture impossible : ${e.message}`, e.code);
          throw e;
        });
        const vp = m.cssVisualViewport || m.visualViewport;
        const content = m.cssContentSize || m.contentSize;
        const dpr = (info && info.dpr) || 1;
        const w = Math.max(1, Math.round(vp.clientWidth));
        const fullH = Math.round(content.height);
        let h = Math.max(1, Math.round(fullPage ? fullH : vp.clientHeight));
        // B25: device pixels, GPU texture limit (16 000 px) and a total pixel budget.
        let scale = Math.min(1, maxWidth / (w * dpr), 16000 / (w * dpr), Math.sqrt(40e6 / (w * h * dpr * dpr)));
        let truncated = false;
        if (h * dpr * scale > 16000) { h = Math.floor(16000 / (dpr * scale)); truncated = true; }
        const x = fullPage ? 0 : vp.pageX;
        const y = fullPage ? 0 : vp.pageY;
        // B13: keep frames coming while the capture waits for one.
        probe = setInterval(() => { chrome.debugger.sendCommand({ tabId: tab.id }, 'Runtime.evaluate', { expression: '0' }).catch(() => {}); }, 250);
        let data = null;
        let lastErr = null;
        for (let attempt = 0; attempt < 4 && !data; attempt++) {
          try {
            const r = await withTimeout(cdp(tab.id, 'Page.captureScreenshot', {
              format: 'jpeg', quality, captureBeyondViewport: fullPage, fromSurface: true,
              clip: { x, y, width: w, height: h, scale: scale * dpr > 0 ? scale : 1 },
            }), CAPTURE_ATTEMPT_MS, 'capture');
            if (r.data.length > 1_400_000) { quality = Math.max(20, Math.round(quality * 0.6)); scale *= 0.7; continue; }
            data = r.data;
          } catch (e) {
            lastErr = e;
            if (e.timeout) { await detach(tab.id); continue; } // abandon the stuck command
            if (/-32000|Unable to capture/i.test(e.message)) { scale *= 0.6; continue; }
            throw e;
          }
        }
        if (!data) {
          let why = '';
          try { if ((await chrome.windows.get(tab.windowId)).state === 'minimized') why = ' (fenêtre du navigateur réduite)'; } catch { /* ignore */ }
          throw new UserError(`Capture impossible : l'onglet en arrière-plan n'a produit aucune image${why}. Réessayez, ou lisez la page avec browser_snapshot / browser_get_text.${lastErr ? ` [${lastErr.message}]` : ''}`, 'capture_failed');
        }
        const pxW = Math.round(w * dpr * scale), pxH = Math.round(h * dpr * scale);
        return { tabId: tab.id, data, mimeType: 'image/jpeg', width: pxW, height: pxH, bytes: Math.round(data.length * 3 / 4), truncated: truncated || undefined };
      } finally {
        clearInterval(probe);
        overlayCall(tab.id, 'keepPainting', false);
        if (overlayOn) overlayCall(tab.id, 'captureOverlay', { on: false });
        else overlayCall(tab.id, 'setOverlayHidden', false);
      }
    });
  },

  async eval({ tabId, expression }) {
    if (!S.policy.allowEval) throw new UserError('browser_eval est désactivé (allowEval=false dans la config du bridge).', 'eval_disabled');
    const tab = await resolveTab(tabId);
    let r;
    try {
      r = await withTimeout(cdp(tab.id, 'Runtime.evaluate', {
        expression, returnByValue: false, awaitPromise: true, timeout: 10000, objectGroup: 'oeb',
      }), 15000, 'eval (10 s d\'exécution max)');
    } catch (e) {
      if (!e.cdpBlocked) {
        if (/Internal error|-32603/.test(e.message)) throw new UserError("L'expression a dépassé 10 s d'exécution et a été interrompue.", 'eval_timeout');
        throw e;
      }
      const [res] = await chrome.scripting.executeScript({
        target: { tabId: tab.id }, world: 'MAIN',
        func: async (expr) => {
          try { return { value: JSON.parse(JSON.stringify(await (0, eval)(expr)) ?? 'null') }; } catch (err) { return { error: String((err && err.message) || err) }; }
        },
        args: [expression],
      }).catch((e2) => { throw accessError(e2); });
      if (res.result.error) throw new UserError(`Exception JS (mode DOM) : ${res.result.error}`, 'eval_exception');
      return { value: res.result.value };
    }
    if (r.exceptionDetails) {
      throw new UserError(`Exception JS : ${(r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text}`, 'eval_exception');
    }
    // B50: readable serialization of DOM nodes, Maps, Errors, cycles.
    let value;
    if (r.result.objectId) {
      const s = await cdp(tab.id, 'Runtime.callFunctionOn', {
        objectId: r.result.objectId, returnByValue: true,
        functionDeclaration: `function () {
          const seen = new WeakSet(); let n = 0;
          const ser = (v, d) => {
            if (++n > 20000) return '[…]';
            if (v === null || typeof v !== 'object' && typeof v !== 'function') return typeof v === 'bigint' ? String(v) + 'n' : v;
            if (typeof v === 'function') return '[function ' + (v.name || 'anonyme') + ']';
            if (seen.has(v)) return '[Circular]';
            seen.add(v);
            if (d > 8) return '[…]';
            if (typeof Node !== 'undefined' && v instanceof Node) {
              if (v.nodeType === 1) return v.tagName.toLowerCase() + (v.id ? '#' + v.id : '') + (v.classList && v.classList.length ? '.' + [...v.classList].slice(0, 3).join('.') : '');
              return v.nodeName;
            }
            if (v instanceof Error) return { name: v.name, message: v.message };
            if (typeof Window !== 'undefined' && v instanceof Window) return '[Window ' + v.location.href + ']';
            if (v instanceof Map) return { Map: [...v].slice(0, 200).map(([a, b]) => [ser(a, d + 1), ser(b, d + 1)]) };
            if (v instanceof Set) return { Set: [...v].slice(0, 200).map((x) => ser(x, d + 1)) };
            if (Array.isArray(v) || (typeof NodeList !== 'undefined' && v instanceof NodeList) || (typeof HTMLCollection !== 'undefined' && v instanceof HTMLCollection)) return [...v].slice(0, 500).map((x) => ser(x, d + 1));
            if (v instanceof Date) return v.toISOString();
            const o = {}; let k = 0;
            for (const key of Object.keys(v)) { if (k++ > 300) { o['…'] = 'tronqué'; break; } try { o[key] = ser(v[key], d + 1); } catch (e) { o[key] = '[inaccessible]'; } }
            return o;
          };
          return ser(this, 0);
        }`,
      });
      value = s.result.value;
    } else {
      value = r.result.value !== undefined ? r.result.value : (r.result.unserializableValue || r.result.description || r.result.type);
    }
    chrome.debugger.sendCommand({ tabId: tab.id }, 'Runtime.releaseObjectGroup', { objectGroup: 'oeb' }).catch(() => {});
    const json = JSON.stringify(value);
    if (json === undefined) return { value: 'undefined' };
    if (json.length > 50000) return { value: json.slice(0, 50000) + '… [tronqué]', truncated: true };
    return { value };
  },

  async go_back({ tabId }) { return historyStep(tabId, -1); },
  async go_forward({ tabId }) { return historyStep(tabId, 1); },

  async reload({ tabId }) {
    return withTab({ tabId }, async (tab) => {
      // B08: never reload a POST result (repost warning would steal focus).
      let formSubmit = false;
      try {
        const h = await cdp(tab.id, 'Page.getNavigationHistory');
        formSubmit = (h.entries[h.currentIndex] || {}).transitionType === 'form_submit';
      } catch (e) {
        if (!e.cdpBlocked) throw e;
        formSubmit = navState(tab.id).transition === 'form_submit';
      }
      await neutralizeBeforeUnload(tab.id);
      const gen0 = navState(tab.id).gen;
      S.docs.delete(tab.id);
      await guardBegin();
      try {
        if (formSubmit) await chrome.tabs.update(tab.id, { url: tab.url });
        else await chrome.tabs.reload(tab.id);
        const res = await waitLoad(tab.id, { afterNav: true, startGen: gen0, timeoutMs: 45000, startMs: 2500 });
        if (!res.navigated && !res.dialog) throw new UserError("Le rechargement n'a pas démarré (dialogue du navigateur ?).", 'nav_not_started');
        const out = navResult(res, tab.url, { gen0 });
        if (formSubmit) out.warning = [out.warning, 'Page issue d\'un envoi de formulaire : rechargée en GET (le formulaire n\'a pas été renvoyé).'].filter(Boolean).join(' ');
        return out;
      } finally { guardEnd(); }
    });
  },

  async handle_dialog({ tabId, accept = true, promptText }) {
    const tab = await resolveTab(tabId, { allowDialog: true });
    const d = S.dialogs.get(tab.id);
    if (!d) throw new UserError(`Aucun dialogue JS ouvert dans l'onglet ${tab.id}.`, 'no_dialog');
    const params = { accept };
    if (promptText != null) params.promptText = String(promptText);
    await chrome.debugger.sendCommand({ tabId: tab.id }, 'Page.handleJavaScriptDialog', params);
    S.dialogs.delete(tab.id);
    log(`Dialogue ${d.type} ${accept ? 'accepté' : 'refusé'} (onglet ${tab.id})`);
    await sleep(150);
    return { ok: true, dialog: d, accepted: accept, next: S.dialogs.get(tab.id) || undefined };
  },

  async close_tab({ tabId }) {
    const check = async (id) => {
      const t = await tryGetTab(id);
      const why = closeTabRefusal({ exists: !!t, owned: !!t && await isOwned(t), paused: !!t && S.pausedTabs.has(t.id) });
      if (why === 'tab_not_found') throw UNKNOWN_TAB(tabId);
      if (why === 'paused') throw new UserError(`${pauseText(t.id)} (${resumeHint(t.id)}).`, 'paused', { tabId: t.id, pausedReason: S.pauseInfo.get(t.id) });
      return t;
    };
    const first = await check(tabId);
    return lock.run(first.id, async () => {
      const tab = await check(first.id); // re-check after waiting (released, ungrouped or paused meanwhile)
      // B70: last Orca External Browser tab of our own window, nothing else of value there: close the window
      // instead of leaving it open on a new tab (B09 only keeps the owner's windows open).
      const rest = S.ownWindowId === tab.windowId ? await ownWindowRest(tab.windowId, tab.id) : null;
      const closeWindow = !!rest && (!rest.length || ownWindowDisposable(rest));
      if (tab.active && !closeWindow) await restoreUserTab(tab.windowId) || await chrome.tabs.create({ windowId: tab.windowId, active: true }).catch(() => {}); // B09
      if (S.dialogs.has(tab.id)) await chrome.debugger.sendCommand({ tabId: tab.id }, 'Page.handleJavaScriptDialog', { accept: false }).catch(() => {});
      await neutralizeBeforeUnload(tab.id).catch(() => {});
      await detach(tab.id);
      if (closeWindow) {
        await chrome.windows.remove(tab.windowId);
        log(`Fenêtre Orca External Browser ${tab.windowId} fermée avec son dernier onglet ${tab.id}`);
      } else await chrome.tabs.remove(tab.id);
      forgetTab(tab.id);
      return { ok: true, closed: tab.id, windowClosed: closeWindow || undefined };
    });
  },

  /** B69: keep a tab (never auto-closed / reused) or give it back to the idle cleanup. */
  async keep_tab({ tabId, keep = true }) {
    const tab = await tryGetTab(tabId);
    if (!tab || !await isOwned(tab)) throw UNKNOWN_TAB(tabId);
    if (keep) S.keepTabs.add(tab.id); else S.keepTabs.delete(tab.id);
    touchTab(tab.id);
    log(`Onglet ${tab.id} ${keep ? 'gardé (jamais fermé automatiquement)' : 'rendu au nettoyage automatique'}`);
    return { tabId: tab.id, keep: S.keepTabs.has(tab.id) };
  },

  /**
   * B69: the MCP session that used these tabs ended (bridge, after a grace period). Tabs used
   * since (by another session) and kept / protected / active / busy tabs stay.
   */
  async close_tabs({ tabIds = [], idleSec = 60, why = 'session MCP terminée' }) {
    const closed = [], released = [], kept = [];
    const now = Date.now();
    for (const id of (Array.isArray(tabIds) ? tabIds : []).slice(0, 200)) {
      const t = await tryGetTab(id);
      if (!t || !await isOwned(t)) continue;
      const d = cleanupDecision({
        now, lastUse: S.tabUse.get(id) ?? 0, idleMin: Math.max(idleSec, 1) / 60, keep: S.keepTabs.has(id),
        protectedTab: isProtectedTab(t, protectedList()), busy: tabBusy(id), active: await shownToOwner(t), paused: S.pausedTabs.has(id),
      });
      try {
        if (d.action === 'close' && await autoClose(t, why)) closed.push(id);
        else if (d.action === 'release' && await releaseTab(t, why)) released.push(id);
        else kept.push({ tabId: id, why: d.why });
      } catch (e) { kept.push({ tabId: id, why: e.message }); }
    }
    return { closed, released, kept };
  },

  async get_text({ tabId, ref, maxChars = 20000 }) {
    const tab = await resolveTab(tabId);
    maxChars = clampInt(maxChars, 0, 1000000, 20000);
    if (ref) {
      const { frameId, local } = parseRef(ref);
      const r = await pageF(tab.id, frameId, 'getText', { ref: local, maxChars });
      if (r.frameIndex == null) return r;
      const child = [...(S.frameTree.get(tab.id) || [])].find(([, n]) => n.parent === frameId && n.index === r.frameIndex);
      if (!child) throw new UserError('Frame non lisible (contenu inaccessible) : refaites browser_snapshot.', 'frame_unreadable');
      return pageF(tab.id, child[0], 'getText', { maxChars });
    }
    // B14/B28: concatenate every frame.
    const all = await pageAll(tab.id, 'getText', [{ maxChars }]);
    const top = all.find((r) => r.frameId === 0);
    if (!top || top.error) throw new UserError((top && (top.error.message || top.error)) || 'Page illisible.', 'page_error');
    let text = top.value.text;
    let total = top.value.total;
    for (const r of all) {
      if (r.frameId === 0 || !r.value || !r.value.text.trim()) continue;
      text += `\n\n--- frame ${r.frameId} ---\n${r.value.text}`;
      total += r.value.total;
    }
    return { text: text.slice(0, maxChars), truncated: total > maxChars || text.length > maxChars, total };
  },

  async get_html({ tabId, ref, maxChars = 20000, includeStyles = false, includeScripts = false }) {
    const tab = await resolveTab(tabId);
    maxChars = clampInt(maxChars, 0, 1000000, 20000);
    const { frameId, local } = ref ? parseRef(ref) : { frameId: 0, local: undefined };
    return pageF(tab.id, frameId, 'getHtml', { ref: local, maxChars, includeStyles, includeScripts });
  },

  /** Problem 3: the agent takes the tab back once the owner has stopped using it. */
  async resume({ tabId }) {
    const tab = await resolveTab(tabId, { allowPaused: true, allowDialog: true });
    if (!S.pausedTabs.has(tab.id)) return { ok: true, tabId: tab.id, resumed: false, message: `L'onglet ${tab.id} n'est pas en pause.` };
    const p = S.pauseInfo.get(tab.id) || {};
    const needSec = S.policy.resumeIdleSec;
    const chk = await resumeState(tab.id, needSec);
    const idle = chk.idleMs;
    if (chk.code === 'explicit_pause') {
      throw new UserError(`${pauseText(tab.id)} : pause demandée explicitement, reprise uniquement depuis le panneau Orca External Browser.`, 'explicit_pause', { tabId: tab.id, pausedReason: p });
    }
    if (!chk.ok) {
      throw new UserError(`L'utilisateur est en train d'utiliser l'onglet ${tab.id} (dernière action il y a ${(idle / 1000).toFixed(1).replace('.', ',')} s) : reprise refusée. ` +
        `Réessayez quand il sera inactif depuis au moins ${needSec} s.`, 'user_active', { tabId: tab.id, idleMs: idle, resumeIdleSec: needSec });
    }
    await resumeTab(tab.id, { by: 'browser_resume', idleMs: idle });
    return { ok: true, tabId: tab.id, resumed: true, idleSec: Math.round(idle / 100) / 10, pausedReason: p };
  },

  async reload_extension({ force = false } = {}) {
    // B22: only reachable through the bridge admin endpoint (loopback), never as an MCP tool.
    if (S.pausedTabs.size && !force) throw new UserError(`Rechargement refusé : ${S.pausedTabs.size} onglet(s) en pause par l'utilisateur.`, 'paused');
    setTimeout(() => chrome.runtime.reload(), 300);
    return { ok: true, message: 'Extension rechargée.' };
  },
};

/** B26: can the extension read this page? (policy-blocked hosts, internal pages) */
async function probeScriptable(out) {
  if (out.status === 'loading' || out.netError) return out;
  try {
    await withTimeout(page(out.tabId, 'info'), 2000, 'sonde');
  } catch (e) {
    if (e instanceof UserError && ['policy_blocked', 'store_blocked', 'internal_page', 'error_page'].includes(e.code)) {
      out.scriptable = false;
      out.warning = [out.warning, e.message].filter(Boolean).join(' ');
    } else if (e.code === 'unresponsive' || e.timeout) {
      out.scriptable = null;
      out.warning = [out.warning, "La page ne répond pas aux scripts (document JSON ou image ?) : browser_screenshot ou browser_eval restent possibles."].filter(Boolean).join(' ');
    }
  }
  return out;
}

function navResult(res, requestedUrl, { gen0 } = {}) {
  const t = res.tab;
  const n = navState(t.id);
  const out = { ...tabInfo(t), requestedUrl, timedOut: res.timedOut || undefined };
  const warnings = [];
  if (res.dialog) { out.dialog = res.dialog; warnings.push(`Un dialogue JS ${res.dialog.type} bloque la page : browser_handle_dialog.`); }
  if (res.netError || n.netError) { out.netError = res.netError || n.netError; warnings.push(`Erreur réseau : ${out.netError}.`); }
  if (n.httpStatus >= 400 && sameDoc(n.httpStatusUrl, t.url)) warnings.push(`Réponse HTTP ${n.httpStatus}.`);
  if (gen0 != null && n.gen > gen0 + 1) out.superseded = true; // B41: another navigation took over
  if (res.navigated === false) { out.navigated = false; warnings.push("Aucune navigation n'a eu lieu (réponse 204, téléchargement ou annulation)."); }
  try {
    const want = new URL(requestedUrl), got = new URL(t.url || t.pendingUrl);
    if (want.origin !== got.origin) { out.redirected = true; warnings.push(`Redirigé vers ${got.origin}.`); }
    // B16/B19: final destination must respect the same policy.
    checkUrlPolicy(got.href, { pausedSites: S.pausedSites, allowPrivateNetwork: S.policy.allowPrivateNetwork });
  } catch (e) {
    if (e instanceof UserError) {
      chrome.tabs.update(t.id, { url: 'about:blank' }).catch(() => {});
      throw new UserError(`La navigation a abouti sur une destination refusée : ${e.message}`, e.code);
    }
  }
  if (n.privateIp && !S.policy.allowPrivateNetwork) {
    chrome.tabs.update(t.id, { url: 'about:blank' }).catch(() => {});
    throw new UserError(`Le site résout vers une adresse privée (${n.privateIp}) : refusé.`, 'private_network');
  }
  if (t.status === 'loading') out.navigationPending = true;
  if (warnings.length) out.warning = warnings.join(' ');
  showOverlay(t.id);
  return out;
}

/** B12: history through CDP (no skipped entries); DOM fallback history.go. */
async function historyStep(tabId, delta) {
  return withTab({ tabId }, async (tab) => {
    const word = delta < 0 ? 'précédente' : 'suivante';
    await neutralizeBeforeUnload(tab.id);
    const gen0 = navState(tab.id).gen;
    let entry = null;
    try {
      const h = await cdp(tab.id, 'Page.getNavigationHistory');
      entry = h.entries[h.currentIndex + delta];
      if (!entry) throw new UserError(`Pas de page ${word} dans l'historique de cet onglet.`, 'no_history');
      S.docs.delete(tab.id);
      await cdp(tab.id, 'Page.navigateToHistoryEntry', { entryId: entry.id });
    } catch (e) {
      if (!e.cdpBlocked) throw e;
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: 'MAIN', func: (d) => history.go(d), args: [delta] });
    }
    const res = await waitLoad(tab.id, { afterNav: true, startGen: gen0, timeoutMs: 30000, startMs: 2000 });
    if (!res.navigated && navState(tab.id).gen === gen0) {
      const t = await tryGetTab(tab.id);
      if (entry && t && t.url === entry.url) return { ...tabInfo(t) }; // same-document history entry
      throw new UserError(`La navigation vers la page ${word} n'a pas démarré.`, 'nav_not_started');
    }
    return navResult(res, entry ? entry.url : res.tab.url, { gen0 });
  });
}

// ------------------------------------------------------------------ housekeeping (B69)
// Every tool call stamps its tab; Orca External Browser tabs idle for more than tabIdleCloseMin minutes
// are closed (or, if the owner took them over, released from the group). Protected tabs
// (policy.protectedUrls) and tabs outside the group are never touched,
// the active tab of a window is never changed.
function touchTab(id) {
  if (!Number.isInteger(id) || id < 0) return;
  S.tabUse.set(id, Date.now());
  persist();
}

function touchResult(r) {
  if (!r || typeof r !== 'object') return;
  if (Number.isInteger(r.tabId)) touchTab(r.tabId);
  if (Array.isArray(r.newTabs)) for (const t of r.newTabs) touchTab(t && typeof t === 'object' ? t.tabId : t);
}

const protectedList = () => (Array.isArray(S.policy.protectedUrls) ? S.policy.protectedUrls : DEFAULT_PROTECTED);
const idleCloseMin = () => (Number.isFinite(S.policy.tabIdleCloseMin) ? S.policy.tabIdleCloseMin : DEFAULT_IDLE_CLOSE_MIN);
const tabBusy = (id) => S.busyTabs.has(id) || lock.depth(id) > 0;

/** Last tool call on an owned tab; a tab never seen before gets a grace period (deploy, restart). */
function lastUseOf(tab, now = Date.now()) {
  if (!S.tabUse.has(tab.id)) { S.tabUse.set(tab.id, firstSeenLastUse(now, idleCloseMin())); persist(); }
  return S.tabUse.get(tab.id);
}

function housekeepingInfo(t, now = Date.now()) {
  const lu = lastUseOf(t, now);
  const keep = S.keepTabs.has(t.id);
  const prot = isProtectedTab(t, protectedList());
  const min = idleCloseMin();
  return {
    tabId: t.id, title: String(t.title || '').slice(0, 80), url: safeUrl(t.url || t.pendingUrl || ''),
    idleSec: Math.max(0, Math.round((now - lu) / 1000)), active: !!t.active, paused: S.pausedTabs.has(t.id),
    keep, protected: prot || undefined, grouped: !S.looseTabs.has(t.id),
    autoCloseInSec: keep || prot || !(min > 0) ? null : Math.max(0, Math.round((lu + min * 60000 - now) / 1000)),
  };
}

/**
 * Is this the shown tab of a window the owner uses? (never closed: the active tab of his windows
 * never changes). The window Orca External Browser created, or a window holding only Orca External Browser tabs, is ours.
 */
async function shownToOwner(t) {
  if (!t.active) return false;
  if (S.ownWindowId === t.windowId) return false;
  for (const x of await chrome.tabs.query({ windowId: t.windowId }).catch(() => [])) if (!await isOwned(x)) return true;
  return false;
}

/** Close one Orca External Browser tab without touching the active tab of the owner's windows. */
async function autoClose(tab, why) {
  return lock.run(tab.id, async () => {
    const t = await tryGetTab(tab.id);
    if (!t || !await isOwned(t) || await shownToOwner(t) || isProtectedTab(t, protectedList()) || S.keepTabs.has(t.id)) return false;
    if (S.dialogs.has(t.id)) await chrome.debugger.sendCommand({ tabId: t.id }, 'Page.handleJavaScriptDialog', { accept: false }).catch(() => {});
    await detach(t.id);
    await chrome.tabs.remove(t.id);
    forgetTab(t.id);
    const msg = `Onglet ${t.id} fermé automatiquement (${why}) : ${safeUrl(t.url || '')}`;
    log(msg, 'warn');
    bridgeEvent({ event: 'autoclose', tabId: t.id, url: safeUrl(t.url || ''), why }, { queue: true });
    return true;
  });
}

/** Give a tab the owner took over back to him: out of the group, no longer ours (never closed). */
async function releaseTab(tab, why) {
  return lock.run(tab.id, async () => {
    const t = await tryGetTab(tab.id);
    if (!t || !await isOwned(t) || isProtectedTab(t, protectedList()) || S.keepTabs.has(t.id)) return false;
    S.groupTabs.delete(t.id); // not an island dissolved by Opera One (onUpdated)
    S.looseTabs.delete(t.id);
    if (t.groupId != null && t.groupId !== -1) await chrome.tabs.ungroup(t.id).catch(() => {});
    await detach(t.id);
    withTimeout(page(t.id, 'hideOverlay'), 1500, 'overlay').catch(() => {});
    forgetTab(t.id);
    S.tabUse.delete(t.id);
    const msg = `Onglet ${t.id} rendu à l'utilisateur (${why}) : ${safeUrl(t.url || '')}`;
    log(msg, 'warn');
    bridgeEvent({ event: 'release', tabId: t.id, url: safeUrl(t.url || ''), why }, { queue: true });
    return true;
  });
}

let cleanupBusy = false;
let lastCleanup = 0;
async function cleanupTick({ force = false } = {}) {
  if (!S.enabled || cleanupBusy) return;
  if (!force && Date.now() - lastCleanup < 55000) return;
  cleanupBusy = true;
  lastCleanup = Date.now();
  try {
    const tabs = await ownedTabs();
    const ids = new Set(tabs.map((t) => t.id));
    for (const id of [...S.tabUse.keys()]) if (!ids.has(id) && !await tryGetTab(id)) S.tabUse.delete(id);
    for (const id of [...S.keepTabs]) if (!ids.has(id)) S.keepTabs.delete(id);
    const min = idleCloseMin();
    for (const t of tabs) {
      const now = Date.now();
      const d = cleanupDecision({
        now, lastUse: lastUseOf(t, now), idleMin: min, keep: S.keepTabs.has(t.id),
        protectedTab: isProtectedTab(t, protectedList()), busy: tabBusy(t.id), active: await shownToOwner(t), paused: S.pausedTabs.has(t.id),
      });
      const why = `inactif depuis ${Math.round((d.idleMs || 0) / 60000)} min, seuil ${min} min`;
      try {
        if (d.action === 'close') await autoClose(t, why);
        else if (d.action === 'release') await releaseTab(t, `${why}, repris en main`);
      } catch (e) { log(`Nettoyage de l'onglet ${t.id} impossible : ${e.message}`, 'warn'); }
    }
  } catch (e) {
    log(`Nettoyage des onglets : ${e.message}`, 'warn');
  } finally {
    cleanupBusy = false;
    persist();
  }
}

/** Window for a new Orca External Browser tab (never a new window when a normal one exists). */
async function targetWindow() {
  const wins = await chrome.windows.getAll({ windowTypes: ['normal'] }).catch(() => []);
  const owned = await ownedTabs();
  const ownedIds = new Set(owned.map((t) => t.id));
  const prot = new Set();
  for (const t of await chrome.tabs.query({}).catch(() => [])) {
    if (!ownedIds.has(t.id) && isProtectedTab(t, protectedList())) prot.add(t.windowId);
  }
  const groups = await oebGroups();
  const g = groups.find((x) => !prot.has(x.windowId)) || groups[0];
  const loose = owned.find((t) => S.looseTabs.has(t.id));
  const lf = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
  return pickWindow(wins.map((w) => ({ id: w.id, type: w.type, incognito: w.incognito, focused: w.focused, protectedTab: prot.has(w.id) })), {
    groupWindowId: g ? g.windowId : null, looseWindowId: loose ? loose.windowId : null, ownWindowId: S.ownWindowId, lastFocusedId: lf ? lf.id : null,
  });
}

/** Open the tab: in an existing window, or (no usable normal window) in a minimized, unfocused one. */
async function createOwnedTab(url) {
  const windowId = await targetWindow();
  if (windowId != null) return chrome.tabs.create({ url, active: false, windowId });
  const prev = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
  const w = await chrome.windows.create({ url, focused: false, state: 'minimized' });
  S.ownWindowId = w.id;
  persist();
  log(`Aucune fenêtre utilisable : fenêtre Orca External Browser ${w.id} créée réduite (réutilisée ensuite)`, 'warn');
  await keepOwnWindowDown(w.id, prev, 0);
  // X11 / GNOME may map the window later, raised and focused despite minimized / focused:false.
  (async () => { for (const ms of [250, 1000, 2500]) { await sleep(ms); if (!await keepOwnWindowDown(w.id, prev, ms)) return; } })().catch(() => {});
  const [t] = w.tabs && w.tabs.length ? w.tabs : await chrome.tabs.query({ windowId: w.id });
  return t;
}

/**
 * B70: GNOME ignores state:'minimized' and focused:false at creation. Minimize our window again if the
 * window manager shows it, and give the focus back to the window the owner was using (it had it
 * just before: no tab of it changes, its active tab stays). Returns false once the window is gone.
 */
async function keepOwnWindowDown(id, prev, ms) {
  const w = await chrome.windows.get(id).catch(() => null);
  if (!w) return false;
  if (w.state !== 'minimized' || w.focused) {
    await chrome.windows.update(id, { state: 'minimized' }).catch(() => {});
    log(`Fenêtre Orca External Browser ${id} affichée par le gestionnaire de fenêtres (${w.state}${w.focused ? ', focus' : ''}, +${ms} ms) : réduite à nouveau`, 'warn');
  }
  if (prev && prev.focused && prev.id !== id && await chrome.windows.get(id).then((x) => x.focused, () => false)) {
    await chrome.windows.update(prev.id, { focused: true }).catch(() => {});
  }
  return true;
}

/** Tabs left in our own window, as ownWindowDisposable() expects them. */
async function ownWindowRest(windowId, exceptId) {
  const rest = [];
  for (const x of await chrome.tabs.query({ windowId }).catch(() => [])) {
    if (x.id !== exceptId) rest.push({ url: x.url, pendingUrl: x.pendingUrl, owned: await isOwned(x) });
  }
  return rest;
}

/** B70: the last Orca External Browser tab of its own window is gone: close the window if only empty tabs remain. */
async function closeOwnWindowIfEmpty(windowId) {
  if (windowId == null || S.ownWindowId !== windowId) return false;
  if (!ownWindowDisposable(await ownWindowRest(windowId))) return false;
  await chrome.windows.remove(windowId).catch(() => {});
  log(`Fenêtre Orca External Browser ${windowId} fermée : il n'y restait que des onglets vides`);
  return true;
}

function forgetTab(tabId) {
  S.attached.delete(tabId);
  S.docs.delete(tabId);
  S.frameTree.delete(tabId);
  S.lastAction.delete(tabId);
  S.dialogs.delete(tabId);
  S.nav.delete(tabId);
  S.downloads.delete(tabId);
  S.lateInput.delete(tabId);
  S.perFrame.delete(tabId);
  S.looseTabs.delete(tabId);
  S.groupTabs.delete(tabId);
  dropPause(tabId);
  persist();
}

// ------------------------------------------------------------------ control (panel / page messages)
async function setEnabled(on) {
  S.enabled = on;
  await chrome.storage.local.set({ enabled: on });
  if (!on) {
    S.wsState = 'stopped';
    clearTimeout(S.reconnectTimer);
    if (S.ws) try { S.ws.close(1000, 'stop'); } catch { /* ignore */ }
    await detachAll();
    for (const t of await ownedTabs()) page(t.id, 'hideOverlay').catch(() => {});
    log("Arrêté par l'utilisateur (Stop)", 'warn');
  } else {
    S.retry = 0;
    log('Réactivé');
    await loadBridgeConfig();
    connect();
  }
  updateBadge();
}

function savePauses() {
  return chrome.storage.local.set({ pausedTabs: [...S.pausedTabs], pauseInfo: Object.fromEntries(S.pauseInfo) });
}

/** B67: why a tab is paused, as one sentence. */
function pauseText(tabId) {
  const p = S.pauseInfo.get(tabId);
  const when = p && p.at ? ` à ${new Date(p.at).toLocaleTimeString('fr-FR')}` : '';
  if (!p || p.source === 'owner') return `L'utilisateur a repris la main sur l'onglet ${tabId}${p ? ` (${p.why}${when})` : ''} : Orca External Browser y est en pause`;
  return `Orca External Browser est en pause sur l'onglet ${tabId} (${p.why}${when})`;
}

function dropPause(tabId) {
  const had = S.pausedTabs.delete(tabId);
  if (S.pauseInfo.delete(tabId) || had) savePauses().catch(() => {});
}

/** source: owner (input in the page) | stop (page Stop button) | panel | debugger. */
async function pauseTab(tabId, why, source = 'panel', detail) {
  if (S.pausedTabs.has(tabId)) return;
  S.pausedTabs.add(tabId);
  S.pauseInfo.set(tabId, { why, source, at: new Date().toISOString(), ...(detail ? { detail } : {}) });
  await savePauses();
  log(`Pause sur l'onglet ${tabId} : ${why}${detail && detail.origin ? ` [${detail.frame || ''} ${detail.origin}]` : ''}`, 'warn');
  overlayCall(tabId, 'setPaused', true, { autoResumeSec: autoResumeSecFor(tabId) });
  bridgeEvent({ event: 'pause', tabId, source, why });
  updateBadge();
  armAutoResume();
}

/** by: panel | browser_resume | auto. */
async function resumeTab(tabId, { by = 'panel', idleMs: idle } = {}) {
  if (!S.pausedTabs.has(tabId)) return;
  S.pausedTabs.delete(tabId);
  S.pauseInfo.delete(tabId);
  await savePauses();
  const how = by === 'auto' ? 'reprise automatique' : by === 'browser_resume' ? 'browser_resume' : 'panneau';
  const idleTxt = idle != null ? `, utilisateur inactif depuis ${Math.round(idle / 1000)} s` : '';
  log(`Orca External Browser reprend la main sur l'onglet ${tabId} (${how}${idleTxt})`);
  overlayCall(tabId, 'setPaused', false, { resumed: true });
  bridgeEvent({ event: 'resume', tabId, by, idleMs: idle });
  updateBadge();
}

/** Hint appended to "paused" errors. */
function resumeHint(tabId) {
  const p = S.pauseInfo.get(tabId);
  if (p && p.source !== 'owner') return 'reprise depuis le panneau de l\'extension';
  const auto = S.policy.autoResumeAfterIdleSec;
  return `browser_resume dès que l'utilisateur est inactif depuis ${S.policy.resumeIdleSec} s` +
    (auto > 0 ? `, reprise automatique après ${auto} s d'inactivité` : '') + ', ou panneau';
}

/** Auto-resume delay shown on the overlay (0 = none: explicit pauses). */
function autoResumeSecFor(tabId) {
  const p = S.pauseInfo.get(tabId);
  if (p && p.source !== 'owner') return 0;
  return Number(S.policy.autoResumeAfterIdleSec) > 0 ? Number(S.policy.autoResumeAfterIdleSec) : 0;
}

/** Problem 3: resumeCheck() with the owner's last input in any frame of the tab. */
async function resumeState(tabId, needSec) {
  const p = S.pauseInfo.get(tabId) || {};
  let lastInputAt = 0;
  const res = await withTimeout(pageAll(tabId, 'activity', [], 1500), 2500, 'activité').catch(() => []);
  for (const r of res) if (r.value && Number(r.value.lastInputAt) > lastInputAt) lastInputAt = Number(r.value.lastInputAt);
  return resumeCheck({ source: p.source, pausedAt: Date.parse(p.at) || 0, lastInputAt, now: Date.now(), needSec });
}

let autoResumeTimer = null;
let autoResumeBusy = false;
function armAutoResume() {
  if (autoResumeTimer || !S.pausedTabs.size) return;
  autoResumeTimer = setInterval(autoResumeTick, 2000);
}

/** Problem 3: resume owner-takeover pauses after autoResumeAfterIdleSec without activity. */
async function autoResumeTick() {
  if (!S.pausedTabs.size) { clearInterval(autoResumeTimer); autoResumeTimer = null; return; }
  const sec = Number(S.policy.autoResumeAfterIdleSec);
  if (!(sec > 0) || !S.enabled || autoResumeBusy) return;
  autoResumeBusy = true;
  try {
    for (const id of [...S.pausedTabs]) {
      const p = S.pauseInfo.get(id);
      if (!p || p.source !== 'owner') continue;
      if (Date.now() - (Date.parse(p.at) || 0) < sec * 1000) continue;
      const chk = await resumeState(id, sec);
      if (chk.ok && S.pausedTabs.has(id)) await resumeTab(id, { by: 'auto', idleMs: chk.idleMs });
    }
  } catch { /* next tick */ } finally { autoResumeBusy = false; }
}

/** Notify the bridge (its log) of pauses / resumes. */
function bridgeEvent(ev, { queue = false } = {}) {
  try {
    if (S.ws && S.ws.readyState === WebSocket.OPEN && S.wsState === 'connected') { S.ws.send(JSON.stringify({ type: 'event', ...ev })); return; }
  } catch { /* ignore */ }
  if (queue) { S.pendingEvents.push({ ...ev, at: new Date().toISOString() }); S.pendingEvents.splice(0, S.pendingEvents.length - 50); }
}

/** B69: auto-close events that happened while the bridge was away go to its log on reconnection. */
function flushEvents() {
  const evs = S.pendingEvents.splice(0);
  for (const ev of evs) bridgeEvent(ev);
}

/** B67: sanitized takeover description sent by a page (untrusted input). */
function takeoverDetail(d) {
  if (!d || typeof d !== 'object') return undefined;
  const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : undefined);
  return {
    type: str(d.type, 20), key: str(d.key, 30), button: Number.isInteger(d.button) ? d.button : undefined,
    pointerType: str(d.pointerType, 10), frame: str(d.frame, 12), origin: str(d.origin, 120),
  };
}

function takeoverWhy(msg) {
  const d = takeoverDetail(msg.detail) || {};
  const where = d.frame === 'iframe' ? ` (iframe ${d.origin || ''})` : '';
  if (msg.reason === 'keydown') return `l'utilisateur a appuyé sur une touche${d.key ? ` (${d.key})` : ''} dans la page${where}`;
  return `l'utilisateur a cliqué dans la page${where}`;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    const fromPage = !!sender.tab;
    const tabId = sender.tab && sender.tab.id;
    switch (msg && msg.type) {
      case 'oeb:takeover':
        if (tabId != null && await isOwned(sender.tab)) await pauseTab(tabId, takeoverWhy(msg), 'owner', takeoverDetail(msg.detail));
        return { ok: true };
      case 'oeb:open': {
        // window.open() during an agent action: opened in a background tab of the group (B01).
        if (tabId == null || !await isOwned(sender.tab) || !S.newTabSinks.has(tabId)) return { ok: false };
        try { checkUrlPolicy(msg.url, { pausedSites: S.pausedSites, allowPrivateNetwork: S.policy.allowPrivateNetwork }); } catch (e) { log(`window.open refusé : ${e.message}`, 'warn'); return { ok: false }; }
        const t = await chrome.tabs.create({ url: msg.url, active: false, windowId: sender.tab.windowId, index: sender.tab.index + 1 });
        touchTab(t.id);
        await addToGroup(t).catch(() => {});
        S.newTabSinks.get(tabId)?.push(t.id);
        log(`window.open de la page ouvert en arrière-plan : onglet ${t.id}`);
        return { ok: true };
      }
      case 'oeb:stop':
        if (tabId != null && await isOwned(sender.tab)) await pauseTab(tabId, 'bouton Stop de la page', 'stop');
        return { ok: true };
      default:
    }
    if (fromPage) return { ok: false }; // B20: panel commands only from extension pages
    switch (msg && msg.type) {
      case 'panel:getState':
        return { state: publicState(), log: S.log.slice(-150), errLog: S.errLog.slice(-60), ownedTabs: (await ownedTabs()).map(tabInfo) };
      case 'panel:setEnabled':
        await setEnabled(!!msg.enabled);
        return { ok: true };
      case 'panel:pauseSite': {
        const site = String(msg.site || '').trim().toLowerCase().replace(/^www\./, '');
        if (site && !S.pausedSites.includes(site)) S.pausedSites.push(site);
        await chrome.storage.local.set({ pausedSites: S.pausedSites });
        log(`Site en pause : ${site}`, 'warn');
        updateBadge();
        return { ok: true };
      }
      case 'panel:unpauseSite':
        S.pausedSites = S.pausedSites.filter((s) => s !== msg.site);
        await chrome.storage.local.set({ pausedSites: S.pausedSites });
        log(`Site réactivé : ${msg.site}`);
        updateBadge();
        return { ok: true };
      case 'panel:resumeTab':
        await resumeTab(msg.tabId, { by: 'panel' });
        return { ok: true };
      case 'panel:pauseTab':
        await pauseTab(msg.tabId, 'pause demandée depuis le panneau', 'panel');
        return { ok: true };
      case 'panel:resumeCdp':
        S.cdpCanceled = false;
        await chrome.storage.local.set({ cdpCanceled: false });
        for (const t of await ownedTabs()) if (S.pausedTabs.has(t.id)) await resumeTab(t.id);
        log('Débogage réautorisé depuis le panneau');
        updateBadge();
        return { ok: true };
      case 'panel:setAnimations':
        S.animations = !!msg.on;
        await chrome.storage.local.set({ animations: S.animations });
        for (const t of await ownedTabs()) showOverlay(t.id);
        updateBadge();
        return { ok: true };
      case 'panel:setBrowserKind': {
        const k = BROWSER_KINDS[msg.kind] ? msg.kind : 'auto';
        S.browserOverride = k;
        await chrome.storage.local.set({ browserKind: k });
        await reidentify();
        return { ok: true };
      }
      case 'panel:clearLog':
        S.log = [];
        S.errLog = [];
        persist();
        return { ok: true };
      case 'panel:reconnect':
        S.retry = 0;
        S.bridge = null;
        await loadBridgeConfig();
        if (S.ws) try { S.ws.close(); } catch { /* ignore */ }
        S.wsState = 'connecting';
        connect();
        return { ok: true };
      default:
        return { ok: false };
    }
  })().then(sendResponse, (e) => sendResponse({ ok: false, error: e.message }));
  return true;
});

// Overlay follows navigation; tabs dragged into / out of the group.
chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  if (!S.enabled) return;
  if (info.status === 'loading') S.lastAction.delete(tabId);
  if (info.groupId !== undefined && info.groupId !== -1 && S.looseTabs.has(tabId)) {
    // B68: the owner put our ungrouped tab into one of his groups: give it back (unless it is ours).
    let ours = false;
    try { ours = (await chrome.tabGroups.get(info.groupId)).title === GROUP_TITLE; } catch { /* ignore */ }
    S.looseTabs.delete(tabId);
    persist();
    if (!ours) log(`Onglet #${tabId} rendu (rangé dans un autre groupe)`, 'warn');
  }
  if (info.groupId === -1 && S.groupTabs.has(tabId)) {
    S.groupTabs.delete(tabId);
    // B68: Opera One dissolves an island left with one tab: that tab stays ours, outside the group.
    // A tab dragged out of a group that still exists is given back to the owner, as before.
    if (BROWSER.kind === 'opera' && !(await oebGroups(tab.windowId)).length) ownLoose(tab, 'îlot dissous par le navigateur');
  }
  if (info.status === 'complete' || info.groupId !== undefined) {
    const owned = await isOwned(tab);
    if (owned) {
      if (/^https?:/.test(tab.url || '')) showOverlay(tabId);
    } else if (info.groupId !== undefined) {
      withTimeout(page(tabId, 'hideOverlay'), 1500, 'overlay').catch(() => {});
      detach(tabId);
      dropPause(tabId);
    }
  }
});

chrome.tabs.onRemoved.addListener((tabId, info) => {
  forgetTab(tabId); S.tabUse.delete(tabId); S.keepTabs.delete(tabId);
  // B70: closed by hand or by the idle cleanup: our own window left with only empty tabs is closed too.
  if (info && !info.isWindowClosing && info.windowId === S.ownWindowId) {
    setTimeout(() => closeOwnWindowIfEmpty(info.windowId).catch(() => {}), 400);
  }
});
chrome.windows.onRemoved.addListener((windowId) => { if (S.ownWindowId === windowId) { S.ownWindowId = null; persist(); } });
// B68: tab ids restart with the browser: forget the ungrouped tabs of the previous session (B69: and their use).
chrome.runtime.onStartup.addListener(() => {
  S.looseTabs.clear(); S.tabUse.clear(); S.keepTabs.clear(); S.ownWindowId = null;
  chrome.storage.local.remove(['looseTabs', 'tabUse', 'keepTabs', 'ownWindowId']).catch(() => {});
});

// B69 (deployment): a copy installed by policy (managed Chrome) asks for its updates and applies them
// between two calls; otherwise the WebSocket keeps the worker alive and an update waits for a
// browser restart. Unpacked copies answer no_update / throw: ignored.
let updatePending = null;
let lastUpdateCheck = 0;
chrome.runtime.onUpdateAvailable.addListener((d) => {
  updatePending = d && d.version;
  log(`Mise à jour ${updatePending || ''} disponible : appliquée dès qu'aucune action n'est en cours`);
  applyUpdateWhenIdle();
});
function applyUpdateWhenIdle() {
  if (!updatePending || S.busy > 0 || S.busyTabs.size) return; // retried by the keepalive alarm
  log(`Application de la mise à jour ${updatePending}`);
  updatePending = null;
  setTimeout(() => chrome.runtime.reload(), 300);
}
function updateCheck() {
  if (Date.now() - lastUpdateCheck < 20 * 60000) return;
  lastUpdateCheck = Date.now();
  try { Promise.resolve(chrome.runtime.requestUpdateCheck()).catch(() => {}); } catch { /* unpacked */ }
}

chrome.alarms.onAlarm.addListener((a) => {
  if (a.name !== 'oeb-keepalive') return;
  detachIdle();
  armAutoResume();
  cleanupTick();
  applyUpdateWhenIdle();
  updateCheck();
  if (S.enabled && (!S.ws || S.ws.readyState === WebSocket.CLOSED)) connect();
});

// ------------------------------------------------------------------ init
async function reidentify() {
  const before = BROWSER.kind;
  await detectIdentity();
  if (BROWSER.kind !== before) {
    log(`Navigateur identifié : ${BROWSER.label}`);
    if (S.ws) { try { S.ws.close(); } catch { /* ignore */ } } // reconnects under the new id
  }
  persist();
}

/** B68: tell Opera One from Opera Neon (same user agent) with the Client Hints brands. */
async function detectIdentity() {
  const p = { brands: null, fullVersionList: null };
  try {
    const d = navigator.userAgentData;
    if (d) {
      p.brands = (d.brands || []).map((b) => `${b.brand}/${b.version}`);
      const h = await d.getHighEntropyValues(['fullVersionList']).catch(() => null);
      if (h && h.fullVersionList) p.fullVersionList = h.fullVersionList.map((b) => `${b.brand}/${b.version}`);
    }
  } catch { /* ignore */ }
  BROWSER = detectBrowser({
    ua: navigator.userAgent, brands: p.fullVersionList || p.brands || [], override: S.browserOverride,
  });
  p.how = BROWSER.how;
  BROWSER_PROBE = p;
}

async function init() {
  const st = await chrome.storage.local.get(['enabled', 'pausedSites', 'animations', 'pausedTabs', 'pauseInfo', 'instanceId', 'cdpCanceled', 'browserKind', 'looseTabs',
    'tabUse', 'keepTabs', 'ownWindowId', 'policy']);
  if (st.policy && typeof st.policy === 'object') {
    if (Number.isFinite(st.policy.tabIdleCloseMin)) S.policy.tabIdleCloseMin = st.policy.tabIdleCloseMin;
    if (Array.isArray(st.policy.protectedUrls)) S.policy.protectedUrls = st.policy.protectedUrls;
  }
  S.browserOverride = BROWSER_KINDS[st.browserKind] ? st.browserKind : 'auto';
  S.enabled = st.enabled !== false;
  S.pausedSites = st.pausedSites || [];
  S.animations = st.animations !== false;
  S.cdpCanceled = !!st.cdpCanceled;
  S.instanceId = st.instanceId || randomHex(8);
  if (!st.instanceId) chrome.storage.local.set({ instanceId: S.instanceId });
  // B22: pauses survive a reload; drop tabs that no longer exist.
  const paused = [];
  for (const id of st.pausedTabs || []) if (await tryGetTab(id)) paused.push(id);
  S.pausedTabs = new Set(paused);
  S.pauseInfo = new Map(paused.filter((id) => st.pauseInfo && st.pauseInfo[id]).map((id) => [id, st.pauseInfo[id]]));
  savePauses().catch(() => {});
  armAutoResume();
  const sess = await chrome.storage.session.get(['runtime', 'log', 'errLog']).catch(() => ({}));
  if (sess.runtime) {
    S.docs = new Map(sess.runtime.docs || []);
    S.lastUserTab = sess.runtime.lastUserTab || {};
    S.frameTree = new Map((sess.runtime.frameTree || []).map(([k, v]) => [k, new Map(v)]));
  }
  for (const id of st.looseTabs || []) if (await tryGetTab(id)) S.looseTabs.add(id);
  for (const [k, v] of Object.entries(st.tabUse || {})) if (Number.isFinite(v) && await tryGetTab(Number(k))) S.tabUse.set(Number(k), v);
  for (const id of st.keepTabs || []) if (await tryGetTab(id)) S.keepTabs.add(id);
  if (Number.isInteger(st.ownWindowId)) S.ownWindowId = await chrome.windows.get(st.ownWindowId).then((w) => w.id, () => null);
  await detectIdentity().catch(() => {});
  if (sess.log) S.log = sess.log;
  if (sess.errLog) S.errLog = sess.errLog;
  if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => chrome.action.setPopup({ popup: 'panel.html' }));
  } else {
    chrome.action.setPopup({ popup: 'panel.html' });
  }
  chrome.alarms.create('oeb-keepalive', { periodInMinutes: 0.5 });
  if (!S.enabled) S.wsState = 'stopped';
  // B59: debugger sessions left over from a previous service worker.
  try {
    for (const t of await chrome.debugger.getTargets()) {
      if (t.attached && t.tabId != null) await chrome.debugger.detach({ tabId: t.tabId }).catch(() => {});
    }
  } catch { /* ignore */ }
  // Remember the owner's current tab in each window.
  try {
    for (const t of await chrome.tabs.query({ active: true })) if (!await isOwned(t)) S.lastUserTab[t.windowId] = t.id;
  } catch { /* ignore */ }
  // Refresh overlays (removes the stale "paused" ones of a previous instance, B22).
  for (const t of await ownedTabs()) if (/^https?:/.test(t.url || '')) showOverlay(t.id);
  updateBadge();
  await loadBridgeConfig();
  connect();
}

init();
