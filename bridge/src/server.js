'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { acceptUpgrade } = require('./ws');
const { ExtensionHub } = require('./extension-link');
const { createHttpHandler } = require('./mcp');
const { validateConfig, DEFAULTS } = require('./config');
const { SessionTabs } = require('./session-tabs');

const MAX_LOG = 5 * 1024 * 1024;

/** Logger with rotation at write time (B55). */
function makeLogger(file) {
  if (!file) {
    return (msg) => { if (process.env.OEB_VERBOSE) process.stderr.write(`${new Date().toISOString()} ${msg}\n`); };
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let size = 0;
  try { size = fs.statSync(file).size; } catch { /* new file */ }
  let fd = null;
  const open = () => { fd = fs.openSync(file, 'a'); };
  const rotate = () => {
    try { if (fd != null) fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.renameSync(file, file + '.1'); } catch { /* ignore */ }
    size = 0;
    open();
  };
  if (size > MAX_LOG) rotate(); else open();
  return (msg) => {
    const line = `${new Date().toISOString()} ${String(msg).replace(/[\r\n]+/g, ' ')}\n`;
    if (size + line.length > MAX_LOG) rotate();
    try { fs.writeSync(fd, line); size += Buffer.byteLength(line); } catch { /* ignore */ }
  };
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    const onErr = (e) => { server.removeListener('listening', onOk); reject(e); };
    const onOk = () => { server.removeListener('error', onErr); resolve(server.address()); };
    server.once('error', onErr);
    server.once('listening', onOk);
    server.listen(port, host);
  });
}

/**
 * Create the bridge. `config` comes from loadConfig() (or a test object).
 * Ports may be 0 (tests): the actual ports are in bridge.ports after start().
 */
function createBridge(config, { log = makeLogger(null) } = {}) {
  validateConfig(config);
  const link = new ExtensionHub({
    token: config.extensionToken, log,
    policy: {
      allowPrivateNetwork: !!config.allowPrivateNetwork, allowEval: !!config.allowEval,
      resumeIdleSec: Number.isFinite(config.resumeIdleSec) ? config.resumeIdleSec : DEFAULTS.resumeIdleSec,
      autoResumeAfterIdleSec: Number.isFinite(config.autoResumeAfterIdleSec) ? config.autoResumeAfterIdleSec : DEFAULTS.autoResumeAfterIdleSec,
      tabIdleCloseMin: Number.isFinite(config.tabIdleCloseMin) ? config.tabIdleCloseMin : DEFAULTS.tabIdleCloseMin,
      protectedUrls: Array.isArray(config.protectedUrls) ? config.protectedUrls : DEFAULTS.protectedUrls,
    },
    allowedOrigins: Array.isArray(config.extensionOrigins) && config.extensionOrigins.length ? config.extensionOrigins : null,
    profiles: config.profiles || null,
  });
  const servers = [];
  const retryTimers = [];
  const ports = { extension: null, mcp: null };
  // Host headers accepted besides the listen addresses: SSH tunnel ends (e.g. "127.0.0.1:47821").
  const allowedHosts = [...(config.extraHostHeaders || [])];
  const sessionTabs = new SessionTabs({
    link, log, graceSec: Number.isFinite(config.sessionCloseGraceSec) ? config.sessionCloseGraceSec : DEFAULTS.sessionCloseGraceSec,
  });
  const ctx = { link, config, log, allowedHosts, sessionTabs, port: () => ports.mcp };

  const extServer = http.createServer((req, res) => {
    res.writeHead(426, { 'Content-Type': 'text/plain' });
    res.end('WebSocket attendu');
  });
  extServer.on('upgrade', (req, socket, head) => {
    const origin = String(req.headers.origin || '');
    // Only a browser extension (or a non-browser local client, e.g. tests) may connect.
    if (origin && !/^(chrome|moz)-extension:\/\/[a-z0-9-]+$/i.test(origin)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    if (new URL(req.url, 'http://x').pathname !== '/extension') {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      return;
    }
    if (!link.canAccept(origin)) {
      socket.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
      return;
    }
    const ws = acceptUpgrade(req, socket, head, { maxMessage: 4096 }); // B57: small until authenticated
    if (ws) link.attach(ws);
  });

  const handler = createHttpHandler(ctx);

  async function startMcpOn(host) {
    const srv = http.createServer((req, res) => {
      handler(req, res).catch((e) => {
        log(`erreur HTTP : ${e.stack || e}`);
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
    srv.keepAliveTimeout = 30000;
    srv.headersTimeout = 20000;
    try {
      const addr = await listen(srv, ports.mcp ?? config.mcpPort, host);
      if (addr.address !== host) { srv.close(); throw new Error(`écoute inattendue sur ${addr.address}`); } // B56
      ports.mcp = addr.port;
      servers.push(srv);
      const h = host.includes(':') ? `[${host}]` : host;
      allowedHosts.push(`${h}:${addr.port}`);
      if (host === '127.0.0.1') allowedHosts.push(`localhost:${addr.port}`);
      log(`MCP à l'écoute sur http://${h}:${addr.port}/mcp`);
    } catch (e) {
      if (host !== '127.0.0.1' && (e.code === 'EADDRNOTAVAIL' || e.code === 'EINVAL')) {
        log(`${host} indisponible (${e.code}), nouvel essai dans 15 s`);
        const t = setTimeout(() => startMcpOn(host), 15000);
        t.unref?.();
        retryTimers.push(t);
        return;
      }
      throw e;
    }
  }

  return {
    link,
    ports,
    ctx,
    async start() {
      ports.extension = (await listen(extServer, config.extensionPort, '127.0.0.1')).port;
      servers.push(extServer);
      log(`Extension WebSocket sur ws://127.0.0.1:${ports.extension}/extension`);
      const hosts = [...new Set(config.hosts)].sort((a, b) => (a === '127.0.0.1' ? -1 : b === '127.0.0.1' ? 1 : 0));
      for (const h of hosts) await startMcpOn(h);
      return ports;
    },
    async stop() {
      retryTimers.forEach(clearTimeout);
      sessionTabs.close();
      link.close();
      await Promise.all(servers.map((s) => new Promise((r) => { s.closeAllConnections?.(); s.close(() => r()); })));
    },
  };
}

module.exports = { createBridge, makeLogger };
