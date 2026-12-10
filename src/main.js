// src/main.js — Electron 主进程
const { app, BrowserWindow, Tray, Menu, globalShortcut, ipcMain, nativeImage, dialog, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const pipTrack = require('./pip-track');

// ---------- 分支隔离（dist2 / 流畅版） ----------
// 这一支发给别人用，配置目录与旧版分开：
// 1) 不会覆盖用户自己已经调顺手的 settings.json；
// 2) 单实例锁互不影响，两个版本可以并存排查；
// 3) 对方机器上是全新目录，DEFAULT_SETTINGS 里的「流畅」档才会生效。
// 必须在任何 app.getPath('userData') 之前执行。
const DIST2_PROFILE = 'bili-danmu-float-dist2';
try {
  app.setPath('userData', path.join(app.getPath('appData'), DIST2_PROFILE));
  // setPath 只改路径不建目录，日志/设置都要往里写，这里先建好
  fs.mkdirSync(app.getPath('userData'), { recursive: true });
} catch (e) {}

// ---------- 崩溃日志（打包后没有控制台，排障全靠它） ----------
function logPath() {
  try { return path.join(app.getPath('userData'), 'crash.log'); }
  catch (e) { return path.join(os.tmpdir(), 'bili-danmu-float-crash.log'); }
}
function logLine(msg) {
  try { fs.appendFileSync(logPath(), `[${new Date().toISOString()}] ${msg}\n`, 'utf8'); } catch (e) {}
}
process.on('uncaughtException', (e) => { logLine('uncaughtException: ' + ((e && e.stack) || e)); });
process.on('unhandledRejection', (e) => { logLine('unhandledRejection: ' + ((e && e.stack) || e)); });
process.on('exit', (code) => { logLine('process exit, code=' + code); });
logLine('=== main.js loaded, version=' + app.getVersion() + ' packaged=' + app.isPackaged + ' ===');

const { EdgeCDP } = require('./cdp.js');
const { ExtensionBridgeServer, ExtensionCDP } = require('./extension-bridge.js');
const { getForegroundExe } = require('./win-foreground.js');
const { MouseHookServer } = require('./mouse-hook.js');

// CDP 调试端口。9222 是惯例端口，但常被其它 Electron 应用占用，
// 所以这里是一个「当前有效端口」，启动时会扫描端口范围自动挑选。
const PORT_CANDIDATES = [9222, 9223, 9224, 9225, 9226, 9227, 9228, 9229, 9230, 9231, 9232];
let PORT = 9222;
const SETTINGS_PATH = path.join(app.getPath('userData'), 'settings.json');

let cdp = null;
let connected = false;
let currentCid = null;
let danmakuXml = null;
let settingsWin = null;
let floatWin = null;
let tray = null;
let pollTimer = null;
let hotkeysRegistered = false;
let foregroundActive = false;
let foregroundIsBrowser = false;
let pageVisible = true;
let lastFrameAt = 0;
let lastCastFrameAt = 0;
let castStartedAt = 0;
let castOptions = null;
let castMode = null; // tab=tabCapture 整帧, shot=只截 video 区域
let shotTimer = null;
let shotBusy = false;
let lastVideoRect = null;
let rectWasMissing = false;
let lastShotFailLogAt = 0;
let lastCastRecoverAt = 0;
let lastBlankProbe = 0;
let lastLuma = -1;
let lastBlankLogAt = 0;
let framesSentSinceStart = 0;
let frameBlank = false;
let lastDiagAt = 0;
let lastDiagFrames = 0;
let framesBytesTotal = 0;
let lastDiagBytes = 0;
let lastFramePx = '0x0';
let lastFrameDeliverAt = 0;
let droppedFrames = 0;
const BROWSER_PROCESS_NAMES = new Set(['msedge','chrome','firefox','360se','360chrome','qqbrowser','vivaldi','opera','brave','sogouexplorer','maxthon','ucbrowser','iexplore','msedgewebview2']);
function isBrowserProcess(processName) {
  const name = String(processName || '').replace(/\.exe$/i, '').toLowerCase();
  return BROWSER_PROCESS_NAMES.has(name);
}
// 浏览器前台且开启了让位时：不注册全局快捷键、低级键盘钩子也忽略，按键原样交给网页
const BROWSER_NATIVE_KEYS = new Set(['LEFT','RIGHT','UP','DOWN','SPACE','PAGEUP','PAGEDOWN','HOME','END']);
function isBrowserNativeAccel(accel) {
  const parts = String(accel || '').split('+').filter(Boolean).map((p) => p.trim().toLowerCase());
  if (parts.length !== 1) return false;
  return BROWSER_NATIVE_KEYS.has(parts[0].toUpperCase());
}
function shouldYieldHotkeys() {
  return settings.yieldHotkeysInBrowser !== false && foregroundIsBrowser;
}
// 浏览器前台时，只有“网页自己要用”的裸方向键等让位；F9/大小写/鼠标键仍全局生效
function isYieldedAction(action) {
  return shouldYieldHotkeys() && isBrowserNativeAccel(settings.hotkeys && settings.hotkeys[action]);
}
let isQuitting = false;
let startupFloatPending = true;
let keyboardShortcutActions = new Set();

const DEFAULT_SETTINGS = {
  hotkeys: { toggle: 'Capslock', back: 'Left', forward: 'Right', popout: 'F9' },
  // 浏览器在前台时把快捷键让给网页（避免方向键等被本工具全局吞掉、网页无法快进）
  yieldHotkeysInBrowser: true,
  keyword: '',
  targetApps: [],
  // extension：默认 Edge 配置 + 扩展桥，保留登录且不需要关闭 Edge
  edgeProfileMode: 'extension',
  // pip = 浏览器原生画中画（省资源、Edge 可最小化，推荐）
  // cast = 抓帧把画面画进我们的悬浮窗（要求 Edge 持续渲染、更耗 CPU）
  videoMode: 'cast',
  // 抓帧画质档位：smooth=流畅优先（弱机/远程分发用），balanced=均衡，sharp=清晰
  // dist2 分支默认 smooth：这一支主要用于「发给别人」，
  // 对方机器配置未知，先保证画面连续，再让对方按需往上调。
  frameQuality: 'smooth',
  danmaku: { show: true, fontSize: 26, opacity: 1, speed: 1, area: 1, forceColor: false, color: '#ffffff' },
};

// 抓帧档位。capW 是整帧宽度上限（CSS/像素预算），fps 是主进程硬限流，
// everyNthFrame 只作用于 screencast（合成器帧率不定，最终靠 fps 兜底）。
// 关键背景：cast 模式每帧要走一路 IPC + 一次 JPEG 解码，
// 弱机上 25fps × 700KB 会把渲染进程压死，表现就是画面几秒才动一下。
const FRAME_QUALITY_PRESETS = {
  smooth: { capW: 1280, quality: 62, fps: 15, everyNthFrame: 4, label: '流畅' },
  balanced: { capW: 1600, quality: 75, fps: 20, everyNthFrame: 3, label: '均衡' },
  sharp: { capW: 2560, quality: 88, fps: 30, everyNthFrame: 2, label: '清晰' },
};
function castSpec() {
  return FRAME_QUALITY_PRESETS[settings.frameQuality] || FRAME_QUALITY_PRESETS.smooth;
}

let settings = loadSettings();
if (settings && settings.port) PORT = settings.port;
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  logLine('another controller instance is already running');
  app.exit(0);
} else {
  app.on('second-instance', () => {
    if (!settingsWin) createSettingsWindow();
    if (settingsWin) { settingsWin.show(); settingsWin.focus(); }
  });
}

const bridgeServer = new ExtensionBridgeServer();
const mouseHook = new MouseHookServer();
bridgeServer.start().then(() => logLine('扩展桥服务已启动: ws://127.0.0.1:9333'))
  .catch((e) => logLine('扩展桥服务启动失败: ' + ((e && e.message) || e)));
let bridgeReconnectTimer = null;
bridgeServer.onMessage((msg) => {
  if (!msg || msg.type !== 'ready') return;
  if ((settings.edgeProfileMode || 'extension') === 'isolated') return;
  if (cdp instanceof ExtensionCDP) cdp.resetBridgeSession();
  broadcastStatus({ text: 'Edge 扩展桥已连接，正在查找 B 站视频...' });
  clearTimeout(bridgeReconnectTimer);
  bridgeReconnectTimer = setTimeout(() => {
    connect().then((r) => logLine('扩展桥自动连接: ' + r.msg))
      .then(() => activateStartupFloat())
      .then(() => {
        // 扩展重新加载后重开抓帧，才能切换到 tabCapture 后台抓帧
        if (isFloatVisible() && (settings.videoMode || 'cast') === 'cast') {
          stopCast();
          return startCast();
        }
      })
      .catch((e) => {
        logLine('扩展桥自动连接失败: ' + ((e && e.message) || e));
        broadcastStatus({ text: '扩展桥已连接，但还没有可控制的 B 站视频页。请打开 B 站视频并播放一次。' });
      });
  }, 500);
});
let retargeting = false;
let retargetQueued = false;
let retargetTimer = null;

