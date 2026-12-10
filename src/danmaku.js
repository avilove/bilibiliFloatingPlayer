// src/danmaku.js  （在悬浮窗渲染进程中运行，普通脚本，不依赖模块系统）
// 解析 B 站 list.so 弹幕 XML，并在悬浮窗中按时间轴渲染滚动/顶部/底部弹幕。

// 解析 <d p="time,mode,fontsize,color,sendtime,pool,userhash,dmid">内容</d>
function parseDanmaku(xmlText) {
  const list = [];
  if (!xmlText) return list;
  const doc = new DOMParser().parseFromString(xmlText, 'text/xml');
  const ds = doc.getElementsByTagName('d');
  for (let i = 0; i < ds.length; i++) {
    const d = ds[i];
    const p = d.getAttribute('p');
    if (!p) continue;
    const parts = p.split(',');
    const time = parseFloat(parts[0]);
    const mode = parseInt(parts[1], 10); // 1滚动 4底部 5顶部 6逆向 7高级 8代码
    // 注意 p 的字段顺序是：时间,模式,字号,颜色,发送时间,池,用户hash,弹幕ID
    // 取错下标会让所有弹幕变成同一个颜色（曾经踩过的坑）
    const fontSize = parseInt(parts[2], 10);
    const color = parseInt(parts[3], 10); // 0xRRGGBB
    if (mode === 7 || mode === 8) continue; // 高级/代码弹幕无法还原，跳过
    const text = (d.textContent || '').trim();
    if (!text) continue;
    list.push({
      time: isNaN(time) ? 0 : time,
      mode: isNaN(mode) ? 1 : mode,
      fontSize: isNaN(fontSize) ? 25 : fontSize,
      color: isNaN(color) ? 0xffffff : color,
      text,
    });
  }
  list.sort((a, b) => a.time - b.time);
  return list;
}

function colorToCss(c) {
  return '#' + ('000000' + (c >>> 0).toString(16)).slice(-6);
}

class DanmakuRenderer {
  constructor(stageEl) {
    this.stage = stageEl; // 弹幕容器 DOM
    this.list = [];
    this.pointer = 0;
    this.lastTime = -1;
    this.renderTime = 0;
    this.paused = true;
    this.playbackRate = 1;
    this.active = [];
    this.style = { fontSize: 26, opacity: 1, speed: 1, color: null, area: 1, show: true };
    this._raf = null;
  }

  setList(list) {
    this.list = list || [];
    this.pointer = 0;
    this.lastTime = -1; // -1 表示还不知道当前时间，首次 sync 会先对齐指针
    this.clear();
  }

  setStyle(s) {
    Object.assign(this.style, s || {});
    this.stage.style.opacity = this.style.show ? this.style.opacity : 0;
  }

  clear() {
    if (this.stage) this.stage.innerHTML = '';
    this.lanes = [];
    this.active = [];
  }

