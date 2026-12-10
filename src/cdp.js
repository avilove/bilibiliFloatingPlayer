// src/cdp.js
// 通过 Chrome DevTools Protocol (CDP) 接管 Microsoft Edge 中正在播放 B 站的标签页。
// 不需要任何浏览器扩展：只要 Edge 以 --remote-debugging-port 启动即可。

const HTTP_BASE_DEFAULT = 'http://127.0.0.1';

// Electron 主进程基于 Node 20，没有全局 WebSocket；也不引入 ws 包（避免打包时
// 依赖 prune 卡住）。这里用自带的极简 RFC6455 客户端，接口与浏览器 WebSocket 一致。
const { MiniWebSocket } = require('./ws-min.js');
const WS = MiniWebSocket;

// B 站页面里可能还有推荐位/预览的小 <video>。主视频必须固定在播放器容器内，
// 否则主视频一暂停，另一个正在自动播放的视频会被误认为主视频。
const MAIN_VIDEO_FN = `
function __biliFloatFindVideo() {
  function pickVisible(list) {
    var visible = Array.prototype.slice.call(list).map(function(v) {
      var b = v.getBoundingClientRect();
      var w = Math.max(0, Math.min(b.right, window.innerWidth) - Math.max(b.left, 0));
      var h = Math.max(0, Math.min(b.bottom, window.innerHeight) - Math.max(b.top, 0));
      return { v: v, b: b, area: b.width * b.height, seen: w * h };
    }).filter(function(item) {
      return item.b && item.b.width > 40 && item.b.height > 40 &&
        item.v.videoWidth > 0 && item.v.videoHeight > 0 &&
        item.seen >= item.area * 0.3;
    }).sort(function(a, b) { return b.area - a.area; });
    return visible.length ? visible[0].v : null;
  }
  var roots = [
    document.querySelector('#bilibili-player'),
    document.querySelector('.bpx-player-container'),
    document.querySelector('.bpx-player'),
    document.querySelector('.bilibili-player'),
    document.querySelector('#player_module')
  ].filter(Boolean);
  for (var i = 0; i < roots.length; i++) {
    var v = pickVisible(roots[i].querySelectorAll('video'));
    if (v) return v;
  }
  // B 站：只认播放器主视频，绝不从推荐卡片/信息流里捡一个视频来抓帧
  if (location.hostname.indexOf('bilibili.com') >= 0) return null;
  return pickVisible(document.querySelectorAll('video'));
}
`;

async function httpGetJson(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error('HTTP ' + r.status + ' for ' + url);
  return r.json();
}

class EdgeCDP {
  constructor(port = 9222) {
    this.port = port;
    this.base = `${HTTP_BASE_DEFAULT}:${port}`;
    this.ws = null;
    this._id = 0;
    this._pending = new Map();
    this._events = [];
  this.tab = null;
  }

  static isBilibiliVideoTab(tab) {
    const url = (tab && tab.url || '').toLowerCase();
    return url.includes('bilibili.com') &&
      (url.includes('/video/') || url.includes('/bangumi/play/') || url.includes('/festival/'));
  }

  async listTabs() {
    return httpGetJson(`${this.base}/json/list`);
  }

  async version() {
    return httpGetJson(`${this.base}/json/version`);
  }

  // 在已打开的标签页中找到 B 站视频页；keyword 为空则取第一个 B 站页面
  async findBilibiliTab(keyword = '') {
    let tabs = [];
    try {
      tabs = await this.listTabs();
    } catch (e) {
      throw new Error('无法连接到 Edge 调试端口（' + this.base + '）。请先用 launch.bat 启动带调试端口的 Edge。详情：' + e.message);
    }
    const kw = (keyword || '').trim().toLowerCase();
    const pages = tabs.filter((t) => t.type === 'page' && (t.url || '').includes('bilibili.com'));
    const candidates = kw
      ? pages.filter((t) => (t.title || '').toLowerCase().includes(kw) || (t.url || '').toLowerCase().includes(kw))
      : pages;
    if (!candidates.length) {
      throw new Error('未在 Edge 中找到 B 站视频页。请先在目标 Edge 窗口打开视频并播放一次。');
    }
    const rank = (t) => {
      let score = 0;
      if (t.lastFocusedWindow) score += 100000;
      if (t.active) score += 10000;
      if (EdgeCDP.isBilibiliVideoTab(t)) score += 1000;
      if (t.audible) score += 100;
      if (t.status === 'complete') score += 10;
      return score;
    };
    return candidates.sort((a, b) => rank(b) - rank(a))[0];
  }

