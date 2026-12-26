export interface DiffLine {
  type: 'same' | 'added' | 'removed'
  text: string
  /** 在旧文档中的行号（1 起；新增行为 undefined） */
  oldLine?: number
  /** 在新文档中的行号（1 起；删除行为 undefined） */
  newLine?: number
}

/**
 * 简单的按行 LCS 差异算法：oldText 为基准（旧），newText 为目标（新）。
 * 返回按顺序排列的差异行（same / removed / added），并附带新旧行号。
 */
export function diffLines(oldText: string, newText: string): DiffLine[] {
  const a = (oldText || '').replace(/\r\n/g, '\n').split('\n')
  const b = (newText || '').replace(/\r\n/g, '\n').split('\n')
  const n = a.length
  const m = b.length
  const changed = (): DiffLine[] => {
    const res: DiffLine[] = []
    for (let i = 0; i < n; i++) res.push({ type: 'removed', text: a[i], oldLine: i + 1 })
    for (let j = 0; j < m; j++) res.push({ type: 'added', text: b[j], newLine: j + 1 })
    return res
  }
  // 超大文本退化为“全部删除 + 全部新增”，避免内存与耗时爆炸
  if (n * m > 4_000_000) return changed()

  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const out: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ type: 'same', text: a[i], oldLine: i + 1, newLine: j + 1 })
      i++
      j++
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ type: 'removed', text: a[i], oldLine: i + 1 })
      i++
    } else {
      out.push({ type: 'added', text: b[j], newLine: j + 1 })
      j++
    }
  }
  while (i < n) {
    out.push({ type: 'removed', text: a[i], oldLine: i + 1 })
    i++
  }
  while (j < m) {
    out.push({ type: 'added', text: b[j], newLine: j + 1 })
    j++
  }
  return out
}

export function diffStats(lines: DiffLine[]): { added: number; removed: number; same: number } {
  let added = 0
  let removed = 0
  let same = 0
  for (const l of lines) {
    if (l.type === 'added') added++
    else if (l.type === 'removed') removed++
    else same++
  }
  return { added, removed, same }
}
