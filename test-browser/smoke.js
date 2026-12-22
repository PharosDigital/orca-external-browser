// Chrome smoke / regression suite for Orca External Browser (MCP over HTTP + CDP owner check).
'use strict';
const http = require('node:http');
const { connect } = require('../bridge/src/ws.js');

const MCP = process.env.MCP_URL || 'http://127.0.0.1:47911/mcp';
const TOKEN = process.env.MCP_TOKEN || 'mcp-local-token-0123456789';
const W = process.env.WEB || 'http://127.0.0.1:8765';
const W2 = process.env.WEB2 || 'http://localhost:8766';
const CDP_PORT = process.env.CDP_PORT || 9333;
const ONLY = process.argv[2] ? new RegExp(process.argv[2]) : null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let sid = null;
async function rpc(body) {
  const r = await fetch(MCP, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${TOKEN}`, ...(sid ? { 'Mcp-Session-Id': sid } : {}) }, body: JSON.stringify(body) });
  if (r.headers.get('mcp-session-id')) sid = r.headers.get('mcp-session-id');
  return r.json();
}
async function tool(name, args = {}) {
  const t = Date.now();
  const j = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const res = j.result || { isError: true, content: [{ text: JSON.stringify(j.error) }] };
  const text = (res.content.find((c) => c.type === 'text') || {}).text || '';
  let data = res.structuredContent;
  if (!data) { try { data = JSON.parse(text); } catch { data = null; } }
  return { ms: Date.now() - t, err: !!res.isError, text, data, res };
}

// ---- owner tab check through the page target (separate CDP client)
const getJson = (p) => new Promise((res, rej) => http.get(`http://127.0.0.1:${CDP_PORT}${p}`, (r) => { let d = ''; r.on('data', (c) => d += c); r.on('end', () => { try { res(JSON.parse(d)); } catch { res(d); } }); }).on('error', rej));
let owner = null;
async function ownerEval(expr) {
  if (!owner) {
    const list = await getJson('/json/list');
    const t = list.find((x) => x.type === 'page' && x.title === 'OWNER');
    owner = await connect(t.webSocketDebuggerUrl);
    owner.id = 0; owner.waiters = new Map();
    owner.on('message', (m) => { const j = JSON.parse(m); const w = owner.waiters.get(j.id); if (w) { owner.waiters.delete(j.id); w(j); } });
  }
  const id = ++owner.id;
  const p = new Promise((r) => owner.waiters.set(id, r));
  owner.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true } }));
  return (await p).result.result.value;
}
// B67: input sent by "someone else" (a separate CDP client = the owner's hardware, trusted events).
async function ownerInput(urlPart, commands) {
  const list = await getJson('/json/list');
  const t = list.find((x) => x.type === 'page' && x.url.includes(urlPart));
  const c = await connect(t.webSocketDebuggerUrl);
  let n = 0; const waiters = new Map();
  c.on('message', (m) => { const j = JSON.parse(m); const w = waiters.get(j.id); if (w) { waiters.delete(j.id); w(j); } });
  try {
    // a background tab has no page focus: emulate it, as the owner's focused window would
    for (const [method, params] of [['Emulation.setFocusEmulationEnabled', { enabled: true }], ...commands]) {
      const id = ++n; const p = new Promise((r) => waiters.set(id, r));
      c.send(JSON.stringify({ id, method, params }));
      await p;
    }
  } finally { try { c.close(); } catch { /* ignore */ } }
}
const keyCmds = (key, code, vk, text) => [['Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key, code, windowsVirtualKeyCode: vk, text }], ['Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk }]];
async function pausedInfo(id) { const t = (await tool('browser_tabs')).data.tabs.find((x) => x.tabId === id); return t; }

async function ownerOk() {
  const v = await ownerEval('JSON.stringify({ev: ev.splice(0), vis: document.visibilityState, focus: document.hasFocus()})');
  return JSON.parse(v);
}

