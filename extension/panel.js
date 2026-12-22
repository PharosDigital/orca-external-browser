'use strict';
const $ = (id) => document.getElementById(id);
const LABELS = {
  connected: 'Connecté au bridge', connecting: 'Connexion…', disconnected: 'Déconnecté (bridge injoignable)',
  unconfigured: 'Non configuré', stopped: 'Arrêté', standby: 'En attente (autre instance connectée)',
};

function send(msg) {
  return chrome.runtime.sendMessage(msg).catch(() => ({}));
}

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function fmtTime(t) {
  return new Date(t).toLocaleTimeString('fr-FR', { hour12: false });
}

async function currentSite() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  try { return new URL(tab.url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

async function refresh() {
  const r = await send({ type: 'panel:getState' });
  if (!r || !r.state) return;
  const s = r.state;
  const st = s.enabled ? s.wsState : 'stopped';
  $('status').className = 'status ' + st;
  $('statusText').textContent = (LABELS[st] || st) + (s.busy ? ' — action en cours…' : '') + ` · ${s.browser || ''} · v${s.version}`;
  $('cdp').hidden = !s.cdpCanceled;
  $('error').hidden = !s.lastError || st === 'connected';
  $('error').textContent = s.lastError || '';
  const tog = $('toggle');
  tog.textContent = s.enabled ? 'Stop / Déconnecter' : 'Réactiver Orca External Browser';
  tog.className = s.enabled ? 'danger' : 'primary';
  tog.dataset.enabled = s.enabled ? '1' : '';
  $('reconnect').hidden = !s.enabled || st === 'connected';
  $('animations').checked = s.animations;
  const bk = $('browserKind');
  if (s.browserKinds && !bk.options.length) {
    bk.add(new Option('Détection automatique', 'auto'));
    for (const [k, label] of Object.entries(s.browserKinds)) if (k !== 'chromium') bk.add(new Option(label, k));
  }
  if (document.activeElement !== bk) bk.value = s.browserOverride || 'auto';
  bk.title = `Détecté : ${s.browser} (${s.browserHow || '?'})`;

  const tabs = $('tabs');
  tabs.innerHTML = r.ownedTabs.length ? '' : '<li class="empty">Aucun onglet</li>';
  for (const t of r.ownedTabs) {
    const li = document.createElement('li');
    li.innerHTML = `<span class="title" title="${esc(t.url)}">${esc(t.title || t.url)}</span>`;
    const b = document.createElement('button');
    b.className = 'ghost';
    if (t.paused) {
      const why = t.pausedReason ? t.pausedReason.why : '';
      li.insertAdjacentHTML('beforeend', `<span class="paused" title="${esc(why)}">en pause</span>`);
      b.textContent = 'Rendre la main';
      b.onclick = () => send({ type: 'panel:resumeTab', tabId: t.tabId }).then(refresh);
    } else {
      b.textContent = 'Pause';
      b.onclick = () => send({ type: 'panel:pauseTab', tabId: t.tabId }).then(refresh);
    }
    li.appendChild(b);
    tabs.appendChild(li);
  }

  const sites = $('sites');
  sites.innerHTML = s.pausedSites.length ? '' : '<li class="empty">Aucun</li>';
  for (const site of s.pausedSites) {
    const li = document.createElement('li');
    li.innerHTML = `<span>${esc(site)}</span>`;
    const b = document.createElement('button');
    b.className = 'link';
    b.textContent = 'Réactiver';
    b.onclick = () => send({ type: 'panel:unpauseSite', site }).then(refresh);
    li.appendChild(b);
    sites.appendChild(li);
  }
  const site = await currentSite();
  $('pauseCurrent').textContent = site ? `Mettre ${site} en pause` : 'Mettre ce site en pause';
  $('pauseCurrent').disabled = !site || s.pausedSites.includes(site);

  renderLog($('log'), r.log || []);
  renderLog($('errLog'), r.errLog || []);
}

function renderLog(ol, log) {
  const atBottom = ol.scrollTop + ol.clientHeight >= ol.scrollHeight - 10;
  ol.innerHTML = log.length ? '' : '<li class="empty">Rien pour l\'instant</li>';
  for (const e of log.slice(-150)) {
    const li = document.createElement('li');
    li.innerHTML = `<span class="t">${fmtTime(e.t)}</span><span class="${e.level}">${esc(e.msg)}</span>` +
      (e.count > 1 ? `<span class="ms">×${e.count}</span>` : '') + (e.ms != null ? `<span class="ms">${e.ms} ms</span>` : '');
    ol.appendChild(li);
  }
  if (atBottom) ol.scrollTop = ol.scrollHeight;
}

$('toggle').onclick = () => send({ type: 'panel:setEnabled', enabled: !$('toggle').dataset.enabled }).then(refresh);
$('reconnect').onclick = () => send({ type: 'panel:reconnect' }).then(() => setTimeout(refresh, 500));
$('pauseCurrent').onclick = async () => { await send({ type: 'panel:pauseSite', site: await currentSite() }); refresh(); };
$('siteForm').onsubmit = async (e) => {
  e.preventDefault();
  const v = $('siteInput').value.trim();
  if (!v) return;
  await send({ type: 'panel:pauseSite', site: v.replace(/^https?:\/\//, '').split('/')[0] });
  $('siteInput').value = '';
  refresh();
};
$('browserKind').onchange = (e) => send({ type: 'panel:setBrowserKind', kind: e.target.value }).then(refresh);
$('animations').onchange = (e) => send({ type: 'panel:setAnimations', on: e.target.checked }).then(refresh);
$('resumeCdp').onclick = () => send({ type: 'panel:resumeCdp' }).then(refresh);
$('clearLog').onclick = () => send({ type: 'panel:clearLog' }).then(refresh);

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && (changes.log || changes.status || changes.errLog)) refresh();
});
chrome.tabs.onActivated.addListener(refresh);
refresh();
setInterval(refresh, 5000);
