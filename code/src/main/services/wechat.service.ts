import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile, execFileSync, spawn } from 'node:child_process'

/** 生成分享到微信的文本：标题 + 正文（去掉首尾空白，保留段落换行） */
export function buildWechatShareText(title: string | undefined, content: string): string {
  const body = String(content ?? '').replace(/\r\n/g, '\n').trim()
  const t = String(title ?? '').trim()
  return t ? `${t}\n\n${body}` : body
}

function registryDefault(key: string): string | undefined {
  if (process.platform !== 'win32') return undefined
  try {
    const out = execFileSync('reg', ['query', key, '/ve'], { encoding: 'utf8', timeout: 1200, stdio: ['ignore', 'pipe', 'ignore'] })
    const line = out.split(/\r?\n/).find((l) => /REG_(?:EXPAND_)?SZ/.test(l))
    if (!line) return undefined
    const m = line.match(/REG_(?:EXPAND_)?SZ\s+(.+)$/)
    return m ? m[1].trim().replace(/^"|"$/g, '') : undefined
  } catch {
    return undefined
  }
}

/** 查找本机微信可执行文件（兼容微信 3.x WeChat.exe 与 4.x Weixin.exe） */
export function findWeChatExecutable(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const candidates: string[] = []
  if (env.ProgramFiles) {
    candidates.push(path.join(env.ProgramFiles, 'Tencent', 'Weixin', 'Weixin.exe'))
    candidates.push(path.join(env.ProgramFiles, 'Tencent', 'WeChat', 'WeChat.exe'))
  }
  if (env['ProgramFiles(x86)']) {
    candidates.push(path.join(env['ProgramFiles(x86)'], 'Tencent', 'Weixin', 'Weixin.exe'))
    candidates.push(path.join(env['ProgramFiles(x86)'], 'Tencent', 'WeChat', 'WeChat.exe'))
  }
  if (env.LOCALAPPDATA) {
    candidates.push(path.join(env.LOCALAPPDATA, 'Programs', 'Weixin', 'Weixin.exe'))
    candidates.push(path.join(env.LOCALAPPDATA, 'Programs', 'WeChat', 'WeChat.exe'))
  }
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c
  }
  for (const exe of ['Weixin.exe', 'WeChat.exe']) {
    const reg =
      registryDefault(`HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}`) ||
      registryDefault(`HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}`) ||
      registryDefault(`HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}`)
    if (reg && fs.existsSync(reg)) return reg
  }
  if (process.platform === 'win32') {
    for (const cmd of ['Weixin.exe', 'WeChat.exe']) {
      try {
        const out = execFileSync('where', [cmd], { encoding: 'utf8', timeout: 1200, stdio: ['ignore', 'pipe', 'ignore'] })
        const first = out.split(/\r?\n/).map((s) => s.trim()).find(Boolean)
        if (first && fs.existsSync(first)) return first
      } catch {
        // not found
      }
    }
  }
  return undefined
}

/** 启动微信；DAWNSTACK_NO_WECHAT_LAUNCH=1 时仅用于自动化验证，不真正拉起进程 */
export function launchWeChat(exe: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!exe) return false
  if (env.DAWNSTACK_NO_WECHAT_LAUNCH === '1') return false
  try {
    const child = spawn(exe, [], { detached: true, stdio: 'ignore' })
    child.unref()
    return true
  } catch {
    return false
  }
}

export interface WechatProbe {
  found: boolean
  loggedIn: boolean
  running?: boolean
  visible?: boolean
  minimized?: boolean
  w?: number
  h?: number
}

export interface WechatPasteResult {
  ok: boolean
  error?: string
  x?: number
  y?: number
}

interface WechatPsRaw {
  found?: boolean
  loggedIn?: boolean
  running?: boolean
  visible?: boolean
  minimized?: boolean
  w?: number
  h?: number
  ok?: boolean
  error?: string
  x?: number
  y?: number
}

