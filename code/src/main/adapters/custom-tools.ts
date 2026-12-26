import fs from 'node:fs'
import path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { diffLines } from '@shared/diff'
import { DEFAULT_RUN_MODE, getRunMode, normalizeModeKey, parseRunModeKey, type RunModeKey } from '@shared/modes'
import { buildDocx, detectDocProfile } from '../word/docx-template'
import { killProcessTree } from '../utils/kill-tree'
import type { ToolApprovalHandler } from './types'

export interface ToolDefinition {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

export interface ChatToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null
  tool_calls?: ChatToolCall[]
  tool_call_id?: string
}

export interface PatchPackageResult {
  dir: string
  zipPath?: string
  diffPath: string
  files: string[]
  added: number
  removed: number
  summary: string
}

export interface CommandOutcome {
  command: string
  cwd: string
  exitCode: number | null
  signal: NodeJS.Signals | null
  timedOut: boolean
  cancelled: boolean
  durationMs: number
  output: string
}

const IGNORE_DIRS = new Set([
  'node_modules',
  '.git',
  '.svn',
  '.hg',
  'target',
  'dist',
  'build',
  'out',
  '.idea',
  '.vscode',
  'bin',
  'obj',
  'coverage',
  '__pycache__',
  '.gradle',
  '.mvn',
  'logs',
  'dawnstack-patches'
])
const TEXT_EXT = new Set([
  '.java', '.kt', '.kts', '.xml', '.yml', '.yaml', '.properties', '.json', '.md', '.txt', '.sql',
  '.sh', '.bat', '.cmd', '.ps1', '.js', '.jsx', '.ts', '.tsx', '.vue', '.svelte', '.html', '.htm',
  '.css', '.scss', '.less', '.py', '.go', '.rs', '.c', '.hh', '.h', '.hpp', '.cpp', '.cs', '.gradle',
  '.conf', '.ini', '.toml', '.env.example', '.gitignore', '.dockerfile'
])

export function isTextFile(file: string): boolean {
  const base = path.basename(file).toLowerCase()
  if (base === 'dockerfile' || base === 'makefile' || base === 'readme') return true
  return TEXT_EXT.has(path.extname(file).toLowerCase())
}

export function stripDsmlBlocks(text: string): string {
  let out = String(text || '')
  // 完整 calls 块（模型未提供 tools 时可能幻觉出的 DSML 工具语法）
  out = out.replace(/<\s*[｜|]{1,2}\s*DSML\s*[｜|]{1,2}\s*calls\s*>[\s\S]*?<\/\s*[｜|]{1,2}\s*DSML\s*[｜|]{1,2}\s*calls\s*>/gi, '')
  // 独立的 invoke 块
  out = out.replace(/<\s*[｜|]{1,2}\s*DSML\s*[｜|]{1,2}\s*invoke\b[^>]*>[\s\S]*?<\/\s*[｜|]{1,2}\s*DSML\s*[｜|]{1,2}\s*invoke\s*>/gi, '')
  // 残留的 DSML 标签
  out = out.replace(/<\/?\s*[｜|]{1,2}\s*DSML\s*[｜|]{1,2}[^>]*>/gi, '')
  // 未闭合的 DSML 片段：从第一个标记起全部移除
  out = out.replace(/<\s*[｜|]{1,2}\s*DSML\s*[｜|]{1,2}[\s\S]*$/i, '')
  return out.replace(/\n{3,}/g, '\n\n').trim()
}

