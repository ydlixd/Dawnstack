import type { ProcessStep } from './types'
import { localizeThinking } from './thinking-language'

export interface ReasoningEntry {
  kind: 'reasoning'
  id: string
  text: string
  durationMs: number
  count: number
}

export interface ToolEntry {
  kind: 'tool'
  id: string
  /** CLI / 模型返回的原始工具名，保留用于兼容和排查。 */
  name: string
  /** 面向界面展示的中文名称优先。 */
  title: string
  argsRaw: string
  argsPretty: string
  result: string
  hasResult: boolean
  ok: boolean
  durationMs: number
}

export type ProcessEntry = ReasoningEntry | ToolEntry

const TOOL_LABELS: Record<string, string> = {
  list_dir: '浏览目录',
  read_file: '读取文件',
  search_code: '搜索代码',
  write_file: '写入文件',
  replace_in_file: '编辑文件',
  bash: '执行命令',
  run_command: '执行命令',
  execute_command: '执行命令',
  exec_command: '执行命令',
  web_search: '网页搜索',
  web_fetch: '获取网页',
  read: '读取文件',
  readfile: '读取文件',
  workspaceread: '读取工作区',
  write: '写入文件',
  writefile: '写入文件',
  filewrite: '写入文件',
  edit: '编辑文件',
  editfile: '编辑文件',
  grep: '搜索文本',
  glob: '查找文件',
  runtests: '运行测试',
  gitlog: '查看 Git 日志',
  gitstatus: '查看 Git 状态',
  autoSelectTools: '选择工具',
  autoselecttools: '选择工具',
  document_render: '渲染文档',
  document_convert: '转换文档',
  document_recalculate: '重算表格'
}

/** 将工具原始名称转为简洁中文标题；未知工具保留原名，绝不丢弃可排查信息。 */
export function toolDisplayName(raw: string): string {
  const key = String(raw || '').trim()
  if (!key) return '调用工具'
  return TOOL_LABELS[key] || TOOL_LABELS[key.toLowerCase()] || key
}

/** 执行步骤标题可能是「工具调用 · name」，统一拆出原始工具名。 */
export function toolNameFromStep(step: Pick<ProcessStep, 'title'>): string {
  const title = String(step.title || '').trim()
  return title.replace(/^工具调用\s*[·.]\s*/, '').trim() || 'tool'
}

