import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { buildDocx, DOC_PROFILES } from './docx-template'
import { buildXlsx, type XlsxCellStyle, type XlsxSheet } from './xlsx-writer'

export interface VulnIssue {
  id: string
  severity: '高' | '中' | '低' | '提示'
  category: string
  title: string
  basis: string
  description: string
  location: string
  advice: string
  attribute: string
  side: 'backend' | 'frontend'
}

export interface ScanMetrics {
  scannedFiles: number
  javaFiles: number
  frontendFiles: number
  configFiles: number
  totalLines: number
  truncated: boolean
}

export interface GitStats {
  totalCommits: number
  sampled: number
  conventional: number
  nonConventional: number
  samples: string[]
}

export interface VulnStepLike {
  name: string
  role?: string
  agentKey?: string
  agentName?: string
  status?: string
  output: string
}

export interface VulnReportInput {
  runId: string
  workflowName: string
  input: string
  workDir?: string
  steps: VulnStepLike[]
  variables?: Record<string, string>
  date?: string
  version?: string
}

export interface VulnReportArtifacts {
  title: string
  markdown: string
  docx: Buffer
  xlsx: Buffer
  docxFilename: string
  xlsxFilename: string
  issues: VulnIssue[]
  backendIssues: VulnIssue[]
  frontendIssues: VulnIssue[]
  metrics: ScanMetrics
  gitStats: GitStats | null
}

const BACKEND_CATEGORIES = ['安全合规', '架构分层', '事务一致性', '异常与日志', '数据库与 SQL', '并发与资源', '代码质量', '平台约定']
const FRONTEND_CATEGORIES = ['安全合规', '依赖治理', '工程化', '代码质量', '提交规范']
const DISTRIBUTION_CATEGORIES = ['安全合规', '架构分层', '事务一致性', '异常与日志', '数据库与 SQL', '并发与资源', '代码质量', '平台约定', '提交规范', '依赖治理', '工程化']
const SEVERITIES = ['高', '中', '低', '提示'] as const

const EXCLUDE_DIRS = new Set([
  '.git',
  'node_modules',
  'target',
  'build',
  'dist',
  'out',
  'vendor',
  'coverage',
  '.idea',
  '.vscode',
  '.mvn',
  'ucf-publish',
  '__pycache__',
  '.next',
  '.nuxt',
  'logs'
])

/** 判断工作流是否为漏洞/安全扫描类任务 */
export function isVulnerabilityScanWorkflow(name: string, input = '', description = ''): boolean {
  const text = `${name || ''}\n${description || ''}\n${input || ''}`
  if (
    /(漏洞扫描|安全扫描|漏洞审计|安全审计|代码审计|代码走查|代码审核|代码安全|代码扫描|源代码扫描|源码扫描|源码安全|安全漏洞|漏洞检测|漏洞排查|安全检查|安全检测|安全评估|SAST|SCA|渗透测试|OWASP|CWE)/i.test(
      text
    )
  ) {
    return true
  }
  // 兼容自定义工作流名称/输入：同时出现“扫描/检测/排查/评估/审计/检查/审查”和“漏洞/安全风险/安全隐患”
  return /(漏洞|安全风险|安全隐患)/.test(text) && /(扫描|检测|排查|评估|审计|检查|审查)/.test(text)
}

/** 判断文本是否包含漏洞/安全问题清单表格（用于自定义工作流的历史运行记录识别） */
export function hasVulnerabilityIssueTable(markdown: string): boolean {
  const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n')
  for (const line of lines) {
    if (!/^\s*\|.+\|\s*$/.test(line)) continue
    const cells = line.split('|').map((x) => x.trim())
    const hasId = cells.some((x) => /^(编号|序号|漏洞编号|问题编号|ID)$/i.test(x))
    const hasSeverity = cells.some((x) => /^(级别|严重级别|风险等级|严重程度|等级)$/i.test(x))
    const hasTitle = cells.some((x) => /^(问题标题|漏洞标题|漏洞名称|问题名称|标题|问题描述|漏洞描述)$/.test(x))
    const hasLocation = cells.some((x) => /^(证据位置|文件:行|文件路径|位置|证据位置（文件:行）)$/.test(x))
    if (hasId && hasSeverity && hasTitle && hasLocation) return true
  }
  return false
}

/** 从运行输入中提取已存在的绝对路径（支持 Windows 盘符路径与 POSIX 路径，兼容引号包裹的含空格路径） */
export function extractWorkDirFromInput(input: string): string | undefined {
  const text = String(input || '')
  const candidates: string[] = []
  const quoted = /["'“”‘’]([^"'“”‘’\r\n]+)["'“”‘’]/g
  let m: RegExpExecArray | null
  while ((m = quoted.exec(text))) candidates.push(m[1])
  const win = /[A-Za-z]:[\\/][^\s"'“”‘’，,；;。<>|]+/g
  while ((m = win.exec(text))) candidates.push(m[0])
  const posix = /(?:^|\s)(\/[^\s"'“”‘’，,；;。<>|]+)/g
  while ((m = posix.exec(text))) candidates.push(m[1])
  for (const raw of candidates) {
    const p = raw.trim().replace(/[。.,，;；]+$/g, '')
    if (!p) continue
    try {
      if (fs.existsSync(p) && fs.statSync(p).isDirectory()) return path.resolve(p)
    } catch {
      // ignore
    }
  }
  return undefined
}

function splitTableRow(line: string): string[] {
  let s = String(line || '').trim()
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
      cells.push(cur.trim())
      cur = ''
    } else cur += ch
  }
  cells.push(cur.trim())
  return cells
}

function isTableSeparator(line: string): boolean {
  return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line) || /^\s*\|?\s*:?-{2,}:?\s*\|\s*$/.test(line)
}

function normalizeHeader(h: string): string {
  return String(h || '')
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/\s+/g, '')
    .replace(/[：:]/g, '')
    .toLowerCase()
}

function findCol(headers: string[], names: string[]): number {
  for (const name of names) {
    const n = normalizeHeader(name)
    const idx = headers.findIndex((h) => h === n || h.includes(n))
    if (idx >= 0) return idx
  }
  return -1
}

function normalizeSeverity(raw: string): VulnIssue['severity'] {
  const s = String(raw || '').trim()
  if (/严重|致命|critical/i.test(s)) return '高'
  if (/高|high/i.test(s)) return '高'
  if (/中|medium|moderate/i.test(s)) return '中'
  if (/低|low/i.test(s)) return '低'
  return '提示'
}

function normalizeCategory(raw: string, side: 'backend' | 'frontend'): string {
  const s = String(raw || '')
  if (/安全|漏洞|注入|xss|csrf|ssrf|越权|认证|授权|凭据|敏感|加密|反序列化|上传|路径遍历/i.test(s)) return '安全合规'
  if (/依赖|组件|第三方|sca|cve|许可证/i.test(s)) return side === 'frontend' ? '依赖治理' : '代码质量'
  if (/架构|分层|controller|service|dao/i.test(s)) return side === 'frontend' ? '代码质量' : '架构分层'
  if (/事务|一致性|rollback/i.test(s)) return side === 'frontend' ? '代码质量' : '事务一致性'
  if (/异常|日志|error|catch/i.test(s)) return side === 'frontend' ? '代码质量' : '异常与日志'
  if (/数据库|sql|mybatis|jdbc/i.test(s)) return side === 'frontend' ? '代码质量' : '数据库与 SQL'
  if (/并发|资源|线程|锁|内存|连接池/i.test(s)) return side === 'frontend' ? '代码质量' : '并发与资源'
  if (/工程化|eslint|质量门禁|测试|构建|打包|ci/i.test(s)) return side === 'frontend' ? '工程化' : '代码质量'
  if (/提交|git|commit/i.test(s)) return side === 'frontend' ? '提交规范' : '代码质量'
  if (/平台|约定|bpm|命名/i.test(s)) return side === 'frontend' ? '代码质量' : '平台约定'
  return '代码质量'
}

function inferSide(headingContext: string, id: string, location: string, rawCategory: string): 'backend' | 'frontend' {
  if (/前端问题清单|第\s*5\s*章|frontend/i.test(headingContext)) return 'frontend'
  if (/后端问题清单|第\s*4\s*章|backend/i.test(headingContext)) return 'backend'
  if (/^(FE|FE-|FE_)/i.test(id)) return 'frontend'
  if (/^(SEC|ARCH|TX|EXC|SQL|CONC|QA|PLAT|GIT)-/i.test(id)) return 'backend'
  if (/(ucf-apps|ucf-common|\.(jsx?|tsx?|vue|html?|css|scss)\b)/i.test(location) && !/\.(java|xml|kt|go|py|cs)\b/i.test(location)) return 'frontend'
  if (/依赖治理|工程化|提交规范|前端|组件|npm|axios|eslint/i.test(rawCategory)) return 'frontend'
  return 'backend'
}

