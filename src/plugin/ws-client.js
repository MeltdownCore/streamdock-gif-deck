'use strict';

/*
 * Small dependency-free WebSocket client (RFC 6455).
 * Stream Controller talks to Node.js plugins over a local WebSocket. Keeping
 * this client in the bundle means the plugin needs no npm packages at runtime.
 */

const net = require('net');
const crypto = require('crypto');

const MAX_INCOMING_FRAME = 32 * 1024 * 1024;

class WSClient {
  constructor(port, host, handlers) {
    this.port = port;
    this.host = host || '127.0.0.1';
    this.handlers = handlers || {};
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.headerBuffer = Buffer.alloc(0);
    this.handshakeDone = false;
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.closed = false;
    this.errorNotified = false;
    this.closeNotified = false;
  }

  connect() {
    const key = crypto.randomBytes(16).toString('base64');
    this.socket = net.createConnection({ port: this.port, host: this.host });
    this.socket.setNoDelay(true);
    this.socket.on('connect', () => {
      const req =
        'GET / HTTP/1.1\r\n' +
        `Host: ${this.host}:${this.port}\r\n` +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Key: ${key}\r\n` +
        'Sec-WebSocket-Version: 13\r\n\r\n';
      this.socket.write(req);
    });
    this.socket.on('data', (chunk) => this._onData(chunk));
    this.socket.on('error', (err) => {
      if (!this.errorNotified) {
        this.errorNotified = true;
        if (this.handlers.onError) this.handlers.onError(err);
      }
      this.close();
    });
    this.socket.on('close', () => this.close());
  }

  _onData(chunk) {
    if (!this.handshakeDone) {
      this.headerBuffer = Buffer.concat([this.headerBuffer, chunk]);
      const end = this.headerBuffer.indexOf('\r\n\r\n');
      if (end < 0) {
        if (this.headerBuffer.length > 65536) this._fail(new Error('WebSocket handshake is too large'));
        return;
      }
      const header = this.headerBuffer.subarray(0, end).toString('latin1');
      const rest = this.headerBuffer.subarray(end + 4);
      this.headerBuffer = Buffer.alloc(0);
      const statusLine = header.split('\r\n')[0] || '';
      if (!/^HTTP\/1\.1 101\b/.test(statusLine)) {
        this._fail(new Error('WebSocket upgrade rejected: ' + statusLine));
        return;
      }
      this.handshakeDone = true;
      if (this.handlers.onOpen) this.handlers.onOpen();
      if (rest.length) this._onFrames(rest);
      return;
    }
    this._onFrames(chunk);
  }

  _onFrames(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    while (true) {
      const buf = this.buffer;
      if (buf.length < 2) return;
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        const high = buf.readUInt32BE(2);
        const low = buf.readUInt32BE(6);
        if (high !== 0) {
          this._fail(new Error('WebSocket frame is too large'));
          return;
        }
        len = low;
        offset = 10;
      }
      let mask = null;
      if (masked) {
        if (buf.length < offset + 4) return;
        mask = buf.subarray(offset, offset + 4);
        offset += 4;
      }
      if (len > MAX_INCOMING_FRAME) {
        this._fail(new Error('WebSocket frame is too large'));
        return;
      }
      if (buf.length < offset + len) return;
      const payload = Buffer.from(buf.subarray(offset, offset + len));
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this.buffer = buf.subarray(offset + len);
      this._handleFrame(fin, opcode, payload);
    }
  }

  _handleFrame(fin, opcode, payload) {
    if (opcode === 0x8) {
      try { this._sendFrame(Buffer.alloc(0), 0x8); } catch (_) { /* ignore */ }
      this.close();
      return;
    }
    if (opcode === 0x9) {
      try { this._sendFrame(payload, 0xA); } catch (_) { /* ignore */ }
      return;
    }
    if (opcode === 0xA) return;
    if (opcode === 0x1 || opcode === 0x2) {
      this.fragmentOpcode = opcode;
      this.fragments = [];
      if (fin) this._deliver(opcode, payload);
      else this.fragments.push(payload);
      return;
    }
    if (opcode === 0x0) {
      if (!this.fragmentOpcode) return;
      this.fragments.push(payload);
      if (fin) {
        const full = Buffer.concat(this.fragments);
        const op = this.fragmentOpcode;
        this.fragments = [];
        this.fragmentOpcode = 0;
        this._deliver(op, full);
      }
    }
  }

  _deliver(opcode, payload) {
    if (opcode !== 0x1) return;
    if (this.handlers.onMessage) this.handlers.onMessage(payload.toString('utf8'));
  }

  _fail(err) {
    if (!this.errorNotified) {
      this.errorNotified = true;
      if (this.handlers.onError) this.handlers.onError(err);
    }
    this.close();
  }

  _sendFrame(payload, opcode) {
    if (!this.socket || this.socket.destroyed) throw new Error('WebSocket is closed');
    const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
    const len = data.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[1] = 0x80 | len;
    } else if (len <= 0xffff) {
      header = Buffer.alloc(4);
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 0x80 | 127;
      header.writeUInt32BE(0, 2);
      header.writeUInt32BE(len, 6);
    }
    header[0] = 0x80 | (opcode & 0x0f);
    const mask = crypto.randomBytes(4);
    const masked = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) masked[i] = data[i] ^ mask[i & 3];
    this.socket.write(Buffer.concat([header, mask, masked]));
  }

  send(text) {
    if (this.closed) return false;
    try {
      this._sendFrame(Buffer.from(String(text), 'utf8'), 0x1);
      return true;
    } catch (_) {
      return false;
    }
  }

  close() {
    if (this.closeNotified) return;
    this.closeNotified = true;
    this.closed = true;
    if (this.socket) {
      const sock = this.socket;
      try { sock.end(); } catch (_) { /* ignore */ }
      // End the socket after queued frames flush, then make sure a stuck
      // socket cannot keep the process alive.
      const timer = setTimeout(() => { try { sock.destroy(); } catch (_) { /* ignore */ } }, 200);
      if (timer.unref) timer.unref();
      sock.once('close', () => clearTimeout(timer));
    }
    if (this.handlers.onClose) this.handlers.onClose();
  }

  // Half-close after queued frames (for example a final switchToProfile) are
  // flushed, then call back. Forces the socket closed after timeoutMs.
  closeAfterFlush(timeoutMs, cb) {
    if (this.closeNotified) { if (cb) cb(); return; }
    const sock = this.socket;
    this.closed = true;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { this.close(); } catch (_) { /* ignore */ }
      if (cb) cb();
    };
    if (!sock || sock.destroyed) { finish(); return; }
    const timer = setTimeout(() => { try { sock.destroy(); } catch (_) { /* ignore */ } finish(); }, Math.max(10, timeoutMs || 250));
    if (timer.unref) timer.unref();
    sock.once('close', finish);
    try { sock.end(); } catch (_) { finish(); }
  }
}

module.exports = { WSClient };