function collapse(text: string): string {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 解析 Dawnstack 现有步骤中的「参数：… / 结果：…」文本，不改变已落库的数据格式。 */
export function parseToolDetail(detail: string): { argsRaw: string; result: string; hasResult: boolean } {
  const raw = String(detail || '')
  let body = raw.startsWith('参数：') ? raw.slice(3) : raw
  let result = ''
  let hasResult = false
  const resultIndex = body.indexOf('\n结果：')
  if (resultIndex >= 0) {
    result = body.slice(resultIndex + 4)
    body = body.slice(0, resultIndex)
    hasResult = true
  } else if (body.startsWith('结果：')) {
    result = body.slice(3)
    body = ''
    hasResult = true
  }
  return { argsRaw: body.trim(), result: result.trim(), hasResult }
}

/** 解析宽松参数文本：引擎常以 `{ repo:"x", since:"..." }` 这类非标准 JSON 记录工具参数。 */
function parseLooseArgs(raw: string): Record<string, unknown> | null {
  const text = String(raw || '').trim()
  if (!/^\{[\s\S]*\}$/.test(text)) return null
  const out: Record<string, unknown> = {}
  const body = text.slice(1, -1)
  const re = /([A-Za-z_][\w-]*)\s*:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|true|false|null|-?\d+(?:\.\d+)?|[^,}]+)/g
  let match: RegExpExecArray | null
  while ((match = re.exec(body))) {
    const rawValue = match[2].trim()
    let value: unknown = rawValue
    if (rawValue.startsWith('"') || rawValue.startsWith("'")) {
      value = rawValue.slice(1, -1).replace(/\\(["'\\])/g, '$1')
    } else if (rawValue === 'true') value = true
    else if (rawValue === 'false') value = false
    else if (rawValue === 'null') value = null
    else if (/^-?\d+(?:\.\d+)?$/.test(rawValue)) value = Number(rawValue)
    out[match[1]] = value
  }
  return Object.keys(out).length > 0 ? out : null
}

function prettyJson(raw: string): string {
  const text = String(raw || '').trim()
  if (!text) return ''
  try {
    return JSON.stringify(JSON.parse(text), null, 2)
  } catch {
    const loose = parseLooseArgs(text)
    if (loose) return JSON.stringify(loose, null, 2)
    return text
  }
}

/**
 * 生成单行工具摘要（对应 DeepSeek Harness 工具行的「标题 · 摘要」）。
 * 优先展示用户/模型最关心的对象（查询词、路径、命令）；对象无法解析时回退为压缩文本。
 */
export function summarizeToolArgs(rawToolName: string, argsRaw: string): string {
  const raw = String(argsRaw || '').trim()
  if (!raw) return ''
  const tool = rawToolName.toLowerCase()
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    parsed = parseLooseArgs(raw)
    if (!parsed) return collapse(raw).slice(0, 140)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return collapse(typeof parsed === 'string' ? parsed : JSON.stringify(parsed)).slice(0, 140)
  }
  const obj = parsed as Record<string, unknown>
  const pick = (keys: string[]): unknown => {
    for (const key of keys) {
      const value = obj[key]
      if (value !== undefined && value !== null && String(value).trim() !== '') return value
    }
    return undefined
  }
  let value: unknown
  if (tool.includes('search') || tool.includes('grep') || tool.includes('glob')) {
    value = pick(['query', 'pattern', 'q', 'keyword', 'keywords', 'text', 'path'])
  } else if (tool.includes('command') || tool.includes('bash') || tool.includes('shell') || tool.includes('exec')) {
    value = pick(['command', 'cmd', 'script'])
  } else if (tool.includes('read') || tool.includes('write') || tool.includes('replace') || tool.includes('edit') || tool.includes('dir') || tool.includes('list')) {
    value = pick(['path', 'file_path', 'filePath', 'filename', 'file', 'dir', 'directory'])
  } else {
    value = pick(['query', 'path', 'command', 'name', 'title', 'repo', 'url', 'prompt'])
  }
  if (value === undefined) {
    // 若只有多余嵌套对象，则给出紧凑 JSON，避免在行内直接倾倒全部参数。
    const entries = Object.entries(obj).filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '')
    value = entries.length ? entries[0][1] : ''
  }
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return collapse(text || raw).slice(0, 140)
}

/** 思考正文首行摘要（去掉常见 Markdown 修饰），对应 DSH 折叠思考行的一行预览。 */
export function reasoningSummary(text: string): string {
  const line = String(text || '')
    .split(/\r?\n/)
    .map((x) => collapse(x.replace(/^#{1,6}\s*/, '').replace(/^\s*[-*•]\s+/, '').replace(/\*\*|__|`/g, '')))
    .find(Boolean)
  return line || ''
}

/**
 * 把线性步骤整理为 DSH 风格过程项：
 * - 连续思考合并为一个思考块，避免流式分片显示成多条重复步骤；
 * - 工具步骤保持一次调用一行，中文标题、单行摘要、可展开参数/结果；
 * - 不修改原始步骤，详情仍完整保留在展开区。
 */
export function buildProcessEntries(steps: ProcessStep[]): ProcessEntry[] {
  const out: ProcessEntry[] = []
  for (const step of steps || []) {
    if (step.type === 'think') {
      const text = localizeThinking(String(step.detail || ''), step.title).text.trim()
      if (!text) continue
      const prev = out[out.length - 1]
      if (prev && prev.kind === 'reasoning') {
        prev.text = prev.text ? `${prev.text}\n\n${text}` : text
        prev.durationMs += Math.max(0, step.durationMs || 0)
        prev.count += 1
      } else {
        out.push({ kind: 'reasoning', id: step.id, text, durationMs: Math.max(0, step.durationMs || 0), count: 1 })
      }
      continue
    }
    const name = toolNameFromStep(step)
    const parsed = parseToolDetail(step.detail)
    out.push({
      kind: 'tool',
      id: step.id,
      name,
      title: toolDisplayName(name),
      argsRaw: parsed.argsRaw,
      argsPretty: prettyJson(parsed.argsRaw),
      result: parsed.result,
      hasResult: parsed.hasResult,
      ok: step.ok !== false,
      durationMs: Math.max(0, step.durationMs || 0)
    })
  }
  return out
}