function isBilibiliVideoTab(tab) {
  const url = String((tab && tab.url) || '').toLowerCase();
  return url.includes('bilibili.com') &&
    (url.includes('/video/') || url.includes('/bangumi/play/') || url.includes('/festival/'));
}

function scheduleRetarget(delay = 120) {
  clearTimeout(retargetTimer);
  retargetTimer = setTimeout(() => {
    retargetTab().catch((e) => logLine('切换目标窗口失败: ' + ((e && e.message) || e)));
  }, delay);
}

async function retargetTab(force = false, options = {}) {
  if (!connected || !cdp) return;
  if (retargeting) { retargetQueued = true; return; }
  retargeting = true;
  try {
    const tabs = await cdp.listTabs();
    const previous = cdp.tab;
    const previousExists = previous && tabs.some((item) => String(item.id) === String(previous.id));
    const focusedVideo = tabs.find((item) =>
      item.lastFocusedWindow && item.active && isBilibiliVideoTab(item));
    if (!force && previousExists && !focusedVideo) return;
    const tab = focusedVideo || await cdp.findBilibiliTab(settings.keyword);
    if (!force && previousExists && String(tab.id) === String(previous.id)) return;
    if (tab.status && tab.status !== 'complete') {
      scheduleRetarget(400);
      return;
    }

    logLine('切换目标窗口: ' + (tab.title || tab.url));
    const wasCasting = casting;
    if (wasCasting) stopCast();
    if (settings.videoMode === 'pip') await cdp.exitPip().catch(() => {});
    pipTrack.stop();
    currentCid = null;
    danmakuXml = null;
    await cdp.attach(tab);
    await cdp.keepAlive();
    const info = await cdp.getVideoInfo();
    if (!info || info.error) throw new Error('新目标窗口还没有 video 元素');
    currentCid = info.cid || null;
    if (currentCid) {
      danmakuXml = await cdp.fetchDanmakuXml(currentCid).catch(() => null);
    }
    connected = true;
    broadcastStatus({ connected: true, title: info.title, text: '已切换到：' + (info.title || tab.title) });
    if (floatWin && !floatWin.isDestroyed() && floatWin.isVisible()) {
      floatWin.webContents.send('danmaku:data', { cid: currentCid, xml: danmakuXml });
      floatWin.webContents.send('danmaku:style', buildStyle());
      if (wasCasting && settings.videoMode === 'cast') await startCast();
      if (settings.videoMode === 'pip' && options.fromPopout !== true) await popout();
    }
  } catch (e) {
    const missing = /未在 Edge 中找到|没有 video 元素/.test(e.message || '');
    if (missing) {
      connected = false;
      currentCid = null;
      danmakuXml = null;
      broadcastStatus({ connected: false, text: '目标 B 站窗口已关闭。请在 Edge 打开视频后按「弹出小窗」。' });
    }
    throw e;
  } finally {
    retargeting = false;
    if (retargetQueued) {
      retargetQueued = false;
      scheduleRetarget(100);
    }
  }
}

bridgeServer.onMessage((msg) => {
  if (!msg || msg.type !== 'event') return;
  if (['Tab.activated', 'Window.focusChanged', 'Tab.removed', 'Tab.updated'].includes(msg.method)) {
    scheduleRetarget(80);
  }
});
bridgeServer.onMessage((msg) => {
  if (msg && msg.type === 'bridgeClosed' && connected) {
    connected = false;
    if (cdp instanceof ExtensionCDP) cdp.resetBridgeSession();
    broadcastStatus({ text: 'Edge 扩展桥已断开。请确认默认 Edge 仍开启，然后点「连接 Edge」。' });
  }
});

// 判断某个端口上的 CDP 是不是 Edge（9222 常被别的 Electron 程序占用，必须区分）
async function probePort(p) {
  try {
    const r = await fetch(`http://127.0.0.1:${p}/json/version`);
    if (!r.ok) return null;
    const v = await r.json();
    const isEdge = /Edg\//.test(v.Browser || '') || /Edg\//.test(v['User-Agent'] || '');
    if (!isEdge) return null;
    let hasBili = false;
    try {
      const r2 = await fetch(`http://127.0.0.1:${p}/json/list`);
      const tabs = await r2.json();
      hasBili = Array.isArray(tabs) && tabs.some((t) => (t.url || '').includes('bilibili.com/video'));
    } catch (e) {}
    return { port: p, hasBili };
  } catch (e) { return null; }
}

// 扫描端口范围：优先选「已有 B 站视频页」的 Edge 端口；否则选任意一个 Edge 端口
async function pickPort() {
  let fallback = null;
  for (const p of [PORT].concat(PORT_CANDIDATES.filter((x) => x !== PORT))) {
    const r = await probePort(p);
    if (!r) continue;
    if (r.hasBili) return { port: p, hasBili: true };
    if (!fallback) fallback = r;
  }
  return fallback; // {port, hasBili} 或 null
}

function loadSettings() {
  try {
    if (fs.existsSync(SETTINGS_PATH)) {
      const s = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
      return Object.assign(JSON.parse(JSON.stringify(DEFAULT_SETTINGS)), s, {
        danmaku: Object.assign({}, DEFAULT_SETTINGS.danmaku, s.danmaku || {}),
        hotkeys: Object.assign({}, DEFAULT_SETTINGS.hotkeys, s.hotkeys || {}),
      });
    }
  } catch (e) {}
  return JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
}

function saveSettings() {
  try { fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2)); } catch (e) {}
}

