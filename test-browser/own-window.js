// B70 : fenêtre propre d'Orca External Browser (toutes les fenêtres ont un onglet protégé) — réduite, jamais
// laissée ouverte sur un « New Tab » vide, jamais fermée si elle contient autre chose.
// Usage : KK_PROTECTED='["/owner.html"]' CHROME=/chemin/chrome test-browser/up.sh && node test-browser/own-window.js
'use strict';
const http = require('node:http');
const { connect } = require('../bridge/src/ws.js');

const MCP = process.env.MCP_URL || 'http://127.0.0.1:47911/mcp';
const TOKEN = process.env.MCP_TOKEN || 'mcp-local-token-0123456789';
const W = process.env.WEB || 'http://127.0.0.1:8765';
const CDP_PORT = process.env.CDP_PORT || 9333;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let sid = null;
async function tool(name, args = {}) {
  const r = await fetch(MCP, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${TOKEN}`, ...(sid ? { 'Mcp-Session-Id': sid } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
  if (r.headers.get('mcp-session-id')) sid = r.headers.get('mcp-session-id');
  const j = await r.json();
  const res = j.result || { isError: true, content: [{ text: JSON.stringify(j.error) }] };
  const text = (res.content.find((c) => c.type === 'text') || {}).text || '';
  let data = res.structuredContent;
  if (!data) { try { data = JSON.parse(text); } catch { data = null; } }
  return { err: !!res.isError, text, data };
}
const getJson = (p) => new Promise((res, rej) => http.get(`http://127.0.0.1:${CDP_PORT}${p}`, (r) => { let d = ''; r.on('data', (c) => d += c); r.on('end', () => res(JSON.parse(d))); }).on('error', rej));
// The extension service worker, seen as "the owner" acting on Chrome (chrome.* APIs, not Orca External Browser code).
let sw = null;
async function chromeApi(expr) {
  if (!sw) {
    const t = (await getJson('/json/list')).find((x) => x.type === 'service_worker' && x.url.startsWith('chrome-extension://'));
    sw = await connect(t.webSocketDebuggerUrl);
    sw.n = 0; sw.w = new Map();
    sw.on('message', (m) => { const j = JSON.parse(m); const f = sw.w.get(j.id); if (f) { sw.w.delete(j.id); f(j); } });
  }
  const id = ++sw.n;
  const p = new Promise((r) => sw.w.set(id, r));
  sw.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression: `(async () => (${expr}))()`, awaitPromise: true, returnByValue: true } }));
  const j = await p;
  if (j.result.exceptionDetails) throw new Error(JSON.stringify(j.result.exceptionDetails).slice(0, 300));
  return j.result.result.value;
}
const windows = () => chromeApi(`(await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] })).map((w) => ({ id: w.id, state: w.state, focused: w.focused, tabs: w.tabs.map((t) => ({ id: t.id, active: t.active, url: t.pendingUrl || t.url })) }))`);

let fails = 0;
function check(cond, msg) { console.log(`${cond ? 'OK  ' : 'FAIL'} ${msg}`); if (!cond) fails++; }
async function until(fn, ms = 4000) { const end = Date.now() + ms; let v; while (Date.now() < end) { v = await fn(); if (v) return v; await sleep(150); } return fn(); }

async function ownerState() {
  const ws = await windows();
  const ow = ws.find((w) => w.tabs.some((t) => t.url.includes('owner.html')));
  return { ws, ow, active: ow && ow.tabs.find((t) => t.active).id };
}

async function openOwn(path) {
  const r = await tool('browser_new_tab', { url: W + path, reuse: false });
  if (r.err) throw new Error(r.text);
  const ws = await windows();
  const own = ws.find((w) => w.tabs.some((t) => t.id === r.data.tabId));
  return { tabId: r.data.tabId, own };
}

