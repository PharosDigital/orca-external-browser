'use strict';
// Minimal WebSocket implementation (RFC 6455), server and client, no dependencies.
// Supports text frames, fragmentation, ping/pong and close. Enough for the
// extension link (JSON messages) and for tests.

const crypto = require('node:crypto');
const net = require('node:net');
const { EventEmitter } = require('node:events');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PAYLOAD = 64 * 1024 * 1024;

function acceptKey(key) {
  return crypto.createHash('sha1').update(key + GUID).digest('base64');
}

class WsConnection extends EventEmitter {
  constructor(socket, { client = false, maxMessage = MAX_PAYLOAD } = {}) {
    super();
    this.socket = socket;
    this.client = client;
    this.maxMessage = maxMessage; // can be raised after authentication (B57)
    this.buffer = Buffer.alloc(0);
    this.chunks = [];             // linear buffering: concat only once a frame is complete
    this.chunkBytes = 0;
    this.need = 2;
    this.fragmentBytes = 0;
    this.fragments = null;
    this.fragmentOpcode = 0;
    this.closed = false;
    socket.setNoDelay(true);
    socket.on('data', (d) => this._onData(d));
    socket.on('close', () => this._finish(1006, 'socket closed'));
    socket.on('error', (err) => {
      if (this.listenerCount('error')) this.emit('error', err);
      this._finish(1006, err.message);
    });
  }

  get open() { return !this.closed; }

  send(text) {
    if (this.closed) throw new Error('WebSocket fermée');
    this._writeFrame(0x1, Buffer.from(String(text), 'utf8'));
  }

  ping(data = '') { if (!this.closed) this._writeFrame(0x9, Buffer.from(data)); }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    const r = Buffer.from(reason, 'utf8');
    const payload = Buffer.alloc(2 + r.length);
    payload.writeUInt16BE(code, 0);
    r.copy(payload, 2);
    try { this._writeFrame(0x8, payload); } catch { /* ignore */ }
    this._finish(code, reason);
    setTimeout(() => this.socket.destroy(), 100).unref?.();
  }

  _finish(code, reason) {
    if (this.closed) return;
    this.closed = true;
    try { this.socket.end(); } catch { /* ignore */ }
    this.emit('close', code, reason);
  }

  _writeFrame(opcode, payload) {
    if (this.socket.destroyed || this.socket.writableEnded) return;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    header[0] = 0x80 | opcode;
    if (this.client) {
      header[1] |= 0x80;
      const mask = crypto.randomBytes(4);
      const masked = Buffer.alloc(len);
      for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i & 3];
      this.socket.write(Buffer.concat([header, mask, masked]));
    } else {
      this.socket.write(Buffer.concat([header, payload]));
    }
  }

  _onData(chunk) {
    this.chunks.push(chunk);
    this.chunkBytes += chunk.length;
    if (this.chunkBytes < this.need) return;
    const merged = this.buffer.length ? [this.buffer, ...this.chunks] : this.chunks;
    this.buffer = merged.length === 1 ? merged[0] : Buffer.concat(merged);
    this.chunks = [];
    this.chunkBytes = 0;
    this._parse();
    this.need = 2;
    if (!this.closed && this.buffer.length) this._expect();
  }

  /** Bytes needed before the next frame can be parsed (header or full frame). */
  _expect() {
    const b = this.buffer;
    let need = 2;
    if (b.length >= 2) {
      const l = b[1] & 0x7f;
      const hdr = 2 + (l === 126 ? 2 : l === 127 ? 8 : 0) + ((b[1] & 0x80) ? 4 : 0);
      need = hdr;
      if (b.length >= hdr - ((b[1] & 0x80) ? 4 : 0)) {
        const len = l === 126 ? b.readUInt16BE(2) : l === 127 ? Number(b.readBigUInt64BE(2)) : l;
        need = hdr + len;
      }
    }
    this.need = Math.max(1, need - this.buffer.length);
  }

  _parse() {
    for (;;) {
      const buf = this.buffer;
      if (buf.length < 2) return;
      const fin = (buf[0] & 0x80) !== 0;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        const big = buf.readBigUInt64BE(2);
        if (big > BigInt(this.maxMessage)) { this.close(1009, 'message trop gros'); return; }
        len = Number(big);
        off = 10;
      }
      if (len > this.maxMessage) { this.close(1009, 'message trop gros'); return; }
      let mask = null;
      if (masked) {
        if (buf.length < off + 4) return;
        mask = buf.subarray(off, off + 4);
        off += 4;
      }
      if (buf.length < off + len) return;
      let payload = Buffer.from(buf.subarray(off, off + len));
      this.buffer = buf.subarray(off + len);
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this._onFrame(fin, opcode, payload);
      if (this.closed) return;
    }
  }

  _onFrame(fin, opcode, payload) {
    switch (opcode) {
      case 0x0: // continuation
        if (!this.fragments) return this.close(1002, 'continuation inattendue');
        this.fragmentBytes += payload.length;
        if (this.fragmentBytes > this.maxMessage) return this.close(1009, 'message trop gros');
        this.fragments.push(payload);
        if (fin) {
          const data = Buffer.concat(this.fragments);
          const op = this.fragmentOpcode;
          this.fragments = null;
          this._deliver(op, data);
        }
        return;
      case 0x1:
      case 0x2:
        if (!fin) { this.fragments = [payload]; this.fragmentBytes = payload.length; this.fragmentOpcode = opcode; return; }
        return this._deliver(opcode, payload);
      case 0x8: {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
        if (!this.closed) { try { this._writeFrame(0x8, payload.subarray(0, 2)); } catch { /* ignore */ } }
        this._finish(code, reason);
        return;
      }
      case 0x9:
        try { this._writeFrame(0xA, payload); } catch { /* ignore */ }
        return;
      case 0xA:
        this.emit('pong', payload);
        return;
      default:
        this.close(1002, 'opcode inconnu');
    }
  }

  _deliver(opcode, data) {
    this.emit('message', opcode === 0x1 ? data.toString('utf8') : data);
  }
}