export function extractWindowsPaths(prompt: string): string[] {
  const out: string[] = []
  const add = (raw: string): void => {
    let p = String(raw || '').trim()
    p = p.replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
    p = p.replace(/[，。；、,;:：!！?？)）\]】]+$/g, '')
    // 过滤明显不是路径的片段
    if (p.length >= 4 && /[\\/]/.test(p) && !/[<>|*?"]/.test(p)) out.push(p)
  }
  // 引号包裹（支持含空格路径）
  for (const m of prompt.matchAll(/["“'‘]([A-Za-z]:[\\/][^"”'’\r\n]+)["”'’]/g)) add(m[1])
  // 未加引号的 Windows 绝对路径
  for (const m of prompt.matchAll(/[A-Za-z]:[\\/][^\s"'`<>|?*，。；、,;：!！?？\r\n]+/g)) add(m[0])
  // 常见 Unix 绝对路径
  for (const m of prompt.matchAll(/(?:^|[\s"'“（(])((?:\/[\w.\-\u4e00-\u9fff]+){2,})/g)) add(m[1])
  return [...new Set(out)]
}

export function resolveWorkspaceRoot(prompt: string, cwd?: string): { root: string; initialPath?: string } | null {
  // 明确传入的会话/节点工作目录优先级最高。评审提示会引用此前 worker 报告里的 Node 路径、
  // 其它工程目录或截图路径；如果先从提示词猜路径，会把已验证的工作区根误切到 Node 安装目录，
  // 造成“找不到源码/无法验收”的假失败。只有没有可用 cwd 时才从用户提示中解析工程路径。
  const fromPrompt = extractWindowsPaths(prompt)
  const candidates = cwd ? [cwd, ...fromPrompt] : fromPrompt
  for (const c of candidates) {
    try {
      const abs = path.resolve(c)
      const st = fs.statSync(abs)
      if (st.isDirectory()) return { root: abs }
      if (st.isFile()) return { root: path.dirname(abs), initialPath: abs }
    } catch {
      // try next
    }
  }
  return null
}

function sizeOf(p: string): number {
  try {
    return fs.statSync(p).size
  } catch {
    return 0
  }
}

function stampNow(d = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

/**
 * 自定义大模型本地工具集：读取/搜索/修改文件；完全权限下可执行本地命令。
 * 权限规则参照 DeepSeek Harness 的权限预设：
 * - read-only：默认禁止一切写入；写入工具可申请一次性更高权限，由用户确认；
 * - workspace-write：写入仅限当前工作区；工作区外写入需申请一次性更高权限；
 * - danger-full-access：不限制文件位置，也不再请求审批。
 */
export class WorkspaceTools {
  private readonly root: string
  /**
   * add by ydlixd 2026-12-22: 安全修复 M-04（配套）。
   * 工作区根目录的真实路径（解析符号链接）。当工作区本身经由符号链接访问时，
   * canonical 路径与 this.root 不在同一路径空间，relOf / isInsideRoot 会误判为「工作区外」。
   * 统一用真实路径做包含关系判断与相对路径计算，避免符号链接场景下的误判。
   */
  private readonly rootReal: string
  private readonly mode: RunModeKey
  private readonly approve?: ToolApprovalHandler
  private readonly changes = new Map<string, { abs: string; original: string | null }>()
  /** add by ydlixd 2026-12-22: 安全修复 L-02，记录 danger-full-access 下的工作区外变更，供 UI 提示与审计追溯。 */
  private readonly externalChanges = new Map<string, { abs: string; original: string | null }>()
  /** 最近一次 run_command 的结构化结果，供会话循环判断修改后是否真正执行过验证。 */
  private lastCommandResult: CommandOutcome | null = null

  constructor(root: string, mode: RunModeKey | string = DEFAULT_RUN_MODE, approve?: ToolApprovalHandler) {
    this.root = path.resolve(root)
    let real = this.root
    try {
      real = fs.realpathSync.native(this.root)
    } catch {
      // 工作区目录不存在时退回原路径，行为与旧实现一致
    }
    this.rootReal = real
    this.mode = normalizeModeKey(mode)
    this.approve = approve
  }

  get workspaceRoot(): string {
    return this.root
  }

  /** 当前生效的权限模式。 */
  get sandboxMode(): RunModeKey {
    return this.mode
  }

  get lastCommand(): CommandOutcome | null {
    return this.lastCommandResult
  }

  private get escalationProperties(): Record<string, unknown> {
    if (this.mode === 'danger-full-access') return {}
    const targets = this.mode === 'read-only' ? ['workspace-write', 'danger-full-access'] : ['danger-full-access']
    return {
      sandbox_permissions: {
        type: 'string',
        enum: targets,
        description: '可选：为本次写入申请更高权限。仅对本次调用生效，必须同时提供 justification，且需要用户批准。'
      },
      justification: {
        type: 'string',
        description: '与 sandbox_permissions 搭配：用一句话向用户说明为什么本次操作需要更高权限。'
      }
    }
  }

  private get writeScopeText(): string {
    if (this.mode === 'read-only') {
      return '当前为「仅可查看」，默认禁止写入；确需写入时请同时提供 sandbox_permissions 与 justification，由用户批准后仅本次生效。'
    }
    if (this.mode === 'workspace-write') {
      return '仅可修改当前工作区内的文件；如需写入工作区外，请通过 sandbox_permissions 请求用户批准。'
    }
    return '可写入任意位置（绝对路径或相对工程根目录）；修改会直接保存到工作区，不自动生成补丁包。'
  }

  get definitions(): ToolDefinition[] {
    const defs: ToolDefinition[] = [
      {
        type: 'function',
        function: {
          name: 'list_dir',
          description: '列出工程目录结构（相对路径），用于了解项目布局。',
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string', description: '相对工程根目录的目录路径，默认 "."' },
              depth: { type: 'number', description: '递归深度 1-4，默认 2' }
            }
          }
        }
      },
      {
        type: 'function',
        function: {
          name: 'read_file',
          description: '读取工程内文件内容，带行号。大文件请用 start_line/end_line 分段读取。',
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string', description: '相对工程根目录的文件路径' },
              start_line: { type: 'number', description: '起始行号（1 起，可选）' },
              end_line: { type: 'number', description: '结束行号（可选）' }
            },
            required: ['path']
          }
        }
      },
      {
        type: 'function',
        function: {
          name: 'search_code',
          description: '在工程源码中按关键词搜索（不区分大小写），返回 文件:行号:内容，用于定位问题相关代码。',
          parameters: {
            type: 'object',
            properties: {
              query: { type: 'string', description: '要搜索的关键词/错误信息/类名/方法名' },
              path: { type: 'string', description: '限定搜索的子目录或文件，默认整个工程' },
              max_results: { type: 'number', description: '最多返回条数 1-80，默认 40' }
            },
            required: ['query']
          }
        }
      }
    ]
    const escalation = this.escalationProperties
    defs.push(
      {
        type: 'function',
        function: {
          name: 'write_file',
          description: `写入或新建文件（完整内容）。修改前建议先 read_file 确认上下文；${this.writeScopeText}`,
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string', description: '文件路径：相对工程根目录，或（完全权限下）绝对路径' },
              content: { type: 'string', description: '完整的文件内容' },
              ...escalation
            },
            required: ['path', 'content']
          }
        }
      },
      {
        type: 'function',
        function: {
          name: 'replace_in_file',
          description: `在文件中精确替换文本（适合小范围修复）。old_text 必须与文件内容完全匹配；${this.writeScopeText}`,
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string', description: '文件路径：相对工程根目录，或（完全权限下）绝对路径' },
              old_text: { type: 'string', description: '需要被替换的原始文本（精确匹配）' },
              new_text: { type: 'string', description: '替换后的新文本' },
              replace_all: { type: 'boolean', description: '是否替换全部匹配，默认 false' },
              ...escalation
            },
            required: ['path', 'old_text', 'new_text']
          }
        }
      }
    )
    if (this.mode === 'danger-full-access') {
      defs.push({
        type: 'function',
        function: {
          name: 'run_command',
          description:
            '在完全权限下运行本地终端命令（编译、类型检查、测试、构建、打包、部署、重启服务等）。会返回真实退出码与 stdout/stderr；不要用它做无目的的探测。',
          parameters: {
            type: 'object',
            properties: {
              command: { type: 'string', description: '要执行的完整命令。Windows 下默认经 cmd.exe /d /s /c 执行；需要 PowerShell 语法时请显式使用 powershell -NoProfile -Command "..."。' },
              workdir: { type: 'string', description: '可选的工作目录，相对工程根目录或绝对路径；默认工程根目录' },
              timeout_seconds: { type: 'number', description: '可选超时秒数，默认 120，最大 1800；超时会终止整个进程树并返回超时标记' }
            },
            required: ['command']
          }
        }
      })
    }
    return defs
  }

  private resolveInRoot(input: string): string {
    const raw = String(input ?? '.').trim() || '.'
    const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(this.root, raw)
    const rel = path.relative(this.root, abs)
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
      throw new Error(`路径不在工程目录范围内：${raw}`)
    }
    return abs
  }

  private isWithin(root: string, abs: string): boolean {
    const rel = path.relative(root, abs)
    return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))
  }

  /**
   * add by ydlixd 2026-12-22: 安全修复 M-04（配套）。
   * 同时以原始根路径与真实路径判定，避免工作区经符号链接访问时把「工作区内文件」误判为工作区外
   * （误判会使 L-02 的外部变更列表出现假阳性）。
   */
  private isInsideRoot(abs: string): boolean {
    return this.isWithin(this.root, abs) || this.isWithin(this.rootReal, abs)
  }

  /**
   * 读取、列表与搜索：完全权限下可访问任意路径；受限模式下限定在工作区内。
   *
   * add by ydlixd 2026-12-22: 安全修复 M-04，受限模式下改为走 canonicalizeWithinWorkspace，
   * 解析符号链接后再判断是否位于工作区内，与写入路径的校验强度对齐；
   * 返回值使用规范化后的 canonical 路径，确保后续 fs 操作与校验针对同一目标。
   */
  private resolveRead(input: string): string {
    const raw = String(input ?? '.').trim() || '.'
    if (this.mode === 'danger-full-access') return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(this.root, raw)
    const resolved = this.canonicalizeWithinWorkspace(raw)
    if (!resolved) {
      throw new Error(
        `[sandbox: 路径不在当前工作区范围内（或经由符号链接指向工作区外）] ${raw} ` +
          '如需读取工作区外文件，请申请 danger-full-access 权限并说明原因。'
      )
    }
    return resolved.canonical
  }

  private writeDenied(mode: RunModeKey, reason: string): Error {
    const targets = mode === 'read-only' ? 'workspace-write 或 danger-full-access' : 'danger-full-access'
    return new Error(
      `[sandbox: file access denied under ${mode} mode] ${reason} ` +
        `如需继续，请在写入工具参数中提供 sandbox_permissions（${targets}）与 justification，向用户说明原因并申请仅本次生效的更高权限。`
    )
  }

  /**
   * add by ydlixd 2026-12-22: 安全修复 M-04。
   *
   * 把「解析已存在的符号链接祖先 + 拼接剩余路径段 + 判断是否落在工作区内」抽为公共实现，
   * 供写入路径（resolveWritableInWorkspace）与读取路径（resolveRead）共用。
   *
   * 旧实现只有写入路径做了 realpath 校验，读取路径仅做 path.relative 字符串比较，
   * 不解析符号链接。工作区内一旦存在指向外部的符号链接（pnpm / yarn 的 node_modules
   * 大量使用符号链接，属常见场景），read_file / list_dir / search_code 传入该路径时
   * fs.statSync 会跟随符号链接，可读取工作区外任意文件并回传给模型，
   * 构成只读模式下的沙箱逃逸（信息泄露）。
   *
   * 返回值为规范化后的真实路径（canonical），调用方应使用它做后续文件操作。
   */
  private canonicalizeWithinWorkspace(raw: string): { abs: string; canonical: string } | null {
    let abs: string
    try {
      abs = this.resolveInRoot(raw)
    } catch {
      return null
    }
    let rootReal: string
    try {
      rootReal = fs.realpathSync.native(this.root)
    } catch {
      return null
    }
    let probe = abs
    const suffix: string[] = []
    const entryExists = (p: string): boolean => {
      try {
        fs.lstatSync(p)
        return true
      } catch {
        return false
      }
    }
    // 向上回溯到第一个真实存在的祖先，剩余段记录下来；避免对不存在的路径直接 realpath 抛错
    while (!entryExists(probe)) {
      const parent = path.dirname(probe)
      if (parent === probe) break
      suffix.unshift(path.basename(probe))
      probe = parent
    }
    let realExisting: string
    try {
      realExisting = fs.realpathSync.native(probe)
    } catch {
      return null
    }
    const canonical = path.join(realExisting, ...suffix)
    if (!this.isWithin(rootReal, canonical)) return null
    return { abs, canonical }
  }

  /** workspace-write：目标必须真实位于工作区内（包括解析已存在的符号链接祖先）。 */
  private resolveWritableInWorkspace(raw: string): string {
    const resolved = this.canonicalizeWithinWorkspace(raw)
    if (!resolved) {
      throw this.writeDenied('workspace-write', `路径不在当前工作区范围内：${raw}`)
    }
    return resolved.abs
  }

  private resolveWrite(input: string, mode: RunModeKey): string {
    const raw = String(input ?? '').trim() || '.'
    if (mode === 'read-only') {
      throw this.writeDenied(mode, '当前为「仅可查看」，禁止创建、编辑、删除或重命名文件。')
    }
    if (mode === 'workspace-write') return this.resolveWritableInWorkspace(raw)
    return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(this.root, raw)
  }

  /**
   * 解析写入工具的权限参数。sandbox_permissions 必须是严格更宽的模式，且需提供 justification；
   * 经用户批准后仅对本次调用生效，不修改会话的长期权限模式。
   */
  private async effectiveWriteMode(toolName: string, args: Record<string, unknown>): Promise<RunModeKey> {
    const requestedRaw = typeof args.sandbox_permissions === 'string' ? args.sandbox_permissions.trim() : ''
    const justification = typeof args.justification === 'string' ? args.justification.trim() : ''
    if (!requestedRaw) {
      if (justification) throw new Error('justification 只能与 sandbox_permissions 一起使用。')
      return this.mode
    }
    const requested = parseRunModeKey(requestedRaw)
    if (!requested) throw new Error(`未知的 sandbox_permissions：${requestedRaw}`)
    if (requested === this.mode) return this.mode
    const rank: Record<RunModeKey, number> = { 'read-only': 0, 'workspace-write': 1, 'danger-full-access': 2 }
    if (rank[requested] <= rank[this.mode]) {
      throw new Error(`sandbox_permissions 只能申请比当前模式更宽的权限（当前：${getRunMode(this.mode).name}）。`)
    }
    if (!justification) throw new Error('申请更高权限时必须提供 justification，说明本次操作需要更高权限的原因。')
    if (!this.approve) {
      throw this.writeDenied(this.mode, '当前环境没有可用的权限确认界面，本次操作未执行。')
    }
    let allowed = false
    try {
      allowed = await this.approve({
        tool: toolName,
        subject: 'operation',
        currentMode: this.mode,
        requestedMode: requested,
        justification
      })
    } catch {
      allowed = false
    }
    if (!allowed) throw new Error('用户未批准本次权限提升，操作未执行。')
    return requested
  }

  private relOf(abs: string): string {
    // add by ydlixd 2026-12-22: 安全修复 M-04（配套），优先以真实路径为基准计算相对路径，
    // 兼容「工作区本身经由符号链接访问」与「返回值已被规范化为 canonical 路径」两种情形。
    let rel = path.relative(this.root, abs)
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
      rel = path.relative(this.rootReal, abs)
    }
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return abs
    return rel.split(path.sep).join('/')
  }

  /**
   * add by ydlixd 2026-12-22: 安全修复 L-02。
   *
   * 旧实现在 danger-full-access 模式下对工作区外的写入直接 `return`，既不进补丁包、也不留任何记录，
   * 模型可静默改动工作区外任意文件，用户的知情权与事后追溯能力被削弱。
   * 现在把工作区外的变更单独收集，由主进程在 UI 显式提示（外部变更不回滚、不进补丁包，仅留痕）。
   */
  private recordChange(abs: string, original: string | null): void {
    const rel = this.relOf(abs)
    if (!this.isInsideRoot(abs)) {
      if (!this.externalChanges.has(abs)) this.externalChanges.set(abs, { abs, original })
      return
    }
    // 补丁包只记录工作区内的变更
    if (!this.changes.has(rel)) this.changes.set(rel, { abs, original })
  }

  /** 工作区外的变更记录（仅 danger-full-access 下可能产生）；供 UI 提示与审计追溯。 */
  get externalChangeList(): Array<{ abs: string; existed: boolean }> {
    return Array.from(this.externalChanges.values()).map((c) => ({
      abs: c.abs,
      existed: c.original !== null
    }))
  }

  /** 消费并清空工作区外变更记录（主进程提示完 UI 后调用，避免重复提示）。 */
  consumeExternalChanges(): Array<{ abs: string; existed: boolean }> {
    const list = this.externalChangeList
    this.externalChanges.clear()
    return list
  }

  private walkTextFiles(start: string, maxFiles = 400): string[] {
    const files: string[] = []
    const visit = (dir: string, depth: number): void => {
      if (files.length >= maxFiles || depth > 12) return
      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      entries.sort((a, b) => a.name.localeCompare(b.name))
      for (const ent of entries) {
        if (files.length >= maxFiles) break
        const abs = path.join(dir, ent.name)
        if (ent.isDirectory()) {
          if (IGNORE_DIRS.has(ent.name) || ent.name.startsWith('.git')) continue
          visit(abs, depth + 1)
        } else if (ent.isFile()) {
          if (!isTextFile(ent.name)) continue
          if (sizeOf(abs) > 1024 * 1024) continue
          files.push(abs)
        }
      }
    }
    const st = fs.statSync(start)
    if (st.isFile()) return [start]
    visit(start, 0)
    return files
  }

  async execute(name: string, args: Record<string, unknown>, opts?: { signal?: AbortSignal }): Promise<string> {
    if (name === 'write_file' || name === 'replace_in_file') {
      const effectiveMode = await this.effectiveWriteMode(name, args)
      return name === 'write_file' ? this.writeFile(args, effectiveMode) : this.replaceInFile(args, effectiveMode)
    }
    switch (name) {
      case 'list_dir':
        return this.listDir(args)
      case 'read_file':
        return this.readFile(args)
      case 'search_code':
        return this.searchCode(args)
      case 'run_command':
        return this.runCommand(args, opts?.signal)
      default:
        throw new Error(`未知工具：${name}`)
    }
  }

  /**
   * 仅在 danger-full-access 下执行命令：完全权限明确授予本地读写与命令执行能力，
   * 其他模式不提供该工具。命令由系统 shell 解释，以支持 &&、管道、重定向与构建脚本；
   * 超时/取消时终止整个进程树，避免遗留后台子进程。
   */
  private runCommand(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
    if (this.mode !== 'danger-full-access') {
      return Promise.reject(new Error('run_command 仅在「完全权限」模式下可用；当前模式没有命令执行通道。'))
    }
    const command = String(args.command ?? '').trim()
    if (!command) return Promise.reject(new Error('run_command 需要提供 command'))
    if (command.length > 16000) return Promise.reject(new Error('command 过长（最多 16000 字符）'))
    const rawWorkdir = String(args.workdir ?? '').trim()
    const cwd = rawWorkdir ? (path.isAbsolute(rawWorkdir) ? path.resolve(rawWorkdir) : path.resolve(this.root, rawWorkdir)) : this.root
    try {
      if (!fs.statSync(cwd).isDirectory()) throw new Error('目标不是目录')
    } catch {
      return Promise.reject(new Error(`run_command 的工作目录不存在或不是目录：${cwd}`))
    }
    const timeoutRaw = Number(args.timeout_seconds)
    const timeoutSeconds = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? Math.min(1800, Math.max(1, Math.round(timeoutRaw))) : 120
    const startedAt = Date.now()
    this.lastCommandResult = null
    return new Promise<string>((resolve, reject) => {
      const shell = process.platform === 'win32' ? process.env.ComSpec || 'cmd.exe' : '/bin/sh'
      const shellArgs = process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-lc', command]
      const child = spawn(shell, shellArgs, {
        cwd,
        env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      })
      const MAX_CAPTURE = 256 * 1024
      let stdoutBuf: Buffer<ArrayBufferLike> = Buffer.alloc(0)
      let stderrBuf: Buffer<ArrayBufferLike> = Buffer.alloc(0)
      let stdoutDropped = false
      let stderrDropped = false
      let timedOut = false
      let cancelled = false
      let finished = false
      const append = (current: Buffer, chunk: Buffer, mark: (v: boolean) => void): Buffer => {
        let next = Buffer.concat([current, chunk])
        if (next.length > MAX_CAPTURE) {
          next = next.subarray(next.length - MAX_CAPTURE)
          mark(true)
        }
        return next
      }
      const killTree = (): void => {
        if (!child.pid) {
          try {
            child.kill()
          } catch {
            // ignore
          }
          return
        }
        void killProcessTree(child.pid).catch(() => {
          try {
            child.kill()
          } catch {
            // ignore
          }
        })
      }
      const timer = setTimeout(() => {
        timedOut = true
        killTree()
      }, timeoutSeconds * 1000)
      const onAbort = (): void => {
        cancelled = true
        killTree()
      }
      if (signal?.aborted) onAbort()
      else signal?.addEventListener('abort', onAbort, { once: true })
      const cleanup = (): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
      child.stdout?.on('data', (chunk: Buffer) => {
        stdoutBuf = append(stdoutBuf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)), (v) => (stdoutDropped = v))
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        stderrBuf = append(stderrBuf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)), (v) => (stderrDropped = v))
      })
      child.on('error', (err) => {
        if (finished) return
        finished = true
        cleanup()
        reject(new Error(`run_command 启动失败：${err.message}`))
      })
      child.on('close', (code, sig) => {
        if (finished) return
        finished = true
        cleanup()
        const decode = (buf: Buffer): string => {
          if (!buf.length) return ''
          const utf8 = buf.toString('utf8')
          const bad = (utf8.match(/\uFFFD/g) || []).length
          if (bad >= 2) {
            try {
              return new TextDecoder('gb18030').decode(buf)
            } catch {
              // fall back to utf8
            }
          }
          return utf8
        }
        const trim = (text: string, dropped: boolean): string => {
          let out = text.replace(/\r\n/g, '\n').trimEnd()
          if (dropped) out = '...(更早的输出已截断)\n' + out
          if (out.length > 30000) out = '...(更早的输出已截断)\n' + out.slice(-30000)
          return out
        }
        const stdout = trim(decode(stdoutBuf), stdoutDropped)
        const stderr = trim(decode(stderrBuf), stderrDropped)
        const marker = timedOut ? '[timeout]' : cancelled ? '[cancelled]' : `[exit code: ${code ?? 'unknown'}]`
        const lines = [marker, `命令：${command}`, `工作目录：${cwd}`, `耗时：${((Date.now() - startedAt) / 1000).toFixed(1)}s`]
        if (timedOut) lines.push(`（命令超过 ${timeoutSeconds} 秒未完成，已终止进程树）`)
        if (cancelled) lines.push('（命令已被用户停止）')
        if (sig) lines.push(`信号：${sig}`)
        if (stdout) lines.push('--- stdout ---', stdout)
        if (stderr) lines.push('--- stderr ---', stderr)
        if (!stdout && !stderr) lines.push('（无输出）')
        const output = lines.join('\n')
        this.lastCommandResult = {
          command,
          cwd,
          exitCode: code,
          signal: sig,
          timedOut,
          cancelled,
          durationMs: Date.now() - startedAt,
          output
        }
        resolve(output)
      })
    })
  }

  private listDir(args: Record<string, unknown>): string {
    const abs = this.resolveRead(String(args.path ?? '.'))
    const st = fs.statSync(abs)
    if (!st.isDirectory()) return `这是一个文件而非目录：${this.relOf(abs)}（大小 ${sizeOf(abs)} 字节）`
    const depth = Math.min(4, Math.max(1, Math.round(Number(args.depth) || 2)))
    const lines: string[] = []
    let count = 0
    let truncated = false
    const walk = (dir: string, d: number, prefix: string): void => {
      if (count >= 300 || truncated) return
      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      entries.sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1))
      for (const ent of entries) {
        if (count >= 300) {
          truncated = true
          return
        }
        const child = path.join(dir, ent.name)
        if (ent.isDirectory()) {
          if (IGNORE_DIRS.has(ent.name) || ent.name.startsWith('.git')) continue
          count += 1
          lines.push(`${prefix}${ent.name}/`)
          if (d < depth) walk(child, d + 1, prefix + '  ')
        } else if (ent.isFile()) {
          count += 1
          lines.push(`${prefix}${ent.name}  (${sizeOf(child)} bytes)`)
        }
      }
    }
    const rel = this.relOf(abs)
    lines.push(`目录：${rel || '.'}（工程根目录：${this.root}）`)
    walk(abs, 1, '')
    if (truncated) lines.push('...(目录条目超过 300 个，已截断)')
    return lines.join('\n')
  }

  private readFile(args: Record<string, unknown>): string {
    const abs = this.resolveRead(String(args.path ?? ''))
    const st = fs.statSync(abs)
    if (st.isDirectory()) return `这是目录，请使用 list_dir：${this.relOf(abs)}`
    if (st.size > 2 * 1024 * 1024) return `文件过大（${st.size} 字节，超过 2MB 限制）：${this.relOf(abs)}`
    const buf = fs.readFileSync(abs)
    if (buf.includes(0)) return `文件看起来是二进制文件，无法按文本读取：${this.relOf(abs)}`
    const normalized = buf.toString('utf8').replace(/\r\n/g, '\n')
    const allLines = normalized.split('\n')
    const total = allLines.length
    let start = Math.max(1, Math.round(Number(args.start_line) || 1))
    let end = args.end_line ? Math.min(total, Math.round(Number(args.end_line))) : Math.min(total, start + 199)
    if (!Number.isFinite(start)) start = 1
    if (!Number.isFinite(end) || end < start) end = Math.min(total, start + 199)
    if (end - start + 1 > 400) end = Math.min(total, start + 399)
    let body = allLines
      .slice(start - 1, end)
      .map((line, i) => `${String(start + i).padStart(5, ' ')}| ${line}`)
      .join('\n')
    if (body.length > 32000) body = body.slice(0, 32000) + '\n...(内容过长，已截断)'
    const more = end < total ? `\n...(还有 ${total - end} 行，可使用 start_line=${end + 1} 继续读取)` : ''
    return `文件：${this.relOf(abs)}（共 ${total} 行，显示第 ${start}-${end} 行）\n${body}${more}`
  }

  private searchCode(args: Record<string, unknown>): string {
    const query = String(args.query ?? '').trim()
    if (!query) throw new Error('search_code 需要提供 query')
    const abs = this.resolveRead(String(args.path ?? '.'))
    const max = Math.min(80, Math.max(1, Math.round(Number(args.max_results) || 40)))
    const lower = query.toLowerCase()
    const files = this.walkTextFiles(abs)
    const results: string[] = []
    let scanned = 0
    for (const file of files) {
      if (results.length >= max) break
      let text = ''
      try {
        text = fs.readFileSync(file, 'utf8')
      } catch {
        continue
      }
      scanned += 1
      const lines = text.replace(/\r\n/g, '\n').split('\n')
      let perFile = 0
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].toLowerCase().includes(lower)) {
          results.push(`${this.relOf(file)}:${i + 1}: ${lines[i].trim().slice(0, 260)}`)
          perFile += 1
          if (results.length >= max || perFile >= 12) break
        }
      }
    }
    if (!results.length) return `搜索「${query}」：未找到匹配内容（已扫描 ${scanned} 个文本文件）`
    return `搜索「${query}」结果（${results.length} 条，已扫描 ${scanned} 个文件）：\n${results.join('\n')}`
  }

  private writeFile(args: Record<string, unknown>, mode: RunModeKey): string {
    const abs = this.resolveWrite(String(args.path ?? ''), mode)
    const content = typeof args.content === 'string' ? args.content : String(args.content ?? '')
    let original: string | null = null
    if (fs.existsSync(abs)) {
      const st = fs.statSync(abs)
      if (st.isDirectory()) throw new Error(`目标是目录，不能写入文件：${this.relOf(abs)}`)
      original = fs.readFileSync(abs, 'utf8')
      if (original === content) return `文件内容未变化：${this.relOf(abs)}`
    }
    this.recordChange(abs, original)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, content, 'utf8')
    return `${original === null ? '已新建' : '已更新'}文件：${this.relOf(abs)}（${Buffer.byteLength(content, 'utf8')} 字节，${content.split('\n').length} 行）`
  }

  private replaceInFile(args: Record<string, unknown>, mode: RunModeKey): string {
    const abs = this.resolveWrite(String(args.path ?? ''), mode)
    if (!fs.existsSync(abs)) throw new Error(`文件不存在：${this.relOf(abs)}`)
    const rawOld = typeof args.old_text === 'string' ? args.old_text : String(args.old_text ?? '')
    const rawNew = typeof args.new_text === 'string' ? args.new_text : String(args.new_text ?? '')
    if (!rawOld) throw new Error('replace_in_file 需要提供 old_text')
    const original = fs.readFileSync(abs, 'utf8')
    const eol = original.includes('\r\n') ? '\r\n' : '\n'
    const originalNormalized = original.replace(/\r\n/g, '\n')
    const oldText = rawOld.replace(/\r\n/g, '\n')
    const newText = rawNew.replace(/\r\n/g, '\n')
    const replaceAll = !!args.replace_all
    let nextNormalized = originalNormalized
    let count = 0
    if (replaceAll) {
      const pieces = originalNormalized.split(oldText)
      count = pieces.length - 1
      nextNormalized = pieces.join(newText)
    } else {
      const idx = originalNormalized.indexOf(oldText)
      if (idx >= 0) {
        count = 1
        nextNormalized = originalNormalized.slice(0, idx) + newText + originalNormalized.slice(idx + oldText.length)
      }
    }
    if (!count) {
      throw new Error(`未在 ${this.relOf(abs)} 中找到匹配的 old_text（请先用 read_file 核对精确文本与缩进）`)
    }
    const next = eol === '\r\n' ? nextNormalized.replace(/\n/g, '\r\n') : nextNormalized
    if (next === original) return `文件内容未变化：${this.relOf(abs)}`
    this.recordChange(abs, original)
    fs.writeFileSync(abs, next, 'utf8')
    return `已修改文件：${this.relOf(abs)}（替换 ${count} 处，${count > 1 ? '全部匹配' : '首个匹配'}）`
  }

  /** 生成修复补丁包：patch.diff + files/<修改后的完整文件> + README.md，并尝试压缩为 zip */
  buildPatchPackage(): PatchPackageResult | null {
    const items: { rel: string; abs: string; original: string | null; current: string }[] = []
    for (const [rel, info] of this.changes.entries()) {
      const current = fs.existsSync(info.abs) ? fs.readFileSync(info.abs, 'utf8') : ''
      if (current === (info.original ?? null)) continue
      items.push({ rel, abs: info.abs, original: info.original, current })
    }
    if (!items.length) return null
    const stamp = stampNow()
    const baseDir = path.join(this.root, 'dawnstack-patches')
    const dir = path.join(baseDir, `patch-${stamp}`)
    const filesDir = path.join(dir, 'files')
    fs.mkdirSync(filesDir, { recursive: true })

    let patchText = ''
    let added = 0
    let removed = 0
    const fileSummaries: string[] = []
    for (const item of items) {
      const rel = item.rel
      let dl
      let oldCount: number
      let newCount: number
      if (item.original === null) {
        const lines = item.current.replace(/\r\n/g, '\n').split('\n')
        dl = lines.map((l) => ({ type: 'added' as const, text: l }))
        oldCount = 0
        newCount = lines.length
        patchText += `diff --git a/${rel} b/${rel}\nnew file mode 100644\n--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${newCount} @@\n`
        patchText += lines.map((l) => `+${l}`).join('\n') + '\n'
      } else {
        dl = diffLines(item.original, item.current)
        oldCount = dl.filter((l) => l.type !== 'added').length
        newCount = dl.filter((l) => l.type !== 'removed').length
        patchText += `diff --git a/${rel} b/${rel}\n--- a/${rel}\n+++ b/${rel}\n@@ -1,${oldCount} +1,${newCount} @@\n`
        patchText += dl.map((l) => `${l.type === 'same' ? ' ' : l.type === 'removed' ? '-' : '+'}${l.text}`).join('\n') + '\n'
      }
      const a = dl.filter((l) => l.type === 'added').length
      const r = dl.filter((l) => l.type === 'removed').length
      added += a
      removed += r
      fileSummaries.push(`- \`${rel}\`（+${a} / -${r}）`)
      const dest = path.join(filesDir, ...rel.split('/'))
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.writeFileSync(dest, item.current, 'utf8')
    }
    const diffPath = path.join(dir, 'patch.diff')
    fs.writeFileSync(diffPath, patchText, 'utf8')
    const readme = [
      '# Dawnstack 修复补丁包',
      '',
      `- 生成时间：${new Date().toLocaleString('zh-CN')}`,
      `- 工程目录：${this.root}`,
      `- 变更文件数：${items.length}（+${added} / -${removed}）`,
      '',
      '## 变更文件',
      ...fileSummaries,
      '',
      '## 使用方式',
      '1. 在工程根目录执行：`git apply dawnstack-patches/' + `patch-${stamp}` + '/patch.diff`',
      '2. 或直接复制 `files/` 下对应路径的文件覆盖到工程中。',
      ''
    ].join('\n')
    fs.writeFileSync(path.join(dir, 'README.md'), readme, 'utf8')

    let zipPath: string | undefined
    if (process.platform === 'win32') {
      const zip = path.join(baseDir, `patch-${stamp}.zip`)
      try {
        const ps = `Compress-Archive -Path '${(dir + path.sep + '*').replace(/'/g, "''")}' -DestinationPath '${zip.replace(/'/g, "''")}' -Force`
        execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 30000, stdio: 'ignore' })
        if (fs.existsSync(zip)) zipPath = zip
      } catch {
        zipPath = undefined
      }
    }
    const summary = [
      '修复补丁包已生成：',
      `- 补丁目录：${dir}`,
      `- 压缩包：${zipPath || '（未能压缩，请直接使用补丁目录）'}`,
      `- 补丁文件：${diffPath}`,
      `- 变更文件：${items.map((i) => i.rel).join('、')}（+${added} / -${removed}）`
    ].join('\n')
    return { dir, zipPath, diffPath, files: items.map((i) => i.rel), added, removed, summary }
  }
}


/** 将 Markdown 文档按标准 Word 模板生成 .docx（封面 / 目录 / 页眉页脚 / 标题 / 表格） */
export function writeWordDocument(root: string, title: string, markdown: string): string {
  const outDir = path.join(root, 'dawnstack-output')
  fs.mkdirSync(outDir, { recursive: true })
  const stamp = stampNow()
  const profile = detectDocProfile(`${title}\n${String(markdown || '').slice(0, 1500)}`)
  const docTitle = profile.key !== 'generic' ? profile.label : title || '分析方案'
  const safe = docTitle.replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40) || '分析方案'
  const file = path.join(outDir, `${safe}-${stamp}.docx`)
  const buf = buildDocx({
    title: docTitle,
    profile,
    markdown: markdown || '',
        description: '本文档由 Dawnstack 智能分析生成，内容对应任务执行结果，可作为评审与交付依据。'
  })
  fs.writeFileSync(file, buf)
  return file
}