/** Windows 微信窗口探测/前台激活/粘贴发送脚本（PowerShell + Win32，免第三方依赖） */
const WECHAT_PS_SCRIPT = String.raw`[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
public class QsWx {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  public class Win { public IntPtr H; public string Title = ""; public string Cls = ""; public bool Vis; public bool Min; public int X,Y,W,Ht; public int Score; }
  public static List<Win> Find(uint[] pids) {
    var list = new List<Win>();
    EnumWindows((h,l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (Array.IndexOf(pids, pid) < 0) return true;
      var sb = new StringBuilder(256); GetWindowText(h, sb, 256);
      var cb = new StringBuilder(256); GetClassName(h, cb, 256);
      string cls = cb.ToString(); string title = sb.ToString();
      if (!cls.Contains("QWindowIcon") && title != "微信" && title != "WeChat") return true;
      RECT r; GetWindowRect(h, out r);
      var w = new Win(); w.H = h; w.Title = title; w.Cls = cls;
      w.Vis = IsWindowVisible(h); w.Min = IsIconic(h);
      w.X = r.Left; w.Y = r.Top; w.W = r.Right - r.Left; w.Ht = r.Bottom - r.Top;
      int score = 0;
      if (title == "微信") score += 100;
      if (title == "WeChat") score += 80;
      if (w.Vis) score += 20;
      if (w.Min) score += 15;
      if (w.W >= 600 && w.Ht >= 450) score += 40;
      if (!w.Vis && !w.Min && w.W < 400) score -= 50;
      w.Score = score;
      list.Add(w);
      return true;
    }, IntPtr.Zero);
    return list;
  }
  public static Win Best(uint[] pids) {
    Win best = null;
    foreach (var w in Find(pids)) { if (best == null || w.Score > best.Score) best = w; }
    return best;
  }
  public static bool LoggedIn(Win w) {
    if (w == null) return false;
    if (w.Min && (w.Title == "微信" || w.Title == "WeChat")) return true;
    return w.Vis && w.W >= 600 && w.Ht >= 450;
  }
  public static string Info(uint[] pids) {
    var w = Best(pids);
    if (w == null) return "{\"found\":false,\"loggedIn\":false}";
    bool li = LoggedIn(w);
    return "{\"found\":true,\"loggedIn\":" + (li ? "true" : "false") + ",\"visible\":" + (w.Vis ? "true" : "false") + ",\"minimized\":" + (w.Min ? "true" : "false") + ",\"w\":" + w.W + ",\"h\":" + w.Ht + "}";
  }
  public static string Open(uint[] pids) {
    SetProcessDPIAware();
    var w = Best(pids);
    if (w == null) return "{\"found\":false,\"loggedIn\":false}";
    ShowWindow(w.H, 9);
    SetForegroundWindow(w.H);
    Thread.Sleep(650);
    return Info(pids);
  }
  public static string PasteSend(uint[] pids) {
    SetProcessDPIAware();
    var w = Best(pids);
    if (w == null) return "{\"ok\":false,\"error\":\"未找到微信窗口，请先打开微信\"}";
    ShowWindow(w.H, 9);
    SetForegroundWindow(w.H);
    Thread.Sleep(550);
    RECT r; GetWindowRect(w.H, out r);
    int ww = r.Right - r.Left, hh = r.Bottom - r.Top;
    if (ww < 600 || hh < 450) return "{\"ok\":false,\"error\":\"微信未登录或窗口过小，请先登录微信\"}";
    int x = r.Left + (int)Math.Round(ww * 0.62);
    int y = r.Bottom - 105;
    SetCursorPos(x, y);
    Thread.Sleep(160);
    mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero);
    mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero);
    Thread.Sleep(260);
    keybd_event(0x11, 0, 0, UIntPtr.Zero);
    keybd_event(0x41, 0, 0, UIntPtr.Zero);
    keybd_event(0x41, 0, 2, UIntPtr.Zero);
    keybd_event(0x11, 0, 2, UIntPtr.Zero);
    Thread.Sleep(140);
    keybd_event(0x11, 0, 0, UIntPtr.Zero);
    keybd_event(0x56, 0, 0, UIntPtr.Zero);
    keybd_event(0x56, 0, 2, UIntPtr.Zero);
    keybd_event(0x11, 0, 2, UIntPtr.Zero);
    Thread.Sleep(500);
    keybd_event(0x0D, 0, 0, UIntPtr.Zero);
    keybd_event(0x0D, 0, 2, UIntPtr.Zero);
    Thread.Sleep(350);
    return "{\"ok\":true,\"x\":" + x + ",\"y\":" + y + "}";
  }
}
"@
$action = $env:QS_WX_ACTION
$pids = [uint32[]]@(Get-Process Weixin,WeChat -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })
if ($pids.Length -eq 0) {
  Write-Output "QSJSON:{\"found\":false,\"loggedIn\":false,\"running\":false}"
  exit 0
}
if ($action -eq "open") { $out = [QsWx]::Open($pids) }
elseif ($action -eq "paste") { $out = [QsWx]::PasteSend($pids) }
else { $out = [QsWx]::Info($pids) }
if ($out -notmatch '"running"') { $out = '{"running":true,' + $out.Substring(1) }
Write-Output ("QSJSON:" + $out)
`