/** Complete a server-side upgrade. Returns a WsConnection, or null if rejected. */
function acceptUpgrade(req, socket, head, opts = {}) {
  const key = req.headers['sec-websocket-key'];
  if (!key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    return null;
  }
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`
  );
  const ws = new WsConnection(socket, { client: false, ...opts });
  if (head && head.length) ws._onData(head);
  return ws;
}

/** Client connect (used by tests and diagnostics). Resolves with a WsConnection. */
function connect(url, { headers = {}, timeoutMs = 5000 } = {}) {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const socket = net.connect(Number(u.port) || 80, u.hostname);
    const key = crypto.randomBytes(16).toString('base64');
    let resp = Buffer.alloc(0);
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('timeout connexion WebSocket')); }, timeoutMs);
    socket.once('error', (e) => { clearTimeout(timer); reject(e); });
    socket.on('connect', () => {
      let h = `GET ${u.pathname}${u.search} HTTP/1.1\r\nHost: ${u.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n`;
      for (const [k, v] of Object.entries(headers)) h += `${k}: ${v}\r\n`;
      socket.write(h + '\r\n');
    });
    const onData = (d) => {
      resp = Buffer.concat([resp, d]);
      const idx = resp.indexOf('\r\n\r\n');
      if (idx === -1) return;
      socket.removeListener('data', onData);
      clearTimeout(timer);
      const head = resp.subarray(0, idx).toString();
      const rest = resp.subarray(idx + 4);
      if (!/^HTTP\/1\.1 101/.test(head) || !head.includes(acceptKey(key))) {
        socket.destroy();
        reject(new Error('Handshake WebSocket refusé: ' + head.split('\r\n')[0]));
        return;
      }
      const ws = new WsConnection(socket, { client: true });
      resolve(ws);
      if (rest.length) ws._onData(rest);
    };
    socket.on('data', onData);
  });
}

module.exports = { WsConnection, acceptUpgrade, connect, acceptKey };
