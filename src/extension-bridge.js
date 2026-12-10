const { WebSocketServer } = require('ws');
const { EdgeCDP } = require('./cdp');

const BRIDGE_PORT = 9333;

class ExtensionBridgeServer {
  constructor(port = BRIDGE_PORT) {
    this.port = port;
    this.wss = null;
    this.client = null;
    this.listeners = [];
  }

  start() {
    if (this.wss) return Promise.resolve(this);
    return new Promise((resolve, reject) => {
      try {
        this.wss = new WebSocketServer({ port: this.port, host: '127.0.0.1' });
        this.wss.on('connection', (ws) => {
          if (this.client && this.client.readyState === 1) this.client.close();
          this.client = ws;
          ws.on('message', (data) => this._onData(data));
          ws.on('close', () => {
            if (this.client === ws) {
              this.client = null;
              this._broadcast({ type: 'bridgeClosed' });
            }
          });
          ws.on('error', () => {});
        });
        this.wss.on('error', reject);
        this.wss.on('listening', () => resolve(this));
      } catch (e) {
        reject(e);
      }
    });
  }

  stop() {
    if (!this.wss) return;
    try { this.client && this.client.close(); } catch (e) {}
    try { this.wss.close(); } catch (e) {}
    this.client = null;
    this.wss = null;
  }

  hasClient() {
    return !!(this.client && this.client.readyState === 1);
  }

  send(obj) {
    if (!this.hasClient()) return false;
    this.client.send(JSON.stringify(obj));
    return true;
  }

  onMessage(cb) {
    this.listeners.push(cb);
  }

  _broadcast(obj) {
    this.listeners.forEach((cb) => { try { cb(obj); } catch (e) {} });
  }

  _onData(data) {
    let msg;
    try { msg = JSON.parse(data.toString('utf8')); } catch (e) { return; }
    if (msg.type === 'ping') {
      this.send({ type: 'pong' });
      return;
    }
    this._broadcast(msg);
  }
}

class ExtensionCDP extends EdgeCDP {
  constructor(bridge) {
    super(0);
    this.bridge = bridge;
    this.bridgeId = 0;
    this.pending = new Map();
    this.bridge.onMessage((msg) => this._onBridgeMessage(msg));
  }

  async listTabs() {
    const res = await this._request({ type: 'listTabs' });
    return res.tabs || [];
  }

  async attach(tab) {
    this._failPending(new Error('Retargeting tab'));
    await this._request({ type: 'attach', tabId: tab.id });
    this.tab = tab;
    this.ws = { extensionBridge: true };
  }

  async send(method, params = {}) {
    if (!this.bridge.hasClient()) throw new Error('Edge 扩展桥未连接');
    const res = await this._request({ type: 'cdp', method, params });
    return res.result;
  }

  async startTabCapture(tabId, options) {
    const req = this._request({ type: 'startTabCapture', tabId, options: options || {} });
    const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('tabCapture 启动超时（扩展可能未重新加载）')), 2000));
    return Promise.race([req, timeout]);
  }

  async stopTabCapture() {
    try { return await this._request({ type: 'stopTabCapture' }); } catch (e) { return null; }
  }

  async _request(payload) {
    if (!this.bridge.hasClient()) throw new Error('Edge 扩展桥未连接');
    const id = ++this.bridgeId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.bridge.send({ ...payload, id });
    });
  }

  _onBridgeMessage(msg) {
    if (msg.type === 'bridgeClosed') {
      this._failPending(new Error('Edge 扩展桥已断开'));
      return;
    }
    if (msg.type === 'event' && msg.method) {
      this._events.forEach((cb) => { try { cb(msg.method, msg.params); } catch (e) {} });
      return;
    }
    if (!msg.id || !this.pending.has(msg.id)) return;
    const item = this.pending.get(msg.id);
    this.pending.delete(msg.id);
    if (msg.type === 'error') item.reject(new Error(msg.error || '扩展桥请求失败'));
    else item.resolve(msg);
  }

  _failPending(err) {
    const items = [...this.pending.values()];
    this.pending.clear();
    items.forEach((item) => item.reject(err));
  }

  resetBridgeSession() {
    this._failPending(new Error('Extension bridge session reset'));
    this.bridgeId = 0;
    this.tab = null;
    this.ws = null;
  }

  close() {
    this._failPending(new Error('连接已关闭'));
    this.bridge.send({ type: 'detach' });
    this.tab = null;
    this.ws = null;
  }
}

module.exports = { ExtensionBridgeServer, ExtensionCDP, BRIDGE_PORT };
