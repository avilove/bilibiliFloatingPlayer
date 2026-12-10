// src/win-foreground.js
// 读取当前前台窗口所属进程名（如 GenshinImpact）。用于「快捷键仅在指定程序前台时生效」。
// 采用 PowerShell 内联 C# 实现，零原生依赖，规避 Electron 原生模块 ABI / 符号链接权限问题。
// 失败时返回 ''（上层据此关闭门控，快捷键始终生效）。

const { spawnSync } = require('child_process');

const PS_CODE = [
  'Add-Type -TypeDefinition @\\\'',
  'using System; using System.Runtime.InteropServices; using System.Diagnostics;',
  'public class FG {',
  '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
  '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);',
  '  public static string Get(){',
  '    IntPtr h = GetForegroundWindow(); if (h == IntPtr.Zero) return "";',
  '    uint pid; GetWindowThreadProcessId(h, out pid);',
  '    try { return Process.GetProcessById((int)pid).ProcessName; } catch { return ""; }',
  '  }',
  '}',
  '\\\'@ -ErrorAction SilentlyContinue',
  '[FG]::Get()',
].join('\n');

let cache = { name: '', t: 0 };

module.exports.getForegroundExe = function () {
  try {
    const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', PS_CODE], {
      windowsHide: true,
      maxBuffer: 4096,
      timeout: 1500,
    });
    if (r.status !== 0) return '';
    const name = (r.stdout || '').toString().trim().toLowerCase();
    // 返回去掉 .exe 的进程名，便于与设置中的 "xxx.exe" 比对
    return name.replace(/\.exe$/, '');
  } catch (e) {
    return '';
  }
};