// ---------- 窗口 ----------
function createSettingsWindow() {
  settingsWin = new BrowserWindow({
    width: 460, height: 680,
    show: false,
    resizable: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  settingsWin.loadFile(path.join(__dirname, 'settings.html'));
  settingsWin.on('close', (e) => {
    if (!isQuitting) { e.preventDefault(); settingsWin.hide(); }
  });
  settingsWin.on("show", refreshHotkeyRegistration);
  settingsWin.on("hide", refreshHotkeyRegistration);
}

function createFloatWindow() {
  const bounds = settings.floatBounds || {};
  floatWin = new BrowserWindow({
    width: Number.isFinite(bounds.width) ? bounds.width : 480,
    height: Number.isFinite(bounds.height) ? bounds.height : 300,
    x: Number.isFinite(bounds.x) ? bounds.x : undefined,
    y: Number.isFinite(bounds.y) ? bounds.y : undefined,
    frame: false,
    transparent: true,
    resizable: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // 小窗被其它窗口遮挡时，Electron 默认会把渲染进程降到 1fps 甚至暂停，
      // 表现就是「画面每隔几秒才跳一下」。关掉这个节流，遮挡也要正常出帧。
      backgroundThrottling: false,
    },
  });
  floatWin.setAlwaysOnTop(true, 'screen-saver');
  floatWin.loadFile(path.join(__dirname, 'float.html'));
  floatWin.on('hide', saveFloatBounds);
  floatWin.on('close', saveFloatBounds);
  floatWin.on('closed', () => {
    floatWin = null;
    stopPolling();
    stopCast();
    pipTrack.stop();
    broadcastFloatState();
  });
}

function saveFloatBounds() {
  if (!floatWin || floatWin.isDestroyed()) return;
  const bounds = floatWin.getBounds();
  if (bounds.width > 0 && bounds.height > 0) {
    settings.floatBounds = bounds;
    saveSettings();
  }
}

function restoreFloatBounds() {
  if (!floatWin || floatWin.isDestroyed()) return;
  const bounds = settings.floatBounds;
  if (!bounds || !Number.isFinite(bounds.x) || !Number.isFinite(bounds.y) ||
      !Number.isFinite(bounds.width) || !Number.isFinite(bounds.height)) return;
  const area = screen.getDisplayMatching(bounds).workArea;
  floatWin.setBounds({
    x: Math.max(area.x, Math.min(bounds.x, area.x + area.width - Math.min(bounds.width, area.width))),
    y: Math.max(area.y, Math.min(bounds.y, area.y + area.height - Math.min(bounds.height, area.height))),
    width: Math.min(bounds.width, area.width),
    height: Math.min(bounds.height, area.height),
  });
}

function isFloatVisible() {
  return !!(floatWin && !floatWin.isDestroyed() && floatWin.isVisible());
}

function closeFloat() {
  if (isFloatVisible()) {
    saveFloatBounds();
    floatWin.hide();
  }
  stopPolling();
  stopCast();
  pipTrack.stop();
  broadcastFloatState();
}

function broadcastFloatState() {
  if (settingsWin && !settingsWin.isDestroyed()) {
    settingsWin.webContents.send('float:state', { visible: isFloatVisible() });
  }
}

async function activateStartupFloat() {
  if (!startupFloatPending || !isFloatVisible()) return;
  try {
    await popout({ fromPopout: true, preserveFocus: true });
    startupFloatPending = false;
    logLine('启动小窗已自动接入视频');
  } catch (e) {
    logLine('启动小窗自动接入失败: ' + ((e && e.message) || e));
  }
}

async function toggleFloat() {
  if (isFloatVisible()) {
    closeFloat();
    return { visible: false, msg: '已关闭小窗。' };
  }
  const result = await popout({ fromPopout: true, preserveFocus: true });
  return { visible: true, msg: result && result.msg ? result.msg : '已弹出小窗。' };
}

function buildStyle() {
  const d = settings.danmaku;
  return {
    show: d.show !== false,
    fontSize: d.fontSize,
    opacity: d.opacity,
    speed: d.speed,
    area: d.area,
    color: d.forceColor ? d.color : null,
  };
}

function broadcastStatus(s) {
  if (settingsWin) settingsWin.webContents.send('status', s);
  if (floatWin && !floatWin.isDestroyed()) floatWin.webContents.send('status', s);
}

// ---------- 连接 / 弹出 ----------
async function connect() {
  const profileMode = settings.edgeProfileMode || 'extension';
  const useExtension = profileMode === 'extension' ||
    (bridgeServer.hasClient() && profileMode !== 'isolated');
  if (useExtension) {
    if (!bridgeServer.hasClient()) throw new Error('Edge 扩展桥未连接；请先在默认 Edge 中加载 extension 文件夹');
    if (!(cdp instanceof ExtensionCDP)) {
      if (cdp) cdp.close();
      cdp = new ExtensionCDP(bridgeServer);
    }
  } else {
    const picked = await pickPort();
    if (picked) PORT = picked.port;
    if (!cdp || cdp.port !== PORT) { if (cdp) cdp.close(); cdp = new EdgeCDP(PORT); }
  }
  const tab = await cdp.findBilibiliTab(settings.keyword);
  if (useExtension || !cdp.ws) await cdp.attach(tab);
  // 只解冻这一个标签页：后台标签页被浏览器冻结时会出现
  // currentTime 不推进、页面内 fetch 回调不执行（弹幕抓不到）。
  await cdp.keepAlive();
  const info = await cdp.getVideoInfo();
  if (info && info.error === 'no-video') throw new Error('该页面没有 video 元素，请打开 B 站视频页并播放一次。');
  currentCid = info.cid || (await cdp.getCid());
  if (currentCid) {
    try {
      danmakuXml = await cdp.fetchDanmakuXml(currentCid);
      logLine('弹幕已加载 cid=' + currentCid + ' 长度=' + (danmakuXml ? danmakuXml.length : 0));
    } catch (e) { danmakuXml = null; logLine('弹幕加载失败: ' + e.message); }
  } else {
    danmakuXml = null;
  }
  connected = true;
  logLine('已连接' + (useExtension ? '（扩展桥）' : '') + ': ' + (info.title || tab.title) + (useExtension ? '' : ' (端口 ' + PORT + ')'));
  broadcastStatus({ connected: true, title: info.title, text: '已连接：' + (info.title || tab.title) });
  return { msg: '已连接：' + (info.title || tab.title) + (currentCid ? '（弹幕已加载）' : '（未取到 cid，弹幕为空）') };
}

// ---------- 画面抓帧：把视频画面实时画进我们的悬浮窗 ----------
let cdpEventBound = false;
const DUMP_FRAME = process.argv.slice(1).indexOf('--dump-frame') >= 0;
let dumpFrameDone = false;
let casting = false;
let rectTimer = null;

// 抓帧在 Edge 不可见时会输出近黑帧：丢弃它们，让悬浮窗保留上一帧，避免“切换后黑屏”
function probeFrameLuma(dataUrl) {
  const now = Date.now();
  // 采样节流：返回 null 表示本次不判定。
  // 每次采样都要在主进程完整解码一张 JPEG，弱机上很贵，所以放宽到 1.2 秒一次。
  if (now - lastBlankProbe < 1200) return null;
  lastBlankProbe = now;
  try {
    const img = nativeImage.createFromDataURL('data:image/jpeg;base64,' + dataUrl);
    if (img.isEmpty()) return null;
    const size = img.getSize();
    const small = img.resize({ width: 32, height: Math.max(1, Math.round(32 * size.height / Math.max(1, size.width))) });
    const bmp = small.getBitmap();
    let sum = 0, n = 0;
    for (let i = 0; i + 2 < bmp.length; i += 4) { sum += bmp[i] + bmp[i + 1] + bmp[i + 2]; n += 3; }
    const luma = n ? sum / n : 0;
    lastLuma = luma;
    return luma;
  } catch (e) { return null; }
}

function handleFrameData(data, metadata, source) {
  lastFrameAt = Date.now();
  if (!lastVideoRect) return; // 主视频不在画面时不要推送整页截图
  if (casting) {
    // 采样亮度并保持“黑帧状态”：后台时黑帧是连续推送的，不能只在采样点跳过
    const luma = probeFrameLuma(data);
    if (luma != null) {
      const blank = luma < 8;
      if (blank !== frameBlank) {
        frameBlank = blank;
        logLine(blank ? '画面进入黑帧状态（Edge 未渲染），暂停更新' : '画面恢复，继续更新');
        if (floatWin && !floatWin.isDestroyed()) floatWin.webContents.send('video:cast-blank', blank);
      }
    }
    if (frameBlank) return;
  }
  // 只有「非黑帧」才算真的还有画面：后台黑帧不能骗过截图兜底的判定
  if (source === 'cast' || source === 'tab') lastCastFrameAt = Date.now();
  // 帧率硬限流：不管浏览器推得多快，送进渲染进程的帧不超过档位 fps。
  // 弱机上这一步是「能不能流畅」的分水岭——多余的帧会堆在 IPC 队列里，
  // 越堆越延迟，看起来就是画面一顿一顿、几秒才动一下。
  const spec = castSpec();
  const minGap = Math.max(0, Math.round(1000 / spec.fps) - 2);
  const now = Date.now();
  if (minGap > 0 && now - lastFrameDeliverAt < minGap) { droppedFrames++; return; }
  lastFrameDeliverAt = now;
  if (DUMP_FRAME && !dumpFrameDone) {
    dumpFrameDone = true;
    try {
      const dir = app.getPath('userData') || ('%APPDATA%\bili-danmu-float');
      const file = require('path').join(dir, 'frame-sample.jpg');
      require('fs').writeFileSync(file, data, 'base64');
      require('fs').writeFileSync(file + '.json', JSON.stringify({ metadata: metadata || null, rect: lastVideoRect, pageVisible: pageVisible, at: new Date().toISOString() }, null, 2));
      logLine('原始截帧已保存: ' + file);
    } catch (e) { logLine('保存原始截帧失败: ' + ((e && e.message) || e)); }
  }
  if (floatWin && !floatWin.isDestroyed()) {
    framesSentSinceStart++;
    framesBytesTotal += data.length;
    if (metadata && metadata.deviceWidth) lastFramePx = Math.round(metadata.deviceWidth) + 'x' + Math.round(metadata.deviceHeight || 0);
    floatWin.webContents.send('video:frame', { data, meta: metadata });
  }
}

// 后台兜底：screencast 会被 Chrome 节流成黑帧，改用主动截图强制取画面
function stopShotPump() {
  if (shotTimer) { clearInterval(shotTimer); shotTimer = null; }
  shotBusy = false;
}
function startShotPump() {
  if (shotTimer || !cdp) return;
  shotTimer = setInterval(async () => {
    if (!casting || !cdp || shotBusy) return;
    const rect = lastVideoRect;
    if (!rect || !(rect.width > 0) || !(rect.height > 0)) return;
    shotBusy = true;
    try {
      // Page.captureScreenshot 的 clip 使用文档坐标：页面滚动后必须补上 scrollX/scrollY，
      // 否则会截到文档顶部的网页内容，而不是播放器里的视频。
      // 裁切倍率按「小窗物理像素」反推：旧逻辑固定压到 900 宽，窗口稍大就会拉糊。
      // 注意 captureScreenshot 的输出是 clip 尺寸 × scale × 页面 dpr（实测），
      // 所以要再除一次页面 dpr，不然会多抓一倍的像素、白烧 CPU。
      const dpr = floatDisplayScale();
      const pageDpr = Number(rect.devicePixelRatio) || 1;
      const b = floatWin && !floatWin.isDestroyed() ? floatWin.getBounds() : { width: 720, height: 405 };
      const needW = Math.max(320, Math.round(b.width * dpr));
      const needH = Math.max(180, Math.round(b.height * dpr));
      const videoAspect = rect.width / Math.max(1, rect.height);
      const needVideoPx = Math.max(needW, Math.round(needH * videoAspect));
      const scale = Math.max(0.4, Math.min(2, needVideoPx / (Math.max(1, rect.width) * pageDpr)));
      const r = await cdp.send('Page.captureScreenshot', {
        format: 'jpeg', quality: 92,
        clip: {
          x: rect.x + (rect.scrollX || 0),
          y: rect.y + (rect.scrollY || 0),
          width: rect.width,
          height: rect.height,
          scale,
        },
      });
      if (r && r.data) {
        const meta = {
          videoOnly: true,
          deviceWidth: Math.round(rect.width * scale * pageDpr),
          deviceHeight: Math.round(rect.height * scale * pageDpr),
        };
        handleFrameData(r.data, meta, 'shot');
      }
    } catch (e) {
      if (Date.now() - lastShotFailLogAt > 5000) {
        lastShotFailLogAt = Date.now();
        logLine('裁切截图失败: ' + ((e && e.message) || e));
      }
    } finally {
      shotBusy = false;
    }
  }, 50);
}
function syncShotPump() {
  if (!casting) { stopShotPump(); return; }
  // 页面可见时用 screencast（不会让浏览器闪），后台才用裁切截图。
  if (castMode === 'shot') { startShotPump(); return; }
  if (castMode === 'cast' && pageVisible === false) {
    // 截图兜底本身帧率很低（被遮挡时渲染器几乎不出帧），不能一判不可见就切。
    // 先看 screencast 最近还有没有真实帧（焦点模拟下常常还有），
    // 确实断流 2.5 秒才退回主动截图。
    if (shotTimer) {
      if (lastCastFrameAt && Date.now() - lastCastFrameAt < 900) stopShotPump();
      return;
    }
    const since = lastFrameAt || castStartedAt;
    if (!since || Date.now() - since > 2500) startShotPump();
    return;
  }
  stopShotPump();
}

function bindCdpEvents() {
  if (cdpEventBound || !cdp) return;
  cdpEventBound = true;
  cdp.onEvent((method, params) => {
    if (method !== 'Page.screencastFrame' && method !== 'TabCapture.frame') return;
    // screencast 需要回执，否则浏览器不会再推下一帧；tabCapture 不需要
    if (method === 'Page.screencastFrame' && params && params.sessionId) cdp.ackFrame(params.sessionId).catch(() => {});
    if (!params || !params.data) return;
    const source = method === 'TabCapture.frame' ? 'tab' : 'cast';
    handleFrameData(params.data, params.metadata || null, source);
  });
}

// 小窗所在显示器的缩放比（用于把窗口尺寸换算成物理像素）
function floatDisplayScale() {
  try {
    if (!floatWin || floatWin.isDestroyed()) return 1;
    return screen.getDisplayMatching(floatWin.getBounds()).scaleFactor || 1;
  } catch (e) { return 1; }
}

// 抓帧分辨率预算。
// 小窗要清晰，视频区在帧图里必须至少有「窗口物理像素」那么多像素；
// 而视频只占浏览器视口的一部分（B 站常规布局约 50%~85%），整帧就得按占比放大。
// 旧逻辑用「窗口 CSS 宽 × 2、上限 1600」直接约束整帧，视频区只剩几百像素，
// 再被 CSS 放大到窗口物理尺寸，画面自然发虚。
function computeCastBudget(rect) {
  const dpr = floatDisplayScale();
  const b = floatWin && !floatWin.isDestroyed() ? floatWin.getBounds() : { width: 720, height: 405 };
  const needW = Math.max(320, Math.round(b.width * dpr));
  const needH = Math.max(180, Math.round(b.height * dpr));
  const videoW = Math.max(1, Number(rect && rect.width) || 0);
  const videoH = Math.max(1, Number(rect && rect.height) || 0);
  const vpW = Math.max(1, Number(rect && rect.viewportWidth) || 1280);
  const vpH = Math.max(1, Number(rect && rect.viewportHeight) || 720);
  const aspect = videoW > 1 && videoH > 1 ? videoW / videoH : 16 / 9;
  // cover 铺满：高度要够，宽度还要按视频比例补齐（窗口比视频更方时两侧被裁）
  const needVideoPx = Math.max(needW, Math.round(needH * aspect));
  const frameW = videoW > 1 ? Math.round(needVideoPx * (vpW / videoW)) : needW;
  const spec = castSpec();
  const maxWidth = Math.max(640, Math.min(spec.capW, frameW));
  const maxHeight = Math.max(360, Math.round(maxWidth * (vpH / vpW)));
  return { maxWidth, maxHeight };
}

async function startCast() {
  if (!cdp || casting) return;
  pageVisible = true;
  lastLuma = -1;
  lastBlankProbe = 0;
  frameBlank = false;
  bindCdpEvents();
  let initialRect = null;
  try { initialRect = await cdp.getVideoRect(); } catch (e) {}
  const { maxWidth, maxHeight } = computeCastBudget(initialRect);
  const spec = castSpec();
  try {
    // everyNthFrame：screencast 是按合成器帧推的（实测 60~70 帧/秒），
    // 原生分辨率下一帧 base64 就有 400KB+，不限流会瞬间打满主进程 IPC 并掉帧。
    // 具体隔几帧由画质档位决定；主进程还会按 fps 再做一次硬限流。
    castOptions = { format: 'jpeg', quality: spec.quality, maxWidth, maxHeight, everyNthFrame: spec.everyNthFrame };
    castMode = 'shot';
    // 扩展桥模式优先用 tabCapture：切走/后台也能持续出帧
    if (cdp instanceof ExtensionCDP && cdp.tab && cdp.tab.id != null && typeof cdp.startTabCapture === 'function') {
      try {
        await cdp.startTabCapture(cdp.tab.id, { maxWidth, maxHeight, fps: spec.fps, quality: Math.max(0.5, spec.quality / 100) });
        castMode = 'tab';
        logLine('标签页抓帧已开启（tabCapture，后台可持续）');
      } catch (e) {
        logLine('tabCapture 不可用，回退 screencast/裁切截图: ' + ((e && e.message) || e));
        castMode = 'shot';
      }
    }
    casting = true;
    castStartedAt = Date.now();
    lastFrameAt = 0;
    lastFrameDeliverAt = 0;
    framesSentSinceStart = 0;
    // 关键：让小窗遮挡住 Edge 后，页面仍被当作「有焦点」继续合成。
    // 否则 Edge 判定窗口不可见 → 合成器停摆 → 只剩主动截图能拿到零星几帧，
    // 表现就是「每隔几秒画面才动一下」。失败也不影响原有逻辑。
    if (typeof cdp.setFocusEmulation === 'function') {
      cdp.setFocusEmulation(true)
        .then((ok) => { if (ok) logLine('已开启焦点模拟（遮挡/后台时尽量保持出帧）'); })
        .catch(() => {});
    }
    if (castMode !== 'tab') {
      castMode = 'cast';
      try {
        await cdp.startScreencast(castOptions);
        logLine(`画面抓帧已开启: ${maxWidth}x${maxHeight}`);
      } catch (e) {
        if (/already active/i.test((e && e.message) || '')) {
          logLine('抓帧会话残留，先停止再重试');
          await cdp.stopScreencast().catch(() => {});
          await new Promise((r) => setTimeout(r, 200));
          await cdp.startScreencast(castOptions).catch(() => { castMode = 'shot'; });
          if (castMode === 'cast') logLine(`画面抓帧已开启: ${maxWidth}x${maxHeight}`);
        } else {
          castMode = 'shot';
          logLine('screencast 不可用，改用视频区域裁切截图: ' + ((e && e.message) || e));
        }
      }
    }
    if (castMode === 'shot') {
      // 兜底：直接按 video 的文档坐标裁出视频区域，避免整页截图进入小窗。
      logLine('画面抓帧已开启（视频区域裁切）');
    }
    syncShotPump();
  }
  catch (e) {
    logLine('画面抓帧开启失败: ' + ((e && e.message) || e));
    if (floatWin && !floatWin.isDestroyed()) {
      floatWin.webContents.send('video:cast-hint', '画面抓取失败：' + ((e && e.message) || e) + '（可关闭再打开小窗重试）');
    }
    return;
  }
  // 视频在页面里的位置会随播放器/窗口变化，定期同步
  const push = async () => {
    if (!casting || !cdp) return;
    // 看门狗：3 秒没有任何帧，自动重启抓帧（切换标签后常见）
    // shotTimer 存在也纳入：截图兜底同样可能卡死，不能因为它不是 'shot' 模式就放任不管。
    if ((castMode === 'tab' || castMode === 'shot' || pageVisible || shotTimer) && castOptions && Date.now() - lastCastRecoverAt > 8000) {
      const since = lastFrameAt || castStartedAt;
      if (since && Date.now() - since > 3000) {
        lastCastRecoverAt = Date.now();
        logLine('抓帧看门狗：3 秒无帧，重启抓帧');
        try {
          if (castMode === 'tab' && cdp instanceof ExtensionCDP && cdp.tab && cdp.tab.id != null) {
            await cdp.stopTabCapture().catch(() => {});
            await cdp.startTabCapture(cdp.tab.id, { maxWidth: castOptions.maxWidth, maxHeight: castOptions.maxHeight, fps: castSpec().fps, quality: Math.max(0.5, (castOptions.quality || 75) / 100) });
          } else if (castMode === 'cast') {
            await cdp.stopScreencast().catch(() => {});
            await cdp.startScreencast(castOptions);
          } else {
            stopShotPump();
            startShotPump();
          }
          castStartedAt = Date.now();
          lastFrameAt = Date.now();
        } catch (e) { logLine('抓帧看门狗重启失败: ' + ((e && e.message) || e)); }
      }
    }
    if (casting && floatWin && !floatWin.isDestroyed() && Date.now() - lastDiagAt > 5000) {
      lastDiagAt = Date.now();
      const sentNow = framesSentSinceStart;
      const delta = sentNow - lastDiagFrames;
      lastDiagFrames = sentNow;
      const bytesDelta = framesBytesTotal - lastDiagBytes;
      lastDiagBytes = framesBytesTotal;
      const dropped = droppedFrames;
      droppedFrames = 0;
      const b = floatWin && !floatWin.isDestroyed() ? floatWin.getBounds() : null;
      const diagTail = ' 丢帧=' + dropped + ' 档位=' + (settings.frameQuality || 'smooth') +
        ' 模式=' + castMode + ' 页面可见=' + pageVisible + (b ? (' 窗口=' + b.width + 'x' + b.height) : '');
      // capturePage 会强制渲染进程合成一帧，弱机上这本身就是周期性卡顿源。
      // 运行日志只记计数；只有 --verbose 排障时才额外截图算亮度。
      if (!DEBUG) {
        logLine('[diag] 送帧/5s=' + delta + ' 帧均=' + Math.round(bytesDelta / Math.max(1, delta) / 1024) + 'KB' +
          ' 带宽=' + Math.round(bytesDelta / 1024) + 'KB/5s 分辨率=' + lastFramePx + diagTail);
      } else floatWin.webContents.capturePage().then((img) => {
        try {
          const sz = img.getSize();
          if (!sz.width || !sz.height) { logLine('[diag] 小窗截图失败(空)'); return; }
          const small = img.resize({ width: 32, height: Math.max(1, Math.round(32 * sz.height / sz.width)) });
          const bmp = small.getBitmap();
          let sum = 0, n = 0;
          for (let i = 0; i + 3 < bmp.length; i += 4) { if (bmp[i + 3] < 10) continue; sum += bmp[i] + bmp[i + 1] + bmp[i + 2]; n += 3; }
          const luma = n ? sum / n : 0;
          logLine('[diag] 小窗亮度=' + Math.round(luma) + ' 送帧/5s=' + delta +
            ' 帧均=' + Math.round(bytesDelta / Math.max(1, delta) / 1024) + 'KB' +
            ' 带宽=' + Math.round(bytesDelta / 1024) + 'KB/5s 分辨率=' + lastFramePx + diagTail);
        } catch (e) { logLine('[diag] 截图解析失败: ' + ((e && e.message) || e)); }
      }).catch((e) => logLine('[diag] capturePage 失败: ' + ((e && e.message) || e)));
    }
    try {
      const rect = await cdp.getVideoRect();
      if (rect) {
        let sendRect = rect;
        // 过滤小数点级别的矩形抖动：只有真正变化才让浮窗重新排布
        if (lastVideoRect) {
          const sameViewport = rect.viewportWidth === lastVideoRect.viewportWidth && rect.viewportHeight === lastVideoRect.viewportHeight;
          const sameRect = Math.abs(rect.width - lastVideoRect.width) < 2 && Math.abs(rect.height - lastVideoRect.height) < 2 &&
            Math.abs(rect.x - lastVideoRect.x) < 4 && Math.abs(rect.y - lastVideoRect.y) < 4;
          if (sameViewport && sameRect) sendRect = null;
        }
        lastVideoRect = rect;
        syncShotPump();
        if (floatWin && !floatWin.isDestroyed()) {
          if (sendRect) floatWin.webContents.send('video:rect', sendRect);
          // 不调用 setAspectRatio：Windows 上它会在比例变化时直接改窗口尺寸，是抖动来源
          if (rectWasMissing) floatWin.webContents.send('video:cast-hint', '');
        }
        rectWasMissing = false;
      } else {
        lastVideoRect = null;
        syncShotPump();
        if (!rectWasMissing && floatWin && !floatWin.isDestroyed()) {
          rectWasMissing = true;
          floatWin.webContents.send('video:cast-hint', '主视频不在当前画面，请回到 B 站播放器');
        }
      }
    } catch (e) {}
  };
  await push();
  if (rectTimer) clearInterval(rectTimer);
  rectTimer = setInterval(push, 1500);
}

function stopCast() {
  casting = false;
  stopShotPump();
  if (rectTimer) { clearInterval(rectTimer); rectTimer = null; }
  if (cdp) {
    cdp.stopScreencast().catch(() => {});
    if (typeof cdp.stopTabCapture === 'function') cdp.stopTabCapture().catch(() => {});
    // 还原焦点模拟，别把用户的页面一直按在「有焦点」状态
    if (typeof cdp.setFocusEmulation === 'function') cdp.setFocusEmulation(false).catch(() => {});
  }
  castMode = null;
  logLine('画面抓帧已停止');
}

async function popout(options = {}) {
  if (!connected) await connect();
  if (options.fromPopout !== true) {
    try { await retargetTab(true, { fromPopout: true }); } catch (e) { logLine('弹出前切换视频页失败: ' + ((e && e.message) || e)); }
  }
  await cdp.keepAlive();

  // ---------- 弹幕浮层吸附画中画窗口 ----------
  let lastPipKey = '';
  const handlePipRect = (line) => {
    if (!floatWin || floatWin.isDestroyed()) return;
    if (line === 'none') { lastPipKey = ''; return; } // PiP 关闭：浮层留在原地
    const parts = line.split(',').map(Number);
    if (parts.length !== 4 || parts.some((n) => !isFinite(n))) return;
    const key = parts.join(',');
    if (key === lastPipKey) return; // 矩形没变不重排，避免跟用户手动拖动打架
    lastPipKey = key;
    const [px, py, pw, ph] = parts;
    // 物理像素 -> DIP：按矩形中心所在显示器的缩放比换算
    let sf = 1;
    try {
      const { screen } = require('electron');
      const cx = px + pw / 2, cy = py + ph / 2;
      const all = screen.getAllDisplays();
      const disp = all.find((d) => cx >= d.bounds.x && cx < d.bounds.x + d.bounds.width && cy >= d.bounds.y && cy < d.bounds.y + d.bounds.height) || screen.getPrimaryDisplay();
      sf = disp.scaleFactor || 1;
    } catch (e) {}
    try {
      floatWin.setBounds({
        x: Math.round(px / sf), y: Math.round(py / sf),
        width: Math.round(pw / sf), height: Math.round(ph / sf),
      });
      if (DEBUG) logLine('[debug] 吸附画中画: ' + key + ' (scale=' + sf + ')');
    } catch (e) {}
  };
  const startPipSnap = () => { lastPipKey = ''; pipTrack.start(handlePipRect); };
  const stopPipSnap = () => { pipTrack.stop(); lastPipKey = ''; };

  // 视频来源：pip=浏览器原生画中画（省资源、Edge 可最小化，推荐）
  //          cast=抓帧（画面画进我们的悬浮窗，要求 Edge 持续渲染且更耗 CPU）
  const mode = settings.videoMode || 'pip';
  let pipOk = false;
  if (mode === 'pip') {
    try {
      const r = await cdp.clickPip();
      pipOk = !!(r && r.ok);
      logLine('画中画: ' + (pipOk ? '已进入' : '失败 - ' + (r && r.reason)));
      if (pipOk && casting) stopCast();
    } catch (e) { logLine('画中画异常: ' + e.message); }
    if (!pipOk) { logLine('画中画不可用，回退到抓帧模式'); await startCast(); }
  } else {
    try {
      const pipExit = await cdp.exitPip();
      if (pipExit && pipExit.reason !== 'none') logLine('已退出画中画: ' + pipExit.reason);
    } catch (e) {}
    await startCast();
  }
  // 弹幕浮层跟随：pip 模式吸附到画中画窗口上；cast 模式视频已画进浮层，无需跟随
  if (mode === 'pip' && pipOk) startPipSnap(); else stopPipSnap();
  if (!floatWin) createFloatWindow();
  restoreFloatBounds();
  if (options.preserveFocus) floatWin.showInactive();
  else floatWin.show();
  // 首次弹出时若弹幕未加载（如连接时还在首页），立即补载一次
  try {
    const info = await cdp.getVideoInfo();
    const cid = (info && info.cid) || (await cdp.getCid());
    if (cid && cid !== currentCid) {
      currentCid = cid;
      danmakuXml = await cdp.fetchDanmakuXml(cid);
    }
  } catch (e) { /* 保持空弹幕继续 */ }
  updateFloatMousePassThrough();
  floatWin.webContents.send('danmaku:style', buildStyle());
  floatWin.webContents.send('danmaku:data', { cid: currentCid, xml: danmakuXml });
  startPolling();
  broadcastFloatState();
  logLine('已弹出小窗，弹幕数据 ' + (danmakuXml ? danmakuXml.length + ' 字节' : '为空') + '，抓帧=' + casting);
  return { msg: casting
    ? '已弹出小窗：视频画面已接入（抓帧），弹幕浮层叠加在上层。用快捷键控制播放。'
    : '已弹出小窗（抓帧未开启），弹幕浮层已叠加。用快捷键控制播放。' };
}

let keepAliveTicks = 0;
// 注意：不要用 --debug（那是 Node 的保留参数，会让 Electron 直接退出）
const DEBUG = process.argv.slice(1).indexOf('--verbose') >= 0;
function startPolling() {
  if (pollTimer) return;
  pollTimer = setInterval(async () => {
    if (!floatWin || floatWin.isDestroyed() || !floatWin.isVisible() || !connected) return;
    try {
      // 每 ~20 秒重新声明一次「这个标签页要活着」，防止长时间后台被浏览器再次冻结
      if (++keepAliveTicks % 80 === 0) cdp.keepAlive().catch(() => {});
      const info = await cdp.getVideoInfo();
      if (!info || info.error) return;
      pageVisible = info.visible !== false;
      syncShotPump();
      // currentCid 可能为 null（连接时还在首页）：只要 cid 变了就加载弹幕
      if (info.cid && info.cid !== currentCid) {
        const myCid = info.cid;
        currentCid = myCid;
        // 弹幕拉取是异步的：期间用户可能又切到别的 part，且 fetch 可能失败。
        // 失败时发 null 让悬浮窗清空；响应回来时若 part 已再次变化则丢弃，防止乱序覆盖。
        try {
          danmakuXml = await cdp.fetchDanmakuXml(myCid);
        } catch (e) { danmakuXml = null; }
        if (myCid === currentCid && floatWin && !floatWin.isDestroyed()) {
          floatWin.webContents.send('danmaku:data', { cid: myCid, xml: danmakuXml });
        }
      }
      floatWin.webContents.send('video:state', {
        currentTime: info.currentTime || 0,
        paused: !!info.paused,
        playbackRate: info.playbackRate || 1,
        title: info.title,
        cid: info.cid || currentCid || null,
      });

      // 排障用：--debug 时每 2 秒记录「视频时间 + 屏上弹幕条数」
      if (DEBUG && ++keepAliveTicks % 8 === 0) {
        floatWin.webContents.executeJavaScript('document.querySelectorAll(".dm").length')
          .then((n) => logLine(`[debug] 视频时间=${(info.currentTime || 0).toFixed(1)}s 暂停=${!!info.paused} 屏上弹幕=${n}`))
          .catch(() => {});
      }
    } catch (e) { /* 标签页可能已关闭 */ }
  }, 250);
}

function stopPolling() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}

