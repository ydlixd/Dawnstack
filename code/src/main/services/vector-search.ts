/**
 * 本地向量检索（零依赖实现）
 *
 * 思路：字符 n-gram 切词 → TF-IDF 稀疏向量 → L2 归一化 → 余弦相似度。
 * - 中文按二元组（bigram）切分，单字片段保留单字；
 * - 英文/数字/下划线按整词切分，长度 ≥ 4 时额外补充 3-gram，缓解词形变化（indexing / indexed）；
 * - TF 采用次线性（1 + ln tf），IDF 采用平滑公式 ln((1+N)/(1+df)) + 1，恒 ≥ 1；
 * - 不引入任何第三方依赖，可在 Electron 主进程 / Node / 渲染进程复用。
 *
 * 定位：为本地知识库提供语义召回，与 KnowledgeService 的关键词打分做融合排序。
 */

export interface VectorDoc {
  id: string
  text: string
  /** 结果加权系数（默认 1），在余弦相似度之上相乘，最终分上限 1 */
  boost?: number
}

export interface VectorHit {
  id: string
  /** 余弦相似度 × boost，范围 [0, 1] */
  score: number
}

export interface VectorSearchOptions {
  /** 返回条数上限，默认 10；<= 0 返回空数组 */
  topK?: number
  /** 最低分阈值（含），默认 0 */
  minScore?: number
}

const CJK_RANGES = '\\u3400-\\u4DBF\\u4E00-\\u9FFF\\uF900-\\uFAFF\\u3040-\\u30FF\\uAC00-\\uD7AF'
const CJK_RUN_RE = new RegExp(`[${CJK_RANGES}]+`, 'g')
const LATIN_WORD_RE = /[a-z0-9_]+/g

const CJK_GRAM = 2
const LATIN_GRAM = 3
const LATIN_GRAM_MIN_LEN = 4

interface DocEntry {
  boost: number
  tf: Map<string, number>
}

/** 将文本切分为检索词元。纯函数、无状态，便于单测与复用 */
export function tokenize(text: string): string[] {
  if (typeof text !== 'string' || text.length === 0) return []

  const lower = text.toLowerCase()
  const tokens: string[] = []

  // 1) 拉丁字母 / 数字 / 下划线：整词 + 长词的 3-gram
  for (const word of lower.match(LATIN_WORD_RE) ?? []) {
    tokens.push(word)
    if (word.length >= LATIN_GRAM_MIN_LEN) {
      for (let i = 0; i + LATIN_GRAM <= word.length; i++) {
        tokens.push(word.slice(i, i + LATIN_GRAM))
      }
    }
  }

  // 2) CJK 连续片段：二元组；单字片段保留单字
  for (const run of lower.match(CJK_RUN_RE) ?? []) {
    if (run.length < CJK_GRAM) {
      tokens.push(run)
      continue
    }
    for (let i = 0; i + CJK_GRAM <= run.length; i++) {
      tokens.push(run.slice(i, i + CJK_GRAM))
    }
  }

  return tokens
}

/**
 * 内存向量索引：支持增量 add / remove，向量在检索时惰性重建（dirty 标记），
 * 批量导入时不会反复做 O(N) 全量重算。
 */
export class VectorIndex {
  private docs = new Map<string, DocEntry>()
  private df = new Map<string, number>()
  private vectors = new Map<string, Map<string, number>>()
  private dirty = true

  get size(): number {
    return this.docs.size
  }

  has(id: string): boolean {
    return this.docs.has(id)
  }

  stats(): { docs: number; terms: number } {
    return { docs: this.docs.size, terms: this.df.size }
  }

  /** 全量重建（清空后重新写入） */
  build(docs: readonly VectorDoc[]): void {
    this.clear()
    this.addMany(docs)
  }

  addMany(docs: readonly VectorDoc[]): void {
    for (const doc of docs) this.add(doc)
  }

