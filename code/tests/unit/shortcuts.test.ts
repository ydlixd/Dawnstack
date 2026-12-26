import { describe, expect, it } from 'vitest'
import { DEFAULT_SHORTCUTS, matchShortcut, normalizeShortcut, parseShortcut } from '@shared/shortcuts'

describe('自定义快捷键解析与匹配', () => {
  it('规范化快捷键并校验非法格式', () => {
    expect(normalizeShortcut('shift+ctrl+n')).toBe('Ctrl+Shift+N')
    expect(normalizeShortcut('ctrl+,')) .toBe('Ctrl+,')
    expect(normalizeShortcut('Ctrl+Alt+F5')).toBe('Ctrl+Alt+F5')
    expect(parseShortcut('Foo+N')).toBeNull()
    expect(normalizeShortcut('')).toBe('')
  })

  it('按配置匹配键盘事件', () => {
    const ev = (over: Partial<{ key: string; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean }>) => ({
      key: 'n',
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
      ...over
    })
    expect(matchShortcut(ev({ ctrlKey: true }), DEFAULT_SHORTCUTS.newSession)).toBe(true)
    expect(matchShortcut(ev({ ctrlKey: true }), 'Alt+N')).toBe(false)
    expect(matchShortcut(ev({ key: 'F', ctrlKey: true }), 'Ctrl+F')).toBe(true)
    expect(matchShortcut(ev({ key: 'Escape', ctrlKey: true }), 'Ctrl+Escape')).toBe(true)
    expect(matchShortcut(ev({ key: 't', ctrlKey: true, shiftKey: true }), DEFAULT_SHORTCUTS.toggleTheme)).toBe(true)
  })
})
