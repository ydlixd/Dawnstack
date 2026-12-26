import { describe, expect, it } from 'vitest'
import { localizeThinking, isChineseThinking, localizeThinkingTitle } from '@shared/thinking-language'
import { buildProcessEntries } from '@shared/execution-process'

describe('思考过程统一中文展示', () => {
  it('中文思考（含代码、路径和标识符）原样保留', () => {
    const zh = '先读取 `src/main/adapters/base-adapter.ts`，确认 verifiedRound 在编辑前被设置的问题，然后运行 npm test 验证。'
    expect(isChineseThinking(zh)).toBe(true)
    const out = localizeThinking(zh, '深度思考 · 第 1 步')
    expect(out.localized).toBe(false)
    expect(out.text).toBe(zh)
    expect(out.title).toBe('深度思考 · 第 1 步')
  })

  it('英文思考不把原文返回任何界面，而是给出明确标注的中文摘要', () => {
    const en = 'Let me inspect the renderer and read the files. Then I will fix the button and run typecheck and tests.'
    expect(isChineseThinking(en)).toBe(false)
    const out = localizeThinking(en, 'Reasoning')
    expect(out.localized).toBe(true)
    expect(out.title).toBe('深度思考')
    expect(out.text).toContain('中文思考摘要')
    expect(out.text).toContain('检查相关文件')
    expect(out.text).toContain('确定需要修改的位置')
    expect(out.text).toContain('验证修改')
    expect(out.text).not.toContain('Let me')
    expect(out.text).not.toContain('typecheck')
    // 幂等：中文摘要再次处理不会被重复改写。
    expect(localizeThinking(out.text, out.title)).toEqual({ title: '深度思考', text: out.text, localized: false })
  })

  it('旧记录里的英文思考进入过程展示前也会被本地中文化', () => {
    const entries = buildProcessEntries([
      { id: 'legacy', seq: 1, type: 'think', title: 'Thinking', detail: 'I need to check the failed build error and then edit the source file.', durationMs: 10, ok: true }
    ])
    expect(entries[0].kind).toBe('reasoning')
    if (entries[0].kind === 'reasoning') {
      expect(entries[0].text).toContain('中文思考摘要')
      expect(entries[0].text).not.toContain('I need to')
    }
  })

  it('任意原始思考标题被归一成中文', () => {
    expect(localizeThinkingTitle('Thinking...')).toBe('深度思考')
    expect(localizeThinkingTitle('执行进展 · 第 2 步')).toBe('执行进展 · 第 2 步')
  })
})