const PS_ENCODED = Buffer.from(WECHAT_PS_SCRIPT, 'utf16le').toString('base64')

function runWechatPs(action: 'probe' | 'open' | 'paste'): Promise<WechatPsRaw> {
  if (process.platform !== 'win32') return Promise.resolve({ found: false, loggedIn: false, running: false })
  return new Promise<WechatPsRaw>((resolve) => {
    try {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', PS_ENCODED],
        {
          env: { ...process.env, QS_WX_ACTION: action },
          encoding: 'utf8',
          timeout: action === 'paste' ? 15000 : 8000,
          windowsHide: true,
          maxBuffer: 1024 * 1024
        },
        (_err, stdout) => {
          const text = String(stdout || '')
          const line = text.split(/\r?\n/).reverse().find((l) => l.startsWith('QSJSON:'))
          if (!line) {
            resolve({ found: false, loggedIn: false, running: false, error: '微信探测脚本未返回结果' })
            return
          }
          try {
            resolve(JSON.parse(line.slice('QSJSON:'.length)) as WechatPsRaw)
          } catch {
            resolve({ found: false, loggedIn: false, running: false, error: '微信探测结果解析失败' })
          }
        }
      )
    } catch (e) {
      resolve({ found: false, loggedIn: false, running: false, error: e instanceof Error ? e.message : '微信探测失败' })
    }
  })
}

function toProbe(r: WechatPsRaw): WechatProbe & { error?: string } {
  return {
    found: !!r.found,
    loggedIn: !!r.loggedIn,
    running: r.running === undefined ? undefined : !!r.running,
    visible: r.visible === undefined ? undefined : !!r.visible,
    minimized: r.minimized === undefined ? undefined : !!r.minimized,
    w: typeof r.w === 'number' ? r.w : undefined,
    h: typeof r.h === 'number' ? r.h : undefined,
    error: typeof r.error === 'string' ? r.error : undefined
  }
}

/** 只读探测微信窗口与登录状态（不激活窗口） */
export async function probeWechatWindow(): Promise<WechatProbe & { error?: string }> {
  return toProbe(await runWechatPs('probe'))
}

/** 恢复/激活微信窗口：已登录时会直接调出微信主界面（聊天/转发窗口） */
export async function openWechatWindow(): Promise<WechatProbe & { error?: string }> {
  return toProbe(await runWechatPs('open'))
}

/** 激活微信主窗口，点击右下输入区并粘贴剪贴板内容后发送 */
export async function pasteAndSendWechat(): Promise<WechatPasteResult> {
  const r = await runWechatPs('paste')
  return { ok: !!r.ok, error: typeof r.error === 'string' ? r.error : undefined, x: r.x, y: r.y }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
