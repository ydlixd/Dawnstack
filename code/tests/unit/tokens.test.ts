import { describe, expect, it } from 'vitest'
import { estimateTokens, estimateUsage, formatTokens, normalizeUsage } from '@shared/tokens'

describe('Token 统计辅助', () => {
  it('粗略估算中英文 token 数', () => {
    expect(estimateTokens('')).toBe(0)
    expect(estimateTokens('你好世界')).toBe(4)
    expect(estimateTokens('hello world')).toBe(3)
    const usage = estimateUsage('你好', '世界')
    expect(usage).toEqual({ promptTokens: 2, completionTokens: 2, totalTokens: 4 })
  })

  it('解析接口返回的 usage 并兼容 input/output 字段', () => {
    expect(normalizeUsage({ prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 })).toEqual({ promptTokens: 10, completionTokens: 20, totalTokens: 30 })
    expect(normalizeUsage({ input_tokens: 5, output_tokens: 7 })).toEqual({ promptTokens: 5, completionTokens: 7, totalTokens: 12 })
    expect(normalizeUsage(null)).toBeUndefined()
  })

  it('格式化 Token 数量', () => {
    expect(formatTokens(0)).toBe('0')
    expect(formatTokens(950)).toBe('950')
    expect(formatTokens(1500)).toBe('1.5K')
    expect(formatTokens(12345)).toBe('12.3K')
    expect(formatTokens(1234567)).toBe('1.23M')
  })
})
