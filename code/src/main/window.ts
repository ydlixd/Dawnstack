import { BrowserWindow, shell } from 'electron'
import path from 'node:path'
import fs from 'node:fs'
// add by ydlixd 2026-12-23: 安全修复（窗口外链白名单 / dev origin 前缀绕过），统一外部链接策略
import { isAllowedExternalUrl, isOwnAppUrl } from './utils/external-url'

export function resolveIconPath(): string | undefined {
  const candidates = [
    path.join(process.resourcesPath || '', 'icon.png'),
    path.join(__dirname, '../../resources/icon.png'),
    path.join(__dirname, '../../../resources/icon.png')
  ]
  return candidates.find((p) => p && fs.existsSync(p))
}

function clampUiScale(value: unknown): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return 1
  return Math.min(1.3, Math.max(0.8, Math.round(n * 100) / 100))
}

// add by ydlixd 2026-12-22: 安全修复 M-02，通过响应头下发完整 CSP。
// 旧实现仅在 index.html 中放 meta CSP，且缺少 object-src / base-uri / frame-ancestors，
// 无法阻断 <object>/<embed> 插件加载、<base> 劫持与页面被嵌套。响应头 CSP 优先级高于 meta，
// 且不受页面内联 meta 被注入绕过的影响。
export const CONTENT_SECURITY_POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data:; font-src 'self' data:; object-src 'none'; " +
  "base-uri 'none'; frame-ancestors 'none'; " +
  "connect-src 'self'"

/**
 * add by ydlixd 2026-12-22: 安全修复 M-01。
 *
 * 旧实现把 connect-src 写成 `ws://localhost:* http://localhost:*`，任何本机端口的 HTTP/WS 服务
 * 都被渲染层直连。一旦出现渲染层 XSS，攻击脚本即可扫描并攻击本机服务（Docker API、
 * 其它应用调试端口、本地开发服务器等），把「前端 XSS」升级为「本机服务横向攻击」。
 *
 * 经核对：渲染层没有任何 fetch / XMLHttpRequest / WebSocket 调用，所有网络访问都经 IPC
 * 由主进程代理（cloud.service.ts 的 WebSocket 亦在主进程），因此收窄为 `connect-src 'self'`
 * 不影响任何功能。开发态仅追加 Vite dev server 自身的 origin，不做端口通配。
 */
function buildCsp(devUrl?: string): string {
  if (!devUrl) return CONTENT_SECURITY_POLICY
  let devOrigin = ''
  try {
    devOrigin = new URL(devUrl).origin
  } catch {
    return CONTENT_SECURITY_POLICY
  }
  // 仅放行 dev server 自身的 http origin 与其对应的 ws origin（Vite HMR），不使用通配端口
  const wsOrigin = devOrigin.replace(/^http/i, 'ws')
  return CONTENT_SECURITY_POLICY.replace(
    "connect-src 'self'",
    `connect-src 'self' ${devOrigin} ${wsOrigin}`
  )
}

// add by ydlixd 2026-12-22: 同一 session 只注册一次 onHeadersReceived（该 API 是单监听器语义，重复注册会互相覆盖）
const cspAppliedSessions = new WeakSet<Electron.Session>()

/**
 * add by ydlixd 2026-12-22: 安全修复 M-02。
 *
 * 只对应用自身页面（开发态 ELECTRON_RENDERER_URL / 打包态 file://）下发 CSP，
 * 其它 URL 一律原样放行。原因：微信转发助手窗口（wechat-share.service.ts:259）
 * 通过 `data:text/html` 渲染含内联脚本的页面并复用同一 session，
 * 若无差别注入 script-src 'self' 会直接白屏。
 */
function applyCsp(win: BrowserWindow): void {
  const ses = win.webContents.session
  if (cspAppliedSessions.has(ses)) return
  cspAppliedSessions.add(ses)
  const devUrl = process.env['ELECTRON_RENDERER_URL']
  ses.webRequest.onHeadersReceived((details, cb) => {
    const url = details.url || ''
    // add by ydlixd 2026-12-23: 原 url.startsWith(devUrl) 可被 https://<devhost>.evil.com 前缀绕过，改为按 origin 精确比较
    const isOwnPage = isOwnAppUrl(url, devUrl)
    if (!isOwnPage) {
      cb({ responseHeaders: details.responseHeaders })
      return
    }
    cb({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [buildCsp(devUrl)]
      }
    })
  })
}

export function createMainWindow(uiScale = 1, feedUrl?: string | null): BrowserWindow {
  const zoom = clampUiScale(uiScale)
  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1100,
    minHeight: 680,
    show: false,
    frame: false,
    backgroundColor: '#ffffff',
    title: 'Dawnstack',
    icon: resolveIconPath(),
    webPreferences: {
      zoomFactor: zoom,
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: false
    }
  })

  win.once('ready-to-show', () => win.show())
  // add by ydlixd 2026-12-22: 安全修复 M-02，为主窗口下发 CSP 响应头
  applyCsp(win)

  // 外部链接使用系统浏览器打开（add by ydlixd 2026-12-23: 仅放行白名单内的 https 地址或更新源同源地址）
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url, feedUrl)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (e, url) => {
    const devUrl = process.env['ELECTRON_RENDERER_URL']
    if (isOwnAppUrl(url, devUrl)) return
    e.preventDefault()
    if (isAllowedExternalUrl(url, feedUrl)) void shell.openExternal(url)
  })

  if (process.env['ELECTRON_RENDERER_URL']) {
    void win.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    void win.loadFile(path.join(__dirname, '../renderer/index.html'))
  }
  return win
}


export function createLoginWindow(uiScale = 1): BrowserWindow {
  const zoom = clampUiScale(uiScale)
  const width = Math.round(480 * zoom)
  const height = Math.round(400 * zoom)
  const win = new BrowserWindow({
    width,
    height,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    center: true,
    show: false,
    frame: false,
    backgroundColor: '#0B1026',
    title: '登录 · Dawnstack',
    icon: resolveIconPath(),
    webPreferences: {
      zoomFactor: zoom,
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  })
  win.once('ready-to-show', () => win.show())
  // add by ydlixd 2026-12-22: 安全修复 M-02，为登录窗口下发 CSP 响应头
  applyCsp(win)
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (e, url) => {
    const devUrl = process.env['ELECTRON_RENDERER_URL']
    if (isOwnAppUrl(url, devUrl)) return
    e.preventDefault()
  })
  if (process.env['ELECTRON_RENDERER_URL']) {
    void win.loadURL(process.env['ELECTRON_RENDERER_URL'] + '?login=1')
  } else {
    void win.loadFile(path.join(__dirname, '../renderer/index.html'), { query: { login: '1' } })
  }
  return win
}