(async () => {
  await tool('browser_status');
  const base = await ownerState();
  check(base.ws.length === 1 && base.ow, `départ : une seule fenêtre, avec l'onglet protégé owner.html (${base.ws.length})`);
  const ownerActive = base.active;

  // 1. Création : fenêtre à part, réduite (re-réduite si le gestionnaire l'affiche), focus non pris.
  const a = await openOwn('/a.html');
  check(a.own && a.own.id !== base.ow.id, `onglet ${a.tabId} ouvert dans une fenêtre à part ${a.own && a.own.id}`);
  if (!a.own || a.own.id === base.ow.id) { console.log('arrêt : la liste protégée n\'est pas appliquée'); process.exit(1); }
  await sleep(4000); // passes de re-réduction : 0, 250, 1000, 2500 ms
  let s = await ownerState();
  const own = s.ws.find((w) => w.id === a.own.id);
  console.log(`     fenêtre Orca External Browser : state=${own.state} focused=${own.focused} ; fenêtre du propriétaire focused=${s.ow.focused}`);
  check(own.state === 'minimized', 'fenêtre Orca External Browser réduite');
  check(!own.focused, 'fenêtre Orca External Browser sans le focus');
  check(s.active === ownerActive, 'onglet actif du propriétaire inchangé');
  const st = await tool('browser_status');
  check(JSON.stringify(st.data || st.text).includes(String(a.own.id)), 'ownWindowId connu de browser_status');

  // 2. Le cas du 17/12 : un « New Tab » dans la fenêtre, browser_close_tab sur le seul onglet Orca External Browser.
  await chromeApi(`chrome.tabs.create({ windowId: ${a.own.id}, url: 'chrome://newtab/', active: false }).then((t) => t.id)`);
  const c = await tool('browser_close_tab', { tabId: a.tabId });
  check(!c.err && c.data && c.data.windowClosed === true, `close_tab : windowClosed (${c.text.slice(0, 120)})`);
  s = await until(async () => { const x = await ownerState(); return x.ws.length === 1 && x; });
  check(s.ws.length === 1, `fenêtre Orca External Browser fermée, reste ${s.ws.length} fenêtre(s)`);
  check(s.active === ownerActive && s.ow.tabs.length === base.ow.tabs.length, 'fenêtre du propriétaire intacte (onglets, onglet actif)');

  // 3. Dernier onglet seul dans sa fenêtre : close_tab ferme la fenêtre, aucun « New Tab » créé.
  const b = await openOwn('/b.html');
  const c2 = await tool('browser_close_tab', { tabId: b.tabId });
  check(!c2.err && c2.data && c2.data.windowClosed === true, 'close_tab du seul onglet : windowClosed');
  s = await until(async () => { const x = await ownerState(); return x.ws.length === 1 && x; });
  check(s.ws.length === 1, 'aucune fenêtre « New Tab » laissée');

  // 4. Fermé à la main (pas par Orca External Browser), un nouvel onglet vide à côté : fenêtre fermée aussi.
  const d = await openOwn('/a.html');
  await chromeApi(`chrome.tabs.create({ windowId: ${d.own.id}, url: 'chrome://newtab/', active: false }).then((t) => t.id)`);
  await chromeApi(`chrome.tabs.remove(${d.tabId})`);
  s = await until(async () => { const x = await ownerState(); return x.ws.length === 1 && x; });
  check(s.ws.length === 1, 'fermeture manuelle : fenêtre vide fermée');

  // 5. Jamais une fenêtre qui contient autre chose : une page de l'utilisateur y reste.
  const e = await openOwn('/b.html');
  const userTab = await chromeApi(`chrome.tabs.create({ windowId: ${e.own.id}, url: '${W}/inner.html', active: false }).then((t) => t.id)`);
  const c3 = await tool('browser_close_tab', { tabId: e.tabId });
  check(!c3.err && !(c3.data && c3.data.windowClosed), 'close_tab : fenêtre gardée (page de l\'utilisateur)');
  await sleep(1500);
  s = await ownerState();
  const kept = s.ws.find((w) => w.id === e.own.id);
  check(kept && kept.tabs.some((t) => t.id === userTab), 'la page de l\'utilisateur est toujours là');
  if (kept && kept.id !== s.ow.id) await chromeApi(`chrome.windows.remove(${kept.id})`); // jamais la fenêtre du propriétaire

  console.log(fails ? `${fails} échec(s)` : 'tout est OK');
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
