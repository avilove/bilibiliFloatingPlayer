// 在 offscreen document 中把 tabCapture 媒体流持续编码成 JPEG 发给主程序
let stream = null;
let video = null;
let canvas = null;
let ctx = null;
let timer = null;

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
  if (stream) {
    try { stream.getTracks().forEach((t) => t.stop()); } catch (e) {}
  }
  stream = null;
  if (video) {
    try { video.pause(); } catch (e) {}
    video.srcObject = null;
  }
  video = null;
}

async function start(msg) {
  stop();
  const maxWidth = Number(msg.maxWidth) || 1920;
  const maxHeight = Number(msg.maxHeight) || 1080;
  const fps = Math.max(5, Math.min(30, Number(msg.fps) || 15));
  const quality = Math.max(0.3, Math.min(0.95, Number(msg.quality) || 0.8));
  stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: msg.streamId,
        maxWidth,
        maxHeight,
        maxFrameRate: fps,
      },
    },
  });
  video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;
  await video.play();
  canvas = document.createElement('canvas');
  ctx = canvas.getContext('2d', { alpha: false });
  const vw = video.videoWidth || maxWidth;
  const vh = video.videoHeight || maxHeight;
  const scale = Math.min(1, maxWidth / vw, maxHeight / vh);
  canvas.width = Math.max(2, Math.round(vw * scale));
  canvas.height = Math.max(2, Math.round(vh * scale));
  const interval = Math.max(33, Math.round(1000 / fps));
  timer = setInterval(() => {
    if (!video || !canvas || !ctx || video.readyState < 2) return;
    try {
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const url = canvas.toDataURL('image/jpeg', quality);
      const data = url.slice(url.indexOf(',') + 1);
      chrome.runtime.sendMessage({ target: 'background', type: 'frame', data, width: canvas.width, height: canvas.height });
    } catch (e) {}
  }, interval);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return;
  if (msg.type === 'start') {
    start(msg).then(() => sendResponse({ ok: true })).catch((e) => sendResponse({ ok: false, error: (e && e.message) || String(e) }));
    return true;
  }
  if (msg.type === 'stop') {
    stop();
    sendResponse({ ok: true });
  }
});
