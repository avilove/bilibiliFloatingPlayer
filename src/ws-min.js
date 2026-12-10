// src/ws-min.js
// 极简 WebSocket 客户端（RFC 6455），实现 cdm/CDP 所需的最小子集。
// 目的：Electron 主进程基于 Node 20，没有全局 WebSocket；又不希望为此引入
// 原生/第三方依赖（electron-packager 处理依赖时会跑 prune，本机网络受限会卡住）。
// 支持：文本帧、分片续帧、>64KB 扩展长度、Ping/Pong、Close。
'use strict';

const net = require('net');
const tls = require('tls');
const crypto = require('crypto');

class MiniWebSocket {
  constructor(url) {
    this.url = url;
    this.readyState = 0; // 0=CONNECTING 1=OPEN 2=CLOSING 3=CLOSED
    this._socket = null;
    this._listeners = {};
    this._buf = Buffer.alloc(0);
    this._frag = null; // { opcode, parts: Buffer[] }
    this._closedByUs = false;
  }

  // ---- 极简事件接口（对齐浏览器 WebSocket 用法） ----
  addEventListener(type, cb) {
    if (!this._listeners[type]) this._listeners[type] = [];
    this._listeners[type].push(cb);
  }
  removeEventListener(type, cb) {
    const arr = this._listeners[type];
    if (!arr) return;
    const i = arr.indexOf(cb);
    if (i >= 0) arr.splice(i, 1);
  }
  _emit(type, payload) {
    (this._listeners[type] || []).forEach((cb) => {
      try { cb(payload); } catch (e) {}
    });
  }

  open() { return this.connect(); }

  connect() {
    return new Promise((resolve, reject) => {
      let u;
      try { u = new URL(this.url); }
      catch (e) { reject(new Error('无效的 WebSocket 地址: ' + this.url)); return; }
      const secure = u.protocol === 'wss:';
      const port = Number(u.port || (secure ? 443 : 80));
      const host = u.hostname;
      const key = crypto.randomBytes(16).toString('base64');
      const req =
        `GET ${u.pathname || '/'}${u.search || ''} HTTP/1.1\r\n` +
        `Host: ${host}:${port}\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${key}\r\n` +
        `Sec-WebSocket-Version: 13\r\n` +
        // 注意：这里不要声明 permessage-deflate，否则 Edge 会压缩返回帧，
        // 而本实现不做 inflate，收到的数据会变成乱码。
        `\r\n`;

      const mod = secure ? tls : net;
      let settled = false;
      const sock = mod.connect({ host, port, servername: secure ? host : undefined }, () => {
        sock.setNoDelay(true);
        sock.write(req, 'utf8');
      });
      this._socket = sock;

      let handshakeDone = false;
      let head = Buffer.alloc(0);
      let handshakeTimer = setTimeout(() => {
        if (!handshakeDone) {
          settled = true;
          try { sock.destroy(); } catch (e) {}
          reject(new Error('WebSocket 握手超时'));
        }
      }, 10000);

      sock.on('data', (chunk) => {
        if (!handshakeDone) {
          head = Buffer.concat([head, chunk]);
          const idx = head.indexOf('\r\n\r\n');
          if (idx === -1) return;
          const headStr = head.slice(0, idx).toString('utf8');
          const rest = head.slice(idx + 4);
          head = Buffer.alloc(0);
          const statusLine = headStr.split('\r\n')[0] || '';
          if (!/ 101 /.test(' ' + statusLine + ' ')) {
            clearTimeout(handshakeTimer);
            settled = true;
            try { sock.destroy(); } catch (e) {}
            this.readyState = 3;
            reject(new Error('WebSocket 握手失败: ' + statusLine));
            return;
          }
          handshakeDone = true;
          clearTimeout(handshakeTimer);
          this.readyState = 1;
          this._emit('open', {});
          if (!settled) { settled = true; resolve(); }
          if (rest.length) this._feed(rest);
          return;
        }
        this._feed(chunk);
      });

      sock.on('error', (e) => {
        const err = new Error('WebSocket 错误: ' + (e && e.message ? e.message : e));
        this._emit('error', { message: err.message, error: e });
        if (!settled) { settled = true; clearTimeout(handshakeTimer); reject(err); }
      });

      sock.on('close', () => {
        this.readyState = 3;
        this._emit('close', { code: 1000, reason: this._closedByUs ? 'local' : 'remote' });
      });
    });
  }

