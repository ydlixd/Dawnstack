import { describe, expect, it } from 'vitest'
import { VectorIndex, tokenize, type VectorDoc } from '@main/services/vector-search'

const SAMPLE: VectorDoc[] = [
  { id: 'a', text: '本地知识库的向量检索实现', boost: 1.2 },
  { id: 'b', text: 'SQLite 数据库迁移与备份策略' },
  { id: 'c', text: 'Electron 渲染进程与主进程通信' },
  { id: 'd', text: '团队成员共享知识库的权限与策略' }
]

function freshIndex(docs: VectorDoc[] = SAMPLE): VectorIndex {
  const idx = new VectorIndex()
  idx.build(docs)
  return idx
}

describe('tokenize', () => {
  it('中文按二元组切分', () => {
    expect(tokenize('向量检索')).toEqual(['向量', '量检', '检索'])
  })

  it('单字中文保留单字', () => {
    expect(tokenize('云')).toEqual(['云'])
  })

  it('英文转小写，短词不切 gram', () => {
    expect(tokenize('AI Ops')).toEqual(['ai', 'ops'])
  })

  it('长英文词补充 3-gram 以缓解词形变化', () => {
    const tokens = tokenize('indexing')
    expect(tokens).toContain('indexing')
    expect(tokens).toContain('ind')
    expect(tokens).toContain('ing')
  })

  it('中英混合文本', () => {
    const tokens = tokenize('SQLite 数据库')
    expect(tokens).toContain('sqlite')
    expect(tokens).toContain('数据')
    expect(tokens).toContain('据库')
  })

  it('空串与纯空白返回空数组', () => {
    expect(tokenize('')).toEqual([])
    expect(tokenize('   ')).toEqual([])
  })
})

describe('VectorIndex 基础检索', () => {
  it('中文查询命中语义最接近的文档', () => {
    const hits = freshIndex().search('向量检索')
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0].id).toBe('a')
  })

  it('英文查询大小写不敏感', () => {
    const idx = freshIndex()
    const lower = idx.search('sqlite')
    expect(lower[0].id).toBe('b')
    expect(idx.search('SQLITE')).toEqual(lower)
  })

  it('未登录词、空查询与空索引返回空结果', () => {
    expect(freshIndex().search('xyzzy')).toEqual([])
    expect(freshIndex().search('')).toEqual([])
    expect(new VectorIndex().search('向量')).toEqual([])
  })

  it('topK 与 minScore 生效', () => {
    const idx = freshIndex()
    expect(idx.search('知识库', { topK: 1 })).toHaveLength(1)
    expect(idx.search('知识库', { topK: 0 })).toEqual([])
    for (const hit of idx.search('知识库', { minScore: 0.5 })) {
      expect(hit.score).toBeGreaterThanOrEqual(0.5)
    }
  })

  it('分数落在 [0, 1] 且按降序排列', () => {
    const hits = freshIndex().search('知识库 策略 检索')
    expect(hits.length).toBeGreaterThan(0)
    for (const hit of hits) {
      expect(hit.score).toBeGreaterThanOrEqual(0)
      expect(hit.score).toBeLessThanOrEqual(1)
    }
    for (let i = 1; i < hits.length; i++) {
      expect(hits[i - 1].score).toBeGreaterThanOrEqual(hits[i].score)
    }
  })

  it('词面完全无交集时无法命中（向量基于字符 n-gram，非语义模型）', () => {
    const idx = new VectorIndex()
    idx.build([{ id: 'x', text: '部署步骤与回滚方案' }])
    expect(idx.search('量子计算')).toEqual([])
  })
})

describe('VectorIndex 排序与加权', () => {
  it('boost 提升同文本文档的排序且分数不超过 1', () => {
    const idx = new VectorIndex()
    idx.build([
      { id: 'plain', text: '团队知识库共享策略' },
      { id: 'boosted', text: '团队知识库共享策略', boost: 1.5 }
    ])
    const hits = idx.search('团队知识库')
    expect(hits[0].id).toBe('boosted')
    expect(hits[0].score).toBeLessThanOrEqual(1)
  })

  it('同分时按 id 升序，结果确定', () => {
    const idx = new VectorIndex()
    idx.build([
      { id: 'b', text: '向量检索' },
      { id: 'a', text: '向量检索' }
    ])
    expect(idx.search('向量检索').map((h) => h.id)).toEqual(['a', 'b'])
  })

  it('稀有词权重高于高频词（IDF 生效）', () => {
    const idx = new VectorIndex()
    idx.build([
      { id: 'common', text: '缓存 缓存 缓存 缓存' },
      { id: 'rare', text: '缓存 淘汰策略' }
    ])
    // “淘汰策略”只在 rare 出现，IDF 更高，应排在前
    const hits = idx.search('缓存 淘汰策略')
    expect(hits[0].id).toBe('rare')
  })
})

describe('VectorIndex 增量维护', () => {
  it('add 同 id 覆盖旧内容', () => {
    const idx = new VectorIndex()
    idx.add({ id: '1', text: '向量检索' })
    expect(idx.size).toBe(1)
    expect(idx.search('向量')).toHaveLength(1)

    idx.add({ id: '1', text: '完全不同的主题' })
    expect(idx.size).toBe(1)
    expect(idx.search('向量')).toEqual([])
  })

  it('remove 后文档不再被检索到且 df 同步回收', () => {
    const idx = freshIndex()
    expect(idx.remove('b')).toBe(true)
    expect(idx.remove('b')).toBe(false)
    expect(idx.size).toBe(SAMPLE.length - 1)
    expect(idx.search('sqlite')).toEqual([])
    expect(idx.search('向量检索')[0].id).toBe('a')
  })

  it('clear / build 覆盖而非追加', () => {
    const idx = freshIndex()
    idx.clear()
    expect(idx.size).toBe(0)
    expect(idx.stats()).toEqual({ docs: 0, terms: 0 })

    idx.build([{ id: 'only', text: '唯一文档' }])
    expect(idx.size).toBe(1)
    expect(idx.search('唯一')[0].id).toBe('only')
    expect(idx.search('向量')).toEqual([])
  })

  it('空文本文档计入 size 但不会被检索到；空 id 抛错', () => {
    const idx = new VectorIndex()
    idx.add({ id: 'empty', text: '' })
    expect(idx.size).toBe(1)
    expect(idx.search('向量')).toEqual([])
    expect(() => idx.add({ id: '', text: 'x' })).toThrow(TypeError)
  })

  it('has 与 stats 反映当前索引状态', () => {
    const idx = freshIndex()
    expect(idx.has('a')).toBe(true)
    expect(idx.has('missing')).toBe(false)
    const s = idx.stats()
    expect(s.docs).toBe(SAMPLE.length)
    expect(s.terms).toBeGreaterThan(0)
  })
})
