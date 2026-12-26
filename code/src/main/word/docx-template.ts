/**
 * 专业文档 Word(.docx) 模板生成器
 * 参考常见的正式技术文档版式：
 * - A4 页面，四边页边距 2.2cm；页眉右侧文档名+版本，页脚居中“第 X 页”
 * - 封面：品牌名、平台名、文档标题、英文标题、说明文字、文档信息表
 * - 目录页：章 / 节两级目录
 * - 正文：微软雅黑，Heading1 17pt #1E3A5F / Heading2 13pt #2C5282 / Heading3 11.5pt #596370
 * - 表格：Table Grid，表头 #2C5282 底白字加粗
 */

export type DocProfileKey = 'srs' | 'detailed' | 'architecture' | 'plan' | 'solution' | 'review' | 'workflow' | 'generic'

export interface DocProfile {
  key: DocProfileKey
  label: string
  english: string
  code: string
  keywords: string[]
}

export const DOC_PROFILES: DocProfile[] = [
  {
    key: 'srs',
    label: '需求规格说明书',
    english: 'Software Requirements Specification',
    code: 'QS-SRS-001',
    keywords: ['需求规格说明书', '需求规格', '软件需求规格']
  },
  {
    key: 'detailed',
    label: '详细设计文档',
    english: 'Detailed Design Document',
    code: 'QS-DDD-001',
    keywords: ['详细设计文档', '详细设计', '详细设计方案']
  },
  {
    key: 'architecture',
    label: '架构设计文档',
    english: 'Architecture Design Document',
    code: 'QS-ADD-001',
    keywords: ['架构设计文档', '架构设计', '技术架构']
  },
  {
    key: 'plan',
    label: '开发计划',
    english: 'Development Plan',
    code: 'QS-PLAN-001',
    keywords: ['开发计划', '项目计划', '实施计划']
  },
  {
    key: 'solution',
    label: '产品方案说明书',
    english: 'Product Solution Specification',
    code: 'QS-PSS-001',
    keywords: ['产品方案说明书', '产品方案', '方案说明书', '产品说明书']
  },
  {
    key: 'review',
    label: '代码安全漏洞扫描报告',
    english: 'Code Security Review Report',
    code: 'QS-SEC-001',
    keywords: ['代码安全扫描报告', '安全漏洞扫描报告', '漏洞扫描报告', '代码走查报告', '代码安全扫描', '漏洞扫描', '代码走查']
  },
  {
    key: 'workflow',
    label: '工作流执行报告',
    english: 'Workflow Execution Report',
    code: 'QS-WF-001',
    keywords: ['工作流执行报告', '执行报告', '工作流报告']
  }
]

export const GENERIC_PROFILE: DocProfile = {
  key: 'generic',
  label: '技术文档',
  english: 'Technical Document',
  code: 'QS-DOC-001',
  keywords: []
}

export function detectDocProfile(text: string): DocProfile {
  const s = String(text || '')
  for (const profile of DOC_PROFILES) {
    if (profile.keywords.some((k) => s.includes(k))) return profile
  }
  return GENERIC_PROFILE
}

export interface ExtractedDocument {
  title: string
  profile: DocProfile
  markdown: string
  filename: string
}

