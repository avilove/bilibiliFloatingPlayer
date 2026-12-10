// src/pip-track.js
// 追踪 Edge 原生画中画（PiP）窗口的屏幕矩形，让弹幕浮层吸附其上并跟随移动/缩放。
// 零原生依赖：用常驻 PowerShell 子进程 + P/Invoke 枚举窗口，矩形变化时输出一行 "x,y,w,h"（物理像素），
// PiP 关闭时输出 "none"。主进程负责 DPI 换算（物理像素 -> DIP）。
// 识别规则：msedge 进程 + 可见 + WS_EX_TOOLWINDOW + 无 owner + 尺寸 >= 120x90。

const { spawn } = require('child_process');

const PS_CODE = [
  'Add-Type -TypeDefinition @\'',
  'using System;',
  'using System.Runtime.InteropServices;',
  'using System.Diagnostics;',
  'public class PipFind {',
  '  public delegate bool EnumProc(IntPtr h, IntPtr lp);',
  '  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);',
  '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);',
  '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);',
  '  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);',
  '  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int i);',
  '  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);',
  '  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();',
  '  public struct RECT { public int L; public int T; public int R; public int B; }',
  '  public static string Find() {',
  '    SetProcessDPIAware();',
  '    string best = "";',
  '    long bestArea = 0;',
  '    EnumWindows(delegate(IntPtr h, IntPtr lp) {',
  '      if (!IsWindowVisible(h)) return true;',
  '      uint pid; GetWindowThreadProcessId(h, out pid);',
  '      try {',
  '        Process p = Process.GetProcessById((int)pid);',
  '        if (!p.ProcessName.Equals("msedge", StringComparison.OrdinalIgnoreCase)) return true;',
  '      } catch { return true; }',
  '      int ex = GetWindowLong(h, -20);',
  '      if ((ex & 0x80) == 0) return true;',
  '      if (GetWindow(h, 4) != IntPtr.Zero) return true;',
  '      RECT r; GetWindowRect(h, out r);',
  '      int w = r.R - r.L; int hh = r.B - r.T;',
  '      if (w < 120 || hh < 90) return true;',
  '      long area = (long)w * hh;',
  '      if (area > bestArea) { bestArea = area; best = r.L + "," + r.T + "," + w + "," + hh; }',
  '      return true;',
  '    }, IntPtr.Zero);',
  '    return best;',
  '  }',
  '  public static void Loop() {',
  '    string last = "";',
  '    while (true) {',
  '      string s = Find();',
  '      if (s != last) { Console.Out.WriteLine(s == "" ? "none" : s); Console.Out.Flush(); last = s; }',
  '      System.Threading.Thread.Sleep(400);',
  '    }',
  '  }',
  '}',
  '\'@ -ErrorAction SilentlyContinue',
  '[PipFind]::Loop()',
].join('\n');

let child = null;
let onRect = null;
let lastSent = ''; // 最近一次上报的矩形（或 'none'），用于 start() 时立即重放

function start(callback) {
  onRect = callback;
  if (child) {
    // 已在追踪：换上新的回调，并立即重放当前矩形，保证第二次弹出也能吸附
    if (lastSent && onRect) {
      try { onRect(lastSent); } catch (e) {}
    }
    return;
  }
  try {
    child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', PS_CODE], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) {
          lastSent = line;
          if (onRect) {
            try { onRect(line); } catch (e) { /* 单次回调异常不影响追踪 */ }
          }
        }
      }
    });
    child.on('exit', () => { child = null; lastSent = ''; });
  } catch (e) {
    child = null;
  }
}

function stop() {
  if (child) {
    try { child.kill(); } catch (e) {}
    child = null;
  }
  lastSent = '';
}

module.exports = { start, stop };
