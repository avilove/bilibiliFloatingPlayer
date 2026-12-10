const { spawn } = require('child_process');

class MouseHookServer {
  constructor() {
    this.child = null;
    this.buffer = '';
    this.callback = null;
    this.focusCallback = null;
    this.closing = false;
    this.errors = [];
    this.lines = [];
  }

  start(callback, focusCallback) {
    if (process.platform !== 'win32') return;
    this.callback = callback;
    this.focusCallback = focusCallback;
    if (this.child) return;
    this.closing = false;
    this.launch();
  }

  launch() {
    const script = `
$code = @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

public static class GlobalMouseHook
{
  delegate IntPtr LowLevelMouseProc(int nCode, IntPtr wParam, IntPtr lParam);
  delegate IntPtr LowLevelKeyboardProc(int nCode, IntPtr wParam, IntPtr lParam);
  delegate void WinEventDelegate(IntPtr hHook, uint eventId, IntPtr hwnd, int idObject, int idChild, uint dwEventThread, uint dwmsEventTime);

  [StructLayout(LayoutKind.Sequential)]
  struct POINT { public int X; public int Y; }

  [StructLayout(LayoutKind.Sequential)]
  struct MSLLHOOKSTRUCT
  {
    public POINT pt;
    public uint mouseData;
    public uint flags;
    public uint time;
    public IntPtr extraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct KBDLLHOOKSTRUCT
  {
    public uint vkCode;
    public uint scanCode;
    public uint flags;
    public uint time;
    public IntPtr extraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct MSG
  {
    public IntPtr hwnd;
    public uint message;
    public IntPtr wParam;
    public IntPtr lParam;
    public uint time;
    public int ptX;
    public int ptY;
  }

  [DllImport("user32.dll", SetLastError = true)]
  static extern IntPtr SetWindowsHookEx(int idHook, LowLevelMouseProc lpfn, IntPtr hMod, uint dwThreadId);

  [DllImport("user32.dll", SetLastError = true)]
  static extern IntPtr SetWindowsHookEx(int idHook, LowLevelKeyboardProc lpfn, IntPtr hMod, uint dwThreadId);

  [DllImport("user32.dll")]
  static extern short GetAsyncKeyState(int vKey);

  [DllImport("user32.dll", SetLastError = true)]
  static extern bool UnhookWindowsHookEx(IntPtr hhk);

  [DllImport("user32.dll")]
  static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  static extern IntPtr GetModuleHandle(string lpModuleName);

  [DllImport("user32.dll")]
  static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll")]
  static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

  [DllImport("user32.dll")]
  static extern IntPtr SetWinEventHook(uint eventMin, uint eventMax, IntPtr hModWinEventProc, WinEventDelegate pfnWinEventProc, uint idProcess, uint idThread, uint dwFlags);

  [return: MarshalAs(UnmanagedType.Bool)]
  [DllImport("user32.dll")]
  static extern bool GetMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);

  [DllImport("user32.dll")]
  static extern bool TranslateMessage(ref MSG lpMsg);

  [DllImport("user32.dll")]
  static extern IntPtr DispatchMessage(ref MSG lpMsg);

  static readonly LowLevelMouseProc hookProc = HookCallback;
  static readonly LowLevelKeyboardProc keyboardProc = KeyboardCallback;
  static readonly WinEventDelegate winEventProc = WinEventCallback;
  static IntPtr hook = IntPtr.Zero;
  static string lastFocus = "";

  public static int Run()
  {
    hook = SetWindowsHookEx(14, hookProc, GetModuleHandle(null), 0);
    if (hook == IntPtr.Zero)
    {
      Console.WriteLine("ERROR:" + Marshal.GetLastWin32Error());
      Console.Out.Flush();
      return 1;
    }
    var keyboardHook = SetWindowsHookEx(13, keyboardProc, GetModuleHandle(null), 0);
    if (keyboardHook == IntPtr.Zero)
    {
      Console.WriteLine("KEYERROR:" + Marshal.GetLastWin32Error());
      Console.Out.Flush();
    }
    Console.WriteLine("READY");
    Console.Out.Flush();
    SetWinEventHook(0x0003, 0x0003, IntPtr.Zero, winEventProc, 0, 0, 0);
    ReportForeground();
    var focusTimer = new Timer(_ => ReportForeground(), null, 500, 500);
    MSG msg;
    while (GetMessage(out msg, IntPtr.Zero, 0, 0))
    {
      TranslateMessage(ref msg);
      DispatchMessage(ref msg);
    }
    UnhookWindowsHookEx(hook);
    return 0;
  }

  static IntPtr HookCallback(int nCode, IntPtr wParam, IntPtr lParam)
  {
    if (nCode >= 0 && wParam.ToInt64() == 0x020B)
    {
      var data = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
      var button = (data.mouseData >> 16) & 0xffff;
      if (button == 1) { Console.WriteLine("MOUSE:Mouse4"); Console.Out.Flush(); }
      else if (button == 2) { Console.WriteLine("MOUSE:Mouse5"); Console.Out.Flush(); }
    }
    return CallNextHookEx(hook, nCode, wParam, lParam);
  }

  static IntPtr KeyboardCallback(int nCode, IntPtr wParam, IntPtr lParam)
  {
    if (nCode >= 0 && (wParam.ToInt64() == 0x0100 || wParam.ToInt64() == 0x0104))
    {
      var data = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(KBDLLHOOKSTRUCT));
      bool ctrl = (GetAsyncKeyState(0x11) & 0x8000) != 0;
      bool alt = (GetAsyncKeyState(0x12) & 0x8000) != 0;
      bool shift = (GetAsyncKeyState(0x10) & 0x8000) != 0;
      bool win = ((GetAsyncKeyState(0x5B) | GetAsyncKeyState(0x5C)) & 0x8000) != 0;
      bool numLock = (GetAsyncKeyState(0x90) & 1) != 0;
      var reportedVk = data.vkCode;
      if (!numLock)
      {
        switch (data.vkCode)
        {
          case 0x60: reportedVk = 0x24; break;
          case 0x61: reportedVk = 0x23; break;
          case 0x62: reportedVk = 0x28; break;
          case 0x63: reportedVk = 0x22; break;
          case 0x64: reportedVk = 0x25; break;
          case 0x66: reportedVk = 0x27; break;
          case 0x67: reportedVk = 0x21; break;
          case 0x68: reportedVk = 0x26; break;
        }
      }
      Console.WriteLine("KEY:" + reportedVk + "," + (ctrl ? 1 : 0) + "," + (alt ? 1 : 0) + "," + (shift ? 1 : 0) + "," + (win ? 1 : 0));
      Console.Out.Flush();
    }
    return CallNextHookEx(IntPtr.Zero, nCode, wParam, lParam);
  }

  static void ReportForeground()
  {
    try
    {
      var handle = GetForegroundWindow();
      if (handle == IntPtr.Zero) return;
      uint processId;
      GetWindowThreadProcessId(handle, out processId);
      var name = Process.GetProcessById((int)processId).ProcessName;
      if (name == lastFocus) return;
      lastFocus = name;
      Console.WriteLine("FOCUS:" + name);
      Console.Out.Flush();
    }
    catch
    {
    }
  }

  static void WinEventCallback(IntPtr hHook, uint eventId, IntPtr hwnd, int idObject, int idChild, uint dwEventThread, uint dwmsEventTime)
  {
    if (eventId == 0x0003 && idObject == 0 && idChild == 0) ReportForeground();
  }
}
'@

Add-Type -TypeDefinition $code
[GlobalMouseHook]::Run()
`;
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    this.child = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-EncodedCommand', encoded,
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });

    this.child.stdout.on('data', (chunk) => this._onData(chunk));
    this.child.stderr.on('data', (chunk) => {
      this.errors.push(chunk.toString('utf8'));
    });
    this.child.on('exit', () => {
      this.exitCode = this.child ? this.child.exitCode : null;
      this.child = null;
      if (!this.closing) setTimeout(() => this.launch(), 1500);
    });
  }

  _onData(chunk) {
    this.buffer += chunk.toString('utf8');
    let end = this.buffer.indexOf('\n');
    while (end >= 0) {
      const line = this.buffer.slice(0, end).trim();
      this.buffer = this.buffer.slice(end + 1);
      this.lines.push(line);
      if (line.startsWith('MOUSE:Mouse') && this.callback) {
        this.callback(line.slice(6));
      }
      else if (line.startsWith('FOCUS:') && this.focusCallback) {
        this.focusCallback(line.slice(6));
      }
      else if (line.startsWith('KEY:') && this.callback) {
        this.callback({ type: 'key', value: line.slice(4) });
      }
      end = this.buffer.indexOf('\n');
    }
  }

  stop() {
    this.closing = true;
    if (!this.child) return;
    try { this.child.kill(); } catch (e) {}
    this.child = null;
  }
}

module.exports = { MouseHookServer };
