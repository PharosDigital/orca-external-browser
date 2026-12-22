'use strict';
// B69: which Orca External Browser tabs each MCP session uses. A tab belongs to the session that used it
// last. Used to reuse a session's idle tab in browser_new_tab, and to close the tabs of a
// session that ended (DELETE /mcp or expiry), after a grace period.

class SessionTabs {
  constructor({ link, log = () => {}, graceSec = 60 } = {}) {
    this.link = link;
    this.log = log;
    this.graceSec = graceSec;
    this.owner = new Map();     // "browser:tab" -> sessionId
    this.bySession = new Map(); // sessionId -> Map("browser:tab" -> {browserId, tabId, lastUse})
    this.timers = new Map();    // sessionId -> timeout
    if (link && typeof link.on === 'function') {
      link.on('tab-event', (ev) => {
        if ((ev.event === 'autoclose' || ev.event === 'release') && Number.isInteger(ev.tabId)) this.forget(ev.browserId, ev.tabId);
      });
      link.on('disconnected', (browserId) => {
        for (const key of [...this.owner.keys()]) if (key.startsWith(browserId + ':')) this._drop(key);
      });
    }
  }

  static key(browserId, tabId) { return `${browserId}:${tabId}`; }

  touch(sid, browserId, tabId, now = Date.now()) {
    if (!sid || !browserId || !Number.isInteger(tabId)) return;
    const key = SessionTabs.key(browserId, tabId);
    const prev = this.owner.get(key);
    if (prev && prev !== sid) this.bySession.get(prev)?.delete(key); // taken over by another session
    this.owner.set(key, sid);
    if (!this.bySession.has(sid)) this.bySession.set(sid, new Map());
    this.bySession.get(sid).set(key, { browserId, tabId, lastUse: now });
    const t = this.timers.get(sid);
    if (t) { clearTimeout(t); this.timers.delete(sid); } // the session is alive after all
  }

  _drop(key) {
    const sid = this.owner.get(key);
    if (sid) this.bySession.get(sid)?.delete(key);
    this.owner.delete(key);
  }

  forget(browserId, tabId) { this._drop(SessionTabs.key(browserId, tabId)); }

  /** Tab ids of this session in that browser (oldest use first). */
  tabsOf(sid, browserId) {
    const m = this.bySession.get(sid);
    if (!m) return [];
    return [...m.values()].filter((t) => t.browserId === browserId).sort((a, b) => a.lastUse - b.lastUse).map((t) => t.tabId);
  }

  count() { return this.owner.size; }

  /** The session ended: after the grace period, ask each browser to close its tabs. */
  end(sid, reason = 'session MCP terminée') {
    const m = this.bySession.get(sid);
    if (!m || !m.size || this.timers.has(sid)) { if (!m || !m.size) this.bySession.delete(sid); return; }
    this.log(`session ${String(sid).slice(0, 8)} terminée (${reason}) : ${m.size} onglet(s) fermé(s) dans ${this.graceSec} s s'ils restent inutilisés`);
    const t = setTimeout(() => { this.timers.delete(sid); this._closeNow(sid, reason).catch(() => {}); }, this.graceSec * 1000);
    t.unref?.();
    this.timers.set(sid, t);
  }

  async _closeNow(sid, reason) {
    const m = this.bySession.get(sid);
    this.bySession.delete(sid);
    if (!m) return;
    const byBrowser = new Map();
    for (const [key, t] of m) {
      if (this.owner.get(key) !== sid) continue;
      this.owner.delete(key);
      if (!byBrowser.has(t.browserId)) byBrowser.set(t.browserId, []);
      byBrowser.get(t.browserId).push(t.tabId);
    }
    for (const [browser, tabIds] of byBrowser) {
      try {
        const { result } = await this.link.call('close_tabs', { tabIds, idleSec: this.graceSec, why: reason }, 15000, { browser });
        const kept = (result && result.kept) || [];
        this.log(`[${browser}] fin de session ${String(sid).slice(0, 8)} : fermés ${JSON.stringify(result.closed || [])}, rendus ${JSON.stringify(result.released || [])}` +
          (kept.length ? `, laissés ${JSON.stringify(kept.map((k) => `${k.tabId}:${k.why}`))}` : ''));
      } catch (e) {
        this.log(`[${browser}] fin de session ${String(sid).slice(0, 8)} : fermeture impossible (${e.message}) — le nettoyage d'inactivité s'en chargera`);
      }
    }
  }

  close() { for (const t of this.timers.values()) clearTimeout(t); this.timers.clear(); }
}

module.exports = { SessionTabs };