const results = [];
async function scenario(id, title, fn) {
  if (ONLY && !ONLY.test(id)) return;
  await ownerOk(); // reset events
  const t = Date.now();
  let status = 'PASS', note = '';
  try {
    const r = await fn();
    if (r) note = r;
  } catch (e) {
    status = 'FAIL';
    note = e.message.slice(0, 400);
  }
  const o = await ownerOk();
  const stolen = o.ev.length || o.vis !== 'visible';
  if (stolen) { status = 'FAIL'; note += ` | FOCUS VOLÉ ${JSON.stringify(o)}`; }
  results.push({ id, title, status, ms: Date.now() - t, note });
  console.log(`${status} ${id} ${title} (${Date.now() - t} ms) ${note}`);
}
const ok = (c, m) => { if (!c) throw new Error(m); };
const ref = (snap, re) => { const m = new RegExp(re.source + '[^\\n]*\\[ref=((?:f\\d+:)?e\\d+)\\]').exec(snap); if (!m) throw new Error(`ref introuvable pour ${re} dans:\n${snap.slice(0, 1500)}`); return m[1]; };
async function newTab(url) { const r = await tool('browser_new_tab', { url }); ok(!r.err, r.text); return r.data.tabId; }
async function snap(tabId, extra = {}) { const r = await tool('browser_snapshot', { tabId, ...extra }); ok(!r.err, r.text); return r.text; }
async function evalv(tabId, expression) { const r = await tool('browser_eval', { tabId, expression }); ok(!r.err, r.text); return JSON.parse(r.text.split('\n').slice(1, -1).join('\n')).value; }
async function close(tabId) { await tool('browser_close_tab', { tabId }); }