function quitApp() {
  if (isQuitting) return;
  isQuitting = true;
  logLine('quit requested');
  try { globalShortcut.unregisterAll(); } catch (e) {}
  try { stopPolling(); } catch (e) {}
  try { stopCast(); } catch (e) {}
  try { pipTrack.stop(); } catch (e) {}
  try { mouseHook.stop(); } catch (e) {}
  try { bridgeServer.stop(); } catch (e) {}
  try { saveFloatBounds(); } catch (e) {}
  try { if (floatWin && !floatWin.isDestroyed()) floatWin.destroy(); } catch (e) {}
  try { if (settingsWin && !settingsWin.isDestroyed()) settingsWin.destroy(); } catch (e) {}
  try { if (tray) tray.destroy(); } catch (e) {}
  app.exit(0);
}

// ---------- 动作 ----------
async function handleAction(action) {
  if (action === 'popout') {
    try {
      const result = await toggleFloat();
      logLine('快捷键切换小窗: ' + ((result && result.msg) || ''));
    } catch (e) {
      const text = '小窗切换失败：' + ((e && e.message) || e);
      logLine('快捷键切换小窗失败: ' + ((e && e.message) || e));
      broadcastStatus({ text });
    }
    return;
  }
  if (!cdp || !connected) return;
  try {
    if (action === 'toggle') await cdp.toggle();
    else if (action === 'back') await cdp.seek(-5);
    else if (action === 'forward') await cdp.seek(5);
  } catch (e) {}
}