  // 把指针直接挪到 time 对应的位置，不补发历史弹幕
  // （首次加载或快进/快退后必须调用，否则会把整段历史一次性全喷到屏幕上）
  seekTo(time) {
    if (!this.list.length) { this.pointer = 0; this.lastTime = time; this.renderTime = time; return; }
    let lo = 0, hi = this.list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.list[mid].time <= time) lo = mid + 1; else hi = mid;
    }
    this.pointer = lo;
    this.lastTime = time;
    this.renderTime = time;
    this.clear();
  }

  // 根据当前视频时间驱动弹幕出现；time 秒
  sync(time, paused = this.paused, playbackRate = this.playbackRate) {
    if (!this.list.length) return;
    if (this.lastTime < 0) { this.seekTo(time); return; }
    this.paused = !!paused;
    this.playbackRate = Number(playbackRate) > 0 ? Number(playbackRate) : 1;
    if (time < this.lastTime - 0.05 || time - this.lastTime > 0.6) {
      // 回退或大跳（快进/快退/切 P）：不补历史弹幕，直接对齐到新位置
      this.seekTo(time);
      return;
    }
    this.lastTime = time;
    this.renderTime = time;
    while (this.pointer < this.list.length && this.list[this.pointer].time <= time) {
      this._spawn(this.list[this.pointer]);
      this.pointer++;
    }
    this._ensureLoop();
  }

  _spawn(item) {
    if (!this.style.show) return;
    const el = document.createElement('div');
    el.className = 'dm';
    el.textContent = item.text;
    const fs = this.style.fontSize;
    el.style.fontSize = fs + 'px';
    el.style.opacity = String(this.style.opacity);
    el.style.color = this.style.color ? this.style.color : colorToCss(item.color);
    el.style.fontWeight = '700';
    el.style.whiteSpace = 'nowrap';
    el.style.position = 'absolute';
    el.style.left = '0';
    el.style.top = '0';
    el.style.willChange = 'transform';
    el.style.textShadow = '0 0 2px rgba(0,0,0,0.9), 1px 1px 2px rgba(0,0,0,0.8)';
    this.stage.appendChild(el);

    const w = el.offsetWidth;
    const h = this.stage.clientHeight || 200;
    const laneH = fs + 8;
    const laneCount = Math.max(1, Math.floor((h * (this.style.area || 1)) / laneH));

    const stageW = this.stage.clientWidth || 400;
    let lane;
    if (item.mode === 4) {
      lane = this._pickLaneBottom(laneCount);
      el.style.top = (h - (lane + 1) * laneH) + 'px';
    } else if (item.mode === 5) {
      lane = this._pickLaneTop(laneCount);
      el.style.top = (lane * laneH) + 'px';
    } else {
      lane = this._pickLaneScroll(laneCount);
      el.style.top = (lane * laneH) + 'px';
    }
    el.style.left = (stageW - w) / 2 + 'px';

    const reverse = item.mode === 6;
    const startX = reverse ? 0 : stageW;
    const endX = reverse ? -w : stageW;
    const duration = item.mode === 4 || item.mode === 5
      ? 4
      : Math.max(4, 12 / (this.style.speed || 1));
    const active = {
      el,
      mode: item.mode,
      bornTime: this.renderTime,
      duration,
      startX,
      endX,
    };
    this.active.push(active);
    if (item.mode !== 4 && item.mode !== 5) {
      el.style.transform = `translateX(${startX}px)`;
    }
    this._ensureLoop();
  }

  _ensureLoop() {
    if (this._raf) return;
    const step = () => {
      this._raf = null;
      if (this.lastTime < 0) return;
      const now = performance.now();
      if (this._lastWall == null) this._lastWall = now;
      const delta = Math.min(0.25, Math.max(0, (now - this._lastWall) / 1000));
      this._lastWall = now;
      if (!this.paused) this.renderTime += delta * this.playbackRate;
      if (!this.active.length) return;
      this.active = this.active.filter((dm) => {
        const age = this.renderTime - dm.bornTime;
        if (age >= dm.duration) {
          if (dm.el.parentNode) dm.el.parentNode.removeChild(dm.el);
          return false;
        }
        if (dm.mode !== 4 && dm.mode !== 5) {
          const progress = Math.min(1, Math.max(0, age / dm.duration));
          dm.el.style.transform = `translateX(${dm.startX + (dm.endX - dm.startX) * progress}px)`;
        }
        return true;
      });
      if (this.active.length) this._raf = requestAnimationFrame(step);
    };
    this._raf = requestAnimationFrame(step);
  }

  _pickLaneScroll(count, w) {
    // 简单轮询分配，避免同一轨道过于密集
    this._scrollTop = (this._scrollTop == null ? 0 : this._scrollTop + 1) % count;
    return this._scrollTop;
  }
  _pickLaneTop(count) { this._top = (this._top == null ? 0 : this._top + 1) % Math.max(1, Math.floor(count / 2)); return this._top; }
  _pickLaneBottom(count) { this._bot = (this._bot == null ? 0 : this._bot + 1) % Math.max(1, Math.floor(count / 2)); return this._bot; }
}

window.DanmakuParser = { parseDanmaku };
window.DanmakuRenderer = DanmakuRenderer;
