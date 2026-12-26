import { describe, expect, it } from 'vitest'
import { diffLines, diffStats } from '@shared/diff'

describe('版本差异 diffLines', () => {
  it('完全相同的文本全部为 same', () => {
    const lines = diffLines('第一行\n第二行\n第三行', '第一行\n第二行\n第三行')
    expect(lines.every((l) => l.type === 'same')).toBe(true)
    expect(diffStats(lines)).toEqual({ added: 0, removed: 0, same: 3 })
  })

  it('识别替换行为一条 removed + 一条 added', () => {
    const lines = diffLines('标题\n正文 A\n结尾', '标题\n正文 B\n结尾')
    expect(diffStats(lines)).toEqual({ added: 1, removed: 1, same: 2 })
    expect(lines.filter((l) => l.type === 'removed').map((l) => l.text)).toEqual(['正文 A'])
    expect(lines.filter((l) => l.type === 'added').map((l) => l.text)).toEqual(['正文 B'])
  })

  it('识别纯新增与纯删除行', () => {
    const add = diffLines('a\nb', 'a\nx\nb\ny')
    expect(add.filter((l) => l.type === 'added').map((l) => l.text)).toEqual(['x', 'y'])
    expect(diffStats(add).removed).toBe(0)

    const del = diffLines('a\nx\nb', 'a\nb')
    expect(del.filter((l) => l.type === 'removed').map((l) => l.text)).toEqual(['x'])
    expect(diffStats(del).added).toBe(0)
  })

  it('输出新旧行号：same 双行号，removed 仅旧行号，added 仅新行号', () => {
    const rep = diffLines('a\nb\nc', 'a\nx\nc')
    const removed = rep.find((l) => l.type === 'removed')!
    expect(removed.text).toBe('b')
    expect(removed.oldLine).toBe(2)
    expect(removed.newLine).toBeUndefined()
    const added = rep.find((l) => l.type === 'added')!
    expect(added.text).toBe('x')
    expect(added.newLine).toBe(2)
    expect(added.oldLine).toBeUndefined()
    const sameC = rep.find((l) => l.type === 'same' && l.text === 'c')!
    expect(sameC.oldLine).toBe(3)
    expect(sameC.newLine).toBe(3)

    const addOnly = diffLines('a\nb', 'a\nx\nb\nd')
    const x = addOnly.find((l) => l.type === 'added' && l.text === 'x')!
    expect(x.newLine).toBe(2)
    const d = addOnly.find((l) => l.type === 'added' && l.text === 'd')!
    expect(d.newLine).toBe(4)
    const b = addOnly.find((l) => l.type === 'same' && l.text === 'b')!
    expect(b.oldLine).toBe(2)
    expect(b.newLine).toBe(3)
  })

  it('兼容空文本与 CRLF 换行', () => {
    const lines = diffLines('', '第一行\r\n第二行')
    expect(diffStats(lines).added).toBe(2)
    expect(diffStats(diffLines('x', '')).removed).toBe(1)
  })
})
