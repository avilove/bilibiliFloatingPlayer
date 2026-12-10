// src/float.js — 悬浮窗渲染逻辑
(function () {
  const stage = document.getElementById('stage');
  const renderer = new DanmakuRenderer(stage);
  const connDot = document.getElementById('conn-dot');
  const titleEl = document.getElementById('title');
  const timeEl = document.getElementById('time');
  const btnToggle = document.getElementById('btn-toggle');

  function fmt(s) {
    s = Math.max(0, Math.floor(s || 0));
    const m = Math.floor(s / 60);
    const ss = s % 60;
    return (m < 10 ? '0' : '') + m + ':' + (ss < 10 ? '0' : '') + ss;
  }

  // ---------- 视频画面：把整页截帧裁出 video 区域 ----------
  const img = document.getElementById('screen');
  const hint = document.getElementById('screenHint');
  const layer = document.getElementById('videolayer');
  let rect = null;   // video 在页面视口中的位置（CSS 像素）
  let gotFrame = false;
  let aspectRatio = 16 / 9;
  let videoOnly = false; // 主进程直接截 video 区域时，图片铺满小窗即可，无需坐标换算
  let frameW = 0, frameH = 0; // 整帧图在页面坐标中的逻辑尺寸（来自 screencast metadata）

  let lastLayoutKey = '';
  let lastLayoutDiagAt = 0;

  function fillVideoOnly() {
    if (!img) return;
    if (lastLayoutKey === 'video-only') return;
    lastLayoutKey = 'video-only';
    img.style.width = '100%';
    img.style.height = '100%';
    img.style.objectFit = 'cover';
    img.style.objectPosition = 'center center';
    img.style.transform = 'none';
    if (Date.now() - lastLayoutDiagAt > 1000) {
      lastLayoutDiagAt = Date.now();
      const br = img.getBoundingClientRect();
      window.api.send('render-diag', { cw: layer.clientWidth, ch: layer.clientHeight, rw: 0, rh: 0, k: 1, ox: 0, oy: 0, videoOnly: true,
        style: img.style.cssText, box: [Math.round(br.left), Math.round(br.top), Math.round(br.width), Math.round(br.height)],
        dpr: window.devicePixelRatio, iw: window.innerWidth, ih: window.innerHeight, srcLen: (img.src || '').length });
    }
  }

  function layout() {
    if (!img) return;
    if (videoOnly) { fillVideoOnly(); return; }
    if (!rect || !rect.width || !rect.height) return;
    const cw = layer.clientWidth || window.innerWidth;
    const ch = layer.clientHeight || window.innerHeight;
    if (!cw || !ch) return;
    // 抓帧图是「设备像素」：一帧 1699px 宽代表的是 Edge 侧 1699 个物理像素。
    // 若直接把它当 CSS 像素摆放，Electron 会再按 devicePixelRatio 放大一次
    // （150% 缩放即 1.5 倍），画面必然发虚。所以先按 d 折算成
    // 「1 源像素 = 1 屏幕物理像素」的 CSS 尺寸，再算覆盖缩放。
    const d = window.devicePixelRatio || 1;
    // 圆整到整像素：video 区域每 1.5 秒轮询一次，小数级抖动不应触发重新布局
    const rx = Math.round(rect.x);
    const ry = Math.round(rect.y);
    const rw = Math.round(rect.width);
    const rh = Math.round(rect.height);
    if (!rw || !rh) return;
    // 整帧抓图代表整个页面视口。screencast 的 deviceWidth 是「CSS 尺寸」，
    // 真实 JPEG 是「CSS × 设备缩放」，且被 maxWidth 压缩后两者并不相等；
    // 所以一律以图片自身像素为准，否则裁切位置与放大倍数都会算错。
    const vw = Math.round(rect.viewportWidth || cw);
    const vh = Math.round(rect.viewportHeight || ch);
    if (!vw || !vh) return;
    const sourceW = Math.round(img.naturalWidth || frameW || vw);
    const sourceH = Math.round(img.naturalHeight || frameH || vh);
    if (!sourceW || !sourceH) return;
    const sx = sourceW / vw;
    const sy = sourceH / vh;
    const fx = rx * sx;
    const fy = ry * sy;
    const fw = rw * sx;
    const fh = rh * sy;
    // fw/fh = 视频区在帧图里真正拥有的像素数。
    // k 让这块像素正好铺满窗口的物理像素（cover），k > 1 才意味着在放大（发虚）。
    const k = Math.max((cw * d) / fw, (ch * d) / fh);
    // 平移：让 video 区域居中显示（除以 d 把帧图像素换算回 CSS 像素）
    const ox = Math.round((cw - (fw * k) / d) / 2 - ((fx * k) / d));
    const oy = Math.round((ch - (fh * k) / d) / 2 - ((fy * k) / d));
    const key = [cw, ch, rx, ry, rw, rh, sourceW, sourceH, d, Math.round(k * 1000)].join(',');
    if (key === lastLayoutKey) return;
    lastLayoutKey = key;
    // 固定图片的逻辑尺寸，只用 transform 缩放/平移：避免每帧改 width/height 触发重排
    img.style.width = (sourceW / d) + 'px';
    img.style.height = (sourceH / d) + 'px';
    img.style.objectFit = 'fill';
    img.style.transform = 'translate(' + ox + 'px,' + oy + 'px) scale(' + k + ')';
    if (Date.now() - lastLayoutDiagAt > 1000) {
      lastLayoutDiagAt = Date.now();
      const br = img.getBoundingClientRect();
      window.api.send('render-diag', { cw: cw, ch: ch, rw: rw, rh: rh, k: Math.round(k * 1000) / 1000, ox: ox, oy: oy, videoOnly: false,
        style: img.style.cssText, box: [Math.round(br.left), Math.round(br.top), Math.round(br.width), Math.round(br.height)],
        dpr: window.devicePixelRatio, iw: window.innerWidth, ih: window.innerHeight, srcLen: (img.src || '').length });
    }
  }

  window.api.on('video:rect', (r) => {
    if (!r) return;
    rect = r;
    const aspect = (r.vw && r.vh ? r.vw / r.vh : r.width / r.height);
    if (Number.isFinite(aspect) && aspect > 0) aspectRatio = aspect;
    layout();
  });

  window.api.on('video:cast-blank', (blank) => {
    if (!hint) return;
    if (blank) {
      hint.textContent = 'Edge 当前未渲染画面，画面已暂停（可用 PiP 模式后台播放）';
      hint.style.display = '';
    } else if (gotFrame) {
      hint.style.display = 'none';
    }
  });

  window.api.on('video:cast-hint', (text) => {
    if (!hint) return;
    if (!text) { hint.style.display = 'none'; return; }
    hint.textContent = text;
    hint.style.display = '';
  });

  window.api.on('video:frame', (f) => {
    if (!f || !f.data) return;
    // 只保留最新一帧：解码跟不上时，宁可丢掉中间帧，也不要让 IPC 队列堆积。
    // 堆积的表现就是画面延迟越来越大、几秒才动一下。
    pendingFrame = f;
    if (!frameBusy) pumpFrames();
  });

  let pendingFrame = null;
  let frameBusy = false;
  let frameToken = 0;
  let frameUnlockTimer = null;

  function releaseFrame(token) {
    // 超时兜底先解锁、之后旧图的 onload 才到：token 不匹配就忽略，
    // 否则会把「新一帧」的锁误释放，导致多帧并发解码。
    if (token != null && token !== frameToken) return;
    clearTimeout(frameUnlockTimer);
    frameBusy = false;
    if (pendingFrame) pumpFrames();
  }

  function pumpFrames() {
    if (frameBusy || !pendingFrame) return;
    const f = pendingFrame;
    pendingFrame = null;
    frameBusy = true;
    const token = ++frameToken;
    applyFrame(f);
    // 正常路径由 img.onload 解锁；解码失败或异常时用超时兜底，避免永久卡死
    clearTimeout(frameUnlockTimer);
    frameUnlockTimer = setTimeout(() => releaseFrame(token), 200);
  }

  // onload 是解码完成的信号：这时 naturalWidth/naturalHeight 才可信
  img.onload = () => { layout(); releaseFrame(frameToken); };
  img.onerror = () => releaseFrame(frameToken);

  function applyFrame(f) {
    img.src = 'data:image/jpeg;base64,' + f.data;
    const nextVideoOnly = !!(f.meta && f.meta.videoOnly);
    if (nextVideoOnly !== videoOnly) {
      videoOnly = nextVideoOnly;
      lastLayoutKey = '';
    }
    if (videoOnly) {
      fillVideoOnly();
    } else if (f.meta && f.meta.deviceWidth) {
      const w = Math.round(f.meta.deviceWidth);
      const h = Math.round(f.meta.deviceHeight || 0);
      if (w !== frameW || h !== frameH) { frameW = w; frameH = h; lastLayoutKey = ''; }
      layout();
    } else {
      layout();
    }
    if (!gotFrame) {
      gotFrame = true;
      if (hint) hint.style.display = 'none';
    }
  }

  window.addEventListener('resize', layout);

  // 主进程推送弹幕数据（XML 文本）
  let stateCid = null; // video:state 中当前 part 的 cid
  let dataCid = null;  // 已加载弹幕对应的 cid
  window.api.on('danmaku:data', (payload) => {
    try {
      const cid = payload && typeof payload === 'object' ? payload.cid : null;
      const xml = payload && typeof payload === 'object' ? payload.xml : payload;
      // 是否过期由主进程按请求 cid 判定；data 可能先于同 part 的 state 到达，这里一律接受
      dataCid = cid;
      renderer.setList(DanmakuParser.parseDanmaku(xml));
    } catch (e) { console.error('解析弹幕失败', e); }
  });

  // 主进程推送样式
  window.api.on('danmaku:style', (style) => {
    renderer.setStyle(style);
    syncDanmakuPanel(style);
  });

  // 主进程推送视频状态（驱动弹幕时间轴 + UI）
  window.api.on('video:state', (st) => {
    if (!st) return;
    const cid = st.cid || null;
    if (cid !== stateCid) {
      stateCid = cid;
      // part 已切换但新弹幕还没到：立刻清掉旧 part 残留
      // （居中/置顶弹幕静止停留数秒，不立即清空就会看到上一个 part 的居中弹幕）
      if (cid !== dataCid) renderer.setList([]);
    }
    renderer.sync(st.currentTime || 0, !!st.paused, st.playbackRate || 1);
    btnToggle.textContent = st.paused ? '播放' : '暂停';
    timeEl.textContent = fmt(st.currentTime);
    titleEl.textContent = st.title || '弹幕小窗';
  });

  window.api.on('status', (s) => {
    connDot.style.background = s && s.connected ? '#4be08a' : '#e0554b';
  });

  // 控制按钮
  document.getElementById('btn-toggle').onclick = () => window.api.send('control', { action: 'toggle' });
  document.getElementById('btn-back').onclick = () => window.api.send('control', { action: 'back' });
  document.getElementById('btn-forward').onclick = () => window.api.send('control', { action: 'forward' });
  document.getElementById('btn-hide').onclick = () => window.api.send('float-hide');
  document.getElementById('btn-close').onclick = () => window.api.send('float-hide');

  const dmPanel = document.getElementById('dmpanel');
  const dmInputs = {
    area: document.getElementById('dm-area'),
    fontSize: document.getElementById('dm-font'),
    speed: document.getElementById('dm-speed'),
    opacity: document.getElementById('dm-opacity'),
  };
  const dmLabels = {
    area: document.getElementById('dm-area-v'),
    fontSize: document.getElementById('dm-font-v'),
    speed: document.getElementById('dm-speed-v'),
    opacity: document.getElementById('dm-opacity-v'),
  };

  function speedLabel(value) {
    if (value <= 0.5) return '很慢';
    if (value <= 0.8) return '慢';
    if (value <= 1.2) return '适中';
    if (value <= 2) return '快';
    return '很快';
  }

  function updateDanmakuLabels(style) {
    dmLabels.area.textContent = Math.round((style.area ?? 1) * 100) + '%';
    dmLabels.fontSize.textContent = Math.round(style.fontSize ?? 26);
    dmLabels.speed.textContent = speedLabel(style.speed ?? 1);
    dmLabels.opacity.textContent = Math.round((style.opacity ?? 1) * 100) + '%';
  }

  function syncDanmakuPanel(style) {
    dmInputs.area.value = Math.round((style.area ?? 1) * 100);
    dmInputs.fontSize.value = Math.round(style.fontSize ?? 26);
    dmInputs.speed.value = Math.round((style.speed ?? 1) * 100);
    dmInputs.opacity.value = Math.round((style.opacity ?? 1) * 100);
    updateDanmakuLabels(style);
  }

  ['area', 'fontSize', 'speed', 'opacity'].forEach((key) => {
    dmInputs[key].addEventListener('input', () => {
      const style = {
        area: +dmInputs.area.value / 100,
        fontSize: +dmInputs.fontSize.value,
        speed: +dmInputs.speed.value / 100,
        opacity: +dmInputs.opacity.value / 100,
      };
      updateDanmakuLabels(style);
      window.api.send('danmaku:style', style);
    });
  });

  document.getElementById('btn-dm-settings').onclick = () => {
    dmPanel.classList.toggle('open');
  };
  document.getElementById('dm-close').onclick = () => {
    dmPanel.classList.remove('open');
  };

  // 右下角缩放
  const grip = document.getElementById('grip');
  let rs = null;
  grip.addEventListener('pointerdown', (e) => {
    rs = { x: e.clientX, y: e.clientY, w: window.innerWidth, h: window.innerHeight };
    try { grip.setPointerCapture(e.pointerId); } catch (err) {}
    e.preventDefault();
  });
  grip.addEventListener('lostpointercapture', () => { rs = null; });
  window.addEventListener('pointermove', (e) => {
    if (!rs) return;
    let w = Math.max(240, rs.w + (e.clientX - rs.x));
    let h = Math.round(w / aspectRatio);
    if (h < 160) {
      h = 160;
      w = Math.round(160 * aspectRatio);
    }
    window.api.send('float-resize', { w: Math.round(w), h: Math.round(h) });
  });
  window.addEventListener('pointerup', () => { rs = null; });
  window.addEventListener('blur', () => { rs = null; });

  // 告知主进程：浮窗已就绪，可推送初始样式
  window.api.send('float-ready');

  document.body.addEventListener('mouseenter', () => {
    document.body.classList.remove('chrome-hidden');
  });
  document.body.addEventListener('mouseleave', () => {
    document.body.classList.add('chrome-hidden');
  });
})();
