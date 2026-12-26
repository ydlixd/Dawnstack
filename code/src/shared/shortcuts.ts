export interface ShortcutSettings {
  newSession: string
  search: string
  toggleTheme: string
  openSettings: string
}

export const DEFAULT_SHORTCUTS: ShortcutSettings = {
  newSession: 'Ctrl+N',
  search: 'Ctrl+F',
  toggleTheme: 'Ctrl+Shift+T',
  openSettings: 'Ctrl+,'
}

export interface ParsedShortcut {
  ctrl: boolean
  alt: boolean
  shift: boolean
  meta: boolean
  key: string
}

/** 规范化快捷键字符串：修饰键顺序 Ctrl+Alt+Shift+Meta，单字符大写 */
export function normalizeShortcut(input: string): string {
  const parsed = parseShortcut(input)
  if (!parsed) return ''
  const mods: string[] = []
  if (parsed.ctrl) mods.push('Ctrl')
  if (parsed.alt) mods.push('Alt')
  if (parsed.shift) mods.push('Shift')
  if (parsed.meta) mods.push('Meta')
  return [...mods, parsed.key].join('+')
}

export function parseShortcut(input: string): ParsedShortcut | null {
  const raw = String(input || '').trim()
  if (!raw) return null
  const parts = raw.split('+').map((p) => p.trim()).filter(Boolean)
  if (!parts.length) return null
  const keyToken = parts.pop()!
  if (!keyToken) return null
  const mods = new Set<string>()
  for (const p of parts) {
    const lower = p.toLowerCase()
    if (lower === 'ctrl' || lower === 'control') mods.add('ctrl')
    else if (lower === 'alt' || lower === 'option') mods.add('alt')
    else if (lower === 'shift') mods.add('shift')
    else if (lower === 'meta' || lower === 'cmd' || lower === 'command' || lower === 'win') mods.add('meta')
    else return null
  }
  const key = keyToken.length === 1 ? keyToken.toUpperCase() : keyToken.toUpperCase()
  if (!/^([A-Z0-9,./;'\][\\-]|F([1-9]|1[0-2])|ENTER|ESC|ESCAPE|SPACE|TAB|BACKSPACE|DELETE|UP|DOWN|LEFT|RIGHT)$/i.test(key)) return null
  return { ctrl: mods.has('ctrl'), alt: mods.has('alt'), shift: mods.has('shift'), meta: mods.has('meta'), key }
}

type KeyLike = {
  key: string
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  metaKey: boolean
}

export function matchShortcut(e: KeyLike, shortcut: string | undefined): boolean {
  const parsed = parseShortcut(shortcut || '')
  if (!parsed) return false
  if (e.ctrlKey !== parsed.ctrl || e.altKey !== parsed.alt || e.shiftKey !== parsed.shift || e.metaKey !== parsed.meta) return false
  const eventKey = e.key.length === 1 ? e.key.toUpperCase() : e.key.toUpperCase()
  if (parsed.key === 'ESC' || parsed.key === 'ESCAPE') return eventKey === 'ESCAPE'
  if (parsed.key === 'ENTER') return eventKey === 'ENTER'
  if (parsed.key === 'SPACE') return eventKey === ' ' || eventKey === 'SPACEBAR'
  if (parsed.key === 'UP' || parsed.key === 'DOWN' || parsed.key === 'LEFT' || parsed.key === 'RIGHT') return eventKey === `ARROW${parsed.key}`
  return eventKey === parsed.key
}