  /** 新增或覆盖同 id 文档 */
  add(doc: VectorDoc): void {
    if (!doc || typeof doc.id !== 'string' || doc.id.length === 0) {
      throw new TypeError('VectorIndex.add: doc.id 必须是非空字符串')
    }
    this.remove(doc.id)

    const tf = new Map<string, number>()
    for (const token of tokenize(doc.text ?? '')) {
      tf.set(token, (tf.get(token) ?? 0) + 1)
    }

    const boost = typeof doc.boost === 'number' && Number.isFinite(doc.boost) && doc.boost > 0 ? doc.boost : 1

    this.docs.set(doc.id, { boost, tf })
    for (const term of tf.keys()) this.df.set(term, (this.df.get(term) ?? 0) + 1)
    this.dirty = true
  }

  /** 删除文档，返回是否命中 */
  remove(id: string): boolean {
    const entry = this.docs.get(id)
    if (!entry) return false

    for (const term of entry.tf.keys()) {
      const next = (this.df.get(term) ?? 0) - 1
      if (next <= 0) this.df.delete(term)
      else this.df.set(term, next)
    }

    this.docs.delete(id)
    this.vectors.delete(id)
    this.dirty = true
    return true
  }

  clear(): void {
    this.docs.clear()
    this.df.clear()
    this.vectors.clear()
    this.dirty = true
  }

  /** 语义检索：按相似度降序返回（同分按 id 升序，保证确定性） */
  search(query: string, options: VectorSearchOptions = {}): VectorHit[] {
    const topK = options.topK ?? 10
    const minScore = options.minScore ?? 0
    if (topK <= 0 || this.docs.size === 0) return []

    const queryTokens = tokenize(query)
    if (queryTokens.length === 0) return []

    this.ensureVectors()
    const n = this.docs.size

    // 查询向量：索引中不存在的词对得分无贡献，直接跳过
    const qtf = new Map<string, number>()
    for (const token of queryTokens) {
      if (!this.df.has(token)) continue
      qtf.set(token, (qtf.get(token) ?? 0) + 1)
    }
    if (qtf.size === 0) return []

    const qWeights = new Map<string, number>()
    let sumSq = 0
    for (const [term, count] of qtf) {
      const w = (1 + Math.log(count)) * this.idf(term, n)
      qWeights.set(term, w)
      sumSq += w * w
    }
    const qNorm = Math.sqrt(sumSq)
    if (qNorm === 0) return []
    for (const [term, w] of qWeights) qWeights.set(term, w / qNorm)

    const hits: VectorHit[] = []
    for (const [id, weights] of this.vectors) {
      if (weights.size === 0) continue

      // 稀疏向量点积：遍历较短一侧
      const [small, large] = qWeights.size <= weights.size ? [qWeights, weights] : [weights, qWeights]

      let dot = 0
      for (const [term, w] of small) {
        const other = large.get(term)
        if (other !== undefined) dot += w * other
      }
      if (dot <= 0) continue

      const boost = this.docs.get(id)?.boost ?? 1
      const score = Math.min(1, dot * boost) // 双方已 L2 归一化，dot 即余弦相似度
      if (score >= minScore) hits.push({ id, score })
    }

    hits.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    return hits.slice(0, topK)
  }

  private ensureVectors(): void {
    if (!this.dirty) return
    this.vectors.clear()

    const n = this.docs.size
    for (const [id, entry] of this.docs) {
      const weights = new Map<string, number>()
      let sumSq = 0

      for (const [term, count] of entry.tf) {
        const tf = 1 + Math.log(count) // 次线性 TF，抑制长文档刷分
        const w = tf * this.idf(term, n)
        if (w <= 0) continue
        weights.set(term, w)
        sumSq += w * w
      }

      const norm = Math.sqrt(sumSq)
      if (norm > 0) {
        for (const [term, w] of weights) weights.set(term, w / norm)
      }

      this.vectors.set(id, weights)
    }

    this.dirty = false
  }

  /** 平滑 IDF，恒 ≥ 1，避免词项出现在全部文档时权重归零 */
  private idf(term: string, n: number): number {
    const df = this.df.get(term) ?? 0
    return Math.log((1 + n) / (1 + df)) + 1
  }
}
