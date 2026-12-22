// Fixture web server for the Chrome smoke suite. Two origins: :8765 and :8766.
'use strict';
const http = require('node:http');
const counters = { post: 0, get_post: 0 };
const page = (title, body, head = '') => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>${head}</head><body>${body}</body></html>`;
const routes = {
  '/owner.html': () => page('OWNER', `<h1>Page du propriétaire</h1><script>
    window.ev=[]; addEventListener('blur',()=>ev.push('blur')); document.addEventListener('visibilitychange',()=>ev.push('vis:'+document.visibilityState));</script>`),
  '/blank.html': () => page('Blank', `<h1>Liens</h1><a id="l" href="/target.html" target="_blank">Click Here</a>
    <button id="w" onclick="window.open('/target.html?wo')">window.open</button>
    <button id="p" onclick="window.open('/target.html?popup','pop','width=400,height=300')">popup</button>`),
  '/target.html': () => page('New Window', '<h3>New Window</h3>'),
  '/form.html': () => page('Form', `<h1 id="title">Formulaire</h1>
    <form method="post" action="/post">
    <label>Nom <input name="nom" id="nom"></label>
    <label>Email <input type="email" name="email" value="pre@x.com"></label>
    <label>Nombre <input type="number" name="num" value="42"></label>
    <label>Court <input name="court" maxlength="5"></label>
    <label>Maj <input name="maj" id="maj" oninput="this.value=this.value.toUpperCase()"></label>
    <label>Fixe <input name="fixe" readonly value="ro"></label>
    <label>Off <input name="off" disabled value="dis"></label>
    <fieldset disabled><label>Dans fieldset <input name="fs"></label></fieldset>
    <label>Case <input type="checkbox" name="case" value="on"></label>
    <label>Date <input type="date" name="date"></label>
    <label>Fichier <input type="file" name="f"></label>
    <label>Bloqué <input name="bloque" onbeforeinput="event.preventDefault()"></label>
    <label>Simple <select name="s"><option value="" disabled selected>Choisir</option><option value="1">Option 1</option><option value="2">Option 2</option></select></label>
    <label>Multi <select name="m" multiple><option selected>Volvo</option><option selected>Opel</option><option>Audi</option></select></label>
    <label>Notes <textarea name="notes"></textarea></label>
    <button type="submit">Envoyer</button></form>
    <div id="keys"></div><script>addEventListener('keydown',e=>{document.getElementById('keys').textContent+= e.key+'('+e.code+','+e.keyCode+') '})</script>`),
  '/alerts.html': () => page('Alerts', `<p id="c">0</p><button id="a" onclick="c.textContent=+c.textContent+1;alert('Bonjour')">Alert</button>
    <button id="k" onclick="c.textContent=+c.textContent+1;r.textContent=confirm('Sûr ?')">Confirm</button>
    <button id="pr" onclick="r.textContent=prompt('Nom ?','x')">Prompt</button><p id="r"></p>`),
  '/bu.html': () => page('BeforeUnload', `<p id="t">Texte</p><script>addEventListener('beforeunload',e=>{e.preventDefault();e.returnValue='x'})</script>`),
  '/download.html': () => page('Download', `<a href="/file.txt">hello-world.txt</a>`),
  '/file.txt': (req, res) => { res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename="hello-world.txt"' }); res.end('hello'); return true; },
  '/iframes.html': () => page('Frames', `<h1>Parent</h1><iframe id="so" title="Même origine" src="/inner.html" width="400" height="150"></iframe>
    <iframe id="xo" title="SP Consent Message" src="http://localhost:8766/consent.html" width="400" height="200"></iframe>`),
  '/inner.html': () => page('Inner', '<p>Texte interne</p><button onclick="this.textContent=\'cliqué\'">Bouton interne</button>'),
  '/consent.html': () => page('Consent', '<p>Nous utilisons des cookies</p><button id="acc" onclick="this.textContent=\'accepté\'">Accept all</button>'),
  '/frameset.html': (req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<html><head><title>FS</title></head><frameset cols="50%,50%"><frame src="/inner.html" name="gauche"><frame src="/target.html" name="droite"><noframes>Frames are not rendering.</noframes></frameset></html>'); return true; },
  '/json': (req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"slideshow":{"title":"Sample"}}'); return true; },
  '/status404': (req, res) => { res.writeHead(404, { 'Content-Type': 'text/html' }); res.end(page('Not found', '<h1>404</h1>')); return true; },
  '/nocontent': (req, res) => { res.writeHead(204); res.end(); return true; },
  '/a.html': () => page('Page A', '<h1>A</h1><a href="/b.html">vers B</a>'),
  '/b.html': () => page('Page B', '<h1>B</h1>'),
  '/add.html': () => page('Add', `<button id="b" onclick="n.textContent=+n.textContent+1">Add Element</button><p id="n">0</p>`),
  '/scroll.html': () => page('Scroll', `<div id="box" style="height:200px;overflow:auto"><p id="inner" style="height:2000px">long</p></div><h2>Titre fixe</h2>`),
  '/shadow.html': () => page('Shadow', `<my-btn>Save</my-btn><script>customElements.define('my-btn',class extends HTMLElement{constructor(){super();this.attachShadow({mode:'open'}).innerHTML='<button><slot>My default text</slot></button>'}})</script>`),
  '/tall.html': () => page('Tall', '<h1>Haut</h1><div style="height:30000px;background:linear-gradient(#fff,#ccf)">long</div><p>Bas</p>'),
  '/styled.html': () => page('Styled', '<p>Contenu utile</p>', '<style>' + '.x{color:red}'.repeat(4000) + '</style>'),
  '/many.html': () => page('Many', Array.from({ length: 2500 }, (_, i) => `<p>Ligne ${i}</p>`).join('') + '<nav aria-label="Pied"><a href="/a.html">Fin</a></nav>'),
  '/img.png': (req, res) => { res.writeHead(200, { 'Content-Type': 'image/png' }); res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')); return true; },
  // B67: "web terminal" — a parent textarea and a cross-origin iframe whose keydown handler is slow (~35 ms/key).
  '/term.html': () => page('Terminal', `<h1>Terminal web</h1><label>Local <textarea id="loc"></textarea></label>
    <iframe id="sh" title="Shell" src="http://localhost:8766/slowterm.html" width="600" height="200"></iframe>`),
  '/slowterm.html': () => page('Slow term', `<label>Terminal input <textarea id="t"></textarea></label><p id="n">0</p>
    <script>t.addEventListener('keydown',()=>{const e=Date.now()+35;while(Date.now()<e);n.textContent=+n.textContent+1})</script>`),
  '/hostile.html': () => page('Hostile', `<style>[data-oeb-overlay]{display:none!important}</style><script>customElements.define('oeb-overlay',class extends HTMLElement{constructor(){super();this.attachShadow({mode:'open'})}})</script><button id="b" onclick="this.textContent='ok'">Bouton</button>`),
};
function handler(req, res) {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/post') {
    let b = ''; req.on('data', (c) => b += c);
    req.on('end', () => {
      if (req.method === 'POST') counters.post++; else counters.get_post++;
      res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(page("Posted", `<pre id="body">${b.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</pre>`));
    });
    return;
  }
  if (u.pathname === '/counters') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(counters)); return; }
  if (u.pathname === '/slow') { setTimeout(() => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(page('Slow', 'lent')); }, Number(u.searchParams.get('ms') || 3000)); return; }
  const r = routes[u.pathname];
  if (!r) { res.writeHead(404); res.end('nope'); return; }
  const out = r(req, res);
  if (out === true) return;
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(out);
}
http.createServer(handler).listen(8765, '127.0.0.1');
http.createServer(handler).listen(8766, '127.0.0.1');
console.log('fixtures up');
