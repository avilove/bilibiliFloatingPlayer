// src/preload.js — 主进程与渲染进程（悬浮窗 / 设置窗）之间的安全桥接
const { contextBridge, ipcRenderer } = require('electron');

const api = {
  // 请求-响应
  invoke: (channel, ...args) => ipcRenderer.invoke(channel, ...args),
  // 单向发送
  send: (channel, ...args) => ipcRenderer.send(channel, ...args),
  // 订阅主进程推送
  on: (channel, cb) => {
    const listener = (e, ...args) => cb(...args);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },
};

contextBridge.exposeInMainWorld('api', api);
