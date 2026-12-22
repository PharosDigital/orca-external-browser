// Orca External Browser — pure tab housekeeping rules (B69): protected tabs, idle auto-cleanup,
// choice of the window that receives a new tab. No chrome.* here: unit-tested by the bridge tests.

export const DEFAULT_PROTECTED = [];
export const DEFAULT_IDLE_CLOSE_MIN = 10;
/** Tabs found in the group without any record (before an update, after a restart): extra grace. */
export const UNKNOWN_TAB_GRACE_MIN = 30;

/**
 * Is this URL protected (never closed, navigated, reused, released by Orca External Browser housekeeping)?
 * Entry "example.com" (a host, with a dot and no slash): that domain and its subdomains.
 * Any other entry ("dashboard", "example.com/path"): case-insensitive substring of the URL.
 */
export function isProtectedUrl(url, list = DEFAULT_PROTECTED) {
  const u = String(url || '').toLowerCase();
  if (!u) return false;
  let host = '';
  try { host = new URL(u).hostname.replace(/^www\./, ''); } catch { /* not a URL */ }
  for (const raw of list || []) {
    const e = String(raw || '').trim().toLowerCase();
    if (!e) continue;
    if (/^[a-z0-9.-]+\.[a-z]{2,}$/.test(e)) {
      const d = e.replace(/^www\./, '');
      if (host && (host === d || host.endsWith('.' + d))) return true;
      if (!host && u.includes(d)) return true;
    } else if (u.includes(e)) return true;
  }
  return false;
}

/** A tab is protected when its committed or pending URL, or its title, matches the list. */
export function isProtectedTab(tab, list = DEFAULT_PROTECTED) {
  if (!tab) return false;
  return isProtectedUrl(tab.url, list) || isProtectedUrl(tab.pendingUrl, list)
    || (list || []).some((e) => !/\./.test(String(e)) && String(e).trim() && String(tab.title || '').toLowerCase().includes(String(e).trim().toLowerCase()));
}

/**
 * What the idle cleanup does with one Orca External Browser tab:
 *   'keep'    — marked keep, protected, busy, active (the user is looking at it), or not idle yet
 *   'release' — idle and taken over by the user (paused): ungrouped / given back, never closed
 *   'close'   — idle Orca External Browser tab
 * `lastUse` = ms of the last tool call on the tab (null = unknown).
 */
export function cleanupDecision({ now, lastUse, idleMin = DEFAULT_IDLE_CLOSE_MIN, keep = false, protectedTab = false, busy = false, active = false, paused = false }) {
  if (!(idleMin > 0)) return { action: 'keep', why: 'disabled' };
  if (protectedTab) return { action: 'keep', why: 'protected' };
  if (keep) return { action: 'keep', why: 'keep' };
  if (busy) return { action: 'keep', why: 'busy' };
  if (active) return { action: 'keep', why: 'active' };
  if (lastUse == null) return { action: 'keep', why: 'unknown' };
  const idleMs = now - lastUse;
  if (idleMs < idleMin * 60000) return { action: 'keep', why: 'recent', idleMs };
  return { action: paused ? 'release' : 'close', why: 'idle', idleMs };
}

/**
 * browser_close_tab gate (checked before and again after the per-tab lock): refusal code, or null
 * when the bot may close the tab. A tab the owner paused (takeover, Stop, panel) is never closed
 * by the bot, as for every other tool; the cleanup only gives it back.
 */
export function closeTabRefusal({ exists, owned, paused }) {
  if (!exists || !owned) return 'tab_not_found';
  if (paused) return 'paused';
  return null;
}

/** lastUse to record for a tab seen for the first time with no history (grace period). */
export function firstSeenLastUse(now, idleMin = DEFAULT_IDLE_CLOSE_MIN) {
  return now + Math.max(0, UNKNOWN_TAB_GRACE_MIN - (idleMin > 0 ? idleMin : 0)) * 60000;
}

/**
 * Choose the window for a new Orca External Browser tab (B69). Never a reason to create a window when a usable
 * normal one exists. Order: the group window, the window of our ungrouped tabs, the window
 * Orca External Browser created earlier, the last focused one, any normal window. Windows holding a
 * protected tab (e.g. a long-running job) are never used: when every window holds one,
 * Orca External Browser opens its own window (minimized, unfocused) and reuses it afterwards.
 * windows: [{id, type, incognito, focused, protectedTab}] ; returns a window id or null (create one).
 */
export function pickWindow(windows, { groupWindowId = null, looseWindowId = null, ownWindowId = null, lastFocusedId = null } = {}) {
  const normal = (windows || []).filter((w) => w && w.type === 'normal' && !w.incognito);
  if (!normal.length) return null;
  const pool = normal.filter((w) => !w.protectedTab);
  if (!pool.length) return null;
  const has = (id) => id != null && pool.some((w) => w.id === id);
  for (const id of [groupWindowId, looseWindowId, ownWindowId, lastFocusedId]) if (has(id)) return id;
  const focused = pool.find((w) => w.focused);
  return (focused || pool[0]).id;
}

/** Tab to reuse for browser_new_tab among this session's tabs, or null. */
export function pickReuse(candidates, { now, reuseAfterSec = 90, maxTabs = 4 } = {}) {
  const ok = (candidates || []).filter((c) => c && !c.keep && !c.paused && !c.busy && !c.protectedTab && !c.active);
  if (!ok.length) return null;
  ok.sort((a, b) => (a.lastUse || 0) - (b.lastUse || 0));
  const lru = ok[0];
  if (reuseAfterSec > 0 && now - (lru.lastUse || 0) >= reuseAfterSec * 1000) return lru;
  if (maxTabs > 0 && candidates.length >= maxTabs) return lru;
  return null;
}

/** Blank or new-tab page (what Chrome / Opera / Edge show in an empty tab). */
export function isBlankUrl(url) {
  const u = String(url || '').trim().toLowerCase();
  if (!u || u === 'about:blank' || u === 'about:newtab') return true;
  return /^(chrome|opera|edge|brave|vivaldi):\/\/(newtab|new-tab-page|startpage|start-page)\/?(#.*)?$/.test(u)
    || /^chrome-search:\/\/local-ntp\//.test(u);
}

/**
 * Should Orca External Browser close its own window (S.ownWindowId) once its last tab there is gone? Only when
 * every remaining tab is ours-free AND blank / new tab; an empty list means the window is already
 * closing. Never a window holding anything else (a page, a protected tab, another Orca External Browser tab).
 * tabs: [{url, pendingUrl, owned}] (the window's remaining tabs).
 */
export function ownWindowDisposable(tabs) {
  const list = tabs || [];
  if (!list.length) return false;
  return list.every((t) => t && !t.owned && isBlankUrl(t.url) && (t.pendingUrl == null || isBlankUrl(t.pendingUrl)));
}