(async () => {
  await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } } });
  for (const t of ((await tool('browser_tabs')).data.tabs || [])) await close(t.tabId);

  await scenario('S00', 'status + new_tab en arrière-plan + snapshot + close', async () => {
    const st = await tool('browser_status');
    ok(!st.err, st.text);
    const id = await newTab(`${W}/a.html`);
    const s = await snap(id);
    ok(/heading "A"/.test(s), s);
    await close(id);
    return `navigateurs=${st.data.navigateurs.map((n) => n.browser)}`;
  });

  await scenario('B01a', 'clic target=_blank : onglet en arrière-plan, signalé (newTabs)', async () => {
    const id = await newTab(`${W}/blank.html`);
    const s = await snap(id);
    ok(/\[new-tab\]/.test(s), 'marqueur [new-tab] absent');
    const c = await tool('browser_click', { tabId: id, ref: ref(s, /link "Click Here"/) });
    ok(!c.err, c.text);
    ok(c.data.newTabs && c.data.newTabs.length === 1, 'newTabs absent : ' + c.text);
    await sleep(500);
    const tabs = (await tool('browser_tabs')).data.tabs;
    ok(tabs.some((t) => t.tabId === c.data.newTabs[0].tabId), 'nouvel onglet hors groupe');
    for (const t of tabs) await close(t.tabId);
    return `${c.ms} ms, background=${c.data.openedInBackground}`;
  });

  await scenario('B01b', 'window.open() depuis un clic', async () => {
    const id = await newTab(`${W}/blank.html`);
    const s = await snap(id);
    const c = await tool('browser_click', { tabId: id, ref: ref(s, /button "window.open"/) });
    ok(!c.err, c.text);
    await sleep(800);
    const tabs = (await tool('browser_tabs')).data.tabs;
    for (const t of tabs) await close(t.tabId);
    return `newTabs=${JSON.stringify((c.data.newTabs || []).map((t) => t.url))}, onglets groupe=${tabs.length}`;
  });

  await scenario('B01c', 'window.open() popup avec dimensions', async () => {
    const id = await newTab(`${W}/blank.html`);
    const s = await snap(id);
    const c = await tool('browser_click', { tabId: id, ref: ref(s, /button "popup"/) });
    ok(!c.err, c.text);
    await sleep(1200);
    const tabs = (await tool('browser_tabs')).data.tabs;
    ok(tabs.length === 2, `popup non rattrapée (${tabs.length} onglets dans le groupe)`);
    for (const t of tabs) await close(t.tabId);
    return `${tabs.length} onglets dans le groupe`;
  });

  await scenario('B02', 'type refuse titre / checkbox / readonly / disabled / select / file', async () => {
    const id = await newTab(`${W}/form.html`);
    const s = await snap(id);
    const tries = { titre: /heading "Formulaire"/, case: /checkbox "Case"/, fixe: /textbox "Fixe"/, off: /textbox "Off"/, simple: /combobox "Simple"/, fichier: /button "Fichier"/, fs: /textbox "Dans fieldset"/ };
    const out = [];
    await tool('browser_type', { tabId: id, ref: ref(s, /textbox "Nom"/), text: 'abc' });
    for (const [k, re] of Object.entries(tries)) {
      const r = await tool('browser_type', { tabId: id, ref: ref(s, re), text: 'hello' });
      ok(r.err, `${k} accepté : ${r.text}`);
      out.push(`${k}:${r.res.structuredContent && r.res.structuredContent.code}`);
    }
    const nom = await evalv(id, 'document.querySelector("[name=nom]").value');
    ok(nom === 'abc', `champ précédent modifié : ${nom}`);
    await close(id);
    return out.join(' ');
  });

  await scenario('B03', 'type : email/number clear:false, maxlength, majuscules, beforeinput annulé, date invalide', async () => {
    const id = await newTab(`${W}/form.html`);
    const s = await snap(id);
    const t = (re, text, clear = true) => tool('browser_type', { tabId: id, ref: ref(s, re), text, clear });
    const e = await t(/textbox "Email"/, '.fr', false);
    ok(e.data.value === 'pre@x.com.fr', 'email : ' + e.text);
    const n = await t(/spinbutton "Nombre"/, '7', false);
    ok(n.data.value === '427', 'number : ' + n.text);
    const m = await t(/textbox "Court"/, '1234567890');
    ok(m.data.value === '12345', 'maxlength : ' + m.text);
    const u = await t(/textbox "Maj"/, 'hello');
    ok(u.data.value === 'HELLO' && /transformée/.test(u.data.warning || ''), 'maj : ' + u.text);
    const u2 = await t(/textbox "Maj"/, ' abc', false);
    ok(u2.data.value === 'HELLO ABC', 'maj clear:false : ' + u2.text);
    const b = await t(/textbox "Bloqué"/, 'x');
    ok(b.data.value === '' && /refusé/.test(b.data.warning || ''), 'beforeinput : ' + b.text);
    const d = await t(/textbox "Date" \[type=date\]/, '31/12/2024');
    ok(d.err && /AAAA-MM-JJ/.test(d.text), 'date : ' + d.text);
    const d2 = await t(/textbox "Date" \[type=date\]/, '2024-12-31');
    ok(!d2.err && d2.data.value === '2024-12-31', 'date ok : ' + d2.text);
    await close(id);
    return `type ${e.ms} ms`;
  });

  await scenario('B48', 'submit:true dans un textarea envoie le formulaire (sans saut de ligne)', async () => {
    const id = await newTab(`${W}/form.html`);
    const s = await snap(id);
    const r = await tool('browser_type', { tabId: id, ref: ref(s, /textbox "Notes"/), text: 'multi\nline', submit: true });
    ok(!r.err && r.data.navigated, r.text);
    const body = await evalv(id, 'document.getElementById("body").textContent');
    ok(/notes=multi%0D%0Aline&|notes=multi%0D%0Aline$/.test(body) || /notes=multi%0D%0Aline(?!%0D)/.test(body), body);
    await close(id);
  });

  await scenario('B23', 'select_option : simple 2 valeurs refusé, option désactivée refusée, multi remplacé', async () => {
    const id = await newTab(`${W}/form.html`);
    const s = await snap(id);
    const sr = ref(s, /combobox "Simple"/), mr = ref(s, /listbox "Multi"/);
    ok((await tool('browser_select_option', { tabId: id, ref: sr, values: ['Option 1', 'Option 2'] })).err, 'deux valeurs acceptées');
    ok((await tool('browser_select_option', { tabId: id, ref: sr, values: ['Choisir'] })).err, 'option désactivée acceptée');
    const r = await tool('browser_select_option', { tabId: id, ref: mr, values: ['Audi'] });
    ok(!r.err && r.data.selected.length === 1 && r.data.selected[0].label === 'Audi', r.text);
    const c = await tool('browser_select_option', { tabId: id, ref: mr, values: [] });
    ok(!c.err && c.data.selected.length === 0, c.text);
    await close(id);
  });

  await scenario('B04', 'document JSON : new_tab renvoie le tabId, erreurs rapides et claires', async () => {
    const r = await tool('browser_new_tab', { url: `${W2}/json` });
    ok(!r.err && r.data.tabId, r.text);
    const s = await tool('browser_snapshot', { tabId: r.data.tabId });
    const g = await tool('browser_get_text', { tabId: r.data.tabId });
    await close(r.data.tabId);
    ok(s.ms < 9000 && g.ms < 9000, `trop lent : snapshot ${s.ms} ms, get_text ${g.ms} ms`);
    return `new_tab ${r.ms} ms ; snapshot ${s.err ? 'erreur' : 'ok'} ${s.ms} ms ; get_text ${g.ms} ms`;
  });

  await scenario('B05', 'dialogues confirm/alert/prompt : retour rapide + handle_dialog, clic unique', async () => {
    const id = await newTab(`${W}/alerts.html`);
    const s = await snap(id);
    const c = await tool('browser_click', { tabId: id, ref: ref(s, /button "Confirm"/) });
    ok(!c.err && c.data.dialog && c.data.dialog.type === 'confirm', c.text);
    ok(c.ms < 3000, `trop lent ${c.ms}`);
    const blocked = await tool('browser_snapshot', { tabId: id });
    ok(blocked.err && /browser_handle_dialog/.test(blocked.text), blocked.text);
    const h = await tool('browser_handle_dialog', { tabId: id, accept: false });
    ok(!h.err, h.text);
    await sleep(300);
    const count = await evalv(id, 'document.getElementById("c").textContent');
    ok(count === '1', `compteur=${count}`);
    const p = await tool('browser_click', { tabId: id, ref: ref(s, /button "Prompt"/) });
    ok(p.data && p.data.dialog && p.data.dialog.type === 'prompt', p.text);
    await tool('browser_handle_dialog', { tabId: id, accept: true, promptText: 'Orca' });
    await sleep(200);
    ok(await evalv(id, 'document.getElementById("r").textContent') === 'Orca', 'prompt');
    await close(id);
    return `clic→dialogue ${c.ms} ms`;
  });

  await scenario('B06', 'beforeunload après clic : navigate rapide, pas de dialogue', async () => {
    const id = await newTab(`${W}/bu.html`);
    const s = await snap(id);
    await tool('browser_click', { tabId: id, ref: ref(s, /paragraph/) });
    const n = await tool('browser_navigate', { tabId: id, url: `${W}/a.html` });
    ok(!n.err && /Page A/.test(n.data.title), n.text);
    ok(n.ms < 5000, `navigate ${n.ms} ms`);
    // close with beforeunload too
    const id2 = await newTab(`${W}/bu.html`);
    const s2 = await snap(id2);
    await tool('browser_click', { tabId: id2, ref: ref(s2, /paragraph/) });
    const cl = await tool('browser_close_tab', { tabId: id2 });
    ok(!cl.err, cl.text);
    await close(id);
    return `navigate ${n.ms} ms`;
  });

  await scenario('B07', 'téléchargement bloqué et signalé', async () => {
    const id = await newTab(`${W}/download.html`);
    const s = await snap(id);
    const c = await tool('browser_click', { tabId: id, ref: ref(s, /link "hello-world.txt"/) });
    ok(!c.err && c.data.downloads && c.data.downloads[0].blocked, c.text);
    await close(id);
    return c.data.warning;
  });

  await scenario('B08', 'reload après POST : en GET, sans renvoi ni vol de focus', async () => {
    const before = await (await fetch(`${W}/counters`)).json();
    const id = await newTab(`${W}/form.html`);
    const s = await snap(id);
    await tool('browser_type', { tabId: id, ref: ref(s, /textbox "Nom"/), text: 'x', submit: true });
    const r = await tool('browser_reload', { tabId: id });
    ok(!r.err, r.text);
    const after = await (await fetch(`${W}/counters`)).json();
    ok(after.post - before.post === 1, `POST renvoyé (${before.post}→${after.post})`);
    ok(after.get_post - before.get_post === 1, 'rechargement GET absent');
    await close(id);
    return r.data.warning;
  });

  await scenario('B09', "fermer l'onglet agent actif rend le focus au propriétaire", async () => {
    const a = await newTab(`${W}/a.html`);
    const b = await newTab(`${W}/b.html`);
    // simulate the owner looking at the agent tab a (activate through CDP target)
    const list = await getJson('/json/list');
    const target = list.find((x) => x.type === 'page' && x.title === 'Page A');
    await getJson(`/json/activate/${target.id}`).catch(() => {});
    await sleep(400);
    await ownerOk(); // the owner did this himself: reset
    await close(a);
    await sleep(400);
    const o = await ownerEval('document.visibilityState');
    await close(b);
    ok(o === 'visible', `focus parti vers un autre onglet agent (owner=${o})`);
    await ownerOk();
  });

  await scenario('B10', '4 clics parallèles = 4 effets', async () => {
    const id = await newTab(`${W}/add.html`);
    const s = await snap(id);
    const r = ref(s, /button "Add Element"/);
    const rs = await Promise.all([1, 2, 3, 4].map(() => tool('browser_click', { tabId: id, ref: r })));
    const n = await evalv(id, 'document.getElementById("n").textContent');
    await close(id);
    ok(n === '4', `n=${n}`);
    ok(rs.every((x) => !x.err && !x.data.paused), 'pause ou erreur : ' + rs.map((x) => x.text).join(' | '));
  });

  await scenario('B11', 'clic + scroll en parallèle : aucune fausse reprise en main', async () => {
    const id = await newTab(`${W}/add.html`);
    await tool('browser_reload', { tabId: id });
    const s = await snap(id);
    const r = ref(s, /button "Add Element"/);
    const [c, sc] = await Promise.all([tool('browser_click', { tabId: id, ref: r }), sleep(100).then(() => tool('browser_scroll', { tabId: id }))]);
    const tabs = (await tool('browser_tabs')).data.tabs;
    await close(id);
    ok(!c.err && !sc.err, c.text + sc.text);
    ok(!tabs.find((t) => t.tabId === id).paused, 'onglet mis en pause');
  });

  await scenario('B12', 'historique : new_tab A, navigate B, back = A, forward = B', async () => {
    const id = await newTab(`${W}/a.html`);
    await tool('browser_navigate', { tabId: id, url: `${W}/b.html` });
    const b1 = await tool('browser_go_back', { tabId: id });
    ok(!b1.err && /Page A/.test(b1.data.title), b1.text);
    const f1 = await tool('browser_go_forward', { tabId: id });
    ok(!f1.err && /Page B/.test(f1.data.title), f1.text);
    const f2 = await tool('browser_go_forward', { tabId: id });
    ok(f2.err && /Pas de page suivante/.test(f2.text), f2.text);
    await close(id);
  });

  await scenario('B13', '6 captures en arrière-plan (avec overlay) sans délai dépassé', async () => {
    const id = await newTab(`${W}/a.html`);
    const s = await snap(id);
    await tool('browser_click', { tabId: id, ref: ref(s, /link "vers B"/) });
    const times = [];
    for (let i = 0; i < 6; i++) {
      const r = await tool('browser_screenshot', { tabId: id, showOverlay: i % 2 === 0 });
      ok(!r.err, r.text);
      times.push(r.ms);
    }
    await close(id);
    return `ms=${times.join(',')}`;
  });

  await scenario('B14', 'iframes : snapshot assemblé, clic dans iframe cross-origin, get_text/wait_for', async () => {
    const id = await newTab(`${W}/iframes.html`);
    const s = await snap(id);
    ok(/Texte interne/.test(s) && /Nous utilisons des cookies/.test(s), s);
    const acc = ref(s, /button "Accept all"/);
    ok(/^f\d+:e\d+$/.test(acc), 'ref de frame attendue : ' + acc);
    const c = await tool('browser_click', { tabId: id, ref: acc });
    ok(!c.err, c.text);
    const w = await tool('browser_wait_for', { tabId: id, text: 'accepté', timeoutMs: 3000 });
    ok(!w.err, w.text);
    const g = await tool('browser_get_text', { tabId: id });
    ok(/Texte interne/.test(g.text) && /accepté/.test(g.text), g.text);
    await close(id);
  });

  await scenario('B28', 'frameset : contenu des frames lu', async () => {
    const id = await newTab(`${W}/frameset.html`);
    const s = await snap(id);
    ok(/Texte interne/.test(s) && /New Window/.test(s), s);
    ok(!/Frames are not rendering/.test(s), 'noframes affiché');
    await close(id);
  });

  await scenario('B15', 'erreur HTTP 404 signalée', async () => {
    const r = await tool('browser_new_tab', { url: `${W}/status404` });
    await close(r.data.tabId);
    ok(r.data.httpStatus === 404 && /HTTP 404/.test(r.data.warning || ''), r.text);
  });

  await scenario('B16', 'réponse 204 : navigated:false', async () => {
    const id = await newTab(`${W}/a.html`);
    const r = await tool('browser_navigate', { tabId: id, url: `${W}/nocontent` });
    await close(id);
    ok(r.data && r.data.navigated === false, r.text);
  });

  await scenario('B17', "waitUntil:'none' : navigationPending et requestedUrl", async () => {
    const id = await newTab(`${W}/a.html`);
    const r = await tool('browser_navigate', { tabId: id, url: `${W}/slow?ms=2500`, waitUntil: 'none' });
    ok(r.data.navigationPending && /slow/.test(r.data.requestedUrl), r.text);
    const w = await tool('browser_wait_for', { tabId: id, text: 'lent', timeoutMs: 6000 });
    ok(!w.err, w.text);
    await close(id);
  });

  await scenario('B19', 'destinations privées refusées sans allowPrivateNetwork (vérif. unitaire) / file: refusé', async () => {
    const r = await tool('browser_new_tab', { url: 'file:///etc/passwd' });
    ok(r.err, r.text);
    const r2 = await tool('browser_new_tab', { url: 'about:blank' });
    ok(r2.err, r2.text);
  });

  await scenario('B20', 'page hostile : overlay et actions OK', async () => {
    const id = await newTab(`${W}/hostile.html`);
    const s = await snap(id);
    const c = await tool('browser_click', { tabId: id, ref: ref(s, /button "Bouton"/) });
    ok(!c.err, c.text);
    const sc = await tool('browser_scroll', { tabId: id });
    ok(!sc.err, sc.text);
    const vis = await evalv(id, 'getComputedStyle(document.querySelector("[data-oeb-overlay]")).display');
    await close(id);
    ok(vis === 'block', 'overlay masqué par la page : ' + vis);
  });

  await scenario('B34', 'shadow DOM : bouton nommé par son slot', async () => {
    const id = await newTab(`${W}/shadow.html`);
    const s = await snap(id);
    await close(id);
    ok(/button "Save"/.test(s) && !/My default text/.test(s), s);
  });

  await scenario('B35', 'press_key : Shift+a, /, Control+a', async () => {
    const id = await newTab(`${W}/form.html`);
    const s = await snap(id);
    const nom = ref(s, /textbox "Nom"/);
    await tool('browser_press_key', { tabId: id, ref: nom, key: 'Shift+a' });
    await tool('browser_press_key', { tabId: id, ref: nom, key: '/' });
    const v = await evalv(id, 'document.querySelector("[name=nom]").value');
    const keys = await evalv(id, 'document.getElementById("keys").textContent');
    await close(id);
    ok(v === 'A/', `valeur ${v}`);
    ok(/\/\(Slash,191\)/.test(keys), keys);
  });

  await scenario('B46', 'scroll sur une ref dans un conteneur défilable', async () => {
    const id = await newTab(`${W}/scroll.html`);
    const s = await snap(id);
    const r = await tool('browser_scroll', { tabId: id, ref: ref(s, /paragraph/) });
    await close(id);
    ok(r.data.moved > 0, r.text);
  });

  await scenario('B24', 'input file : clic refusé, aucun sélecteur', async () => {
    const id = await newTab(`${W}/form.html`);
    const s = await snap(id);
    const r = await tool('browser_click', { tabId: id, ref: ref(s, /button "Fichier" \[file\]/) });
    await close(id);
    ok(r.err && /fichier/.test(r.text), r.text);
  });

  await scenario('B42', 'snapshot sur un document image/JSON non bloquant ; eval de nœud DOM', async () => {
    const id = await newTab(`${W}/form.html`);
    const v = await evalv(id, 'document.body.querySelector("h1")');
    const m = await evalv(id, 'new Map([[1,2]])');
    const er = await evalv(id, 'new Error("boom")');
    const cyc = await evalv(id, '(() => { const o = {}; o.self = o; return o; })()');
    await close(id);
    ok(v === 'h1#title' && JSON.stringify(m) === '{"Map":[[1,2]]}' && er.message === 'boom' && cyc.self === '[Circular]', JSON.stringify({ v, m, er, cyc }));
  });

  await scenario('B17', 'clic pendant une navigation en vol : attente ou erreur claire', async () => {
    const id = await newTab(`${W}/add.html`);
    const s = await snap(id);
    await tool('browser_navigate', { tabId: id, url: `${W}/slow?ms=2000`, waitUntil: 'none' });
    const c = await tool('browser_click', { tabId: id, ref: ref(s, /button "Add Element"/) });
    await close(id);
    ok(c.err && /refaites browser_snapshot/.test(c.text), c.text);
    return c.res.structuredContent.code;
  });

  await scenario('B25', 'capture fullPage d\'une page de 30 000 px : pas d\'erreur CDP brute', async () => {
    const id = await newTab(`${W}/tall.html`);
    const r = await tool('browser_screenshot', { tabId: id, fullPage: true, maxWidth: 800 });
    await close(id);
    ok(!r.err, r.text);
    const meta = r.res.content[1].text;
    ok(/coupée/.test(meta), meta);
    return meta;
  });

  await scenario('B29', 'pagination du snapshot (offset / nextOffset, sections suivantes)', async () => {
    const id = await newTab(`${W}/many.html`);
    const a = await tool('browser_snapshot', { tabId: id, maxChars: 5000 });
    ok(a.data.truncated && a.data.nextOffset > 0 && /Sections suivantes/.test(a.text), a.text.slice(-400));
    const b = await tool('browser_snapshot', { tabId: id, maxChars: 5000, offset: a.data.nextOffset });
    ok(!/Ligne 0\b/.test(b.text) && /Ligne \d+/.test(b.text), b.text.slice(0, 300));
    const i = await tool('browser_snapshot', { tabId: id, interactive: true });
    ok(/link "Fin"/.test(i.text) && !/Ligne 5/.test(i.text), i.text.slice(0, 300));
    await close(id);
  });

  await scenario('B30', 'get_html : styles omis par défaut', async () => {
    const id = await newTab(`${W}/styled.html`);
    const r = await tool('browser_get_html', { tabId: id, maxChars: 3000 });
    await close(id);
    ok(/Contenu utile/.test(r.text) && /caractères omis/.test(r.text), r.text.slice(0, 500));
  });

  await scenario('B37', 'document image : snapshot explicite', async () => {
    const id = await newTab(`${W}/img.png`);
    const s = await tool('browser_snapshot', { tabId: id });
    await close(id);
    ok(!s.err && /document image image\/png/.test(s.text), s.text);
  });

  await scenario('B39', 'clic sur un lien rapide : navigated:true', async () => {
    const id = await newTab(`${W}/a.html`);
    const s = await snap(id);
    const c = await tool('browser_click', { tabId: id, ref: ref(s, /link "vers B"/) });
    await close(id);
    ok(c.data.navigated === true && /b.html/.test(c.data.url), c.text);
    return `clic ${c.ms} ms`;
  });

  await scenario('B47', 'latence clic / survol en arrière-plan', async () => {
    const id = await newTab(`${W}/add.html`);
    const s = await snap(id);
    const r = ref(s, /button "Add Element"/);
    const t = [];
    for (let i = 0; i < 4; i++) t.push((await tool('browser_click', { tabId: id, ref: r })).ms);
    const h = await tool('browser_hover', { tabId: id, ref: r });
    await close(id);
    return `clics ${t.join(',')} ms ; survol ${h.ms} ms`;
  });

  await scenario('B53', 'type slowly : évènements clavier émis', async () => {
    const id = await newTab(`${W}/form.html`);
    const s = await snap(id);
    const r = await tool('browser_type', { tabId: id, ref: ref(s, /textbox "Nom"/), text: 'xyz', slowly: true });
    const keys = await evalv(id, 'document.getElementById("keys").textContent');
    await close(id);
    ok(!r.err && r.data.value === 'xyz' && /x\(KeyX,88\) y\(KeyY,89\) z\(KeyZ,90\)/.test(keys), r.text + keys);
  });

  await scenario('B67', 'saisie lente de 20 s dans un iframe de terminal : aucune pause', async () => {
    const id = await newTab(`${W}/term.html`);
    const s = await snap(id);
    const r = ref(s, /textbox "Terminal input"/);
    const t0 = Date.now();
    const res = await tool('browser_type', { tabId: id, ref: r, text: 'echo orca '.repeat(45), slowly: true });
    const ms = Date.now() - t0;
    const t = await pausedInfo(id);
    await close(id);
    ok(!res.err && !res.data.paused, res.text.slice(0, 300));
    ok(!t.paused, 'onglet mis en pause : ' + JSON.stringify(t.pausedReason));
    ok(ms > 15000, `saisie trop rapide pour le test (${ms} ms)`);
    return `${ms} ms`;
  });

  await scenario('B67b', 'press_key sans ref, focus dans un iframe : aucune pause', async () => {
    const id = await newTab(`${W}/term.html`);
    const s = await snap(id);
    const r = ref(s, /textbox "Terminal input"/);
    const c = await tool('browser_click', { tabId: id, ref: r });
    const k1 = await tool('browser_press_key', { tabId: id, key: 'End' });
    const k2 = await tool('browser_press_key', { tabId: id, key: 'Enter' });
    const t = await pausedInfo(id);
    await close(id);
    ok(!c.err && !k1.err && !k2.err, c.text + k1.text + k2.text);
    ok(!k1.data.paused && !k2.data.paused && !t.paused, 'pause : ' + JSON.stringify(t.pausedReason));
  });

  await scenario('B67c', 'vraie entrée du propriétaire : modificateur seul ignoré, touche et clic = pause avec raison', async () => {
    const id = await newTab(`${W}/term.html?owner`);
    await snap(id);
    await ownerInput('term.html?owner', [...keyCmds('Alt', 'AltLeft', 18), ...keyCmds('Control', 'ControlLeft', 17), ...keyCmds('Shift', 'ShiftLeft', 16)]);
    await sleep(300);
    const t1 = await pausedInfo(id);
    ok(!t1.paused, 'pause sur une touche de modification seule : ' + JSON.stringify(t1.pausedReason));
    await ownerInput('term.html?owner', keyCmds('x', 'KeyX', 88, 'x'));
    await sleep(300);
    const t2 = await pausedInfo(id);
    const act = await tool('browser_snapshot', { tabId: id });
    await close(id);
    ok(t2.paused, 'pas de pause après une vraie frappe du propriétaire');
    ok(t2.pausedReason && t2.pausedReason.source === 'owner' && /touche/.test(t2.pausedReason.why), JSON.stringify(t2.pausedReason));
    ok(t2.pausedReason.detail && t2.pausedReason.detail.key === 'caractère', 'le caractère tapé ne doit pas fuiter : ' + JSON.stringify(t2.pausedReason));
    ok(act.err && /repris la main.*touche/.test(act.text), act.text.slice(0, 200));
    const id2 = await newTab(`${W}/add.html?owner2`);
    await snap(id2);
    await ownerInput('add.html?owner2', [['Input.dispatchMouseEvent', { type: 'mousePressed', x: 30, y: 30, button: 'left', buttons: 1, clickCount: 1 }], ['Input.dispatchMouseEvent', { type: 'mouseReleased', x: 30, y: 30, button: 'left', buttons: 0, clickCount: 1 }]]);
    await sleep(300);
    const t3 = await pausedInfo(id2);
    await close(id2);
    ok(t3.paused && /cliqué/.test(t3.pausedReason.why), 'clic du propriétaire : ' + JSON.stringify(t3));
    return t2.pausedReason.why;
  });

  const pass = results.filter((r) => r.status === 'PASS').length;
  console.log(`\nRÉSULTAT : ${pass}/${results.length} réussis`);
  if (owner) owner.close();
  process.exit(0);
})().catch((e) => { console.error('ERREUR DRIVER', e); process.exit(1); });