const KEY_CODES = {
  BACKSPACE: 0x08, TAB: 0x09, ENTER: 0x0d, RETURN: 0x0d,
  ESC: 0x1b, ESCAPE: 0x1b, SPACE: 0x20,
  PAGEUP: 0x21, PAGEDOWN: 0x22, END: 0x23, HOME: 0x24,
  LEFT: 0x25, UP: 0x26, RIGHT: 0x27, DOWN: 0x28,
  INSERT: 0x2d, DELETE: 0x2e, CAPSLOCK: 0x14,
  PLUS: 0xbb, MINUS: 0xbd,
};

function acceleratorToSignature(accel) {
  const parts = String(accel || '').split('+').filter(Boolean).map((part) => part.trim());
  const keyName = (parts.pop() || '').toLowerCase();
  const ctrl = parts.some((part) => ['control', 'ctrl', 'commandorcontrol', 'command', 'meta'].includes(part.toLowerCase()));
  const alt = parts.some((part) => part.toLowerCase() === 'alt');
  const shift = parts.some((part) => part.toLowerCase() === 'shift');
  const win = parts.some((part) => ['super', 'win', 'windows'].includes(part.toLowerCase()));
  let vk = KEY_CODES[keyName];
  if (!vk && /^f([1-9]|1[0-9]|2[0-4])$/.test(keyName)) vk = 0x70 + Number(keyName.slice(1)) - 1;
  if (!vk && keyName.length === 1) {
    if (keyName >= '0' && keyName <= '9') vk = keyName.charCodeAt(0);
    else if (keyName >= 'a' && keyName <= 'z') vk = keyName.toUpperCase().charCodeAt(0);
  }
  if (!vk) return null;
  return `${vk}:${ctrl ? 1 : 0}:${alt ? 1 : 0}:${shift ? 1 : 0}:${win ? 1 : 0}`;
}

