/**
 * 会话消息速览：把很长的助手输出整理为“结论 + 要点 + 目录”，
 * 仅用于界面展示，不修改、不截断落库的原始消息；完整内容始终可展开查看。
 */

export type MessageBlock =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'list'; items: string[] }
  | { kind: 'code'; text: string }

export interface AssistantDigestMeta {
  /** 原始内容字符数（不含首尾空白）。 */
  chars: number
  /** 解析出的内容块数。 */
  blocks: number
  /** 报告中的顶层章节数。 */
  sections: number
  /** 报告开始前被折叠的过程旁白条数。 */
  hiddenProgress: number
}

export interface AssistantDigest {
  mode: 'full' | 'running' | 'done'
  brief: string
  bullets: string[]
  outline: string[]
  meta: AssistantDigestMeta
}

/** 客户端在回答末尾自动追加的附件区块，不是用户要看的报告章节。 */
const AUTO_TRAILER_HEADING = /^(修复补丁包|Word\s*文档已生成)$/i

function normalizeNewlines(text: string): string {
  return String(text || '').replace(/\r\n?/g, '\n')
}

/** 去掉常见行内 Markdown 标记，得到可读的单行摘要文本。 */
export function plainSummaryText(text: string): string {
  return String(text || '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

function trimSummary(text: string, max: number): string {
  const clean = plainSummaryText(text)
  if (clean.length <= max) return clean
  let cut = clean.slice(0, max)
  const punctuation = '。！？；.!?;'
  let last = -1
  for (const mark of punctuation) last = Math.max(last, cut.lastIndexOf(mark))
  if (last >= Math.floor(max * 0.55)) cut = cut.slice(0, last + 1)
  return cut.replace(/[，,、；;：:\s]+$/g, '') + '…'
}

/**
 * 将 Markdown 解析为标题、段落、列表与代码块。
 * 摘要只需要结构化信息，因此表格分隔线、水平线与围栏代码内容不参与摘要。
 */
export function parseMessageBlocks(text: string): MessageBlock[] {
  const lines = normalizeNewlines(text).split('\n')
  const blocks: MessageBlock[] = []
  let paragraph: string[] = []
  let list: string[] = []
  let fence: string | null = null
  let code: string[] = []

  const flushParagraph = (): void => {
    const value = paragraph.join(' ').trim()
    if (value) blocks.push({ kind: 'paragraph', text: value })
    paragraph = []
  }
  const flushList = (): void => {
    if (list.length) blocks.push({ kind: 'list', items: list.slice() })
    list = []
  }

  for (const line of lines) {
    const trimmed = line.trim()
    if (fence) {
      if (trimmed.startsWith(fence)) {
        blocks.push({ kind: 'code', text: code.join('\n') })
        code = []
        fence = null
      } else {
        code.push(line)
      }
      continue
    }
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed)
    if (fenceMatch) {
      flushParagraph()
      flushList()
      fence = fenceMatch[1]
      code = []
      continue
    }
    if (!trimmed) {
      flushParagraph()
      flushList()
      continue
    }
    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
    if (heading) {
      flushParagraph()
      flushList()
      blocks.push({ kind: 'heading', level: heading[1].length, text: heading[2].trim() })
      continue
    }
    const item = /^\s*(?:[-*+]|\d+[.)])\s+(.+)$/.exec(line)
    if (item) {
      flushParagraph()
      list.push(item[1].trim())
      continue
    }
    // 表格行不参与速览；其完整内容仍保留在原文中。
    if (/^\s*\|.*\|\s*$/.test(line)) {
      flushParagraph()
      flushList()
      continue
    }
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      flushParagraph()
      flushList()
      continue
    }
    flushList()
    paragraph.push(line.replace(/^\s*>\s?/, ''))
  }
  if (fence) blocks.push({ kind: 'code', text: code.join('\n') })
  else {
    flushParagraph()
    flushList()
  }
  return blocks
}

function conclusionSection(report: MessageBlock[]): MessageBlock[] | null {
  const matches = /结论|总结|摘要|结语|完成情况|执行结果|最终结果|结果概览/
  let best: MessageBlock[] | null = null
  for (let index = 0; index < report.length; index += 1) {
    const block = report[index]
    if (block.kind !== 'heading' || !matches.test(block.text)) continue
    const section: MessageBlock[] = []
    for (let next = index + 1; next < report.length; next += 1) {
      const candidate = report[next]
      if (candidate.kind === 'heading' && candidate.level <= block.level) break
      section.push(candidate)
    }
    if (section.some((item) => item.kind === 'paragraph' || item.kind === 'list')) best = section
  }
  return best
}

function listItems(blocks: MessageBlock[]): string[] {
  return blocks.flatMap((block) => (block.kind === 'list' ? block.items : []))
}

function paragraphs(blocks: MessageBlock[]): string[] {
  return blocks.flatMap((block) => (block.kind === 'paragraph' ? [block.text] : []))
}

function uniqueTrimmed(values: string[], max: number, limit: number): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const value of values) {
    const clean = trimSummary(value, max)
    const key = clean.toLowerCase()
    if (!clean || seen.has(key)) continue
    seen.add(key)
    out.push(clean)
    if (out.length >= limit) break
  }
  return out
}

/**
 * 为一条助手消息生成展示模型。
 * - running：仅展示最新一条进展与过程条数，适合流式执行中查看；
 * - done：长内容展示结论、要点与目录，并折叠报告前的过程旁白；
 * - full：短内容保持原有 Markdown 渲染。
 */