function headingCategory(heading: string): string {
  return String(heading || '')
    .replace(/^#{1,6}\s*/, '')
    .replace(/^\d+(?:\.\d+)*\s*[、.．]?\s*/, '')
    .replace(/^(后端|前端)\s*(问题清单|安全合规问题|安全合规)?\s*$/g, '')
    .replace(/安全合规问题|安全问题/g, '安全合规')
    .trim()
}

function shortText(v: string, max = 80): string {
  const s = String(v || '').replace(/\s+/g, ' ').trim()
  return s.length > max ? s.slice(0, max - 1) + '…' : s
}

/** 从任意 Markdown 文本中解析漏洞/问题表格（兼容 6 列、9 列以及 SAST 7 列等表头） */
export function parseVulnIssuesFromMarkdown(markdown: string, defaultSide?: 'backend' | 'frontend'): VulnIssue[] {
  const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n')
  const issues: VulnIssue[] = []
  let headingContext = ''
  let currentCategory = ''
  let seq = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const h = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line.trim())
    if (h) {
      headingContext = `${headingContext.split(' > ').slice(-1)[0] || ''} > ${h[2]}`.replace(/^ > /, '')
      const cat = headingCategory(h[2])
      if (cat && !/文档信息|修订记录|审查基本信息|目录|概述|总体结论|代码度量|安全问题专项|开发规范|Git|整改|附录/.test(cat)) currentCategory = cat
      continue
    }
    if (!/^\s*\|.+\|\s*$/.test(line) || i + 1 >= lines.length || !isTableSeparator(lines[i + 1])) continue
    const headerCells = splitTableRow(line)
    const headers = headerCells.map(normalizeHeader)
    const colId = findCol(headers, ['编号', '序号', '漏洞编号', 'id'])
    const colSev = findCol(headers, ['严重级别', '级别', '风险等级', '严重程度', '等级'])
    const hasIssueShape = colId >= 0 && colSev >= 0 && (findCol(headers, ['问题标题', '漏洞标题', '漏洞名称', '标题', '问题描述', '描述', '证据位置', '文件']) >= 0)
    if (!hasIssueShape) {
      i++
      continue
    }
    const colCat = findCol(headers, ['类别', '分类', '漏洞类型', '类型'])
    const colTitle = findCol(headers, ['问题标题', '漏洞标题', '漏洞名称', '标题', '问题名称'])
    const colBasis = findCol(headers, ['规范依据', '依据', '参考标准', 'cwe'])
    const colDesc = findCol(headers, ['问题描述与影响', '问题描述', '漏洞描述', '描述'])
    const colEvidenceExtra = findCol(headers, ['触发路径', '证据片段'])
    const colLoc = findCol(headers, ['证据位置', '文件:行', '文件路径', '位置'])
    const colAdvice = findCol(headers, ['整改建议', '修复建议', '修复方案', '建议'])
    const colAttr = findCol(headers, ['属性', '来源', '状态'])
    i += 2
    while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
      const cells = splitTableRow(lines[i])
      i++
      const get = (idx: number): string => (idx >= 0 ? String(cells[idx] ?? '').trim() : '')
      const rawId = get(colId)
      const rawSev = get(colSev)
      const rawCat = get(colCat)
      const rawTitle = get(colTitle)
      const rawDesc = get(colDesc)
      const rawExtra = get(colEvidenceExtra)
      const rawLoc = get(colLoc)
      const rawAdvice = get(colAdvice)
      const rawBasis = get(colBasis)
      const rawAttr = get(colAttr)
      if (!rawId && !rawTitle && !rawDesc && !rawLoc) continue
      if (/^(合计|总计|小计)$/.test(rawId) || /^(合计|总计)$/.test(rawTitle)) continue
      if (!rawId && !rawSev && !rawTitle && !rawDesc) continue
      const id = rawId || `VULN-${String(++seq).padStart(3, '0')}`
      const location = rawLoc || '未提供（需人工复核）'
      const side = defaultSide || inferSide(headingContext, id, location, `${rawCat} ${rawId}`)
      const categorySource = rawCat || currentCategory || (side === 'frontend' ? '安全合规' : '代码质量')
      const category = normalizeCategory(categorySource, side)
      const descParts = [rawDesc, rawExtra].map((x) => x.trim()).filter(Boolean)
      const description = descParts.join('；') || rawTitle || '（节点未提供详细描述）'
      const title = rawTitle || shortText(rawDesc || rawExtra || `${category}问题`, 60)
      const cwe = /CWE[-\s]?\d+/i.exec(rawCat || '')?.[0]
      const basis = rawBasis || (cwe ? `OWASP Top 10 / ${cwe.toUpperCase()}` : 'OWASP Top 10 / 安全编码规范')
      const advice = rawAdvice || '结合代码上下文按安全规范整改，并补充回归验证。'
      const attribute = rawAttr || '待确认'
      issues.push({
        id,
        severity: normalizeSeverity(rawSev),
        category,
        title,
        basis,
        description,
        location,
        advice,
        attribute,
        side
      })
    }
    i--
  }
  return issues
}

function mergeIssues(lists: VulnIssue[][]): VulnIssue[] {
  const out: VulnIssue[] = []
  const usedIds = new Set<string>()
  const seenKeys = new Set<string>()
  for (const list of lists) {
    for (const it of list) {
      const key = `${it.title.toLowerCase()}||${it.location.toLowerCase()}`
      if (seenKeys.has(key)) continue
      seenKeys.add(key)
      let id = (it.id || 'VULN').trim()
      if (usedIds.has(id.toLowerCase())) {
        const base = id
        let n = 2
        while (usedIds.has(`${base}-${n}`.toLowerCase())) n++
        id = `${base}-${n}`
      }
      usedIds.add(id.toLowerCase())
      out.push({ ...it, id })
    }
  }
  return out
}

