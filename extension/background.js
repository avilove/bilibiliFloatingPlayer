const PORT = 9333;
let ws = null;
let heartbeat = null;
let keepAliveTimer = null;
let attachedTabId = null;
let captureTabId = null;
let offscreenCreating = null;

function send(obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function startHeartbeat() {
  stopHeartbeat();
  heartbeat = setInterval(() => send({ type: 'ping' }), 15000);
}

function stopHeartbeat() {
  if (heartbeat) clearInterval(heartbeat);
  heartbeat = null;
}

function startKeepAlive() {
  if (keepAliveTimer) return;
  keepAliveTimer = setInterval(() => {
    try { chrome.runtime.getPlatformInfo(() => {}); } catch (e) {}
  }, 20000);
}

function stopKeepAlive() {
  if (keepAliveTimer) clearInterval(keepAliveTimer);
  keepAliveTimer = null;
}

function connect() {
  if (ws && ws.readyState <= 1) return;
  ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
  ws.onopen = () => {
    send({ type: 'ready' });
    startHeartbeat();
    startKeepAlive();
  };
  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch (e) { return; }
    handleMessage(msg);
  };
  ws.onclose = () => {
    ws = null;
    stopHeartbeat();
    setTimeout(connect, 1000);
  };
  ws.onerror = () => {
    try { ws.close(); } catch (e) {}
  };
}

async function ensureOffscreen() {
  try {
    if (chrome.offscreen && chrome.offscreen.hasDocument && await chrome.offscreen.hasDocument()) return;
  } catch (e) {}
  if (offscreenCreating) return offscreenCreating;
  offscreenCreating = chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['USER_MEDIA'],
    justification: 'capture Bilibili tab frames for the floating danmaku window',
  }).catch((e) => {
    // 已存在时忽略
    if (!/single offscreen|already/i.test((e && e.message) || '')) throw e;
  }).finally(() => { offscreenCreating = null; });
  return offscreenCreating;
}

async function startTabCapture(tabId, options) {
  await ensureOffscreen();
  // 目标标签需处于活动状态，否则 tabCapture 会报 activeTab 未授权
  try { await chrome.tabs.update(tabId, { active: true }); } catch (e) {}
  await new Promise((r) => setTimeout(r, 150));
  const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  const res = await chrome.runtime.sendMessage(Object.assign({
    target: 'offscreen', type: 'start', streamId,
  }, options || {}));
  if (!res || !res.ok) throw new Error((res && res.error) || 'offscreen start failed');
  captureTabId = tabId;
}

async function stopTabCapture() {
  captureTabId = null;
  try {
    await chrome.runtime.sendMessage({ target: 'offscreen', type: 'stop' });
  } catch (e) {}
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'background') return;
  if (msg.type === 'frame') {
    send({ type: 'event', method: 'TabCapture.frame', params: {
      data: msg.data,
      metadata: { deviceWidth: msg.width, deviceHeight: msg.height },
    } });
  }
});

function handleMessage(msg) {
  if (!msg || typeof msg.id !== 'number') return;
  if (msg.type === 'listTabs') {
    chrome.tabs.query({ url: ['*://*.bilibili.com/*'] }, (tabs) => {
      const err = chrome.runtime.lastError;
      if (err) return send({ id: msg.id, type: 'error', error: err.message });
      send({ id: msg.id, type: 'result', tabs: tabs.map((tab) => ({
        id: tab.id,
        title: tab.title,
        url: tab.url,
        type: 'page',
        active: !!tab.active,
        audible: !!tab.audible,
        discarded: !!tab.discarded,
        status: tab.status,
        windowId: tab.windowId,
        lastFocusedWindow: !!tab.lastFocusedWindow
      })) });
    });
    return;
  }
  if (msg.type === 'attach') {
    attach(msg.tabId, (err) => {
      if (err) send({ id: msg.id, type: 'error', error: err.message });
      else send({ id: msg.id, type: 'result' });
    });
    return;
  }
  if (msg.type === 'cdp') {
    if (attachedTabId == null) return send({ id: msg.id, type: 'error', error: '尚未附加标签页' });
    chrome.debugger.sendCommand({ tabId: attachedTabId }, msg.method, msg.params || {}, (result) => {
      const err = chrome.runtime.lastError;
      if (err) send({ id: msg.id, type: 'error', error: err.message });
      else send({ id: msg.id, type: 'result', result });
    });
    return;
  }
  if (msg.type === 'startTabCapture') {
    startTabCapture(msg.tabId, msg.options || {})
      .then(() => send({ id: msg.id, type: 'result' }))
      .catch((e) => send({ id: msg.id, type: 'error', error: (e && e.message) || String(e) }));
    return;
  }
  if (msg.type === 'stopTabCapture') {
    stopTabCapture()
      .then(() => send({ id: msg.id, type: 'result' }))
      .catch((e) => send({ id: msg.id, type: 'error', error: (e && e.message) || String(e) }));
    return;
  }
  if (msg.type === 'reloadExtension') {
    send({ id: msg.id, type: 'result' });
    setTimeout(() => { try { chrome.runtime.reload(); } catch (e) {} }, 100);
    return;
  }
  if (msg.type === 'detach') {
    detach(() => {});
  }
}

function attach(tabId, cb) {
  if (attachedTabId === tabId) return cb();
  if (attachedTabId != null) detach(() => {});
  chrome.debugger.attach({ tabId }, '1.3', () => {
    const err = chrome.runtime.lastError;
    if (err) return cb(err);
    attachedTabId = tabId;
    cb();
  });
}

function detach(cb) {
  if (attachedTabId == null) return cb();
  chrome.debugger.detach({ tabId: attachedTabId }, () => {
    const err = chrome.runtime.lastError;
    attachedTabId = null;
    cb(err);
  });
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (attachedTabId != null && source.tabId === attachedTabId) send({ type: 'event', method, params });
});

chrome.debugger.onDetach.addListener((source) => {
  if (attachedTabId != null && source.tabId === attachedTabId) {
    attachedTabId = null;
    send({ type: 'event', method: 'Bridge.detached', params: {} });
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (attachedTabId === tabId) attachedTabId = null;
  send({ type: 'event', method: 'Tab.removed', params: { tabId } });
});

chrome.tabs.onActivated.addListener((info) => {
  send({ type: 'event', method: 'Tab.activated', params: info });
});

chrome.windows.onFocusChanged.addListener((windowId) => {
  send({ type: 'event', method: 'Window.focusChanged', params: { windowId } });
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'complete' || changeInfo.url) {
    send({ type: 'event', method: 'Tab.updated', params: { tabId, changeInfo } });
  }
});

chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
chrome.alarms.create('bridge-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm && alarm.name === 'bridge-keepalive') {
    startKeepAlive();
    connect();
  }
});
connect();