function handleHookEvent(event) {
  if (settingsWin && !settingsWin.isDestroyed() && settingsWin.isVisible()) {
    if (typeof event === 'string') settingsWin.webContents.send('hotkey:mouse', event);
    return;
  }
  if (typeof event === 'string') {
    const action = Object.keys(settings.hotkeys).find((act) => settings.hotkeys[act] === event);
    if (action) handleAction(action);
    return;
  }
  if (!event || event.type !== 'key') return;
  const signature = event.value;
  const action = Object.keys(settings.hotkeys).find((act) => acceleratorToSignature(settings.hotkeys[act]) === signature);
  // 浏览器前台：只有方向键等网页原生按键让位，其余仍由本工具处理
  if (action && isYieldedAction(action)) return;
  if (action && keyboardShortcutActions.has(action)) return;
  if (action) handleAction(action);
}

function updateFloatMousePassThrough() {
  if (!floatWin || floatWin.isDestroyed()) return;
  const shouldIgnore = settings.targetApps.length > 0 && foregroundActive;
  floatWin.setIgnoreMouseEvents(shouldIgnore, { forward: shouldIgnore });
}

function handleForegroundChanged(processName) {
  const name = String(processName || '').replace(/\.exe$/i, '').toLowerCase();
  const active = settings.targetApps.some((target) => {
    if (!target) return false;
    const targetName = target.replace(/\.exe$/i, '').toLowerCase();
    return name === targetName || name.includes(targetName);
  });
  const wasBrowser = foregroundIsBrowser;
  foregroundIsBrowser = isBrowserProcess(name);
  if (active !== foregroundActive) {
    foregroundActive = active;
    updateFloatMousePassThrough();
  }
  if (wasBrowser !== foregroundIsBrowser) refreshHotkeyRegistration();
}

