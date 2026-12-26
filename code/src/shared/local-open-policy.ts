/**
 * 本地路径打开策略：只做纯字符串/扩展名判定，供主进程 `app:openPath` 在访问文件系统之前调用。
 * 安全要点：
 * - 任何 UNC/设备路径（`\\server`、`//server`、`\\?\`、`//./`）都在 stat 之前拒绝；
 * - Windows 下除盘符外的冒号一律拒绝，阻断 NTFS 备用数据流（`file.exe::$DATA`）绕过扩展名检查；
 * - 尾随点/空格与 `::$DATA` 交替出现时循环剥净，不能只剥一次。
 */
export const DENY_OPEN_EXT = new Set([
  '.exe', '.bat', '.cmd', '.com', '.msi', '.msp', '.msix', '.appx', '.appinstaller', '.application',
  '.ps1', '.psm1', '.psd1', '.ps2', '.vbs', '.vbe', '.vba', '.jse', '.wsf', '.wsh', '.hta', '.hxc', '.scr', '.pif', '.lnk', '.url', '.reg', '.cpl', '.dll', '.sys', '.ocx', '.jar', '.gadget',
  '.py', '.pyw', '.sh', '.bash', '.command', '.js', '.mjs', '.cjs', '.ts', '.msc', '.inf', '.scf'
])

/** 循环剥离尾随点/空格与 `::$DATA`，直到结果稳定（按 Windows 路径解析语义）。 */
export function normalizeOpenTarget(raw: string): string {
  let current = raw.trim()
  for (let i = 0; i < 16; i += 1) {
    const next = current.replace(/(?:::\$DATA)+$/i, '').replace(/[.\s]+$/g, '')
    if (next === current) break
    current = next
  }
  return current
}

/** 在任何 fs.stat / shell.openPath 之前调用：返回 true 表示路径本身就不允许被打开。 */
export function isUnsafeOpenPath(raw: unknown, platform: NodeJS.Platform = process.platform): boolean {
  if (typeof raw !== 'string') return true
  const value = raw.trim()
  if (!value || value.includes('\0') || /[\u0000-\u001f\u007f]/.test(value)) return true
  // 同时覆盖反斜杠与正斜杠形式的 UNC / 设备路径，避免 path.resolve 归一化后才被访问。
  if (/^[\\/]{2}/.test(value)) return true
  if (platform === 'win32') {
    const rest = /^[A-Za-z]:/.test(value) ? value.slice(2) : value
    if (rest.includes(':')) return true
  }
  return false
}

/** 取扩展名；调用方应同时校验词法路径与真实路径（符号链接目标）。 */
export function openTargetExt(raw: string): string {
  const normalized = normalizeOpenTarget(raw)
  const match = /\.[^\\/.\s]+$/.exec(normalized)
  return match ? match[0].toLowerCase() : ''
}

export function isDeniedOpenExt(ext: string): boolean {
  return !ext || DENY_OPEN_EXT.has(ext)
}