  // ---- 帧解析 ----
  _feed(chunk) {
    this._buf = Buffer.concat([this._buf, chunk]);
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const parsed = this._parseFrame();
      if (!parsed) break; // 数据不够，等下一包
    }
  }

  _parseFrame() {
    const b = this._buf;
    if (b.length < 2) return false;
    const b0 = b[0];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b[1] & 0x80) !== 0;
    let len = b[1] & 0x7f;
    let off = 2;

    if (len === 126) {
      if (b.length < off + 2) return false;
      len = b.readUInt16BE(off);
      off += 2;
    } else if (len === 127) {
      if (b.length < off + 8) return false;
      const hi = b.readUInt32BE(off);
      const lo = b.readUInt32BE(off + 4);
      if (hi !== 0) { // 超过 2^32，异常数据，断开
        try { this._socket && this._socket.destroy(); } catch (e) {}
        return false;
      }
      len = lo;
      off += 8;
    }

    let maskKey = null;
    if (masked) {
      if (b.length < off + 4) return false;
      maskKey = b.slice(off, off + 4);
      off += 4;
    }
    if (b.length < off + len) return false;

    let payload = b.slice(off, off + len);
    this._buf = b.slice(off + len);
    if (masked) {
      payload = Buffer.from(payload); // 拷贝后原地解掩码
      for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
    }

    switch (opcode) {
      case 0x0: // continuation
        if (this._frag) {
          this._frag.parts.push(payload);
          if (fin) this._deliverFrag();
        }
        break;
      case 0x1: // text
      case 0x2: // binary
        if (!fin) {
          this._frag = { opcode, parts: [payload] };
        } else {
          this._dispatch(opcode, payload);
        }
        break;
      case 0x8: // close
        try {
          const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
          this._emit('close', { code, reason: payload.slice(2).toString('utf8') });
        } catch (e) {}
        try { this._socket && this._socket.end(); } catch (e) {}
        this.readyState = 3;
        break;
      case 0x9: // ping -> pong
        this._writeFrame(0xA, payload, true);
        break;
      case 0xA: // pong
        break;
      default:
        break;
    }
    return true;
  }

  _deliverFrag() {
    const f = this._frag;
    this._frag = null;
    if (!f) return;
    this._dispatch(f.opcode, Buffer.concat(f.parts));
  }

  _dispatch(opcode, data) {
    const ev = { data: opcode === 0x1 ? data.toString('utf8') : data };
    this._emit('message', ev);
  }

  // ---- 发送（客户端帧必须掩码） ----
  _writeFrame(opcode, payload, fin = true, mask = true) {
    const sock = this._socket;
    if (!sock || sock.destroyed) return false;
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
      header.writeUInt32BE(0, 2);
      header.writeUInt32BE(len, 6);
    }
    header[0] = (fin ? 0x80 : 0x00) | opcode;
    if (mask) header[1] |= 0x80;

    let out;
    if (mask) {
      const key = crypto.randomBytes(4);
      const masked = Buffer.from(payload);
      for (let i = 0; i < masked.length; i++) masked[i] ^= key[i & 3];
      out = Buffer.concat([header, key, masked]);
    } else {
      out = Buffer.concat([header, payload]);
    }
    try { sock.write(out); return true; } catch (e) { return false; }
  }

  send(text) {
    if (this.readyState !== 1) throw new Error('WebSocket 未连接');
    const payload = Buffer.isBuffer(text) ? text : Buffer.from(String(text), 'utf8');
    return this._writeFrame(0x1, payload);
  }

  close(code = 1000, reason = '') {
    if (this.readyState === 3) return;
    this.readyState = 2;
    this._closedByUs = true;
    try {
      const p = Buffer.alloc(2 + Buffer.byteLength(reason));
      p.writeUInt16BE(code, 0);
      p.write(reason, 2);
      this._writeFrame(0x8, p, true);
    } catch (e) {}
    setTimeout(() => { try { this._socket && this._socket.end(); } catch (e) {} }, 50);
  }
}

module.exports = { MiniWebSocket };