// ---------- 全局快捷键（设置窗口打开时暂停，方便录制/交换按键） ----------
function refreshHotkeyRegistration() {
  const settingsVisible = settingsWin && !settingsWin.isDestroyed() && settingsWin.isVisible();
  globalShortcut.unregisterAll();
  keyboardShortcutActions.clear();
  if (!settingsVisible) {
    for (const [action, accel] of Object.entries(settings.hotkeys || {})) {
      if (!accel || /^Mouse[45]$/i.test(accel)) continue;
      // 浏览器前台：只让出网页原生按键（方向键/空格等），其他键保持全局
      if (isYieldedAction(action)) continue;
      try {
        if (globalShortcut.register(accel, () => handleAction(action))) {
          keyboardShortcutActions.add(action);
        }
      } catch (e) {
        logLine('注册快捷键失败: ' + action + '=' + accel + ', ' + e.message);
      }
    }
  }
  hotkeysRegistered = !settingsVisible;
}

function startForegroundWatcher() {
  refreshHotkeyRegistration();
  if (process.platform === 'win32') mouseHook.start(handleHookEvent, handleForegroundChanged);
  updateFloatMousePassThrough();
}

// ---------- IPC ----------
ipcMain.handle('get-settings', () => settings);
ipcMain.on('save-settings', (e, s) => {
  const prevQuality = settings.frameQuality || 'smooth';
  const prevMode = settings.videoMode || 'cast';
  settings = s;
  saveSettings();
  refreshHotkeyRegistration();
  // 切回画中画就停掉抓帧，别白占 CPU
  if (settings.videoMode !== 'cast' && casting) stopCast();
  const nextQuality = settings.frameQuality || 'smooth';
  // 画质档位要重启抓帧才会套用新的分辨率/帧率
  if (casting && nextQuality !== prevQuality) {
    logLine('画质档位切换: ' + prevQuality + ' -> ' + nextQuality);
    stopCast();
    setTimeout(() => {
      if (isFloatVisible() && (settings.videoMode || 'cast') === 'cast') {
        startCast().catch((err) => logLine('切换档位后重启抓帧失败: ' + ((err && err.message) || err)));
      }
    }, 200);
  } else if (!casting && prevMode !== 'cast' && settings.videoMode === 'cast' && isFloatVisible() && cdp) {
    // 从 pip 切到 cast：直接把画面接进小窗
    startCast().catch((err) => logLine('切换 cast 后启动抓帧失败: ' + ((err && err.message) || err)));
  }
});
ipcMain.handle('connect', async () => connect());
ipcMain.handle('launch-edge', async (e, mode) => launchEdge(mode));
ipcMain.handle('ensure-edge', async () => ensureEdge(true));
ipcMain.handle('edge-running', () => isEdgeRunning());
ipcMain.handle('popout', async () => popout());
ipcMain.handle('toggle-float', async () => toggleFloat());
ipcMain.handle('get-float-state', () => ({ visible: isFloatVisible() }));
ipcMain.on('control', (e, arg) => handleAction(arg && arg.action));
ipcMain.on('apply-hotkeys', (e, hk) => { settings.hotkeys = hk; saveSettings(); hotkeysRegistered = false; globalShortcut.unregisterAll(); refreshHotkeyRegistration(); });
ipcMain.on('danmaku:style', (e, style) => { settings.danmaku = Object.assign(settings.danmaku, style); saveSettings(); if (floatWin && !floatWin.isDestroyed()) floatWin.webContents.send('danmaku:style', buildStyle()); });
ipcMain.on('float-ready', () => { if (floatWin && !floatWin.isDestroyed()) floatWin.webContents.send('danmaku:style', buildStyle()); });
ipcMain.on('float-hide', () => closeFloat());
let lastRenderDiagAt = 0;
ipcMain.on('render-diag', (e, d) => {
  if (!d) return;
  const now = Date.now();
  if (now - lastRenderDiagAt < 1000) return;
  lastRenderDiagAt = now;
  logLine('[diag] 布局 窗口=' + d.cw + 'x' + d.ch + (d.videoOnly ? ' 视频区域裁切' : (' 视频=' + d.rw + 'x' + d.rh + ' 缩放=' + d.k + ' 偏移=' + d.ox + ',' + d.oy)) +
    ' dpr=' + d.dpr + ' iw=' + d.iw + 'x' + d.ih + ' 盒=' + (d.box ? d.box.join(',') : '-') + ' srcLen=' + d.srcLen + ' style=' + d.style);
});

ipcMain.on('float-resize', (e, size) => {
  if (floatWin && !floatWin.isDestroyed()) {
    floatWin.setBounds({ width: size.w, height: size.h });
    saveFloatBounds();
    scheduleRebudgetCast();
  }
});

// 小窗被拖大后，原抓帧分辨率会不够：升一档重启抓帧（只升不降，避免来回抖动）
let rebudgetTimer = null;
function scheduleRebudgetCast() {
  clearTimeout(rebudgetTimer);
  rebudgetTimer = setTimeout(async () => {
    if (!casting || !castOptions || !lastVideoRect) return;
    const budget = computeCastBudget(lastVideoRect);
    if (budget.maxWidth <= castOptions.maxWidth * 1.15) return;
    logLine('小窗变大，提升抓帧分辨率: ' + castOptions.maxWidth + ' -> ' + budget.maxWidth);
    stopCast();
    await new Promise((r) => setTimeout(r, 180));
    await startCast().catch((e) => logLine('提升抓帧分辨率失败: ' + ((e && e.message) || e)));
  }, 900);
}

// ---------- 启动 ----------
// 默认配置目录：用它启动 Edge 才能保留 B 站登录态/书签/扩展。
// 但 Edge 已经在运行时，新实例只会把 URL 交给旧实例，调试端口挂不上去，
// 所以必须先判断 Edge 是否在跑。
function defaultEdgeProfile() {
  return path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Edge', 'User Data');
}

function closeEdge() {
  try {
    require('child_process').spawnSync('taskkill', ['/im', 'msedge.exe'], { windowsHide: true, timeout: 8000 });
    // 优雅关闭不成的再强制一次
    const still = isEdgeRunning();
    if (still) require('child_process').spawnSync('taskkill', ['/f', '/im', 'msedge.exe'], { windowsHide: true, timeout: 8000 });
    return !isEdgeRunning();
  } catch (e) { return false; }
}

function isEdgeRunning() {
  try {
    const r = require('child_process').spawnSync(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', '(Get-Process msedge -ErrorAction SilentlyContinue | Measure-Object).Count'],
      { windowsHide: true, maxBuffer: 1024, timeout: 3000 }
    );
    const n = parseInt(((r.stdout || '') + '').trim(), 10);
    return Number.isFinite(n) && n > 0;
  } catch (e) { return false; }
}

function findEdge() {
  const candidates = [
    process.env.ProgramFiles + '\\Microsoft\\Edge\\Application\\msedge.exe',
    process.env['ProgramFiles(x86)'] + '\\Microsoft\\Edge\\Application\\msedge.exe',
    'msedge',
  ];
  for (const c of candidates) { try { if (c && fs.existsSync(c)) return c; } catch (e) {} }
  return 'msedge';
}

// 关键：不加这些开关，Edge 会把后台标签页「冻结」（定时器/网络回调/video 全部停摆），
// 表现就是弹幕抓不到、currentTime 不推进。
const EDGE_NO_THROTTLE_ARGS = [
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling',
];

// 找一个「没人监听」的端口，避免和已占用 9222 的其它程序抢
async function findFreePort() {
  for (const p of PORT_CANDIDATES) {
    let busy = false;
    try { const r = await fetch(`http://127.0.0.1:${p}/json/version`); if (r.ok) busy = true; } catch (e) { /* 空闲 */ }
    if (!busy) return p;
  }
  return PORT_CANDIDATES[PORT_CANDIDATES.length - 1];
}