export function buildAssistantDigest(content: string, options: { running?: boolean } = {}): AssistantDigest {
  const text = normalizeNewlines(content).trim()
  const blocks = parseMessageBlocks(text)
  const chars = text.length
  const paragraphBlocks = blocks.filter((block) => block.kind === 'paragraph' || block.kind === 'list').length
  const headings = blocks.filter((block): block is Extract<MessageBlock, { kind: 'heading' }> => block.kind === 'heading')
  const meta: AssistantDigestMeta = { chars, blocks: blocks.length, sections: 0, hiddenProgress: 0 }
  const empty = { brief: '', bullets: [] as string[], outline: [] as string[], meta }

  if (!text) return { mode: 'full', ...empty }
  if (options.running) {
    if (chars <= 180 && blocks.length <= 2) return { mode: 'full', ...empty }
    const last = [...blocks].reverse().find((block) => block.kind === 'paragraph' || block.kind === 'list' || block.kind === 'heading')
    let latest = ''
    if (last?.kind === 'paragraph' || last?.kind === 'heading') latest = trimSummary(last.text, 140)
    else if (last?.kind === 'list') latest = trimSummary(last.items[last.items.length - 1] || '', 140)
    if (!latest) latest = '正在处理…'
    return {
      mode: 'running',
      brief: latest,
      bullets: [],
      outline: [],
      meta: { ...meta, blocks: paragraphBlocks || blocks.length }
    }
  }

  // 多章节报告、带多段/列表的中长回答都适合速览；一两句话、单个小标题和简单清单保持原样。
  const complex = headings.length >= 2 || (chars >= 360 && blocks.length >= 5) || chars >= 420
  if (!complex) return { mode: 'full', ...empty }

  const trailerAt = blocks.findIndex((block) => block.kind === 'heading' && AUTO_TRAILER_HEADING.test(block.text))
  const meaningfulEnd = trailerAt >= 0 ? trailerAt : blocks.length
  const meaningful = blocks.slice(0, meaningfulEnd)
  const firstHeading = meaningful.findIndex((block) => block.kind === 'heading')
  const preamble = firstHeading > 0 ? meaningful.slice(0, firstHeading) : []
  const report = firstHeading >= 0 ? meaningful.slice(firstHeading) : meaningful
  const reportHeadings = report.filter(
    (block): block is Extract<MessageBlock, { kind: 'heading' }> =>
      block.kind === 'heading' && !AUTO_TRAILER_HEADING.test(block.text)
  )
  const minLevel = reportHeadings.length ? Math.min(...reportHeadings.map((heading) => heading.level)) : 0
  const topHeadings = reportHeadings.filter((heading) => heading.level === minLevel)
  let hiddenProgress = preamble.filter((block) => block.kind === 'paragraph' || block.kind === 'list').length
  const conclusion = conclusionSection(report)

  let brief = ''
  let briefFromParagraph = false
  if (conclusion) {
    const firstParagraph = paragraphs(conclusion)[0]
    if (firstParagraph) {
      brief = trimSummary(firstParagraph, 160)
      briefFromParagraph = true
    }
    else {
      const firstItem = listItems(conclusion)[0]
      if (firstItem) brief = trimSummary(firstItem, 160)
    }
  }
  if (!brief) {
    if (firstHeading >= 0) {
      const firstParagraph = paragraphs(report)[0]
      if (firstParagraph) {
        brief = trimSummary(firstParagraph, 160)
        briefFromParagraph = true
      }
      else {
        const firstItem = listItems(report)[0]
        if (firstItem) brief = trimSummary(firstItem, 160)
      }
    } else {
      // 没有正式章节的过程流水：只留最新一段，不把一长串步骤旁白当正文。
      const lastParagraph = [...paragraphs(report)].reverse()[0]
      if (lastParagraph) {
        brief = trimSummary(lastParagraph, 160)
        briefFromParagraph = true
      }
      else {
        const lastItem = [...listItems(report)].reverse()[0]
        if (lastItem) brief = trimSummary(lastItem, 160)
      }
    }
  }

  // 有结论或章节的报告：优先用结论/章节里的列表，其次是段落；
  // 没有章节：只取结尾的明确清单作要点，纯过程旁白不提取，避免再造一份长篇摘要。
  let candidates: string[] = []
  if (conclusion) candidates = listItems(conclusion).length ? listItems(conclusion) : paragraphs(conclusion)
  else if (firstHeading >= 0) candidates = listItems(report).length ? listItems(report) : paragraphs(report)
  else {
    candidates = listItems(meaningful)
    const bodyParagraphs = paragraphs(meaningful)
    hiddenProgress = briefFromParagraph ? Math.max(0, bodyParagraphs.length - 1) : Math.max(0, bodyParagraphs.length)
    if (!bodyParagraphs.length && candidates.length) hiddenProgress = Math.max(0, candidates.length - 1)
  }
  const bullets = uniqueTrimmed(candidates, 120, 4).filter((item) => item.replace(/…$/, '') !== brief.replace(/…$/, ''))

  const outline = topHeadings.map((heading) => trimSummary(heading.text, 60)).filter(Boolean).slice(0, 5)

  return {
    mode: 'done',
    brief: brief || (outline[0] ? `共 ${topHeadings.length} 个章节：${outline[0]}` : '内容已整理，展开可查看完整全文。'),
    bullets,
    outline: topHeadings.length >= 2 ? outline : [],
    meta: {
      chars,
      blocks: blocks.length,
      sections: topHeadings.length,
      hiddenProgress
    }
  }
}
