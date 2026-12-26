import { describe, expect, it } from 'vitest'
import { highlightSegments, splitHighlightTerms } from '@shared/highlight'

describe('检索关键词高亮 highlightSegments', () => {
  it('大小写不敏感并保留原文本大小写', () => {
    const terms = splitHighlightTerms('redis')
    const segs = highlightSegments('Redis 与 REDIS 缓存', terms)
    expect(segs.filter((s) => s.match).map((s) => s.text)).toEqual(['Redis', 'REDIS'])
    expect(segs.map((s) => s.text).join('')).toBe('Redis 与 REDIS 缓存')
  })

  it('较长中文词拆分二元组用于高亮', () => {
    const terms = splitHighlightTerms('本地缓存方案')
    expect(terms).toContain('本地缓存方案')
    expect(terms).toContain('缓存')
    const segs = highlightSegments('本文介绍本地缓存方案的设计', terms)
    const joined = segs.map((s) => (s.match ? `[${s.text}]` : s.text)).join('')
    expect(joined).toBe('本文介绍[本地缓存方案]的设计')
  })

  it('无关键词或无命中时返回单个普通片段', () => {
    expect(highlightSegments('文本', [])).toEqual([{ text: '文本', match: false }])
    expect(highlightSegments('文本', ['不存在'])).toEqual([{ text: '文本', match: false }])
    expect(highlightSegments('', ['a'])).toEqual([])
  })

  it('重叠命中区间自动合并', () => {
    const segs = highlightSegments('TTL 与容量上限', ['ttl', 'tt'])
    const joined = segs.map((s) => (s.match ? `[${s.text}]` : s.text)).join('')
    expect(joined).toBe('[TTL] 与容量上限')
  })

  it('同一关键词多次出现均高亮', () => {
    const segs = highlightSegments('缓存与缓存策略', ['缓存'])
    const joined = segs.map((s) => (s.match ? `[${s.text}]` : s.text)).join('')
    expect(joined).toBe('[缓存]与[缓存]策略')
  })
})
