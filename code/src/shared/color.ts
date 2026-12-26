/** 判断十六进制颜色是否为浅色（用于主题与自定义背景色的对比度兼容判断） */
export function hexLuminance(hex: string): number {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim())
  if (!m) return 1
  const n = parseInt(m[1], 16)
  const channel = (v: number): number => {
    const c = v / 255
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255)
}

export function isLightHexColor(hex: string): boolean {
  return hexLuminance(hex) > 0.45
}

export function isBgColorCompatible(theme: 'light' | 'dark', color: string): boolean {
  return theme === 'dark' ? !isLightHexColor(color) : isLightHexColor(color)
}

export const LIGHT_DEFAULT_BG = '#f4f6fa'
export const DARK_DEFAULT_BG = '#0f172a'