  async attach(tab) {
    this.tab = tab;
    const wsUrl = tab.webSocketDebuggerUrl;
    if (!wsUrl) throw new Error('该标签页没有 webSocketDebuggerUrl，无法注入控制。');
    await this._connectWs(wsUrl);
  }

  _connectWs(wsUrl) {
    return new Promise((resolve, reject) => {
      const ws = new WS(wsUrl);
      this.ws = ws;
      ws.addEventListener('open', () => resolve());
      ws.addEventListener('error', (e) => reject(new Error('WebSocket 连接失败: ' + (e && e.message ? e.message : e))));
      ws.addEventListener('message', (ev) => this._onMessage(ev));
      // 浏览器关闭/导航时 tab 可能失效
      ws.addEventListener('close', () => { this.ws = null; });
      // MiniWebSocket 需要显式 connect（不同于浏览器 WebSocket 的“构造即连接”）
      ws.connect().catch((e) => reject(new Error('WebSocket 连接失败: ' + (e && e.message ? e.message : e))));
    });
  }

  _onMessage(ev) {
    let msg;
    try { msg = JSON.parse(ev.data); } catch (e) { return; }
    if (msg.id && this._pending.has(msg.id)) {
      const { resolve, reject } = this._pending.get(msg.id);
      this._pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message || 'CDP error'));
      else resolve(msg.result);
    } else if (msg.method) {
      this._events.forEach((cb) => { try { cb(msg.method, msg.params); } catch (e) {} });
    }
  }

  onEvent(cb) { this._events.push(cb); }

  send(method, params = {}) {
    if (!this.ws) return Promise.reject(new Error('未连接到 Edge'));
    const id = ++this._id;
    return new Promise((resolve, reject) => {
      this._pending.set(id, { resolve, reject });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (e) {
        this._pending.delete(id);
        reject(e);
      }
    });
  }

  // 执行 JS 并返回值（自动解包 returnByValue 结果）
  evaluate(expression) {
    return this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      .then((res) => {
        if (res && res.exceptionDetails) {
          const d = res.exceptionDetails;
          throw new Error((d.exception && d.exception.description) || d.text || '脚本执行异常');
        }
        return res && res.result ? res.result.value : undefined;
      });
  }

  // 读取视频状态：currentTime / duration / paused / cid / title
  async getVideoInfo() {
    const expr = `(function(){
      ${MAIN_VIDEO_FN}
      try {
        var v = __biliFloatFindVideo();
        if (!v) return { error: 'no-video' };
        var cid = null;
        try {
          var s = window.__INITIAL_STATE__;
          if (s) {
            if (s.videoData && s.videoData.cid) cid = s.videoData.cid;
            else if (s.epInfo && s.epInfo.cid) cid = s.epInfo.cid;
            else if (s.mediaInfo && s.mediaInfo.id) cid = s.mediaInfo.id;
          }
        } catch (e) {}
        return {
          currentTime: v.currentTime || 0,
          duration: v.duration || 0,
          paused: v.paused,
          playbackRate: v.playbackRate || 1,
          cid: cid,
          title: document.title,
          hasVideo: true,
          visible: document.visibilityState === 'visible'

        };
      } catch (e) { return { error: String(e) }; }
    })()`;
    return this.evaluate(expr);
  }

  async getCid() {
    const info = await this.getVideoInfo();
    if (info && info.cid) return info.cid;
    return null;
  }

  // 在页面上下文抓取弹幕 XML（自动带 Cookie / Referer，绕过跨域）
  async fetchDanmakuXml(cid) {
    const expr = `(async function(){
      var url = 'https://api.bilibili.com/x/v1/dm/list.so?oid=' + ${JSON.stringify(String(cid))};
      try {
        var r = await fetch(url, { credentials: 'include' });
        if (!r.ok) return 'ERR:HTTP' + r.status;
        return await r.text();
      } catch (e) { return 'ERR:' + e; }
    })()`;
    const txt = await this.evaluate(expr);
    if (typeof txt === 'string' && txt.startsWith('ERR:')) throw new Error('弹幕抓取失败: ' + txt);
    return txt;
  }

  // ---------- 画面抓取：把视频区域实时送进我们自己的悬浮窗 ----------
  // 取 video 元素在视口中的位置（CSS 像素），用于从整页截帧里裁出画面
  async getVideoRect() {
    const r = await this.evaluate(`(function(){
      ${MAIN_VIDEO_FN}
      var v = __biliFloatFindVideo();
      if (!v) return null;
      var b = v.getBoundingClientRect();
      return {
        x: b.x, y: b.y, width: b.width, height: b.height,
        vw: v.videoWidth || 0, vh: v.videoHeight || 0,
        scrollX: window.scrollX || window.pageXOffset || 0,
        scrollY: window.scrollY || window.pageYOffset || 0,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        devicePixelRatio: window.devicePixelRatio || 1
      };
    })()`);
    return r || null;
  }

  async startScreencast(opts) {
    const p = Object.assign({ format: 'jpeg', quality: 85, maxWidth: 1920, maxHeight: 1080, everyNthFrame: 1 }, opts || {});
    return this.send('Page.startScreencast', p);
  }
  async stopScreencast() { try { return await this.send('Page.stopScreencast'); } catch (e) { return null; } }
  async ackFrame(sessionId) { try { return await this.send('Page.screencastFrameAck', { sessionId }); } catch (e) { return null; } }

  async exitPip() {
    return this.evaluate(`(function(){
      if (!document.pictureInPictureElement) return { ok: true, reason: 'none' };
      if (document.exitPictureInPicture) {
        try { document.exitPictureInPicture(); return { ok: true, reason: 'exited' }; }
        catch (e) { return { ok: false, reason: String(e && e.message || e) }; }
      }
      return { ok: false, reason: 'unsupported' };
    })()`);
  }

  // 防止目标标签页被浏览器冻结/节流（后台标签页会出现 currentTime 不推进、fetch 回调不执行）
  // 只针对当前这一个标签页生效，不影响浏览器其它页面。
  async keepAlive() {
    try { await this.send('Page.enable'); } catch (e) {}
    try { await this.send('Page.setWebLifecycleState', { state: 'active' }); return true; }
    catch (e) { return false; }
  }

  // 让页面「以为自己一直有焦点」（等价 DevTools 的 Emulate a focused page）。
  // 抓帧场景下这很关键：小窗盖住 Edge / Edge 被最小化时，页面会被判定不可见，
  // 合成器随之停摆，screencast 只能拿到零星帧（表现为几秒才动一下）。
  // 开启后 rAF 与合成仍继续跑，screencast 才可能维持正常帧率。
  async setFocusEmulation(enabled) {
    try {
      await this.send('Emulation.setFocusEmulationEnabled', { enabled: !!enabled });
      return true;
    } catch (e) {
      return false;
    }
  }

  // 进入 Chrome 原生画中画。
  // 注意：不要去点 B 站播放器自己的「小窗/画中画」按钮——实测点击后 B 站会把
  // <video> 元素从页面移除，我们就彻底失去了播放控制和弹幕时间轴。
  // 正确做法：用 CDP 真实鼠标事件在视频上点一下制造用户手势，然后立刻调用
  // 原生 requestPictureInPicture()（原生 PiP 不会移除 video 元素）。
  async clickPip() {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    try { await this.send('Page.enable'); } catch (e) {}
    await this.evaluate(`(function(){ ${MAIN_VIDEO_FN} var v=__biliFloatFindVideo(); if(v){v.muted=true; try{v.play();}catch(e){}} return !!v;})()`).catch(() => {});
    await sleep(600);

    const pos = await this.evaluate(`(function(){
      ${MAIN_VIDEO_FN}
      var v=__biliFloatFindVideo(); if(!v) return null;
      var r=v.getBoundingClientRect();
      if(!r || r.width<2 || r.height<2) return null;
      return { x: r.x + r.width/2, y: r.y + r.height/2 };
    })()`);
    if (!pos) return { ok: false, reason: '找不到 video 元素' };

    const mouse = (type, buttons) => this.send('Input.dispatchMouseEvent', {
      type, x: pos.x, y: pos.y, button: 'left', clickCount: 1, buttons,
    }).catch(() => null);
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pos.x, y: pos.y, buttons: 0 }).catch(() => null);
    await sleep(200);
    await mouse('mousePressed', 1);
    await sleep(80);
    await mouse('mouseReleased', 0);

    // 手势窗口内立刻请求 PiP
    const r = await this.evaluate(`(function(){
      ${MAIN_VIDEO_FN}
      var v=__biliFloatFindVideo();
      if(!v) return 'no-video';
      if(!document.pictureInPictureEnabled) return 'disabled';
      return v.requestPictureInPicture().then(function(){ return 'ok'; }).catch(function(e){ return 'fail:'+e.name+':'+e.message; });
    })()`).catch(() => 'err');
    if (r === 'ok') {
      for (let i = 0; i < 8; i++) {
        await sleep(400);
        const inPip = await this.evaluate('!!document.pictureInPictureElement').catch(() => false);
        if (inPip) {
          // 刚才那一下点击会顺带把视频暂停（B 站点画面=暂停），这里恢复播放
          await this.evaluate(`(function(){ ${MAIN_VIDEO_FN} var v=__biliFloatFindVideo(); if(v && v.paused){ try{v.play();}catch(e){} } return 1;})()`).catch(() => {});
          return { ok: true };
        }
      }
    }
    return { ok: false, reason: '未进入画中画（' + String(r).slice(0, 120) + '）' };
  }

  async toggle() {
    await this.evaluate(`(function(){ ${MAIN_VIDEO_FN} var v=__biliFloatFindVideo(); if(!v) return; if(v.paused) v.play(); else v.pause();})()`);
  }
  async play() {
    await this.evaluate(`(function(){ ${MAIN_VIDEO_FN} var v=__biliFloatFindVideo(); if(v) v.play();})()`);
  }
  async pause() {
    await this.evaluate(`(function(){ ${MAIN_VIDEO_FN} var v=__biliFloatFindVideo(); if(v) v.pause();})()`);
  }
  async seek(delta) {
    await this.evaluate(`(function(){ ${MAIN_VIDEO_FN} var v=__biliFloatFindVideo(); if(v){ v.currentTime = Math.max(0, v.currentTime + (${Number(delta)})); }})()`);
  }
  async getCurrentTime() {
    const r = await this.evaluate(`(function(){ ${MAIN_VIDEO_FN} var v=__biliFloatFindVideo(); return v ? v.currentTime : 0;})()`);
    return typeof r === 'number' ? r : 0;
  }

  // 触发 B 站的「小窗」按钮（受信任输入，可真正弹出系统级窗口），失败则退而求其次尝试画中画
  async triggerMiniPlayer() {
    const expr = `(function(){
      var sels = [
        '.bpx-player-ctrl-btn.bpx-player-ctrl-mini',
        '.bilibili-player-video-btn-mini',
        '[data-title="小窗"]',
        '[title="小窗"]',
        '.mini-player-window'
      ];
      for (var i=0;i<sels.length;i++){ var el=document.querySelector(sels[i]); if(el){ try{el.click();}catch(e){} return 'clicked:'+sels[i]; } }
      ${MAIN_VIDEO_FN}
      var v=__biliFloatFindVideo();
      if (v && document.pictureInPictureEnabled && v.requestPictureInPicture){ try{ v.requestPictureInPicture(); return 'pip'; }catch(e){ return 'pip-fail:'+e; } }
      return 'notfound';
    })()`;
    return this.evaluate(expr);
  }

  close() {
    if (this.ws) { try { this.ws.close(); } catch (e) {} this.ws = null; }
  }
}

module.exports = { EdgeCDP };
