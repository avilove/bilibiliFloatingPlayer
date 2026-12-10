// src/settings.js — 设置界面逻辑
(function () {
  const $ = (id) => document.getElementById(id);
  let settings = null;
  let capturing = null; // 正在捕获的快捷键动作
  let mouseCaptureBound = false;

  function setStatus(t) { $('status').textContent = t; }

  function applyFloatState(state) {
    $('btnPopout').textContent = state && state.visible ? '关闭小窗' : '打开小窗';
  }

  function eventToAccel(e) {
    const mods = [];
    if (e.ctrlKey || e.metaKey) mods.push('CommandOrControl');
    if (e.altKey) mods.push('Alt');
    if (e.shiftKey) mods.push('Shift');
    let key;
    const k = e.key;
    if (k === ' ' || k === 'Spacebar') key = 'Space';
    else if (k === 'ArrowLeft') key = 'Left';
    else if (k === 'ArrowRight') key = 'Right';
    else if (k === 'ArrowUp') key = 'Up';
    else if (k === 'ArrowDown') key = 'Down';
    else if (k === 'CapsLock') key = 'Capslock';
    else if (k && k.length === 1) key = k.toUpperCase();
    else if (k) key = k;
    else key = '';
    return mods.concat(key).join('+');
  }

  function startCapture(act, btn) {
    capturing = { act, btn };
    btn.classList.add('capturing');
    btn.textContent = '按下按键…';
    window.addEventListener('keydown', onCaptureKey, true);
  }

  function onCaptureKey(e) {
    if (!capturing) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Escape') {
      const done = capturing;
      capturing = null;
      window.removeEventListener('keydown', onCaptureKey, true);
      done.btn.classList.remove('capturing');
      done.btn.textContent = settings.hotkeys[done.act] || '点击设定';
      setStatus('已取消快捷键录制。');
      return;
    }
    const accel = eventToAccel(e);
    settings.hotkeys[capturing.act] = accel;
    capturing.btn.classList.remove('capturing');
    capturing.btn.textContent = accel;
    window.removeEventListener('keydown', onCaptureKey, true);
    const done = capturing; capturing = null;
    save();
    window.api.send('apply-hotkeys', settings.hotkeys);
    setStatus('已更新快捷键：' + done.act + ' = ' + accel);
  }

  function onCaptureMouseButton(button) {
    if (!capturing || (button !== 'Mouse4' && button !== 'Mouse5')) return;
    window.removeEventListener('keydown', onCaptureKey, true);
    const accel = button;
    settings.hotkeys[capturing.act] = accel;
    capturing.btn.classList.remove('capturing');
    capturing.btn.textContent = accel;
    const done = capturing;
    capturing = null;
    save();
    window.api.send('apply-hotkeys', settings.hotkeys);
    setStatus('已更新快捷键：' + done.act + ' = ' + accel);
  }

  function save() {
    settings.keyword = $('keyword').value;
    settings.targetApps = $('targetApps').value.split('\n').map((s) => s.trim().toLowerCase()).filter(Boolean);
    settings.yieldHotkeysInBrowser = $('yieldHotkeys').checked;
    settings.danmaku.show = $('dmShow').checked;
    settings.danmaku.fontSize = +$('dmFont').value;
    settings.danmaku.opacity = +$('dmOpacity').value / 100;
    settings.danmaku.speed = +$('dmSpeed').value / 100;
    settings.danmaku.area = +$('dmArea').value / 100;
    settings.danmaku.forceColor = $('dmColorForce').checked;
    settings.danmaku.color = $('dmColor').value;
    settings.edgeProfileMode = $('edgeMode').value || 'extension';
    settings.videoMode = $('videoMode').value || 'pip';
    settings.frameQuality = $('frameQuality').value || 'smooth';
    window.api.send('save-settings', settings);
  }

  function applyStyle() {
    const s = settings.danmaku;
    const style = {
      show: s.show,
      fontSize: s.fontSize,
      opacity: s.opacity,
      speed: s.speed,
      area: s.area,
      color: s.forceColor ? s.color : null,
    };
    window.api.send('danmaku:style', style);
  }

  function loadUI() {
    $('keyword').value = settings.keyword || '';
    $('targetApps').value = (settings.targetApps || []).join('\n');
    $('yieldHotkeys').checked = settings.yieldHotkeysInBrowser !== false;
    const hk = settings.hotkeys || {};
    document.querySelectorAll('.hk button').forEach((btn) => {
      const act = btn.getAttribute('data-act');
      btn.textContent = hk[act] || '点击设定';
      btn.onclick = () => startCapture(act, btn);
    });
    const d = settings.danmaku;
    $('dmShow').checked = d.show !== false;
    $('dmFont').value = d.fontSize || 26; $('dmFontV').textContent = d.fontSize || 26;
    $('dmOpacity').value = Math.round((d.opacity ?? 1) * 100); $('dmOpacityV').textContent = $('dmOpacity').value;
    $('dmSpeed').value = Math.round((d.speed ?? 1) * 100); $('dmSpeedV').textContent = (d.speed ?? 1).toFixed(1);
    $('dmArea').value = Math.round((d.area ?? 1) * 100); $('dmAreaV').textContent = $('dmArea').value;
    $('dmColorForce').checked = !!d.forceColor;
    $('dmColor').value = d.color || '#ffffff';
    $('edgeMode').value = settings.edgeProfileMode || 'extension';
    $('videoMode').value = settings.videoMode || 'pip';
    $('frameQuality').value = settings.frameQuality || 'smooth';
  }

  // 滑块实时反馈
  ['dmFont', 'dmOpacity', 'dmSpeed', 'dmArea'].forEach((id) => {
    $(id).addEventListener('input', () => {
      $('dmFontV').textContent = $('dmFont').value;
      $('dmOpacityV').textContent = $('dmOpacity').value;
      $('dmSpeedV').textContent = (+$('dmSpeed').value / 100).toFixed(1);
      $('dmAreaV').textContent = $('dmArea').value;
      save(); applyStyle();
    });
  });
  $('dmShow').addEventListener('change', () => { save(); applyStyle(); });
  $('dmColorForce').addEventListener('change', () => { save(); applyStyle(); });
  $('dmColor').addEventListener('input', () => { save(); applyStyle(); });
  $('keyword').addEventListener('change', save);
  $('targetApps').addEventListener('change', save);
  $('yieldHotkeys').addEventListener('change', save);
  $('edgeMode').addEventListener('change', save);
  $('videoMode').addEventListener('change', save);
  $('frameQuality').addEventListener('change', save);

  async function launchEdge(mode) {
    setStatus('正在打开 Edge（' + mode + '）…');
    try {
      const r = await window.api.invoke('launch-edge', mode);
      setStatus(r && r.msg ? r.msg : JSON.stringify(r));
    } catch (e) { setStatus('启动失败：' + e.message); }
  }
    $('btnEdgeDefault').onclick = () => launchEdge('extension');
  $('btnEdgeIsolated').onclick = () => launchEdge('isolated');

  $('btnConnect').onclick = async () => {
    setStatus('正在连接 Edge…');
    try { const r = await window.api.invoke('connect'); setStatus(r && r.msg ? r.msg : JSON.stringify(r)); }
    catch (e) { setStatus('连接失败：' + e.message); }
  };
  $('btnPopout').onclick = async () => {
    const closing = $('btnPopout').textContent === '关闭小窗';
    setStatus(closing ? '正在关闭小窗…' : '正在打开小窗…');
    try {
      const r = await window.api.invoke('toggle-float');
      applyFloatState(r);
      setStatus(r && r.msg ? r.msg : JSON.stringify(r));
    } catch (e) { setStatus((closing ? '关闭失败：' : '打开失败：') + e.message); }
  };

  window.api.on('status', (s) => {
    if (s && s.text) setStatus(s.text);
  });
  window.api.on('float:state', applyFloatState);
  if (!mouseCaptureBound) {
    window.api.on('hotkey:mouse', onCaptureMouseButton);
    mouseCaptureBound = true;
  }

  (async () => {
    try { settings = await window.api.invoke('get-settings'); }
    catch (e) { settings = defaultSettings(); }
    loadUI();
    applyFloatState(await window.api.invoke('get-float-state'));
    setStatus('已加载设置。推荐在默认 Edge 加载 extension 文件夹，打开 B 站视频后点「连接 Edge」。');
  })();

  function defaultSettings() {
    return {
      hotkeys: { toggle: 'Capslock', back: 'Left', forward: 'Right', popout: 'F9' },
      keyword: '',
      targetApps: [],
      edgeProfileMode: 'extension',
      videoMode: 'pip',
      danmaku: { show: true, fontSize: 26, opacity: 1, speed: 1, area: 1, forceColor: false, color: '#ffffff' },
    };
  }
})();
