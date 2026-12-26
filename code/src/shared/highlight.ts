export interface HighlightSeg {
  text: string
  match: boolean
}

function isCjk(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0
  return code >= 0x4e00 && code <= 0x9fff
}

/** 拆分检索关键词：空白分词，较长中文词补充二元组，去重后按长度降序（优先匹配长词） */
export function splitHighlightTerms(query: string): string[] {
  const set = new Set<string>()
  for (const raw of (query || '').toLowerCase().split(/[\s,，。；;、]+/)) {
    const t = raw.trim()
    if (!t) continue
    set.add(t)
    if (t.length > 2 && Array.from(t).some(isCjk)) {
      for (let i = 0; i < t.length - 1; i++) set.add(t.slice(i, i + 2))
    }
  }
  return Array.from(set).sort((a, b) => b.length - a.length)
}

/** 在文本中标记命中关键词的片段（大小写不敏感，重叠区间自动合并） */
export function highlightSegments(text: string, terms: string[]): HighlightSeg[] {
  if (!text) return []
  const valid = terms.map((t) => t.toLowerCase()).filter((t) => t.length > 0)
  if (valid.length === 0) return [{ text, match: false }]
  const lower = text.toLowerCase()
  const ranges: [number, number][] = []
  for (const term of valid) {
    let idx = lower.indexOf(term)
    while (idx >= 0) {
      ranges.push([idx, idx + term.length])
      idx = lower.indexOf(term, idx + term.length)
    }
  }
  if (ranges.length === 0) return [{ text, match: false }]
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1])
  const merged: [number, number][] = []
  for (const r of ranges) {
    const last = merged[merged.length - 1]
    if (last && r[0] <= last[1]) {
      last[1] = Math.max(last[1], r[1])
    } else {
      merged.push([r[0], r[1]])
    }
  }
  const out: HighlightSeg[] = []
  let pos = 0
  for (const [start, end] of merged) {
    if (start > pos) out.push({ text: text.slice(pos, start), match: false })
    out.push({ text: text.slice(start, end), match: true })
    pos = end
  }
  if (pos < text.length) out.push({ text: text.slice(pos), match: false })
  return out
}