function stripMarkdownNoise(md: string): string {
  // 去掉模型在报告外层包裹的代码块围栏，避免表格/标题落在 ```markdown 内
  let s = String(md || '').trim()
  if (/^```(?:markdown|md)?\s*\n/i.test(s)) {
    s = s.replace(/^```(?:markdown|md)?\s*\n/i, '').replace(/\n```\s*$/i, '')
  }
  return s
}

/** 汇总最终定稿与各执行节点输出，提取去重后的漏洞清单 */
export function collectVulnIssues(steps: VulnStepLike[]): VulnIssue[] {
  const finalStep = [...steps].reverse().find((s) => s.role === 'summary') || [...steps].reverse().find((s) => s.role !== 'supervisor' && s.status === 'success')
  // 最终汇总定稿是去重、纠偏后的权威清单；只要最终输出包含有效问题表，就以它为准，
  // 避免再把各节点初稿并入导致条目数虚增（例如最终 69 条被合并成 162 条）。
  const finalIssues = finalStep?.output ? parseVulnIssuesFromMarkdown(stripMarkdownNoise(finalStep.output)) : []
  if (finalIssues.length > 0) return mergeIssues([finalIssues])
  const lists: VulnIssue[][] = []
  for (const st of steps) {
    if (st.role === 'supervisor' || st === finalStep) continue
    if (!st.output || st.status === 'error') continue
    lists.push(parseVulnIssuesFromMarkdown(stripMarkdownNoise(st.output)))
  }
  return mergeIssues(lists)
}

const TEXT_EXTENSIONS = new Set([
  '.java', '.kt', '.kts', '.js', '.jsx', '.ts', '.tsx', '.vue', '.html', '.htm', '.css', '.scss', '.less',
  '.py', '.go', '.cs', '.php', '.rb', '.rs', '.xml', '.yml', '.yaml', '.properties', '.json', '.sql',
  '.sh', '.bat', '.cmd', '.ps1', '.toml', '.conf', '.ini', '.md', '.env', '.jsp', '.ftl'
])
const CONFIG_EXTENSIONS = new Set(['.yml', '.yaml', '.properties', '.xml', '.json', '.sql', '.sh', '.bat', '.cmd', '.ps1', '.toml', '.conf', '.ini', '.env'])

/** 轻量统计扫描目录源码规模（排除依赖/构建目录，体积与文件数有上限） */
export function scanDirMetrics(workDir?: string): ScanMetrics {
  const empty: ScanMetrics = { scannedFiles: 0, javaFiles: 0, frontendFiles: 0, configFiles: 0, totalLines: 0, truncated: false }
  if (!workDir || !fs.existsSync(workDir)) return empty
  let scannedFiles = 0
  let javaFiles = 0
  let frontendFiles = 0
  let configFiles = 0
  let totalLines = 0
  let bytesRead = 0
  let truncated = false
  const maxFiles = 30000
  const maxBytes = 120 * 1024 * 1024
  const stack: string[] = [workDir]
  while (stack.length) {
    const dir = stack.pop()!
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (!EXCLUDE_DIRS.has(ent.name)) stack.push(path.join(dir, ent.name))
        continue
      }
      if (!ent.isFile()) continue
      if (scannedFiles >= maxFiles || bytesRead >= maxBytes) {
        truncated = true
        return { scannedFiles, javaFiles, frontendFiles, configFiles, totalLines, truncated }
      }
      const full = path.join(dir, ent.name)
      const lower = ent.name.toLowerCase()
      const ext = path.extname(lower)
      const isSpecialConfig = /^(dockerfile|makefile|jenkinsfile|\.env|\.npmrc|\.gitignore)/.test(lower)
      if (!TEXT_EXTENSIONS.has(ext) && !isSpecialConfig) continue
      let stat: fs.Stats
      try {
        stat = fs.statSync(full)
      } catch {
        continue
      }
      if (stat.size > 5 * 1024 * 1024) continue
      scannedFiles++
      if (ext === '.java' || ext === '.kt' || ext === '.kts') javaFiles++
      if (['.js', '.jsx', '.ts', '.tsx', '.vue', '.html', '.htm', '.css', '.scss', '.less', '.jsp', '.ftl'].includes(ext)) frontendFiles++
      if (CONFIG_EXTENSIONS.has(ext) || isSpecialConfig) configFiles++
      try {
        const buf = fs.readFileSync(full)
        bytesRead += buf.length
        let lines = 0
        for (let i = 0; i < buf.length; i++) if (buf[i] === 10) lines++
        if (buf.length && buf[buf.length - 1] !== 10) lines++
        totalLines += lines
      } catch {
        // ignore
      }
    }
  }
  return { scannedFiles, javaFiles, frontendFiles, configFiles, totalLines, truncated }
}

/** 收集代码目录 Git 提交规范统计（最多采样最近 100 条提交） */
export function collectGitStats(workDir?: string): GitStats | null {
  if (!workDir || !fs.existsSync(path.join(workDir, '.git'))) return null
  try {
    const totalRes = spawnSync('git', ['-C', workDir, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8', timeout: 5000, windowsHide: true })
    if (totalRes.status !== 0) return null
    const totalCommits = Number(String(totalRes.stdout || '0').trim()) || 0
    const logRes = spawnSync('git', ['-C', workDir, 'log', '-n', '100', '--pretty=format:%h%x09%s'], {
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true
    })
    const lines = String(logRes.stdout || '')
      .split(/\r?\n/)
      .map((x) => x.trim())
      .filter(Boolean)
    const conv = /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([^)]+\))?!?:\s+/i
    let conventional = 0
    let nonConventional = 0
    const samples: string[] = []
    for (const ln of lines) {
      const [hash, ...rest] = ln.split('\t')
      const subject = rest.join('\t')
      if (conv.test(subject)) conventional++
      else {
        nonConventional++
        if (samples.length < 5) samples.push(`${hash} ${subject}`)
      }
    }
    return { totalCommits, sampled: lines.length, conventional, nonConventional, samples }
  } catch {
    return null
  }
}

function mdCell(v: unknown): string {
  return String(v ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
    .trim()
}

function mdTable(headers: string[], rows: string[][]): string {
  const lines = [`| ${headers.map(mdCell).join(' | ')} |`, `| ${headers.map(() => '---').join(' | ')} |`]
  for (const row of rows) lines.push(`| ${headers.map((_, i) => mdCell(row[i] ?? '')).join(' | ')} |`)
  return lines.join('\n')
}

function severityCounts(list: VulnIssue[]): Record<'高' | '中' | '低' | '提示', number> & { total: number } {
  const c = { 高: 0, 中: 0, 低: 0, 提示: 0, total: list.length }
  for (const it of list) c[it.severity]++
  return c
}

function sevRank(s: VulnIssue['severity']): number {
  return s === '高' ? 0 : s === '中' ? 1 : s === '低' ? 2 : 3
}

function deriveTitle(input: VulnReportInput): string {
  const vars = input.variables || {}
  const explicit = (vars.projectName || vars.systemName || vars['项目名称'] || vars['系统名称'] || '').trim()
  if (explicit) return `${explicit}代码安全漏洞扫描报告`
  // 优先使用工作流名称（如“星河税务管理系统代码扫描”），避免报告标题退化成代码目录名
  const wfBase = String(input.workflowName || '')
    .replace(
      /(?:的)?(?:代码安全漏洞扫描|代码安全扫描|安全漏洞扫描|漏洞扫描|代码扫描|源代码扫描|源码扫描|代码走查|代码审计|代码审核|安全扫描|安全评估|漏洞检测|漏洞排查|安全检查|安全检测)\s*$/i,
      ''
    )
    .trim()
  if (wfBase && wfBase.length >= 2 && !/^(漏洞扫描|代码扫描|安全扫描)$/.test(wfBase)) {
    return `${wfBase}代码安全漏洞扫描报告`
  }
  const m = /(星河银行[^\s，,。；;]{0,20})/.exec(input.input || '')
  if (m && m[1]) return `${m[1]}代码安全漏洞扫描报告`
  const base = input.workDir ? path.basename(input.workDir.replace(/[\\/]+$/, '')) : ''
  if (base && !/^(code|src|project|repo|workspace|app)$/i.test(base)) return `${base}代码安全漏洞扫描报告`
  return '代码安全漏洞扫描报告'
}

function backendCheckRows(backend: VulnIssue[]): string[][] {
  const items: [string, string][] = [
    ['安全合规（凭据 / 注入 / 权限）', '安全合规'],
    ['架构分层', '架构分层'],
    ['事务一致性', '事务一致性'],
    ['异常与日志', '异常与日志'],
    ['数据库与 SQL', '数据库与 SQL'],
    ['并发与资源', '并发与资源'],
    ['代码质量与测试', '代码质量'],
    ['平台约定', '平台约定']
  ]
  return items.map(([label, cat]) => {
    const list = backend.filter((x) => x.category === cat)
    const high = list.filter((x) => x.severity === '高')
    const conclusion = list.length === 0 ? '符合' : high.length > 0 || list.length >= 3 ? '不符合' : '部分符合'
    const evidence = list.length === 0 ? '本次扫描未发现该类问题' : `共 ${list.length} 项：${list.map((x) => x.id).join('、')}`
    return [label, conclusion, evidence]
  })
}

function frontendCheckRows(frontend: VulnIssue[]): string[][] {
  const items: [string, string][] = [
    ['安全合规（XSS / 令牌 / 敏感信息）', '安全合规'],
    ['依赖治理（第三方组件与版本）', '依赖治理'],
    ['工程化（Lint / 测试 / 质量门禁）', '工程化'],
    ['代码质量', '代码质量'],
    ['提交规范', '提交规范']
  ]
  return items.map(([label, cat]) => {
    const list = frontend.filter((x) => x.category === cat)
    const high = list.filter((x) => x.severity === '高')
    const conclusion = list.length === 0 ? '符合' : high.length > 0 || list.length >= 3 ? '不符合' : '部分符合'
    const evidence = list.length === 0 ? '本次扫描未发现该类问题' : `共 ${list.length} 项：${list.map((x) => x.id).join('、')}`
    return [label, conclusion, evidence]
  })
}

function sanitizeEvidenceSnippet(text: string): string {
  return text
    .replace(/((?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|jdbc_password)\s*[:=]\s*)(["'])[^"']{2,}\2/gi, '$1$2***已脱敏***$2')
    .replace(/(V-Token=)[^&\s"']{8,}/gi, '$1***已脱敏***')
}

function extractEvidenceSnippets(workDir: string | undefined, issues: VulnIssue[]): { id: string; title: string; location: string; code: string }[] {
  if (!workDir || !fs.existsSync(workDir)) return []
  const out: { id: string; title: string; location: string; code: string }[] = []
  const root = path.resolve(workDir)
  for (const it of [...issues].sort((a, b) => sevRank(a.severity) - sevRank(b.severity))) {
    if (out.length >= 8) break
    if (it.severity !== '高' && it.severity !== '中') continue
    const loc = String(it.location || '').split(/[；;]/)[0]
    const m = /([A-Za-z0-9_./\\\-一-龥]+?\.(?:java|kt|js|jsx|ts|tsx|vue|html|xml|yml|yaml|properties|sql|py|go|cs|php))[:：](\d+)(?:\s*[-~]\s*(\d+))?/.exec(loc)
    if (!m) continue
    const rel = m[1].replace(/^[/\\]+/, '')
    const start = Number(m[2])
    const end = m[3] ? Number(m[3]) : start
    let file = path.resolve(root, rel)
    if (!file.startsWith(root + path.sep)) {
      // 允许路径中包含仓库子目录名：在根目录向前缀匹配
      continue
    }
    if (!fs.existsSync(file)) {
      const base = path.basename(rel)
      const found = findFileByName(root, base, rel)
      if (!found) continue
      file = found
    }
    try {
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/)
      const from = Math.max(1, start - 2)
      const to = Math.min(lines.length, Math.min(end, start + 12) + 2)
      const code = sanitizeEvidenceSnippet(lines.slice(from - 1, to).join('\n').slice(0, 1600))
      out.push({ id: it.id, title: it.title, location: `${path.relative(root, file).split(path.sep).join('/')}:${start}${end !== start ? `-${end}` : ''}`, code })
    } catch {
      // ignore
    }
  }
  return out
}

function findFileByName(root: string, base: string, rel: string): string | undefined {
  const parts = rel.split(/[\\/]/)
  let stack: string[] = [root]
  let depth = 0
  while (stack.length && depth < 5) {
    const next: string[] = []
    for (const dir of stack) {
      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const ent of entries) {
        if (ent.isDirectory()) {
          if (!EXCLUDE_DIRS.has(ent.name) || parts.includes(ent.name)) next.push(path.join(dir, ent.name))
        } else if (ent.name === base) {
          return path.join(dir, ent.name)
        }
      }
    }
    stack = next
    depth++
  }
  return undefined
}

/** 生成与附件模板一致结构的漏洞扫描报告 Markdown（Word/Excel 共用同一份结构化数据） */
export function buildVulnReportMarkdown(input: VulnReportInput, issues: VulnIssue[], metrics: ScanMetrics, gitStats: GitStats | null): { title: string; markdown: string } {
  const date = input.date || new Date().toISOString().slice(0, 10)
  const version = input.version || '1.0'
  const title = deriveTitle(input)
  const backend = issues.filter((x) => x.side === 'backend')
  const frontend = issues.filter((x) => x.side === 'frontend')
  const allCounts = severityCounts(issues)
  const bCounts = severityCounts(backend)
  const fCounts = severityCounts(frontend)
  const workDirText = input.workDir || '（未指定）'
  const executedSteps = input.steps.filter((s) => s.role !== 'supervisor' && s.status === 'success')
  const lines: string[] = []
  const push = (...xs: string[]): void => {
    lines.push(...xs)
  }

  push('# 文档信息', '')
  push('## 修订记录', '')
  push(mdTable(['版本', '日期', '修订说明', '编制/修订'], [[`V${version}`, date, '基于多 Agent 自动漏洞扫描工作流生成并整理为统一漏洞清单', 'Dawnstack 工作流']]), '')
  push('## 审查基本信息', '')
  push(
    mdTable(
      ['项目', '内容'],
      [
        ['审查对象', `${title.replace(/代码安全漏洞扫描报告$/, '') || '当前产品'}（代码漏洞 / 安全漏洞 / 组件漏洞）`],
        ['扫描目录', workDirText],
        ['审查范围', `代码目录：${workDirText}；覆盖源码静态扫描（SAST）、第三方组件与依赖（SCA）、敏感信息与配置、前端与运行时、构建与部署供应链等专项（按实际执行节点）`],
        ['审查依据', 'OWASP Top 10（2021）、CWE、通用 Java 编码规范、企业内部平台开发规范、前端安全编码规范、第三方组件漏洞库与许可证规范'],
        ['审查方法', `多 Agent 并行静态扫描 + 跨智能体评审/交叉验证 + 汇总定稿（共执行 ${executedSteps.length} 个节点）`],
        ['报告版本 / 日期', `V${version} / ${date}`],
        ['密级', '内部']
      ]
    ),
    ''
  )

  push('# 第 1 章  审查概述', '')
  push('## 1.1  审查背景与目标', '')
  push(`本次扫描由工作流「${input.workflowName}」自动执行。任务输入：${shortText(input.input || '（未提供）', 200)}。目标是对代码目录中的代码漏洞、安全漏洞与组件漏洞进行全面排查，形成包含级别、证据位置与整改建议的可执行漏洞清单，作为上线前安全把关和整改跟踪依据。`, '')
  push('## 1.2  审查范围', '')
  push(`扫描目录：\`${workDirText}\`。排除 \`.git\`、\`node_modules\`、\`target\`、\`build\`、\`dist\`、\`vendor\` 等依赖与构建目录；覆盖源码、配置、脚本、依赖清单与部署文件。本次执行的扫描节点：${executedSteps.length ? executedSteps.map((s) => `「${s.name}」`).join('、') : '（无成功执行节点）'}。`, '')
  push('## 1.3  审查依据', '')
  push('- 通用 Java 编码规范与企业内部平台开发规范')
  push('- OWASP Top 10（2021）：注入、失效的身份认证、敏感数据泄露、访问控制失效、安全配置错误等')
  push('- CWE 弱点分类与第三方组件漏洞库（CVE）')
  push('- 前端安全编码规范与前端工程化通用实践')
  push('')
  push('## 1.4  审查方法与统计口径', '')
  push('采用“多 Agent 只读静态扫描 + 交叉验证 + 汇总定稿”的方式：各专项节点分别输出结构化漏洞表，汇总阶段对重复条目去重并统一编号；问题级别分为高、中、低、提示四级；每条问题必须包含证据位置（文件:行）；无法确认的内容不纳入漏洞清单。', '')

  push('# 第 2 章  总体结论', '')
  push('## 2.1  问题分布', '')
  push(`本次共识别问题 ${issues.length} 项（后端 ${backend.length} 项、前端 ${frontend.length} 项），其中高 ${allCounts.高} 项、中 ${allCounts.中} 项、低 ${allCounts.低} 项、提示 ${allCounts.提示} 项。`, '')
  const distributionRows = DISTRIBUTION_CATEGORIES.map((cat) => {
    const list = issues.filter((x) => x.category === cat)
    const c = severityCounts(list)
    return [cat, String(c.高), String(c.中), String(c.低), String(c.提示), String(c.total)]
  })
  push(mdTable(['类别', '高', '中', '低', '提示', '小计'], [...distributionRows, ['合计', String(allCounts.高), String(allCounts.中), String(allCounts.低), String(allCounts.提示), String(allCounts.total)]]), '')
  push('## 2.2  主要结论', '')
  push(`1. 共识别问题 ${issues.length} 项（后端 ${backend.length}、前端 ${frontend.length}）：高 ${allCounts.高}、中 ${allCounts.中}、低 ${allCounts.低}、提示 ${allCounts.提示}。`)
  const highIssues = issues.filter((x) => x.severity === '高')
  if (highIssues.length) {
    push(`2. ${highIssues.length} 项高危问题需优先处置：${highIssues.map((x) => `${x.id} ${x.title}`).join('；')}。`)
  } else {
    push(`2. 本次未发现高严重级别问题；${allCounts.中} 项中危问题建议按整改计划处理。`)
  }
  const byCat = DISTRIBUTION_CATEGORIES.map((cat) => [cat, issues.filter((x) => x.category === cat).length] as [string, number]).filter((x) => x[1] > 0).sort((a, b) => b[1] - a[1])
  push(`3. 问题主要分布在：${byCat.length ? byCat.map(([c, n]) => `${c}（${n} 项）`).join('、') : '无'}。`)
  push(`4. 扫描覆盖：扫描目录共统计源码/配置文件 ${metrics.scannedFiles} 个、代码行 ${metrics.totalLines} 行${metrics.truncated ? '（文件规模较大，统计已截断）' : ''}；详细证据位置见各问题条目。`, '')

  push('# 第 3 章  代码度量统计', '')
  push('## 3.1  后端总体规模', '')
  push(mdTable(['指标', '数值', '口径/规范要求', '评价'], [
    ['Java/后端源码文件', String(metrics.javaFiles), '—', metrics.javaFiles ? '已纳入扫描' : '未发现或未纳入'],
    ['后端问题数', String(backend.length), '高危需立即处置', backend.length ? `${bCounts.高} 高 / ${bCounts.中} 中 / ${bCounts.低} 低 / ${bCounts.提示} 提示` : '未发现']
  ]), '')
  push('## 3.2  前端总体规模', '')
  push(mdTable(['指标', '数值', '口径/规范要求', '评价'], [
    ['前端文件（JS/TS/Vue/HTML/CSS）', String(metrics.frontendFiles), '—', metrics.frontendFiles ? '已纳入扫描' : '未发现或未纳入'],
    ['前端问题数', String(frontend.length), '高危需立即处置', frontend.length ? `${fCounts.高} 高 / ${fCounts.中} 中 / ${fCounts.低} 低 / ${fCounts.提示} 提示` : '未发现']
  ]), '')
  push('## 3.3  模块与仓库分布', '')
  push(mdTable(['指标', '数值', '说明'], [
    ['扫描目录', workDirText, '本次代码扫描根目录'],
    ['源码/配置文件总数', String(metrics.scannedFiles), '已排除依赖与构建目录'],
    ['配置/脚本/依赖清单文件', String(metrics.configFiles), '含 YAML/XML/JSON/SQL/Shell 等'],
    ['代码总行数', String(metrics.totalLines), '按文本文件物理行统计']
  ]), '')

  push('# 第 4 章  后端问题清单', '')
  push('本章按类别列出后端问题；表格中“属性”标注问题归属。完整字段（含规范依据与详细描述）见 Excel 报告“问题清单（后端）”工作表。', '')
  BACKEND_CATEGORIES.forEach((cat, i) => {
    push(`## 4.${i + 1}  ${cat}`, '')
    const list = backend.filter((x) => x.category === cat)
    if (!list.length) {
      push('本次扫描未发现该类问题。', '')
      return
    }
    push(mdTable(['编号', '级别', '问题标题', '证据位置（文件:行）', '整改建议', '属性'], list.map((x) => [x.id, x.severity, x.title, x.location, x.advice, x.attribute])), '')
  })

  push('# 第 5 章  前端问题清单', '')
  push('本章按类别列出前端问题；完整字段（含规范依据与详细描述）见 Excel 报告“问题清单（前端）”工作表。', '')
  FRONTEND_CATEGORIES.forEach((cat, i) => {
    push(`## 5.${i + 1}  ${cat}`, '')
    const list = frontend.filter((x) => x.category === cat)
    if (!list.length) {
      push('本次扫描未发现该类问题。', '')
      return
    }
    push(mdTable(['编号', '级别', '问题标题', '证据位置（文件:行）', '整改建议', '属性'], list.map((x) => [x.id, x.severity, x.title, x.location, x.advice, x.attribute])), '')
  })

  push('# 第 6 章  安全问题专项', '')
  push('本章集中呈现双端安全类问题（类别为“安全合规”的问题）。', '')
  push('## 6.1  后端安全合规问题', '')
  const bSec = backend.filter((x) => x.category === '安全合规')
  push(bSec.length ? mdTable(['编号', '级别', '问题标题', '证据位置（文件:行）', '整改建议', '属性'], bSec.map((x) => [x.id, x.severity, x.title, x.location, x.advice, x.attribute])) : '本次扫描未发现后端安全合规问题。', '')
  push('## 6.2  前端安全合规问题', '')
  const fSec = frontend.filter((x) => x.category === '安全合规')
  push(fSec.length ? mdTable(['编号', '级别', '问题标题', '证据位置（文件:行）', '整改建议', '属性'], fSec.map((x) => [x.id, x.severity, x.title, x.location, x.advice, x.attribute])) : '本次扫描未发现前端安全合规问题。', '')

  push('# 第 7 章  开发规范符合性评估', '')
  push('## 7.1  后端平台规范', '')
  push(mdTable(['检查项', '结论', '说明与证据'], backendCheckRows(backend)), '')
  push('## 7.2  前端开发规范', '')
  push(mdTable(['检查项', '结论', '说明与证据'], frontendCheckRows(frontend)), '')

  push('# 第 8 章  Git 提交规范分析', '')
  if (gitStats) {
    push('## 8.1  提交统计', '')
    push(mdTable(['指标', '数值'], [
      ['提交总数', String(gitStats.totalCommits)],
      ['采样提交数（最近）', String(gitStats.sampled)],
      ['Conventional Commits 覆盖数', String(gitStats.conventional)],
      ['非规范提交数', String(gitStats.nonConventional)],
      ['Conventional 覆盖率（采样）', gitStats.sampled ? `${((gitStats.conventional / gitStats.sampled) * 100).toFixed(1)}%` : '—']
    ]), '')
    push('## 8.2  提交规范分析', '')
    push(gitStats.nonConventional > 0 ? `抽样发现 ${gitStats.nonConventional} 条提交未遵循 Conventional Commits 规范，建议接入 commitlint 与提交模板。` : '抽样提交均符合 Conventional Commits 规范。', '')
    if (gitStats.samples.length) {
      push('## 8.3  非规范提交示例', '')
      for (const s of gitStats.samples) push(`- \`${s}\``)
      push('')
    }
  } else {
    push('## 8.1  提交分析', '')
    push('未检测到 Git 仓库或未执行 Git 提交规范分析。', '')
  }

  push('# 第 9 章  整改建议与计划', '')
  push('## 9.1  整改原则', '')
  push('- **先止血**：高危问题优先在一周内完成处置，处置前限制相关接口、页面或账号权限。')
  push('- **再治理**：按问题类别逐项消减中危问题，补充参数化、鉴权、输入校验与输出编码等防护。')
  push('- **后固化**：接入静态扫描、依赖扫描、Lint/测试与代码评审门禁，防止同类问题回归。')
  push('- **可验证**：每项整改明确验收口径，整改后通过复扫与回归测试确认。', '')
  push('## 9.2  整改计划', '')
  const sorted = [...issues].sort((a, b) => sevRank(a.severity) - sevRank(b.severity) || a.id.localeCompare(b.id))
  const planRows = sorted.map((x) => {
    const priority = x.severity === '高' ? 'P0' : x.severity === '中' ? 'P1' : x.severity === '低' ? 'P2' : 'P3'
    const deadline = x.severity === '高' ? '1 周内' : x.severity === '中' ? '2 周内' : x.severity === '低' ? '1 个月内' : '持续改进'
    return [priority, x.id, x.advice, deadline, `${x.title} 整改完成并通过复测，同类问题全量排查`]
  })
  if (!planRows.length) planRows.push(['—', '—', '保持当前安全状态并定期复扫', '—', '复扫无新增高/中风险'])
  push(mdTable(['优先级', '关联编号', '整改措施', '建议完成', '验收口径'], planRows), '')
  push('## 9.3  长效机制建议', '')
  push('1）在 CI 中启用静态代码扫描（重点：明文凭据、SQL 拼接、命令注入、文件名/路径处理、空 catch 与线程池），阻断新增高危问题；2）启用依赖组件漏洞扫描与版本统一治理；3）建立安全编码规范与代码评审清单，并对核心业务链路补充自动化回归测试；4）定期复扫并跟踪整改闭环。', '')

  push('# 附录 A  关键证据代码摘录', '')
  const snippets = extractEvidenceSnippets(input.workDir, issues)
  if (snippets.length) {
    push('以下摘录仅用于说明问题，已省略无关代码；涉及凭据的内容已截断或脱敏。', '')
    for (const s of snippets) {
      push(`**${s.id} ${s.title}**（${s.location}）`, '')
      push('```', s.code, '```', '')
    }
  } else {
    push('未从扫描结果中提取到可展示的关键证据代码，请结合各问题“证据位置”与源码复核。', '')
  }

  push('# 附录 B  扫描口径与数据来源', '')
  push('## B.1  扫描范围', '')
  push(`扫描目录：\`${workDirText}\`；排除目录：${Array.from(EXCLUDE_DIRS).map((d) => `\`${d}\``).join('、')}。`, '')
  push('## B.2  数据来源与执行节点', '')
  push(
    mdTable(
      ['序号', '节点名称', '执行智能体', '状态', 'Token 用量', '耗时'],
      input.steps.map((s, i) => [String(i + 1), s.name, s.agentName || s.agentKey || '-', s.status || '-', '-', '-'])
    ),
    ''
  )
  push('## B.3  统计方法', '')
  push('源码与配置文件数量、代码行数由扫描目录遍历统计；问题清单由各专项扫描节点的结构化表格汇总去重生成；级别、类别与证据位置统一标准化；重复条目按“问题标题 + 证据位置”去重。', '')
  push('## B.4  局限性', '')
  push('静态扫描无法覆盖运行期配置、数据库实库行为、第三方 SDK 内部实现与运行时渗透测试；部分问题级别依据代码上下文判断，最终修复优先级可结合业务影响调整；无法确认的内容未纳入漏洞清单。', '')
  push('', '—— 报告完 ——')
  return { title, markdown: lines.join('\n') }
}

type XlsxRow = (string | number | null | undefined)[]

const XLSX_FONT = '微软雅黑'
const XLSX_COLOR_TITLE = '1F4E79'
const XLSX_COLOR_RED = 'C00000'
const XLSX_COLOR_HEADER_FILL = '2E75B6'
const XLSX_COLOR_STRIPE = 'EDF3FA'
const XLSX_SEVERITY_FILL: Record<string, string> = { 高: 'FFC7CE', 中: 'FFEB9C', 低: 'C6EFCE', 提示: 'DDEBF7' }
const XLSX_PRIORITY_FILL: Record<string, string> = { P0: 'FFC7CE', P1: 'FFEB9C', P2: 'C6EFCE', P3: 'DDEBF7' }
const XLSX_STATUS_FILL: Record<string, string> = { 符合: 'C6EFCE', 部分符合: 'FFEB9C', 不符合: 'FFC7CE' }

function xlsxColumnName(index: number): string {
  let s = ''
  let x = index
  while (x >= 0) {
    s = String.fromCharCode(65 + (x % 26)) + s
    x = Math.floor(x / 26) - 1
  }
  return s
}

/** 将 Markdown 痕迹转换为适合 Excel 单元格的纯文本（保留换行） */
function xlsxPlain(value: unknown): string {
  return String(value ?? '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\r\n?/g, '\n')
    .trim()
}

function stdSheet(name: string, colWidths: number[]): XlsxSheet {
  return {
    name,
    colWidths,
    rows: [],
    rowStyles: {},
    rowStyleCols: {},
    cellStyles: {},
    merges: [],
    rowHeights: {},
    minRowHeights: {},
    autoRowHeight: true,
    showGridLines: false
  }
}

function xlsxSheetCols(sheet: XlsxSheet): number {
  return sheet.colWidths?.length || 1
}

function addXlsxRow(
  sheet: XlsxSheet,
  values: XlsxRow,
  style?: XlsxCellStyle,
  opts?: { height?: number; minHeight?: number; styleCols?: number }
): number {
  const r = sheet.rows.length + 1
  const cols = xlsxSheetCols(sheet)
  const row = values.slice()
  while (row.length < cols) row.push('')
  sheet.rows.push(row)
  if (style) sheet.rowStyles![r] = style
  if (opts?.styleCols !== undefined) sheet.rowStyleCols![r] = opts.styleCols
  if (opts?.height !== undefined) sheet.rowHeights![r] = opts.height
  if (opts?.minHeight !== undefined) sheet.minRowHeights![r] = opts.minHeight
  return r
}

function addXlsxMergedRow(
  sheet: XlsxSheet,
  text: string,
  style: XlsxCellStyle,
  opts?: { height?: number; minHeight?: number }
): number {
  const r = addXlsxRow(sheet, [text], style, opts)
  sheet.merges!.push(`A${r}:${xlsxColumnName(xlsxSheetCols(sheet) - 1)}${r}`)
  return r
}

function addXlsxSection(sheet: XlsxSheet, text: string, red = false): number {
  return addXlsxRow(
    sheet,
    [text],
    { font: XLSX_FONT, size: 12, bold: true, color: red ? XLSX_COLOR_RED : XLSX_COLOR_TITLE, wrap: false, valign: 'center' },
    { minHeight: 20, styleCols: 1 }
  )
}

function addXlsxInfoRow(sheet: XlsxSheet, label: string, value: string): number {
  const labelStyle: XlsxCellStyle = { font: XLSX_FONT, size: 10, bold: true, fill: XLSX_COLOR_STRIPE, border: true, wrap: true, valign: 'center' }
  const valueStyle: XlsxCellStyle = { font: XLSX_FONT, size: 10, border: true, wrap: true, valign: 'center' }
  const r = addXlsxRow(sheet, [label, '', value, '', '', ''], undefined, { minHeight: 34 })
  sheet.merges!.push(`A${r}:B${r}`, `C${r}:F${r}`)
  for (const c of ['A', 'B']) sheet.cellStyles![`${c}${r}`] = labelStyle
  for (const c of ['C', 'D', 'E', 'F']) sheet.cellStyles![`${c}${r}`] = valueStyle
  return r
}

function addXlsxTableHeader(sheet: XlsxSheet, headers: string[]): number {
  return addXlsxRow(
    sheet,
    headers,
    {
      font: XLSX_FONT,
      size: 10,
      bold: true,
      color: 'FFFFFF',
      fill: XLSX_COLOR_HEADER_FILL,
      halign: 'center',
      valign: 'center',
      wrap: true,
      border: true
    },
    { height: 30, styleCols: headers.length }
  )
}

function addXlsxBodyRows(
  sheet: XlsxSheet,
  rows: XlsxRow[],
  opts: {
    centerCols?: number[]
    statusCols?: { col: number; fills: Record<string, string>; bold?: boolean }[]
    size?: number
    stripe?: boolean
    bold?: boolean
    styleCols?: number
  }
): number[] {
  const out: number[] = []
  const styleCols = opts.styleCols ?? Math.max(1, ...rows.map((r) => r.length))
  const center = new Set(opts.centerCols || [])
  rows.forEach((values, i) => {
    const r = addXlsxRow(
      sheet,
      values,
      {
        font: XLSX_FONT,
        size: opts.size ?? 9,
        bold: opts.bold ?? false,
        wrap: true,
        valign: 'top',
        border: true,
        halign: 'left',
        fill: opts.stripe && i % 2 === 1 ? XLSX_COLOR_STRIPE : undefined
      },
      { minHeight: 16, styleCols }
    )
    for (const c of center) sheet.cellStyles![`${xlsxColumnName(c - 1)}${r}`] = { halign: 'center' }
    for (const sc of opts.statusCols || []) {
      const raw = values[sc.col - 1]
      const key = raw === undefined || raw === null ? '' : String(raw)
      const fill = sc.fills[key]
      if (fill) sheet.cellStyles![`${xlsxColumnName(sc.col - 1)}${r}`] = { halign: 'center', fill, bold: sc.bold ?? true }
    }
    out.push(r)
  })
  return out
}

function evalConclusion(rows: string[][]): string {
  let pass = 0
  let partial = 0
  let fail = 0
  for (const row of rows) {
    if (row[1] === '符合') pass++
    else if (row[1] === '部分符合') partial++
    else if (row[1] === '不符合') fail++
  }
  return `符合 ${pass} 项、部分符合 ${partial} 项、不符合 ${fail} 项。`
}

function buildVulnIssueSheet(name: string, label: string, list: VulnIssue[], widths: number[]): XlsxSheet {
  const sheet = stdSheet(name, widths)
  addXlsxMergedRow(
    sheet,
    `${label}问题清单（共 ${list.length} 项）`,
    { font: XLSX_FONT, size: 16, bold: true, color: XLSX_COLOR_TITLE, halign: 'center', valign: 'center' },
    { height: 32 }
  )
  addXlsxRow(sheet, [])
  addXlsxTableHeader(sheet, ['编号', '级别', '类别', '问题标题', '规范依据', '问题描述与影响', '证据位置（文件:行）', '整改建议', '属性'])
  const rows: XlsxRow[] = list.map((x) => [
    x.id,
    x.severity,
    xlsxPlain(x.category),
    xlsxPlain(x.title),
    xlsxPlain(x.basis),
    xlsxPlain(x.description),
    xlsxPlain(x.location),
    xlsxPlain(x.advice),
    xlsxPlain(x.attribute)
  ])
  if (rows.length) {
    addXlsxBodyRows(sheet, rows, {
      centerCols: [1, 2, 3, 9],
      statusCols: [{ col: 2, fills: XLSX_SEVERITY_FILL, bold: true }],
      size: 9,
      stripe: true,
      styleCols: 9
    })
    sheet.freezePane = 'A4'
    sheet.autoFilter = `A3:I${sheet.rows.length}`
  } else {
    addXlsxMergedRow(
      sheet,
      `本次扫描未发现${label}问题。`,
      { font: XLSX_FONT, size: 9, wrap: true, valign: 'top', border: true },
      { minHeight: 20 }
    )
    sheet.freezePane = 'A4'
  }
  return sheet
}

function buildXlsxSheets(input: VulnReportInput, title: string, issues: VulnIssue[], metrics: ScanMetrics, gitStats: GitStats | null): XlsxSheet[] {
  const date = input.date || new Date().toISOString().slice(0, 10)
  const version = input.version || '1.0'
  const backend = issues.filter((x) => x.side === 'backend')
  const frontend = issues.filter((x) => x.side === 'frontend')
  const bc = severityCounts(backend)
  const fc = severityCounts(frontend)
  const ac = severityCounts(issues)
  const workDirText = input.workDir || '（未指定）'
  const product = title.replace(/代码安全漏洞扫描报告$/, '') || '当前产品'

  // ---------- 报告概览 ----------
  const overview = stdSheet('报告概览', [16, 12, 30, 30, 18, 14])
  addXlsxMergedRow(
    overview,
    title,
    { font: XLSX_FONT, size: 20, bold: true, color: XLSX_COLOR_TITLE, halign: 'center', valign: 'center', wrap: false },
    { height: 42 }
  )
  addXlsxMergedRow(
    overview,
    `扫描目录：${workDirText}｜代码漏洞 / 安全漏洞 / 组件漏洞`,
    { font: XLSX_FONT, size: 10.5, color: '595959', halign: 'center', wrap: true, valign: 'center' },
    { height: 28 }
  )
  addXlsxRow(overview, [])
  addXlsxInfoRow(overview, '报告版本', `V${version}`)
  addXlsxInfoRow(overview, '审查日期', date)
  addXlsxInfoRow(overview, '审查对象', `${product}（后端 ${backend.length} 项 / 前端 ${frontend.length} 项）`)
  addXlsxInfoRow(overview, '扫描目录', workDirText)
  addXlsxInfoRow(overview, '审查依据', 'OWASP Top 10（2021）、CWE、通用 Java 编码规范、企业内部平台开发规范、前端安全编码规范、第三方组件漏洞库')
  addXlsxInfoRow(overview, '审查方法', '多 Agent 并行静态只读扫描（SAST / SCA / 敏感信息 / 前端运行时 / 构建供应链）+ 交叉评审 + 汇总定稿')
  addXlsxInfoRow(
    overview,
    '统计口径',
    `扫描目录内源码/配置文件 ${metrics.scannedFiles} 个、代码行 ${metrics.totalLines} 行；问题按“问题标题 + 证据位置”去重`
  )
  addXlsxRow(overview, [])
  addXlsxSection(overview, '问题级别分布（后端 + 前端）')
  addXlsxTableHeader(overview, ['级别', '后端', '前端', '合计'])
  addXlsxBodyRows(
    overview,
    [
      ['高', bc.高, fc.高, ac.高],
      ['中', bc.中, fc.中, ac.中],
      ['低', bc.低, fc.低, ac.低],
      ['提示', bc.提示, fc.提示, ac.提示]
    ],
    {
      centerCols: [1, 2, 3, 4],
      statusCols: [{ col: 1, fills: XLSX_SEVERITY_FILL, bold: true }],
      size: 10,
      stripe: false,
      styleCols: 4
    }
  )
  addXlsxRow(
    overview,
    ['合计', backend.length, frontend.length, issues.length],
    { font: XLSX_FONT, size: 10, bold: true, wrap: false, border: true, halign: 'center', valign: 'top' },
    { minHeight: 20, styleCols: 4 }
  )
  addXlsxRow(overview, [])
  addXlsxSection(overview, '总体结论')
  const highIssues = issues.filter((x) => x.severity === '高')
  const highText = highIssues.length
    ? `${highIssues.length} 项高危问题需立即处置：${highIssues
        .slice(0, 6)
        .map((x) => `${x.id} ${xlsxPlain(x.title)}`)
        .join('；')}${highIssues.length > 6 ? ` 等 ${highIssues.length} 项` : ''}。`
    : `本次未发现高严重级别问题；${ac.中} 项中危问题建议按整改计划处理。`
  const byCategory = DISTRIBUTION_CATEGORIES.map((cat) => [cat, issues.filter((x) => x.category === cat).length] as [string, number])
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1])
  const backendEvalRows = backendCheckRows(backend)
  const frontendEvalRows = frontendCheckRows(frontend)
  const conclusionLines = [
    `1. 共识别问题 ${issues.length} 项（后端 ${backend.length}、前端 ${frontend.length}）：高 ${ac.高}、中 ${ac.中}、低 ${ac.低}、提示 ${ac.提示}。`,
    `2. ${highText}`,
    `3. 问题主要分布在：${byCategory.length ? byCategory.map(([c, n]) => `${c}（${n} 项）`).join('、') : '无'}。`,
    `4. 扫描覆盖源码/配置文件 ${metrics.scannedFiles} 个、代码行 ${metrics.totalLines} 行${metrics.truncated ? '（统计已截断）' : ''}。`,
    `5. 后端规范符合性：${evalConclusion(backendEvalRows)}前端规范符合性：${evalConclusion(frontendEvalRows)}`,
    '6. 建议按“整改建议与计划”工作表跟踪整改进度，整改完成后复扫验证。'
  ]
  for (const line of conclusionLines) {
    addXlsxMergedRow(overview, line, { font: XLSX_FONT, size: 10, wrap: true, valign: 'center' }, { minHeight: 22 })
  }
  addXlsxRow(overview, [])
  addXlsxSection(overview, '审查依据')
  const references = [
    '· 通用 Java 编码规范：命名、集合、并发、异常日志、安全规约',
    '· 企业内部平台开发规范：分层架构、事务边界、平台异常体系、SQL 与双库兼容、线程与资源管理',
    '· OWASP Top 10（2021）：注入、失效的身份认证、敏感数据泄露、访问控制失效、安全配置错误',
    '· CWE 弱点分类与第三方组件漏洞库（CVE）',
    '· 《前端开发规范》通用要求：ESLint/Prettier 风格统一、组件拆分、依赖治理、避免调试代码入库',
    '· Conventional Commits 1.0.0：提交信息类型与格式'
  ]
  for (const ref of references) {
    addXlsxMergedRow(overview, ref, { font: XLSX_FONT, size: 10, wrap: true, valign: 'center' }, { minHeight: 18 })
  }

  // ---------- 代码度量统计 ----------
  const metricsSheet = stdSheet('代码度量统计', [32, 80, 34, 20])
  addXlsxMergedRow(
    metricsSheet,
    '代码度量统计',
    { font: XLSX_FONT, size: 16, bold: true, color: XLSX_COLOR_TITLE, halign: 'center', valign: 'center' },
    { height: 32 }
  )
  addXlsxMergedRow(
    metricsSheet,
    '代码行为物理行数（含空行与注释）；排除 .git、node_modules、target、build、dist、vendor 等目录',
    { font: XLSX_FONT, size: 9, color: '595959', halign: 'center', wrap: true, valign: 'center' },
    { minHeight: 18 }
  )
  addXlsxSection(metricsSheet, '一、扫描总体指标')
  addXlsxTableHeader(metricsSheet, ['指标', '数值', '口径/规范要求', '评价'])
  addXlsxBodyRows(
    metricsSheet,
    [
      ['源码/配置文件总数', metrics.scannedFiles, '排除依赖与构建目录', '—'],
      ['Java/后端源码文件', metrics.javaFiles, '—', metrics.javaFiles ? '已纳入扫描' : '未发现或未纳入'],
      ['前端文件（JS/TS/Vue/HTML/CSS）', metrics.frontendFiles, '—', metrics.frontendFiles ? '已纳入扫描' : '未发现或未纳入'],
      ['配置/脚本/依赖清单文件', metrics.configFiles, '含 YAML / XML / JSON / SQL / Shell 等', '—'],
      ['代码总行数', metrics.totalLines, '按文本文件物理行统计', metrics.truncated ? '统计已截断' : '—']
    ],
    { centerCols: [2, 4], size: 9, stripe: true, styleCols: 4 }
  )
  addXlsxRow(metricsSheet, [])
  addXlsxSection(metricsSheet, '二、问题类别分布')
  addXlsxTableHeader(metricsSheet, ['类别', '后端', '前端', '合计'])
  const categoryRows: XlsxRow[] = DISTRIBUTION_CATEGORIES.map((cat) => {
    const b = backend.filter((x) => x.category === cat).length
    const f = frontend.filter((x) => x.category === cat).length
    return [cat, b, f, b + f]
  })
  addXlsxBodyRows(metricsSheet, categoryRows, { centerCols: [2, 3, 4], size: 9, stripe: true, styleCols: 4 })
  addXlsxRow(
    metricsSheet,
    ['合计', backend.length, frontend.length, issues.length],
    { font: XLSX_FONT, size: 9, bold: true, wrap: false, border: true, halign: 'center', valign: 'top' },
    { minHeight: 16, styleCols: 4 }
  )

  // ---------- 问题清单（后端 / 前端） ----------
  const backendSheet = buildVulnIssueSheet('问题清单（后端）', '后端', backend, [10, 7, 11, 30, 24, 58, 48, 42, 18])
  const frontendSheet = buildVulnIssueSheet('问题清单（前端）', '前端', frontend, [11, 7, 10, 30, 24, 58, 50, 44, 18])

  // ---------- 安全问题专项 ----------
  const securitySheet = stdSheet('安全问题专项', [11, 7, 30, 52, 46, 18])
  addXlsxMergedRow(
    securitySheet,
    '安全问题专项（后端 SEC + 前端 FE-SEC）',
    { font: XLSX_FONT, size: 16, bold: true, color: XLSX_COLOR_RED, halign: 'center', valign: 'center' },
    { height: 32 }
  )
  addXlsxRow(securitySheet, [])
  const secHeader = ['编号', '级别', '问题标题', '证据位置（文件:行）', '整改建议', '属性']
  const secRows = (list: VulnIssue[]): XlsxRow[] =>
    list.map((x) => [x.id, x.severity, xlsxPlain(x.title), xlsxPlain(x.location), xlsxPlain(x.advice), xlsxPlain(x.attribute)])
  const bSec = backend.filter((x) => x.category === '安全合规')
  const fSec = frontend.filter((x) => x.category === '安全合规')
  addXlsxSection(securitySheet, '一、后端安全合规问题', true)
  addXlsxTableHeader(securitySheet, secHeader)
  if (bSec.length) {
    addXlsxBodyRows(securitySheet, secRows(bSec), {
      centerCols: [1, 2, 6],
      statusCols: [{ col: 2, fills: XLSX_SEVERITY_FILL, bold: true }],
      size: 9,
      stripe: true,
      styleCols: 6
    })
  } else {
    addXlsxMergedRow(
      securitySheet,
      '本次扫描未发现后端安全合规问题。',
      { font: XLSX_FONT, size: 9, wrap: true, valign: 'top', border: true },
      { minHeight: 20 }
    )
  }
  addXlsxRow(securitySheet, [])
  addXlsxSection(securitySheet, '二、前端安全合规问题', true)
  addXlsxTableHeader(securitySheet, secHeader)
  if (fSec.length) {
    addXlsxBodyRows(securitySheet, secRows(fSec), {
      centerCols: [1, 2, 6],
      statusCols: [{ col: 2, fills: XLSX_SEVERITY_FILL, bold: true }],
      size: 9,
      stripe: true,
      styleCols: 6
    })
  } else {
    addXlsxMergedRow(
      securitySheet,
      '本次扫描未发现前端安全合规问题。',
      { font: XLSX_FONT, size: 9, wrap: true, valign: 'top', border: true },
      { minHeight: 20 }
    )
  }
  addXlsxRow(securitySheet, [])
  addXlsxMergedRow(
    securitySheet,
    bSec.length || fSec.length
      ? '提示：高严重级别安全问题请在 1 周内完成处置并复核；处置前建议限制相关接口、页面与入口的网络访问。'
      : '提示：本次扫描未发现安全合规类问题，建议保持现有安全编码与评审要求。',
    { font: XLSX_FONT, size: 10, bold: true, color: XLSX_COLOR_RED, wrap: true, valign: 'center' },
    { minHeight: 22 }
  )

  // ---------- 规范符合性评估 ----------
  const evalSheet = stdSheet('规范符合性评估', [34, 12, 95])
  addXlsxMergedRow(
    evalSheet,
    '开发规范符合性评估（后端 + 前端）',
    { font: XLSX_FONT, size: 16, bold: true, color: XLSX_COLOR_TITLE, halign: 'center', valign: 'center' },
    { height: 32 }
  )
  addXlsxRow(evalSheet, [])
  addXlsxSection(evalSheet, `一、后端平台规范（${backendEvalRows.length} 项）`)
  addXlsxTableHeader(evalSheet, ['检查项', '结论', '说明与证据'])
  addXlsxBodyRows(evalSheet, backendEvalRows, {
    centerCols: [2],
    statusCols: [{ col: 2, fills: XLSX_STATUS_FILL, bold: false }],
    size: 9,
    stripe: true,
    styleCols: 3
  })
  addXlsxMergedRow(
    evalSheet,
    `后端评估结论：${evalConclusion(backendEvalRows)}`,
    { font: XLSX_FONT, size: 10, bold: true, wrap: true, valign: 'center' },
    { minHeight: 20 }
  )
  addXlsxRow(evalSheet, [])
  addXlsxRow(evalSheet, [])
  addXlsxSection(evalSheet, `二、前端开发规范（${frontendEvalRows.length} 项）`)
  addXlsxTableHeader(evalSheet, ['检查项', '结论', '说明与证据'])
  addXlsxBodyRows(evalSheet, frontendEvalRows, {
    centerCols: [2],
    statusCols: [{ col: 2, fills: XLSX_STATUS_FILL, bold: false }],
    size: 9,
    stripe: true,
    styleCols: 3
  })
  addXlsxMergedRow(
    evalSheet,
    `前端评估结论：${evalConclusion(frontendEvalRows)}`,
    { font: XLSX_FONT, size: 10, bold: true, wrap: true, valign: 'center' },
    { minHeight: 20 }
  )

  // ---------- Git 提交分析 ----------
  const gitSheet = stdSheet('Git提交分析', [20, 60, 20, 80, 20])
  addXlsxMergedRow(
    gitSheet,
    'Git 提交规范分析',
    { font: XLSX_FONT, size: 16, bold: true, color: XLSX_COLOR_TITLE, halign: 'center', valign: 'center' },
    { height: 32 }
  )
  addXlsxRow(gitSheet, [])
  if (gitStats) {
    addXlsxSection(gitSheet, '一、提交规范统计概览')
    addXlsxTableHeader(gitSheet, ['指标', '数值'])
    addXlsxBodyRows(
      gitSheet,
      [
        ['提交总数', gitStats.totalCommits],
        ['采样提交数（最近）', gitStats.sampled],
        ['Conventional Commits 覆盖数', gitStats.conventional],
        ['非规范提交数', gitStats.nonConventional],
        ['覆盖率（采样）', gitStats.sampled ? `${((gitStats.conventional / gitStats.sampled) * 100).toFixed(1)}%` : '—']
      ],
      { centerCols: [2], size: 9, stripe: true, styleCols: 2 }
    )
    addXlsxRow(gitSheet, [])
    addXlsxSection(gitSheet, '二、非规范提交示例')
    if (gitStats.samples.length) {
      addXlsxTableHeader(gitSheet, ['序号', '提交信息'])
      addXlsxBodyRows(
        gitSheet,
        gitStats.samples.map((s, i) => [i + 1, xlsxPlain(s)]),
        { centerCols: [1], size: 9, stripe: true, styleCols: 2 }
      )
    } else {
      addXlsxMergedRow(
        gitSheet,
        '本次采样提交均符合 Conventional Commits 规范。',
        { font: XLSX_FONT, size: 9, wrap: true, valign: 'top', border: true },
        { minHeight: 20 }
      )
    }
    addXlsxRow(gitSheet, [])
    addXlsxMergedRow(
      gitSheet,
      '注：提交规范问题已并入对应问题清单，本表仅呈现量化统计。',
      { font: XLSX_FONT, size: 9, color: '595959', wrap: true, valign: 'center' },
      { minHeight: 18 }
    )
  } else {
    addXlsxSection(gitSheet, '一、提交分析')
    addXlsxMergedRow(
      gitSheet,
      '未检测到 Git 仓库或未执行 Git 提交规范分析。',
      { font: XLSX_FONT, size: 9, wrap: true, valign: 'top', border: true },
      { minHeight: 20 }
    )
  }

  // ---------- 整改建议与计划 ----------
  const planSheet = stdSheet('整改建议与计划', [10, 18, 70, 14, 52])
  addXlsxMergedRow(
    planSheet,
    '整改建议与计划（后端 + 前端）',
    { font: XLSX_FONT, size: 16, bold: true, color: XLSX_COLOR_TITLE, halign: 'center', valign: 'center' },
    { height: 32 }
  )
  addXlsxRow(planSheet, [])
  addXlsxTableHeader(planSheet, ['优先级', '关联编号', '整改措施', '建议完成', '验收口径'])
  const planRows: XlsxRow[] = [...issues]
    .sort((a, b) => sevRank(a.severity) - sevRank(b.severity) || a.id.localeCompare(b.id))
    .map((x) => [
      x.severity === '高' ? 'P0' : x.severity === '中' ? 'P1' : x.severity === '低' ? 'P2' : 'P3',
      x.id,
      xlsxPlain(x.advice),
      x.severity === '高' ? '1 周内' : x.severity === '中' ? '2 周内' : x.severity === '低' ? '1 个月内' : '持续改进',
      `${xlsxPlain(x.title)} 整改完成并通过复测，同类问题全量排查`
    ])
  if (!planRows.length) planRows.push(['—', '—', '保持当前安全状态并定期复扫', '—', '复扫无新增高/中风险'])
  addXlsxBodyRows(planSheet, planRows, {
    centerCols: [1, 2, 4],
    statusCols: [{ col: 1, fills: XLSX_PRIORITY_FILL, bold: true }],
    size: 9,
    stripe: true,
    styleCols: 5
  })
  planSheet.freezePane = 'A4'
  planSheet.autoFilter = `A3:E${planSheet.rows.length}`
  addXlsxRow(planSheet, [])
  addXlsxMergedRow(
    planSheet,
    '说明：P0 需 1 周内完成并复核；P1 建议 1 个月内完成；P2 一个季度内完成；P3 纳入日常技术债治理。',
    { font: XLSX_FONT, size: 9, color: '595959', wrap: true, valign: 'center' },
    { minHeight: 18 }
  )

  return [overview, metricsSheet, backendSheet, frontendSheet, securitySheet, evalSheet, gitSheet, planSheet]
}

/** 生成最终漏洞扫描报告：Word（模板结构）+ Excel（问题清单）+ Markdown */
export function buildVulnReportArtifacts(input: VulnReportInput): VulnReportArtifacts {
  const date = input.date || new Date().toISOString().slice(0, 10)
  const version = input.version || '1.0'
  const issues = collectVulnIssues(input.steps)
  const metrics = scanDirMetrics(input.workDir)
  const gitStats = collectGitStats(input.workDir)
  const withNames: VulnStepLike[] = input.steps.map((s) => ({ ...s }))
  const { title, markdown } = buildVulnReportMarkdown({ ...input, date, version, steps: withNames }, issues, metrics, gitStats)
  const profile = DOC_PROFILES.find((p) => p.key === 'review') || DOC_PROFILES[DOC_PROFILES.length - 1]
  const backendCount = issues.filter((x) => x.side === 'backend').length
  const frontendCount = issues.filter((x) => x.side === 'frontend').length
  const docx = buildDocx({
    title,
    markdown,
    profile,
    version,
    date,
    docNumber: profile.code,
    cover: {
      title,
      subtitle: `扫描目录：${input.workDir || '未指定'}｜代码漏洞 / 安全漏洞 / 组件漏洞`,
      label: title === '代码安全漏洞扫描报告' ? '漏洞扫描报告' : '代码安全漏洞扫描报告',
      info: [
        { label: '审查对象：', value: `${title.replace(/代码安全漏洞扫描报告$/, '') || '当前产品'}（后端问题 ${backendCount} 项 / 前端问题 ${frontendCount} 项）` },
        { label: '扫描目录：', value: input.workDir || '未指定' },
        {
          label: '扫描范围：',
          value: `源码/配置文件 ${metrics.scannedFiles} 个，代码行 ${metrics.totalLines} 行${metrics.truncated ? '（统计已截断）' : ''}`
        },
        { label: '报告版本：', value: `V${version}` },
        { label: '审查日期：', value: date },
  { label: '编制单位：', value: 'Dawnstack 代码安全扫描工作流' }
      ],
      note: '本报告仅用于内部代码质量与安全评估，请勿外传',
      headerText: '',
      footerLabel: `${title}（V${version}）`
    },
    landscapeChapters: [4, 6]
  })
  const sheets = buildXlsxSheets({ ...input, date, version }, title, issues, metrics, gitStats)
  const xlsx = buildXlsx(sheets, { theme: 'standard' })
  const safe = title.replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 50) || '代码安全漏洞扫描报告'
  const dateStamp = date.replace(/[^\d]/g, '').slice(0, 8) || new Date().toISOString().slice(0, 10).replace(/-/g, '')
  const backendIssues = issues.filter((x) => x.side === 'backend')
  const frontendIssues = issues.filter((x) => x.side === 'frontend')
  return {
    title,
    markdown,
    docx,
    xlsx,
    docxFilename: `${safe}_${dateStamp}.docx`,
    xlsxFilename: `${safe}_${dateStamp}.xlsx`,
    issues,
    backendIssues,
    frontendIssues,
    metrics,
    gitStats
  }
}
