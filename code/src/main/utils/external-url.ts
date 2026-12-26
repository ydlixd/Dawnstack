/**
 * add by ydlixd 2026-12-23: 安全修复（窗口外部链接缺少白名单）。
 *
 * 主窗口 setWindowOpenHandler / will-navigate 旧实现把任意 http(s) URL 直接交给
 * shell.openExternal，渲染层一旦被注入即可诱导系统浏览器打开钓鱼/恶意站点。
 * 统一与 IPC appOpenExternal 共用同一套白名单：仅 https 的可信域名或与更新源同源。
 */
const TRUSTED_EXTERNAL_HOSTS = [
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com'
]

export function isAllowedExternalUrl(rawUrl: string, feedUrl?: string | null): boolean {
  let target: URL
  try {
    target = new URL(rawUrl)
  } catch {
    return false
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return false
  if (target.username || target.password) return false
  if (feedUrl) {
    try {
      const feed = new URL(feedUrl)
      if (target.hostname === feed.hostname && target.protocol === feed.protocol) return true
    } catch {
      // 更新源不是合法 URL 时忽略
    }
  }
  if (target.protocol !== 'https:') return false
  const hosts = new Set(TRUSTED_EXTERNAL_HOSTS)
  const verifyBase = String(process.env.DAWNSTACK_VERIFY_BASE || '').trim()
  if (verifyBase) {
    try {
      const verifyHost = new URL(verifyBase).hostname
      if (verifyHost) hosts.add(verifyHost)
    } catch {
      // 环境变量不是合法 URL 时忽略
    }
  }
  return hosts.has(target.hostname)
}

/** 判断 URL 是否属于应用自身页面（开发态按 origin 精确比较，打包态仅 file://） */
export function isOwnAppUrl(url: string, devUrl?: string): boolean {
  if (devUrl) {
    try {
      return new URL(url).origin === new URL(devUrl).origin
    } catch {
      return false
    }
  }
  return url.startsWith('file://')
}
