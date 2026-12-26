import { describe, expect, it } from 'vitest'
import { formatDuration, formatSessionTime, previewOf, truncate } from '@shared/format'

describe('format 工具函数', () => {
  it('previewOf 去除 Markdown 标记并截断至 40 字符', () => {
    expect(previewOf(null)).toBe('还没有消息')
    expect(previewOf({ content: '' })).toBe('还没有消息')
    const md = { content: '# 标题\n\n- **加粗** 与 `code`\n```js\nconsole.log(1)\n```\n结束' }
    const p = previewOf(md)
    expect(p.length).toBeLessThanOrEqual(40)
    expect(p).not.toContain('**')
    expect(p).not.toContain('```')
    expect(p).toContain('标题')
    const long = previewOf({ content: 'a'.repeat(100) })
    expect(long.length).toBe(40)
  })

  it('formatSessionTime 当天显示 HH:mm，非当天显示 M月D日', () => {
    const now = new Date(2026, 11, 17, 15, 30, 0).getTime()
    const sameDay = new Date(2026, 11, 17, 9, 5, 0).getTime()
    const other = new Date(2026, 11, 11, 9, 5, 0).getTime()
    expect(formatSessionTime(sameDay, now)).toBe('09:05')
    expect(formatSessionTime(other, now)).toBe('12月11日')
  })

  it('formatDuration 按秒/分秒展示', () => {
    expect(formatDuration(48000)).toBe('48 秒')
    expect(formatDuration(900)).toBe('1 秒')
    expect(formatDuration(65000)).toBe('1 分 5 秒')
    expect(formatDuration(120000)).toBe('2 分')
  })

  it('truncate 超过长度追加省略号', () => {
    expect(truncate('abcdef', 4)).toBe('abc…')
    expect(truncate('abc', 4)).toBe('abc')
  })
})