// mode: 'extension' | 'auto' | 'default' | 'isolated'
//   extension = 用系统默认配置正常启动 Edge（保留登录），由扩展桥提供 CDP
//   default  = 用系统默认配置启动（保留 B 站登录态），要求 Edge 当前没在运行
//   isolated = 用独立调试配置启动（任何时候都能起来，但 B 站需要重新登录）
//   auto     = Edge 没在跑就用 default，否则退回 isolated
async function launchEdge(mode) {
  const { spawn } = require('child_process');
  const exe = findEdge();
  const want = (mode || settings.edgeProfileMode || 'auto');
  if (want === 'extension') {
    try {
      spawn(exe, ['https://www.bilibili.com'], { detached: true, stdio: 'ignore' }).unref();
      const msg = '已用默认 Edge 配置打开 B 站。若尚未安装扩展桥，请在 edge://extensions 中加载 extension 文件夹。';
      logLine('launchEdge(extension): ' + msg);
      return { ok: true, mode: 'extension', msg };
    } catch (e) {
      logLine('launchEdge(extension) 失败: ' + e.message);
      return { ok: false, mode: 'error', msg: '启动 Edge 失败: ' + e.message };
    }
  }
  let useDefault = want === 'default';
  if (want === 'auto') useDefault = !isEdgeRunning();

  if (useDefault && isEdgeRunning()) {
    const msg = 'Edge 正在运行，无法用默认配置附加调试端口。请先关闭所有 Edge 窗口再重试，或改用「独立调试配置」。';
    logLine('launchEdge(default) 失败: ' + msg);
    return { ok: false, mode: 'default', msg };
  }

  PORT = await findFreePort();
  const profile = useDefault ? defaultEdgeProfile() : path.join(app.getPath('userData'), 'edge-debug-profile');
  try {
    // 默认配置模式不加任何额外开关（那是对你日常 Edge 的最小改动）：
    // 标签页冻结问题改用 CDP 的 Page.setWebLifecycleState 针对单个标签页解决。
    // 独立调试配置反正是专用实例，直接加反节流开关更省事。
    const extra = useDefault ? [] : EDGE_NO_THROTTLE_ARGS;
    const args = ['--remote-debugging-port=' + PORT, '--user-data-dir=' + profile]
      .concat(extra)
      .concat(['https://www.bilibili.com']);
    spawn(exe, args, { detached: true, stdio: 'ignore' }).unref();
    const msg = useDefault
      ? '已用系统默认配置启动 Edge（保留 B 站登录态），调试端口 ' + PORT
      : '已用独立调试配置启动 Edge（B 站需重新登录），调试端口 ' + PORT;
    logLine('launchEdge: ' + msg);
    return { ok: true, mode: useDefault ? 'default' : 'isolated', msg, port: PORT };
  } catch (e) {
    logLine('启动 Edge 失败: ' + e.message);
    return { ok: false, mode: 'error', msg: '启动 Edge 失败: ' + e.message };
  }
}

app.whenReady().then(() => {
  logLine('app ready');
  // 托盘图标：B站粉圆形 + 白色播放三角（32x32，可见）
  let icon;
  try { icon = nativeImage.createFromDataURL(require('./tray-icon.js')); } catch (e) { icon = undefined; }
  if (!icon || icon.isEmpty()) { icon = nativeImage.createEmpty(); logLine('托盘图标生成失败'); }

  tray = new Tray(icon);
  const contextMenu = Menu.buildFromTemplate([
    { label: '打开设置', click: () => { if (!settingsWin) createSettingsWindow(); settingsWin.show(); } },
    { label: '连接 Edge', click: async () => { try { await connect(); } catch (e) { broadcastStatus({ text: '连接失败：' + e.message }); } } },
    { label: '弹出/关闭小窗', click: async () => { try { await toggleFloat(); } catch (e) { broadcastStatus({ text: '切换小窗失败：' + e.message }); } } },
    { type: 'separator' },
    { label: '启动 Edge（默认配置·扩展桥）', click: async () => {
      const r = await launchEdge('extension');
      broadcastStatus({ text: r.msg });
      if (r.ok) setTimeout(() => connect().catch(() => {}), 3000);
    } },
    { label: '启动 Edge（独立配置·需重新登录）', click: async () => {
      const r = await launchEdge('isolated');
      broadcastStatus({ text: r.msg });
      setTimeout(() => connect().catch(() => {}), 2500);
    } },
    { type: 'separator' },
    { label: '退出', click: quitApp },
  ]);
  tray.setToolTip('B站弹幕小窗控制器');
  tray.setContextMenu(contextMenu);
  tray.on('double-click', () => { if (!settingsWin) createSettingsWindow(); settingsWin.show(); });

  createSettingsWindow();
  createFloatWindow();
  restoreFloatBounds();
  floatWin.show();
  broadcastFloatState();

  startForegroundWatcher();

  // 命令行参数：--popout 启动后自动连接并弹出小窗；--port=9222 指定调试端口
  const argv = process.argv.slice(1);
  const portArg = argv.find((a) => a.indexOf('--port=') === 0);
  if (portArg) PORT = Number(portArg.split('=')[1]) || PORT;
  if (argv.indexOf('--popout') >= 0) {
    setTimeout(() => {
      popout().then((r) => logLine('自动弹出: ' + r.msg))
        .catch((e) => logLine('自动弹出失败: ' + ((e && e.message) || e)));
    }, 2500);
  }

  // 尝试自动连接；若调试端口未开，提示用户运行 启动.bat / 托盘菜单启动 Edge
  connect().then(() => activateStartupFloat()).catch((e) => {
    logLine('启动自动连接失败: ' + ((e && e.message) || e));
    broadcastStatus({ text: (settings.edgeProfileMode === 'extension')
      ? 'Edge 扩展桥未连接。请在默认 Edge 的 edge://extensions 页面加载本目录的 extension 文件夹，然后点「连接 Edge」。'
      : '未检测到 Edge 调试端口。请运行 启动.bat，或在托盘菜单点「启动带调试端口的 Edge」，然后打开 B 站视频。' });
  });
}).catch((e) => { logLine('whenReady handler error: ' + ((e && e.stack) || e)); });

app.on('will-quit', () => { logLine('will-quit'); });

app.on('window-all-closed', (e) => { e.preventDefault(); });
app.on('before-quit', () => { globalShortcut.unregisterAll(); pipTrack.stop(); });
app.on('will-quit', () => { bridgeServer.stop(); });
app.on('before-quit', () => { isQuitting = true; });

// 确保有一个「带调试端口的 Edge」可用。
// 关键：默认配置才有 B 站登录态，而 Edge 正在跑时挂不上调试端口，
// 所以这种情况要征求用户意见——是关掉 Edge 用默认配置（保留登录），还是用独立配置（要重新登录）。
let autoLaunched = false;
async function ensureEdge(interactive) {
  const mode = settings.edgeProfileMode || 'extension';
  if (mode === 'extension' || mode === 'auto' || (bridgeServer.hasClient() && mode !== 'isolated')) {
    if (bridgeServer.hasClient()) return true;
    const r = await launchEdge('extension');
    broadcastStatus({ text: r.msg + ' 然后点「连接 Edge」。' });
    return false;
  }

  const picked = await pickPort();
  if (picked) {
    PORT = picked.port;
    if (!picked.hasBili) {
      broadcastStatus({ text: '已连上带调试端口的 Edge，但还没找到 B 站视频页。请在那个 Edge 里打开一个视频并播放一次。' });
    }
    return true;
  }
  if (autoLaunched) return false;
  autoLaunched = true;

  let wantDefault = mode === 'default';

  if (mode === 'auto') {
    if (!isEdgeRunning()) wantDefault = true;
    else if (interactive) {
      broadcastStatus({ text: '已检测到 Edge 正在运行。正在等待扩展桥连接，无需重启 Edge。' });
      return false;
    } else {
      wantDefault = false;
    }
  }

  if (wantDefault && isEdgeRunning()) {
    const ok = closeEdge();
    if (!ok) {
      broadcastStatus({ text: 'Edge 没能完全关闭，改用独立调试配置启动（B 站需重新登录）。' });
      wantDefault = false;
    }
  }

  const r = await launchEdge(wantDefault ? 'default' : 'isolated');
  broadcastStatus({ text: r.msg + '。启动后请在 Edge 打开 B 站视频并播放一次。' });
  if (r.ok) setTimeout(() => connect().catch(() => {}), 3000);
  return false;
}