function sanitizeFileName(name: string): string {
  return (
    String(name || '文档')
      .replace(/[\\/:*?"<>|\r\n\t]+/g, '_')
      .replace(/\s+/g, '')
      .replace(/^_+|_+$/g, '')
      .slice(0, 60) || '文档'
  )
}

function escapeXml(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function stripInlineMarkdown(s: string): string {
  return String(s || '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1（$2）')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1$2')
    .replace(/\\([\\`*_{}[\]()#+\-.!|>])/g, '$1')
    .trim()
}

type Block =
  | { type: 'heading'; level: number; text: string }
  | { type: 'paragraph'; lines: string[] }
  | { type: 'bullet'; text: string; indent: number }
  | { type: 'numbered'; text: string; indent: number }
  | { type: 'code'; lines: string[] }
  | { type: 'table'; rows: string[][] }
  | { type: 'quote'; lines: string[] }
  | { type: 'hr' }

function isTableSeparator(line: string): boolean {
  return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line) || /^\s*\|?\s*:?-{2,}:?\s*\|\s*$/.test(line)
}

function splitTableRow(line: string): string[] {
  let s = line.trim()
  if (s.startsWith('|')) s = s.slice(1)
  if (s.endsWith('|')) s = s.slice(0, -1)
  const cells: string[] = []
  let cur = ''
  let esc = false
  for (const ch of s) {
    if (esc) {
      cur += ch
      esc = false
      continue
    }
    if (ch === '\\') {
      esc = true
      continue
    }
    if (ch === '|') {
      cells.push(stripInlineMarkdown(cur))
      cur = ''
    } else cur += ch
  }
  cells.push(stripInlineMarkdown(cur))
  return cells
}

function parseMarkdown(md: string): { blocks: Block[]; headings: { level: number; text: string }[] } {
  const lines = String(md || '').replace(/\r\n?/g, '\n').split('\n')
  const blocks: Block[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) {
      i++
      continue
    }
    const fence = /^\s*```/.exec(line)
    if (fence) {
      const codeLines: string[] = []
      i++
      while (i < lines.length && !/^\s*```/.test(lines[i])) {
        codeLines.push(lines[i])
        i++
      }
      if (i < lines.length) i++
      blocks.push({ type: 'code', lines: codeLines })
      continue
    }
    if (/^\s*\|.+\|\s*$/.test(line) && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const header = splitTableRow(line)
      i += 2
      const rows: string[][] = [header]
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
        const cells = splitTableRow(lines[i])
        while (cells.length < header.length) cells.push('')
        rows.push(cells.slice(0, header.length))
        i++
      }
      blocks.push({ type: 'table', rows })
      continue
    }
    const h = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line)
    if (h) {
      blocks.push({ type: 'heading', level: h[1].length, text: stripInlineMarkdown(h[2]) })
      i++
      continue
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      blocks.push({ type: 'hr' })
      i++
      continue
    }
    if (/^\s*>\s?/.test(line)) {
      const q: string[] = []
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        q.push(stripInlineMarkdown(lines[i].replace(/^\s*>\s?/, '')))
        i++
      }
      blocks.push({ type: 'quote', lines: q })
      continue
    }
    const bm = /^(\s*)[-*+]\s+(.*)$/.exec(line)
    if (bm) {
      blocks.push({ type: 'bullet', text: stripInlineMarkdown(bm[2]), indent: Math.min(3, Math.floor(bm[1].length / 2)) })
      i++
      continue
    }
    const nm = /^(\s*)(\d+[.)])\s+(.*)$/.exec(line)
    if (nm) {
      blocks.push({ type: 'numbered', text: `${nm[2]} ${stripInlineMarkdown(nm[3])}`, indent: Math.min(3, Math.floor(nm[1].length / 2)) })
      i++
      continue
    }
    const para: string[] = []
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(#{1,6})\s+/.test(lines[i]) &&
      !/^\s*```/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^(\s*)[-*+]\s+/.test(lines[i]) &&
      !/^(\s*)(\d+[.)])\s+/.test(lines[i]) &&
      !(/^\s*\|.+\|\s*$/.test(lines[i]) && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      para.push(lines[i].trim())
      i++
    }
    if (para.length) blocks.push({ type: 'paragraph', lines: para.map(stripInlineMarkdown) })
  }
  const headings = blocks.filter((b): b is Extract<Block, { type: 'heading' }> => b.type === 'heading').map((b) => ({ level: b.level, text: b.text }))
  return { blocks, headings }
}

/** 从步骤输出中提取一个或多个文档（支持一次输出多份文档，H1 为文档标题） */
export function extractWorkflowDocuments(input: { stepName: string; prompt?: string; output: string }): ExtractedDocument[] {
  const output = String(input.output || '').trim()
  if (!output) return []
  const lines = output.replace(/\r\n?/g, '\n').split('\n')
  const h1Indexes: { line: number; title: string }[] = []
  lines.forEach((ln, idx) => {
    const m = /^#\s+(.+?)\s*#*\s*$/.exec(ln)
    if (m) h1Indexes.push({ line: idx, title: stripInlineMarkdown(m[1]) })
  })
  const docMatchedH1 = h1Indexes.filter((h) => detectDocProfile(h.title).key !== 'generic')
  const docs: ExtractedDocument[] = []
  const usedNames = new Map<string, number>()
  const uniqueName = (title: string): string => {
    const base = sanitizeFileName(title)
    const n = (usedNames.get(base) || 0) + 1
    usedNames.set(base, n)
    return n === 1 ? `${base}.docx` : `${base}-${n}.docx`
  }
  const pushDoc = (title: string, markdown: string, profileText: string): void => {
    let md = markdown.trim()
    // 去掉文档开头重复的文档标题 H1
    md = md.replace(/^#\s+[^\n]*\n+/, (m) => (detectDocProfile(m).key !== 'generic' || m.replace(/^#\s+/, '').trim() === title ? '' : m))
    const profile = detectDocProfile(`${title}\n${profileText}`)
    const finalTitle = profile.key !== 'generic' ? profile.label : title || profile.label
    docs.push({ title: finalTitle, profile, markdown: md, filename: uniqueName(finalTitle) })
  }
  // 多个文档：至少两个 H1 标题命中不同文档类型
  const distinctTypes = new Set(docMatchedH1.map((h) => detectDocProfile(h.title).key))
  if (h1Indexes.length >= 2 && distinctTypes.size >= 2) {
    for (let k = 0; k < h1Indexes.length; k++) {
      const cur = h1Indexes[k]
      const end = k + 1 < h1Indexes.length ? h1Indexes[k + 1].line : lines.length
      const body = lines.slice(cur.line + 1, end).join('\n')
      pushDoc(cur.title, body, `${cur.title}\n${body.slice(0, 1200)}`)
    }
    return docs.filter((d) => d.markdown.trim().length > 0)
  }
  // 单文档：使用 H1 标题或步骤名/提示词识别文档类型
  const firstH1 = h1Indexes[0]?.title || ''
  const body = firstH1 ? lines.slice(h1Indexes[0].line + 1).join('\n') : output
  const title = firstH1 || input.stepName || '技术文档'
  const bodyForType = `${input.stepName}\n${input.prompt || ''}\n${output.slice(0, 2000)}`
  const profile = detectDocProfile(bodyForType)
  const finalTitle = profile.key !== 'generic' ? profile.label : title
  docs.push({
    title: finalTitle,
    profile,
    markdown: body,
    filename: uniqueName(finalTitle)
  })
  return docs
}

// ---------------- OOXML helpers ----------------

const FONT = '微软雅黑'
const COLOR_PRIMARY = '1F4E79'
const COLOR_H2 = '2E75B6'
const COLOR_MUTED = '596370'
const CONTENT_WIDTH_DXA = 9638

function rPr(opts: { size?: number; bold?: boolean; color?: string; font?: string; italic?: boolean } = {}): string {
  const sz = opts.size ? `<w:sz w:val="${opts.size}"/><w:szCs w:val="${opts.size}"/>` : ''
  const b = opts.bold === true ? '<w:b/><w:bCs/>' : opts.bold === false ? '<w:b w:val="0"/>' : ''
  const color = opts.color ? `<w:color w:val="${opts.color}"/>` : ''
  const font = opts.font || FONT
  const i = opts.italic ? '<w:i/>' : ''
  return `<w:rPr><w:rFonts w:ascii="${font}" w:hAnsi="${font}" w:eastAsia="${font}" w:cs="${font}"/>${b}${i}${color}${sz}</w:rPr>`
}

function run(text: string, opts: { size?: number; bold?: boolean; color?: string; font?: string; italic?: boolean } = {}): string {
  return `<w:r>${rPr(opts)}<w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r>`
}

function para(inner: string, pPr = ''): string {
  return `<w:p>${pPr ? `<w:pPr>${pPr}</w:pPr>` : ''}${inner}</w:p>`
}

function pageBreak(): string {
  return '<w:p><w:r><w:br w:type="page"/></w:r></w:p>'
}

function sectionPropsXml(orientation: 'portrait' | 'landscape', theme: DocxTheme): string {
  const landscape = orientation === 'landscape'
  const pgSz = landscape ? '<w:pgSz w:w="16838" w:h="11906" w:orient="landscape"/>' : '<w:pgSz w:w="11906" w:h="16838"/>'
  const pgMar = landscape
    ? '<w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="720" w:footer="720" w:gutter="0"/>'
    : `<w:pgMar w:top="${theme.marginTop}" w:right="${theme.marginRight}" w:bottom="${theme.marginBottom}" w:left="${theme.marginLeft}" w:header="720" w:footer="720" w:gutter="0"/>`
  return `<w:sectPr><w:headerReference w:type="default" r:id="rId3"/><w:footerReference w:type="default" r:id="rId4"/>${pgSz}${pgMar}<w:cols w:space="720"/><w:docGrid w:linePitch="360"/></w:sectPr>`
}

function shade(fill: string): string {
  return `<w:shd w:val="clear" w:color="auto" w:fill="${fill}"/>`
}

function buildTable(rows: string[][], opts: { cover?: boolean; theme?: DocxTheme; landscape?: boolean } = {}): string {
  const theme = opts.theme || DEFAULT_THEME
  if (!rows.length) return ''
  const cols = Math.max(...rows.map((r) => r.length), 1)
  const total = opts.cover ? 8050 : opts.landscape ? 14570 : CONTENT_WIDTH_DXA
  const colW = Math.floor(total / cols)
  const tblW = total
  const isCodesentry = theme.heading1Color === '1F2937'
  const isIssueTable = !opts.cover && cols >= 6 && rows[0] && /^(编号|序号)$/.test(String(rows[0][0] ?? '').trim())
  const dataSize = isIssueTable ? 16 : 18
  const grid = Array.from({ length: cols }, () => `<w:gridCol w:w="${colW}"/>`).join('')
  const trs = rows
    .map((r, ri) => {
      const isHeader = !opts.cover && ri === 0
      const cells = Array.from({ length: cols }, (_, ci) => {
        const text = r[ci] ?? ''
        const cellW = opts.cover ? (ci === 0 ? 2400 : total - 2400) : colW
        const shd = isHeader ? shade(theme.tableHeaderFill) : !opts.cover && !isCodesentry && ri % 2 === 0 ? shade('EDF3FA') : ''
        const runOpts = opts.cover
          ? { size: 20, bold: ci === 0, color: ci === 0 ? COLOR_PRIMARY : undefined }
          : isHeader
            ? { size: dataSize, bold: true, color: theme.tableHeaderText }
            : { size: dataSize, bold: false, color: theme.tableBodyText || undefined }
        const jc = opts.cover && ci === 0 ? 'center' : isHeader ? 'center' : ''
        const pPr = `${jc ? `<w:jc w:val="${jc}"/>` : ''}<w:spacing w:after="0" w:line="264" w:lineRule="auto"/>`
        return `<w:tc><w:tcPr><w:tcW w:type="dxa" w:w="${cellW}"/>${shd}</w:tcPr>${para(run(text, runOpts), pPr)}</w:tc>`
      }).join('')
      return `<w:tr>${isHeader ? '<w:trPr><w:tblHeader/></w:trPr>' : '<w:trPr><w:cantSplit/></w:trPr>'}${cells}</w:tr>`
    })
    .join('')
  return `<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:type="dxa" w:w="${tblW}"/>${opts.cover ? '<w:jc w:val="center"/>' : ''}<w:tblLook w:val="04A0" w:firstRow="1" w:lastRow="0" w:firstColumn="1" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/></w:tblPr><w:tblGrid>${grid}</w:tblGrid>${trs}</w:tbl>`
}

/** 封面信息表：两列等宽，左列为右对齐加粗标签，右列为内容（与代码走查报告模板一致） */
function buildCoverInfoTable(rows: { label: string; value: string }[], theme: DocxTheme): string {
  if (!rows.length) return ''
  const total = CONTENT_WIDTH_DXA
  const colW = Math.floor(total / 2)
  const trs = rows
    .map((r) => {
      const labelCell = `<w:tc><w:tcPr><w:tcW w:type="dxa" w:w="${colW}"/></w:tcPr>${para(
        run(r.label, { size: 22, bold: true }),
        '<w:jc w:val="right"/><w:spacing w:after="0" w:line="264" w:lineRule="auto"/>'
      )}</w:tc>`
      const valueCell = `<w:tc><w:tcPr><w:tcW w:type="dxa" w:w="${total - colW}"/></w:tcPr>${para(
        run(r.value, { size: 22, bold: false, color: theme.tableBodyText || undefined }),
        '<w:spacing w:after="0" w:line="264" w:lineRule="auto"/>'
      )}</w:tc>`
      return `<w:tr><w:trPr><w:cantSplit/></w:trPr>${labelCell}${valueCell}</w:tr>`
    })
    .join('')
  return `<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:type="dxa" w:w="${total}"/><w:jc w:val="center"/><w:tblLayout w:type="fixed"/><w:tblLook w:val="04A0" w:firstRow="0" w:lastRow="0" w:firstColumn="0" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/></w:tblPr><w:tblGrid><w:gridCol w:w="${colW}"/><w:gridCol w:w="${total - colW}"/></w:tblGrid>${trs}</w:tbl>`
}

export interface DocxCoverOptions {
  title?: string
  subtitle?: string
  label?: string
  /** 封面信息表（与参考模板一致的两列表格） */
  info?: { label: string; value: string }[]
  /** 报告编号 / 版本行 */
  meta?: string
  /** 密级行 */
  classification?: string
  note?: string
  headerText?: string
  footerLabel?: string
}

/** 文档主题（default = Dawnstack 通用模板风格；codesentry = CodeSentry 报告风格） */
export interface DocxTheme {
  heading1Color: string
  heading2Color: string
  heading3Color: string
  heading1Size: number
  heading2Size: number
  heading3Size: number
  tableHeaderFill: string
  tableHeaderText: string
  tableBodyText: string
  tableBorder: string
  headerColor: string
  footerColor: string
  marginTop: number
  marginBottom: number
  marginLeft: number
  marginRight: number
}

const DEFAULT_THEME: DocxTheme = {
  heading1Color: COLOR_PRIMARY,
  heading2Color: COLOR_H2,
  heading3Color: COLOR_H2,
  heading1Size: 32,
  heading2Size: 26,
  heading3Size: 23,
  tableHeaderFill: '2E75B6',
  tableHeaderText: 'FFFFFF',
  tableBodyText: '',
  tableBorder: 'auto',
  headerColor: '99A3B0',
  footerColor: COLOR_MUTED,
  marginTop: 1440,
  marginBottom: 1440,
  marginLeft: 1134,
  marginRight: 1134
}

const CODESENTRY_THEME: DocxTheme = {
  heading1Color: '1F2937',
  heading2Color: '1F2937',
  heading3Color: '1F2937',
  heading1Size: 32,
  heading2Size: 25,
  heading3Size: 23,
  tableHeaderFill: 'EDF2FF',
  tableHeaderText: '1F2937',
  tableBodyText: '374151',
  tableBorder: 'D9D9D9',
  headerColor: '86909C',
  footerColor: '86909C',
  marginTop: 1418,
  marginBottom: 1418,
  marginLeft: 1134,
  marginRight: 1134
}

function buildDocumentXml(spec: {
  title: string
  english: string
  code: string
  description: string
  markdown: string
  version: string
  date: string
  cover?: DocxCoverOptions
  theme?: DocxTheme
  /** 需要横向排版的章节范围（例如 [4, 6] 表示第 4～6 章使用横向页面） */
  landscapeChapters?: [number, number]
}): string {
  const theme = spec.theme || DEFAULT_THEME
  const isStandard = theme.heading1Color !== '1F2937'
  const { blocks, headings } = parseMarkdown(spec.markdown)
  const minLevel = headings.length ? Math.min(...headings.map((h) => h.level)) : 1
  const mapped = (lvl: number): number => Math.min(3, Math.max(1, lvl - minLevel + 1))
  const parts: string[] = []

  // ===== 封面 =====
  if (spec.cover) {
    const c = spec.cover
    const cs = theme.heading1Color === '1F2937'
    const coverTitleColor = cs ? '1F2937' : '1F4E79'
    const coverSubColor = cs ? '4E5969' : '595959'
    const coverLabelColor = cs ? '165DFF' : '2E75B6'
    const coverMetaColor = cs ? '86909C' : '808080'
    for (let i = 0; i < (isStandard ? 4 : 3); i++) parts.push(para('', '<w:spacing w:after="0"/>'))
    parts.push(para(run(c.title || spec.title, { size: 48, bold: true, color: coverTitleColor }), '<w:spacing w:after="180"/><w:jc w:val="center"/>'))
    if (c.subtitle) parts.push(para(run(c.subtitle, { size: 23, bold: false, color: coverSubColor }), '<w:spacing w:after="120"/><w:jc w:val="center"/>'))
    for (let i = 0; i < (c.info?.length ? 1 : 5); i++) parts.push(para('', '<w:spacing w:after="0"/>'))
    if (c.label) parts.push(para(run(c.label, { size: 40, bold: true, color: coverLabelColor }), `<w:spacing w:after="${c.info?.length ? '120' : '400'}"/><w:jc w:val="center"/>`))
    if (c.info?.length) {
      for (let i = 0; i < 5; i++) parts.push(para('', '<w:spacing w:after="0"/>'))
      parts.push(buildCoverInfoTable(c.info, theme))
      for (let i = 0; i < 6; i++) parts.push(para('', '<w:spacing w:after="0"/>'))
    } else {
      if (c.meta) parts.push(para(run(c.meta, { size: 20, bold: false, color: coverMetaColor }), '<w:spacing w:after="120"/><w:jc w:val="center"/>'))
      if (c.classification) parts.push(para(run(c.classification, { size: 18, bold: false, color: coverMetaColor }), '<w:spacing w:after="120"/><w:jc w:val="center"/>'))
      for (let i = 0; i < 4; i++) parts.push(para('', '<w:spacing w:after="0"/>'))
    }
    if (c.note) parts.push(para(run(c.note, { size: 18, bold: false, color: coverMetaColor }), '<w:spacing w:after="120"/><w:jc w:val="center"/>'))
    parts.push(pageBreak())
  } else {
    parts.push(para('', '<w:spacing w:after="0"/>'))
    parts.push(para('', '<w:spacing w:after="0"/>'))
    parts.push(para('', '<w:spacing w:after="0"/>'))
  parts.push(para(run('Dawnstack', { size: 60, bold: true, color: COLOR_PRIMARY }), '<w:spacing w:after="120"/><w:jc w:val="center"/>'))
    parts.push(para(run('多 Agent 协作桌面客户端', { size: 30, bold: false, color: COLOR_H2 }), '<w:spacing w:after="800"/><w:jc w:val="center"/>'))
    parts.push(para(run(spec.title, { size: 68, bold: true, color: COLOR_PRIMARY }), '<w:spacing w:after="120"/><w:jc w:val="center"/>'))
    parts.push(para(run(spec.english, { size: 26, bold: false, color: COLOR_MUTED }), '<w:spacing w:after="520"/><w:jc w:val="center"/>'))
    // 文档信息表（封面页）
    const infoRows = [
      ['文档版本', `V${spec.version}`],
      ['产品版本', 'V1.0.0'],
      ['文档编号', spec.code],
      ['编制日期', spec.date],
    ['编制单位', 'Dawnstack 产品团队'],
      ['密　　级', '内部公开']
    ]
    parts.push(buildTable(infoRows, { cover: true, theme }))
    for (let i = 0; i < 4; i++) parts.push(para('', '<w:spacing w:after="0"/>'))
    parts.push(para(run(spec.description, { size: 17, bold: false, color: COLOR_MUTED }), '<w:jc w:val="center"/>'))
    parts.push(pageBreak())
  }

  // ===== 目录 =====
  const isCodeSentry = theme.heading1Color === '1F2937'
  if (isCodeSentry) {
    parts.push(para(run('目  录', { size: 32, bold: true, color: theme.heading1Color }), '<w:spacing w:after="280"/><w:jc w:val="center"/>'))
  } else {
    parts.push(para(run('目  录'), '<w:pStyle w:val="Heading1"/><w:jc w:val="center"/>'))
  }
  for (const h of headings) {
    const lvl = mapped(h.level)
    if (lvl === 1) {
      parts.push(para(run(h.text, { size: 22, bold: true, color: theme.heading1Color }), '<w:spacing w:before="120" w:after="20" w:line="300" w:lineRule="auto"/>'))
    } else if (lvl === 2) {
      parts.push(para(run(h.text, { size: 20, bold: false, color: isCodeSentry ? COLOR_MUTED : undefined }), '<w:spacing w:after="0" w:line="280" w:lineRule="auto"/><w:ind w:left="510"/>'))
    }
  }
  parts.push(pageBreak())

  // ===== 正文 =====
  let landscapeActive = false
  const [landscapeStart, landscapeEnd] = spec.landscapeChapters || [0, 0]
  for (const b of blocks) {
    if (b.type === 'heading') {
      const lvl = mapped(b.level)
      if (lvl === 1 && landscapeStart > 0) {
        const m = /^第\s*(\d+)\s*章/.exec(b.text)
        if (m) {
          const chapter = Number(m[1])
          if (chapter === landscapeStart && !landscapeActive) {
            parts.push(para('', sectionPropsXml('portrait', theme)))
            landscapeActive = true
          } else if (landscapeActive && chapter > landscapeEnd) {
            parts.push(para('', sectionPropsXml('landscape', theme)))
            landscapeActive = false
          }
        }
      }
      if (lvl === 1) parts.push(para(run(b.text), '<w:pStyle w:val="Heading1"/>'))
      else if (lvl === 2) parts.push(para(run(b.text), '<w:pStyle w:val="Heading2"/>'))
      else parts.push(para(run(b.text), '<w:pStyle w:val="Heading3"/>'))
    } else if (b.type === 'paragraph') {
      const txt = b.lines.join('\n')
      const inner = b.lines
        .map((l, idx) => `${idx > 0 ? '<w:r><w:br/></w:r>' : ''}${run(l, { size: 21, bold: false })}`)
        .join('')
      void txt
      parts.push(
        para(
          inner,
          isStandard ? '<w:spacing w:after="80"/><w:ind w:firstLine="420"/>' : '<w:spacing w:after="120" w:line="336" w:lineRule="auto"/><w:ind w:firstLine="420"/>'
        )
      )
    } else if (b.type === 'bullet' || b.type === 'numbered') {
      const prefix = b.type === 'bullet' ? '• ' : ''
      const indent = 420 + b.indent * 240
      parts.push(
        para(
          run(prefix + b.text, { size: 21, bold: false }),
          isStandard
            ? `<w:spacing w:after="40"/><w:ind w:left="${b.type === 'bullet' ? 360 : indent + 210}" w:hanging="${b.type === 'bullet' ? 360 : 210}"/>`
            : `<w:spacing w:after="60" w:line="320" w:lineRule="auto"/><w:ind w:left="${indent + 210}" w:hanging="210"/>`
        )
      )
    } else if (b.type === 'code') {
      for (const ln of b.lines.length ? b.lines : ['']) {
        parts.push(
          para(
            run(ln || ' ', { size: 18, font: 'Consolas', color: '1F2937' }),
            `<w:spacing w:after="0" w:line="240" w:lineRule="auto"/>${shade('F2F4F7')}<w:ind w:left="240" w:right="240"/>`
          )
        )
      }
      parts.push(para('', '<w:spacing w:after="60"/>'))
    } else if (b.type === 'quote') {
      const inner = b.lines.map((l, idx) => `${idx > 0 ? '<w:r><w:br/></w:r>' : ''}${run(l, { size: 20, color: COLOR_MUTED })}`).join('')
      parts.push(para(inner, '<w:spacing w:after="120" w:line="320" w:lineRule="auto"/><w:ind w:left="420"/><w:pBdr><w:left w:val="single" w:sz="18" w:space="6" w:color="2C5282"/></w:pBdr>'))
    } else if (b.type === 'table') {
      parts.push(buildTable(b.rows, { theme, landscape: landscapeActive }))
      parts.push(para('', '<w:spacing w:after="80"/>'))
    } else if (b.type === 'hr') {
      parts.push(para('', '<w:pBdr><w:bottom w:val="single" w:sz="4" w:space="1" w:color="D0D7DE"/></w:pBdr>'))
    }
  }

  const sectPr = sectionPropsXml(landscapeActive ? 'landscape' : 'portrait', theme)
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>${parts.join('')}${sectPr}</w:body></w:document>`
}

function buildStylesXml(theme: DocxTheme = DEFAULT_THEME): string {
  const isCodesentry = theme.heading1Color === '1F2937'
  const docDefaultsSpacing = isCodesentry
    ? '<w:spacing w:after="120" w:line="336" w:lineRule="auto"/>'
    : '<w:spacing w:after="200" w:line="276" w:lineRule="auto"/>'
  const normalSpacing = isCodesentry
    ? '<w:spacing w:before="0" w:after="120" w:line="336" w:lineRule="auto"/>'
    : '<w:spacing w:line="324" w:lineRule="auto" w:after="80"/>'
  const heading1Spacing = isCodesentry
    ? '<w:spacing w:before="320" w:after="200" w:line="336" w:lineRule="auto"/>'
    : '<w:spacing w:before="200" w:after="120"/>'
  const heading2Spacing = isCodesentry
    ? '<w:spacing w:before="240" w:after="120" w:line="336" w:lineRule="auto"/>'
    : '<w:spacing w:before="200" w:after="120"/>'
  const heading3Spacing = isCodesentry
    ? '<w:spacing w:before="160" w:after="80" w:line="336" w:lineRule="auto"/>'
    : '<w:spacing w:before="200" w:after="120"/>'
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="${FONT}" w:hAnsi="${FONT}" w:eastAsia="${FONT}" w:cs="${FONT}"/><w:sz w:val="21"/><w:szCs w:val="21"/><w:lang w:val="en-US" w:eastAsia="zh-CN"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr>${docDefaultsSpacing}</w:pPr></w:pPrDefault></w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/><w:pPr>${normalSpacing}</w:pPr><w:rPr><w:rFonts w:ascii="${FONT}" w:hAnsi="${FONT}" w:eastAsia="${FONT}"/><w:sz w:val="21"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:keepLines/>${heading1Spacing}<w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:rFonts w:ascii="${FONT}" w:hAnsi="${FONT}" w:eastAsia="${FONT}"/><w:b/><w:bCs/><w:color w:val="${theme.heading1Color}"/><w:sz w:val="${theme.heading1Size}"/><w:szCs w:val="${theme.heading1Size}"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:keepLines/>${heading2Spacing}<w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:rFonts w:ascii="${FONT}" w:hAnsi="${FONT}" w:eastAsia="${FONT}"/><w:b/><w:bCs/><w:color w:val="${theme.heading2Color}"/><w:sz w:val="${theme.heading2Size}"/><w:szCs w:val="${theme.heading2Size}"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:keepLines/>${heading3Spacing}<w:outlineLvl w:val="2"/></w:pPr><w:rPr><w:rFonts w:ascii="${FONT}" w:hAnsi="${FONT}" w:eastAsia="${FONT}"/><w:b/><w:bCs/><w:color w:val="${theme.heading3Color}"/><w:sz w:val="${theme.heading3Size}"/><w:szCs w:val="${theme.heading3Size}"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Header"><w:name w:val="header"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr><w:rPr><w:sz w:val="17"/><w:color w:val="99A3B0"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Footer"><w:name w:val="footer"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr><w:rPr><w:sz w:val="18"/><w:color w:val="${COLOR_MUTED}"/></w:rPr></w:style>
  <w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:basedOn w:val="TableNormal"/><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="${theme.tableBorder}"/><w:left w:val="single" w:sz="4" w:space="0" w:color="${theme.tableBorder}"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="${theme.tableBorder}"/><w:right w:val="single" w:sz="4" w:space="0" w:color="${theme.tableBorder}"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="${theme.tableBorder}"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="${theme.tableBorder}"/></w:tblBorders><w:tblCellMar><w:top w:w="40" w:type="dxa"/><w:left w:w="90" w:type="dxa"/><w:bottom w:w="40" w:type="dxa"/><w:right w:w="90" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>
  <w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:tblPr><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>
</w:styles>`
}

function buildHeaderXml(headerText: string, theme: DocxTheme = DEFAULT_THEME): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${para(
    run(headerText, { size: 17, bold: false, color: theme.headerColor }),
    '<w:pStyle w:val="Header"/><w:jc w:val="right"/>'
  )}</w:hdr>`
}

function buildFooterXml(extraLabel?: string, theme: DocxTheme = DEFAULT_THEME): string {
  const r = rPr({ size: 18, bold: false, color: theme.footerColor })
  const label = extraLabel ? `    ${escapeXml(extraLabel)}` : ''
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:pPr><w:pStyle w:val="Footer"/><w:jc w:val="center"/><w:spacing w:after="0"/></w:pPr><w:r>${r}<w:t xml:space="preserve">第 </w:t></w:r><w:fldSimple w:instr="PAGE"><w:r><w:t>1</w:t></w:r></w:fldSimple><w:r>${r}<w:t xml:space="preserve"> 页${label}</w:t></w:r></w:p></w:ftr>`
}

// ---------------- 极简 ZIP（STORE，无外部依赖） ----------------
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

export function createZip(entries: { name: string; data: Buffer }[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8')
    const crc = crc32(e.data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0x5821, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(e.data.length, 18)
    local.writeUInt32LE(e.data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    localParts.push(local, nameBuf, e.data)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0x5821, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(e.data.length, 20)
    central.writeUInt32LE(e.data.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    centralParts.push(central, nameBuf)
    offset += local.length + nameBuf.length + e.data.length
  }
  const centralBuf = Buffer.concat(centralParts)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralBuf.length, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)
  return Buffer.concat([...localParts, centralBuf, end])
}

export interface BuildDocxInput {
  title: string
  markdown: string
  profile?: DocProfile
  brand?: string
  platform?: string
  version?: string
  date?: string
  docNumber?: string
  description?: string
  cover?: DocxCoverOptions
  theme?: 'default' | 'codesentry'
  /** 需要横向排版的章节范围（例如 [4, 6]） */
  landscapeChapters?: [number, number]
}

/** 生成符合模板标准（封面 / 目录 / 页眉页脚 / 标题 / 表格样式）的 .docx Buffer */
export function buildDocx(input: BuildDocxInput): Buffer {
  const profile = input.profile || detectDocProfile(`${input.title}\n${input.markdown.slice(0, 1200)}`)
  const title = input.title || profile.label
  const brand = input.brand || 'Dawnstack'
  const platform = input.platform || '多 Agent 协作桌面客户端'
  const version = input.version || '1.0'
  const date = input.date || new Date().toISOString().slice(0, 10)
  const code = input.docNumber || profile.code
  const description = input.description || `本文档由 Dawnstack 工作流自动生成，内容对应任务执行结果，可作为项目交付与评审依据。`
  // 若指定了自定义标题而非模板标准标签，封面显示标题；英文/编号沿用识别到的文档类型
  const theme = input.theme === 'codesentry' ? CODESENTRY_THEME : DEFAULT_THEME
  const docXml = buildDocumentXml({
    title,
    english: profile.key === 'generic' ? 'Technical Document' : profile.english,
    code,
    description,
    markdown: input.markdown,
    version,
    date,
    cover: input.cover,
    theme,
    landscapeChapters: input.landscapeChapters
  }).replace('<w:t xml:space="preserve">Dawnstack</w:t>', `<w:t xml:space="preserve">${escapeXml(brand)}</w:t>`)
    .replace('<w:t xml:space="preserve">多 Agent 协作桌面客户端</w:t>', `<w:t xml:space="preserve">${escapeXml(platform)}</w:t>`)
  const headerText = input.cover?.headerText !== undefined ? input.cover.headerText : `${brand}${title} · V${version}`
  const nowIso = new Date().toISOString()
  const files: { name: string; data: Buffer }[] = [
    {
      name: '[Content_Types].xml',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/><Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/><Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>`,
        'utf8'
      )
    },
    {
      name: '_rels/.rels',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>`,
        'utf8'
      )
    },
    { name: 'word/document.xml', data: Buffer.from(docXml, 'utf8') },
    { name: 'word/styles.xml', data: Buffer.from(buildStylesXml(theme), 'utf8') },
    { name: 'word/header1.xml', data: Buffer.from(buildHeaderXml(headerText, theme), 'utf8') },
    { name: 'word/footer1.xml', data: Buffer.from(buildFooterXml(input.cover?.footerLabel, theme), 'utf8') },
    {
      name: 'word/settings.xml',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:zoom w:percent="100"/><w:defaultTabStop w:val="420"/><w:characterSpacingControl w:val="compressPunctuation"/></w:settings>`,
        'utf8'
      )
    },
    {
      name: 'word/_rels/document.xml.rels',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/><Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/></Relationships>`,
        'utf8'
      )
    },
    {
      name: 'docProps/core.xml',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${escapeXml(title)}</dc:title><dc:creator>${escapeXml(brand)}</dc:creator><cp:lastModifiedBy>${escapeXml(brand)}</cp:lastModifiedBy><dcterms:created xsi:type="dcterms:W3CDTF">${nowIso}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${nowIso}</dcterms:modified></cp:coreProperties>`,
        'utf8'
      )
    },
    {
      name: 'docProps/app.xml',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Dawnstack Docx Builder</Application><Company>Dawnstack 产品团队</Company></Properties>`,
        'utf8'
      )
    }
  ]
  return createZip(files)
}
