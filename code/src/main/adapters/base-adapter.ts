import { spawn, execFileSync, type ChildProcessWithoutNullStreams } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
// add by ydlixd 2026-12-22: 安全修复 M-05，移除已停止维护的 tree-kill@1.2.2 依赖，
// 改用进程内实现（Windows 走 taskkill /T，POSIX 走 ps 进程树 + process.kill）。
import { killProcessTree } from '../utils/kill-tree'
import { agentIdentityPrompt } from '@shared/agents'
import type { AgentEvent } from '@shared/events'
import type { AgentManifest, AttachmentRef, CustomModelConfig, CustomModelProtocol } from '@shared/types'
import { groupImageMime, isAllowedGroupImageDataUrl, MAX_GROUP_IMAGE_BYTES } from '@shared/group-attachments'
import { truncate } from '@shared/format'
import { estimateUsage, normalizeUsage, type TokenUsage } from '@shared/tokens'
import { getRunMode, modePromptPrefix, modeSystemPrompt, normalizeModeKey } from '@shared/modes'
import {
  ACCEPTANCE_TOKEN_BUDGET,
  buildLocalToolPrompt,
  DEFAULT_TOKEN_BUDGET,
  DEFAULT_TOOL_DURATION_MS,
  DEFAULT_MAX_TOOL_ROUNDS,
  IMPLEMENTATION_TOKEN_BUDGET,
  IMPLEMENTATION_TOOL_DURATION_MS,
  IMPLEMENTATION_EXECUTION_PROMPT,
  IMPLEMENTATION_MAX_TOOL_ROUNDS,
  implementationNudgeForRound,
  isVerificationCommand,
  POST_VERIFY_GRACE_ROUNDS
} from '@shared/agent-playbook'
import { defaultAgentInstallDir } from '../utils/default-paths'
import { validateApiKey } from '@shared/api-key'
import { describeCliFailure, describeModelLimitFailure, describeModelLimitFailureFromCli } from '@shared/model-errors'
import { prependNodeRuntimePath } from '../utils/node-runtime'
// add by ydlixd 2026-12-22: 安全修复 M-03，统一经 spawnSafe 启动子进程（不使用 shell: true 拼接）
import { isCmdLike, spawnSafe } from '../utils/spawn-safe'
import { detectPresetGateway } from '../utils/preset-gateway'
import { buildScript, estimateStats } from './simulation'
import { resolveWorkspaceRoot, stripDsmlBlocks, WorkspaceTools, writeWordDocument, type ChatMessage } from './custom-tools'
import { normalizeOutputLine } from './protocol'
import type { AdapterEnv, AgentAdapter, AgentRun, BuiltCommand, DetectResult, StartRequest } from './types'

export class AsyncEventQueue<T> implements AsyncIterable<T> {
  private buffer: T[] = []
  private waiters: ((r: IteratorResult<T>) => void)[] = []
  private ended = false

  push(v: T): void {
    if (this.ended) return
    const w = this.waiters.shift()
    if (w) w({ value: v, done: false })
    else this.buffer.push(v)
  }

  end(): void {
    if (this.ended) return
    this.ended = true
    while (this.waiters.length) this.waiters.shift()!({ value: undefined as unknown as T, done: true })
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.buffer.length) return Promise.resolve({ value: this.buffer.shift()!, done: false })
        if (this.ended) return Promise.resolve({ value: undefined as unknown as T, done: true })
        return new Promise<IteratorResult<T>>((resolve) => this.waiters.push(resolve))
      }
    }
  }
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(t)
      resolve()
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function expandPath(p: string): string {
  let out = p
  out = out.replace(/^~(?=$|[\\/])/, os.homedir())
  out = out.replace(/%([^%]+)%/g, (_m, name: string) => {
    const key = Object.keys(process.env).find((k) => k.toLowerCase() === String(name).toLowerCase())
    return key ? process.env[key] || '' : _m
  })
  out = out.replace(/\$\{([^}]+)\}/g, (_m, name: string) => process.env[name] || process.env[name.toUpperCase()] || '')
  return out
}

// add by ydlixd 2026-12-22: 安全修复 M-03，isCmdLike 与 spawnSafe 统一由 utils/spawn-safe 提供，
// 移除本文件内的重复实现，避免两处判定逻辑漂移。
// 原实现：
// function isCmdLike(p: string): boolean {
//   return process.platform === 'win32' && /\.(cmd|bat)$/i.test(p)
// }

function rankExecutable(p: string): number {
  const lower = p.toLowerCase()
  if (lower.endsWith('.exe')) return 0
  if (lower.endsWith('.cmd')) return 1
  if (lower.endsWith('.bat')) return 2
  if (lower.endsWith('.ps1')) return 3
  return 4
}

/** Decode user-selected bitmap attachments into base64 for OpenAI-compatible vision input. */
function modelImageInputs(attachments?: AttachmentRef[]): { mime: string; base64: string }[] {
  const out: { mime: string; base64: string }[] = []
  for (const a of attachments || []) {
    if (!a || (a.kind !== 'image' && !groupImageMime(a.name))) continue
    if (out.length >= 6) break
    let dataUrl = typeof a.dataUrl === 'string' && isAllowedGroupImageDataUrl(a.dataUrl) ? a.dataUrl : ''
    const filePath = a.path
    if (!dataUrl && filePath) {
      const mime = groupImageMime(a.name) || (a.mime && /^image\/(?:png|jpeg|webp|gif|bmp)$/i.test(a.mime) ? a.mime.toLowerCase() : '')
      if (!mime) continue
      try {
        const st = fs.statSync(filePath)
        if (!st.isFile() || st.size <= 0 || st.size > MAX_GROUP_IMAGE_BYTES) continue
        dataUrl = `data:${mime};base64,${fs.readFileSync(filePath).toString('base64')}`
      } catch {
        continue
      }
    }
    const match = /^data:(image\/(?:png|jpeg|webp|gif|bmp));base64,(.+)$/i.exec(dataUrl)
    if (match) out.push({ mime: match[1].toLowerCase(), base64: match[2] })
  }
  return out
}

function findExecutable(manifest: AgentManifest, customPath?: string): string | undefined {
  if (customPath) {
    const expandedCustom = expandPath(customPath)
    if (fs.existsSync(expandedCustom)) return expandedCustom
  }
  const guessed = [
    path.join(process.env.APPDATA || '', 'npm', `${manifest.command}.cmd`),
    path.join(process.env.USERPROFILE || os.homedir(), '.local', 'bin', `${manifest.command}.exe`),
    path.join(process.env.USERPROFILE || os.homedir(), '.local', 'bin', `${manifest.command}.cmd`)
  ]
  // 一键下载/安装包预置到默认引擎目录（用户主目录 Dawnstack/agents/<key>）的引擎也自动识别
  if (manifest.bundleBin) {
    guessed.unshift(path.join(defaultAgentInstallDir(), manifest.key, manifest.bundleBin))
  }
  if (manifest.install) {
    const dir = path.join(defaultAgentInstallDir(), manifest.key)
    const bin = manifest.install.bin
    if (manifest.install.kind === 'npm') {
      const bd = path.join(dir, 'node_modules', '.bin')
      guessed.unshift(path.join(bd, `${bin}.exe`), path.join(bd, `${bin}.cmd`), path.join(bd, bin))
    } else {
      const bd = path.join(dir, 'bin')
      guessed.unshift(path.join(bd, `${bin}.exe`), path.join(bd, `${bin}.cmd`), path.join(bd, bin))
    }
  }
  for (const raw of [...manifest.commonPaths, ...guessed]) {
    if (!raw) continue
    const p = expandPath(raw)
    if (p && fs.existsSync(p)) return p
  }
  try {
    const whichCmd = process.platform === 'win32' ? 'where' : 'which'
    const out = execFileSync(whichCmd, [manifest.command], { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] })
    const found = out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((p) => p && fs.existsSync(p))
      .sort((a, b) => rankExecutable(a) - rankExecutable(b))
    if (found.length) return found[0]
  } catch {
    // not found on PATH
  }
  return undefined
}

export abstract class BaseAdapter implements AgentAdapter {
  abstract readonly manifest: AgentManifest
  protected status: DetectResult = { online: false, reason: 'NOT_DETECTED' }
  private readonly runs = new Map<string, { abort: AbortController; child?: ChildProcessWithoutNullStreams }>()

  constructor(protected readonly env: AdapterEnv) {}

  async detect(): Promise<DetectResult> {
    // 测试/模拟脚本专用：不依赖本机环境，强制以模拟引擎在线
    if (this.env.forceSimulate) {
      this.status = {
        online: true,
        simulated: true,
        reason: 'SIMULATED_FORCE',
        hint: '测试模拟引擎',
        checkedAt: Date.now()
      }
      return this.status
    }
    const exe = findExecutable(this.manifest, this.env.customPath)
    // 预置本机应用型 Agent：检测到本地程序才在线，走内置模拟引擎；未安装则离线
    if (this.manifest.simulatedOnly) {
      if (exe) {
        this.status = {
          online: true,
          simulated: true,
          path: exe,
          reason: 'PRESET_APP',
          hint: `预置应用：${exe}`,
          checkedAt: Date.now()
        }
      } else {
        this.status = {
          online: false,
          simulated: false,
          reason: 'NOT_INSTALLED',
          hint: `未检测到 ${this.manifest.name} 本地应用，请在环境检测中下载安装或设置路径`,
          checkedAt: Date.now()
        }
      }
      return this.status
    }
    if (exe) {
      let version: string | undefined
      try {
        // add by ydlixd 2026-12-22: 安全修复 M-03，移除 shell: isCmdLike(exe)。
        // 旧实现通过 shell 执行 `exe --version`；现改为：普通可执行文件直接 execFileSync（shell: false），
        // Windows 的 .cmd/.bat 显式经 ComSpec 执行，参数固定为 --version，不再参与 shell 拼接。
        const versionEnv = prependNodeRuntimePath({ ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' })
        const versionOpts = {
          encoding: 'utf8' as const,
          timeout: 5000,
          env: versionEnv,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'] as ['ignore', 'pipe', 'ignore']
        }
        const cmdVersionOpts = { ...versionOpts, windowsVerbatimArguments: true }
        const out = isCmdLike(exe)
          ? execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${exe.replace(/"/g, '')}" --version`], cmdVersionOpts)
          : execFileSync(exe, ['--version'], versionOpts)
        version = String(out)
          .trim()
          .split(/\r?\n/)[0]
      } catch {
        version = undefined
      }
      this.status = { online: true, path: exe, version, simulated: false, checkedAt: Date.now() }
      return this.status
    }
    // 未检测到本机可执行文件：离线（新建会话中置灰不可用），可在环境检测中下载安装
    this.status = {
      online: false,
      simulated: false,
      reason: 'NOT_INSTALLED',
      hint: `未检测到 ${this.manifest.name} 本机 CLI（${this.manifest.command}），请在环境检测中下载安装或设置路径`,
      checkedAt: Date.now()
    }
    return this.status
  }

  getStatus(): DetectResult {
    return this.status
  }

  async start(req: StartRequest): Promise<AgentRun> {
    // 命中用户配置的自定义大模型：直连 OpenAI 兼容接口（不依赖本机 CLI，也不走模拟回复）
    const custom = this.env.resolveCustomModel?.(this.manifest.key, req.model)
    if (custom && custom.baseUrl && custom.modelId) {
      return this.startCustomApi(req, custom)
    }
    // 预置模型统一走本机模型网关：无需登录各引擎 CLI 即可使用，且不携带任何内置密钥。
    // 仅当模型属于该引擎预置清单（或旧会话的引擎前缀 ID）时启用；网关不可用时回退原 CLI 流程。
    const isPreset = this.manifest.models.includes(req.model) || req.model.startsWith(`${this.manifest.key}/`)
    if (isPreset) {
      const gateway = await detectPresetGateway()
      if (gateway) {
        return this.startCustomApi(req, {
          id: '__dawnstack_preset_gateway__',
          name: `${this.manifest.name} 预置模型`,
          modelId: gateway.modelId,
          baseUrl: gateway.baseUrl,
          apiKey: '',
          agentKeys: [this.manifest.key],
          createdAt: 0,
          protocol: 'openai'
        } as CustomModelConfig)
      }
    }
    if (!this.status.online) {
      throw new Error(this.status.hint || 'Agent offline')
    }
    if (this.status.simulated || !this.status.path) {
      return this.startSimulated(req)
    }
    return this.startProcess(req)
  }

  async stop(runId: string): Promise<void> {
    const run = this.runs.get(runId)
    if (!run) return
    run.abort.abort()
    if (run.child?.pid) {
      const pid = run.child.pid
      // add by ydlixd 2026-12-22: 安全修复 M-05，改用 killProcessTree（永不抛错，语义与原 tree-kill 调用一致）
      await killProcessTree(pid, 'SIGTERM')
      setTimeout(() => {
        void killProcessTree(pid, 'SIGKILL')
      }, 2500)
    }
    this.runs.delete(runId)
  }

  /** 子类可覆写：构造真实 CLI 的启动参数（可用环境变量 DAWNSTACK_ARGS_<AGENT> 覆盖，格式：空格分隔或 JSON 数组） */
  protected buildCommand(req: StartRequest): BuiltCommand {
    return { cmd: this.executable(), args: this.argsFromEnv() ?? ['--model', req.model] }
  }

  /** 子类可覆写：为该 CLI 附加环境变量（例如隔离数据目录） */
  protected buildEnv(req: StartRequest): Record<string, string> {
    void req
    return {}
  }

  /** 测试与诊断用：查看实际将执行的命令与附加环境变量 */
  getCommand(req: StartRequest): BuiltCommand & { env: Record<string, string> } {
    return { ...this.buildCommand(req), env: this.buildEnv(req) }
  }

  protected executable(): string {
    return this.status.path || this.manifest.command
  }

  protected argsFromEnv(): string[] | null {
    const raw = process.env[`DAWNSTACK_ARGS_${this.manifest.key.toUpperCase()}`]
    if (!raw) return null
    try {
      const parsed = JSON.parse(raw) as unknown
      if (Array.isArray(parsed)) return parsed.map(String)
    } catch {
      // fall back to whitespace split
    }
    return raw.split(/\s+/).filter(Boolean)
  }

  /** 将一行引擎输出归一化为标准事件（NDJSON 事件流或纯文本），见 protocol.ts */
  protected parseLine(line: string, req: StartRequest, seq: { n: number; started: Map<string, { tool: string; args: string; at: number }> }): AgentEvent[] {
    const ctx = { runId: req.runId, seq: seq.n, started: seq.started }
    const events = normalizeOutputLine(line, ctx)
    seq.n = ctx.seq
    return events
  }

  protected formatPrompt(req: StartRequest): string {
    const attachmentNote = req.attachments?.length
      ? '\n\n[附件]\n' + req.attachments.map((a) => `- ${a.name}${a.path ? ` (${a.path})` : ''}`).join('\n')
      : ''
    const prefix = modePromptPrefix(req.mode)
    return (prefix ? prefix + '\n\n' : '') + req.prompt + attachmentNote + '\n'
  }

  /**
   * 通过命令行参数传提示词的引擎使用：Windows .cmd 启动器经 cmd.exe 转发时，
   * 参数中的换行会把后续选项截断（表现为 --auth-type 等参数“消失”），因此压成单行。
   */
  protected inlinePrompt(req: StartRequest): string {
    return this.formatPrompt(req).replace(/\r?\n+/g, ' ').trim()
  }

  /** 自定义大模型直连（OpenAI 兼容 /chat/completions，支持 SSE streaming、reasoning_content、权限模式本地文件工具与完全权限命令执行） */
  private startCustomApi(req: StartRequest, cfg: CustomModelConfig): AgentRun {
    const abort = new AbortController()
    this.runs.set(req.runId, { abort })
    const queue = new AsyncEventQueue<AgentEvent>()
    const startedAt = Date.now()
    void this.runCustomApi(req, cfg, abort.signal, queue, startedAt)
    return {
      runId: req.runId,
      events: queue,
      stop: async () => {
        abort.abort()
        this.runs.delete(req.runId)
        queue.end()
      }
    }
  }

  private async runCustomApi(
    req: StartRequest,
    cfg: CustomModelConfig,
    signal: AbortSignal,
    queue: AsyncEventQueue<AgentEvent>,
    startedAt: number
  ): Promise<void> {
    const protocol = cfg.protocol || 'openai'
    if (cfg.apiKeyState === 'undecryptable' && !String(cfg.apiKey || '').trim()) {
      // 配置（含加密的 API Key）从其他电脑复制过来时，本机无法解密，不能拿空 Key 去请求导致 401。
      queue.push({ type: 'session_started', runId: req.runId })
      queue.push({
        type: 'failed',
        runId: req.runId,
        code: 'CUSTOM_MODEL_KEY_UNREADABLE',
        message: `自定义模型「${cfg.name}」的 API Key 无法在本机解密（配置可能复制自其他电脑）。请到「设置 → 自定义大模型」编辑该模型并重新输入原始 API Key。`
      })
      queue.end()
      this.runs.delete(req.runId)
      return
    }
    const keyError = validateApiKey(cfg.apiKey, protocol)
    if (keyError) {
      queue.push({ type: 'session_started', runId: req.runId })
      queue.push({ type: 'failed', runId: req.runId, code: 'CUSTOM_MODEL_KEY_INVALID', message: `自定义模型「${cfg.name}」API Key 格式异常：${keyError}` })
      queue.end()
      this.runs.delete(req.runId)
      return
    }
    if (protocol !== 'openai') {
      await this.runCustomApiProtocol(req, cfg, protocol, signal, queue, startedAt)
      return
    }
    let seq = 0
    const attachNote = req.attachments?.length ? '\n\n[附件]\n' + req.attachments.map((a) => `- ${a.name}${a.path ? ` (${a.path})` : ''}`).join('\n') : ''
    try {
      queue.push({ type: 'session_started', runId: req.runId })
      const base = cfg.baseUrl.trim().replace(/\/+$/, '')
      const url = base.endsWith('/chat/completions') ? base : base + '/chat/completions'
      const promptText = req.prompt + attachNote
      const modeKey = normalizeModeKey(req.mode)
      const messages: ChatMessage[] = []
      const sysPrompt = [agentIdentityPrompt(this.manifest), modeSystemPrompt(req.mode)].filter(Boolean).join('\n\n')
      if (sysPrompt) messages.push({ role: 'system', content: sysPrompt })

      let tools: WorkspaceTools | null = null
      const ws = resolveWorkspaceRoot(promptText, req.cwd)
      if (ws) {
        tools = new WorkspaceTools(ws.root, modeKey, this.env.requestApproval)
        const toolHint = buildLocalToolPrompt(modeKey)
        let topTree = ''
        try {
          topTree = await tools.execute('list_dir', { path: '.', depth: 1 })
        } catch {
          topTree = ''
        }
        messages.push({
          role: 'system',
          content:
            `当前工程根目录：${ws.root}${ws.initialPath ? `；用户提到的文件：${ws.initialPath}` : ''}。\n` +
            `${toolHint}\n` +
            '文件读写和命令执行必须调用原生 tools（function call）；工具返回后继续处理，直到问题真正解决并通过验证。中间轮次只简短说明进展，最终答复使用清晰的 Markdown（根因、修改、验证结果），不要输出 DSML、function_calls、invoke、bash 等工具调用文本标记。常规修复直接改好工程并验证，不自动生成补丁包。' +
            (req.requiresEdit && tools.definitions.some((d) => d.function.name === 'write_file')
              ? `\n\n${IMPLEMENTATION_EXECUTION_PROMPT}`
              : '')
        })
        if (topTree) {
          messages.push({ role: 'system', content: `工程顶层目录概览（已自动读取）：\n${truncate(topTree, 4000)}` })
        }
      } else {
        messages.push({
          role: 'system',
          content: '未检测到有效的本地工程目录（请在问题中提供本机绝对路径，或在会话右上角设置工作目录）。当前无法使用文件工具，请直接说明需要工程路径，不要输出任何工具调用文本标记或 DSML 标记。'
        })
      }

      for (const h of (req.history || []).slice(-10)) {
        const cleanHist = stripDsmlBlocks(h.content || '')
        if (!cleanHist.trim()) continue
        const last = messages[messages.length - 1]
        if (last && last.role === h.role) last.content = (last.content || '') + '\n\n' + cleanHist
        else messages.push({ role: h.role, content: cleanHist })
      }
      const lastMsg = messages[messages.length - 1]
      if (!lastMsg || lastMsg.role !== 'user' || !(lastMsg.content || '').includes(req.prompt)) {
        messages.push({ role: 'user', content: promptText })
      } else if (attachNote && !(lastMsg.content || '').includes('[附件]')) {
        lastMsg.content = (lastMsg.content || '') + attachNote
      }

      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`
      const toolsDefs = tools?.definitions || []
      const canEditWorkspace = toolsDefs.some((d) => d.function.name === 'write_file' || d.function.name === 'replace_in_file')
      const implementationMode = req.requiresEdit === true && canEditWorkspace
      const requestedRounds = Number(req.maxToolRounds)
      const roundBudget =
        Number.isFinite(requestedRounds) && requestedRounds > 0
          ? Math.min(1000, Math.max(1, Math.floor(requestedRounds)))
          : implementationMode
            ? IMPLEMENTATION_MAX_TOOL_ROUNDS
            : DEFAULT_MAX_TOOL_ROUNDS
      const maxRounds = tools && toolsDefs.length > 0 ? roundBudget : 1
      const loopStartedAt = Date.now()
      const explicitBudget = Number.isFinite(requestedRounds) && requestedRounds >= 1
      const durationBudgetMs = implementationMode
        ? IMPLEMENTATION_TOOL_DURATION_MS
        : explicitBudget && roundBudget <= 20
          ? 3.5 * 60_000
          : DEFAULT_TOOL_DURATION_MS
      const tokenBudget = implementationMode
        ? IMPLEMENTATION_TOKEN_BUDGET
        : explicitBudget && roundBudget <= 20
          ? ACCEPTANCE_TOKEN_BUDGET
          : DEFAULT_TOKEN_BUDGET
      let finalNudgeSent = false
      let budgetNudgeSent = false
      let verifiedRound: number | null = null
      const canVerifyByCommand = modeKey === 'danger-full-access' && toolsDefs.some((d) => d.function.name === 'run_command')
      let hasEdited = false
      let editedSinceVerify = false
      let lastVerificationFailure: { command: string; exitCode: number | null } | null = null
      let verificationNudges = 0
      const MAX_VERIFICATION_NUDGES = 2
      const needsVerification = (): boolean =>
        canVerifyByCommand && hasEdited && (editedSinceVerify || lastVerificationFailure !== null)

      let totalUsage: TokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
      let allOutput = ''
      let emittedAny = false
      let finished = false
      const repeatedCalls = new Map<string, number>()

      const emitChunk = (text: string): void => {
        const clean = stripDsmlBlocks(text)
        if (!clean) return
        const piece = allOutput && !allOutput.endsWith('\n') && !clean.startsWith('\n') ? '\n\n' + clean : clean
        allOutput += piece
        emittedAny = true
        queue.push({ type: 'text_delta', runId: req.runId, delta: piece })
      }

      const compactMessages = (list: ChatMessage[]): ChatMessage[] => {
        const toolIndexes = list.map((m, i) => (m.role === 'tool' ? i : -1)).filter((i) => i >= 0)
        const keepRecent = 8
        if (toolIndexes.length <= keepRecent) return list
        const oldIndexes = new Set(toolIndexes.slice(0, toolIndexes.length - keepRecent))
        return list.map((m, i) => {
          if (!oldIndexes.has(i) || !m.content || m.content.length <= 1500) return m
          return { ...m, content: m.content.slice(0, 1200) + '\n...(较早的工具结果已截断，保留关键上下文)' }
        })
      }
      const visionImages = modelImageInputs(req.attachments)
      const requestOnce = async (withUsage: boolean, withTools: boolean): Promise<Response> => {
        const compacted = compactMessages(messages)
        // OpenAI-compatible multimodal content: attach pending user images to the latest user message.
        // Keep internal message history as plain text so tool looping and compaction remain unchanged.
        let lastUser = -1
        for (let i = compacted.length - 1; i >= 0; i -= 1) {
          if (compacted[i].role === 'user') {
            lastUser = i
            break
          }
        }
        const apiMessages =
          visionImages.length > 0 && lastUser >= 0
            ? compacted.map((m, i) =>
                i === lastUser
                  ? ({
                      ...m,
                      content: [
                        { type: 'text', text: String(m.content || '请查看用户发送的图片并按要求处理。') },
                        ...visionImages.map((img) => ({
                          type: 'image_url',
                          image_url: { url: `data:${img.mime};base64,${img.base64}` }
                        }))
                      ]
                    } as unknown as ChatMessage)
                  : m
              )
            : compacted
        const body: Record<string, unknown> = {
          model: cfg.modelId,
          messages: apiMessages,
          stream: true,
          ...(withUsage ? { stream_options: { include_usage: true } } : {})
        }
        if (withTools && toolsDefs.length > 0) {
          body.tools = toolsDefs
          body.tool_choice = 'auto'
        }
        return fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal })
      }

      for (let round = 0; round < maxRounds; round++) {
        if (signal.aborted) {
          queue.end()
          this.runs.delete(req.runId)
          return
        }
        // 实现任务在早期就持续提醒开始施工；不要等到最后两轮（那时工具已关闭）才让模型“完成修复”。
        if (implementationMode && !hasEdited) {
          const nudge = implementationNudgeForRound(round)
          if (nudge) messages.push({ role: 'system', content: nudge })
        }
        // 留出最后一轮不带工具的总结；倒数第二轮仍允许调用工具完成编辑/验证。
        const elapsed = Date.now() - loopStartedAt
        const budgetExceeded = elapsed >= durationBudgetMs || totalUsage.totalTokens >= tokenBudget
        const postVerifySettled =
          implementationMode && hasEdited && verifiedRound !== null && round - verifiedRound >= POST_VERIFY_GRACE_ROUNDS
        const toolsEnabled =
          toolsDefs.length > 0 && round < Math.max(0, maxRounds - 1) && !budgetExceeded && !postVerifySettled
        if (!toolsEnabled && !budgetNudgeSent && (budgetExceeded || postVerifySettled)) {
          budgetNudgeSent = true
          messages.push({
            role: 'system',
            content: postVerifySettled
              ? '实现改动已通过编译/测试验证并完成收尾轮次。停止调用工具，立即基于已完成的改动输出最终答复（修改的文件、验证命令与结果、未验证项）。'
              : implementationMode
                ? `已达到本轮时间/Token 预算（${Math.round(elapsed / 1000)} 秒，${totalUsage.totalTokens} tokens）。已停止工具调用；立即停止探索，基于当前已完成的改动与验证输出最终答复，如实说明已完成与未完成项，不得编造。`
                : `已达到本轮时间/Token 预算（${Math.round(elapsed / 1000)} 秒，${totalUsage.totalTokens} tokens）。已停止工具调用；不要再探索或声称做过修改，立即按原始任务要求输出完整结论；若原始任务要求 JSON 调度计划或验收结论，必须只输出约定格式的严格对象，不能改成 Markdown 报告；未验证项须如实说明。`
          })
        }
        if (toolsEnabled && round >= Math.max(0, maxRounds - 2) && toolsDefs.length > 0 && !finalNudgeSent) {
          finalNudgeSent = true
          messages.push({
            role: 'system',
            content:
              '提示：工具调用轮次即将结束。停止探索并立即输出最终结果；若这是实现任务且尚未修改源码，本轮必须调用 write_file / replace_in_file 落地真实修改并运行验证。无论用于评审、验收还是总结，都必须返回完整正文，不能空回复。'
          })
        }
        let res = await requestOnce(true, toolsEnabled)
        if (!res.ok && res.status === 400) {
          const detail = await res.clone().text().catch(() => '')
          if (/stream_options|include_usage/i.test(detail)) res = await requestOnce(false, toolsEnabled)
          if (!res.ok && res.status === 400 && /tools|tool_choice/i.test(detail)) res = await requestOnce(false, false)
        }
        if (!res.ok) {
          let detail = ''
          try {
            detail = await res.text()
          } catch {
            detail = ''
          }
          const limited = describeModelLimitFailure({ status: res.status, detail, modelLabel: cfg.name })
          queue.push({
            type: 'failed',
            runId: req.runId,
            code: limited?.code || `CUSTOM_MODEL_HTTP_${res.status}`,
            message:
              limited?.message ||
              `自定义模型「${cfg.name}」请求失败（HTTP ${res.status}）${detail ? '：' + detail.slice(0, 200) : ''}`
          })
          queue.end()
          this.runs.delete(req.runId)
          return
        }

        let roundReasoning = ''
        let roundContent = ''
        let roundUsage: TokenUsage | undefined
        const toolMap = new Map<number, { id: string; name: string; args: string }>()
        const absorbToolCalls = (tcs: unknown, fallbackOffset = 0): void => {
          if (!Array.isArray(tcs)) return
          tcs.forEach((rawTc, i) => {
            const tc = rawTc as { index?: number; id?: string; function?: { name?: string; arguments?: string } }
            const idx = typeof tc.index === 'number' ? tc.index : fallbackOffset + i
            let cur = toolMap.get(idx)
            if (!cur) {
              cur = { id: '', name: '', args: '' }
              toolMap.set(idx, cur)
            }
            if (tc.id) cur.id = String(tc.id)
            const nm = tc.function?.name
            if (typeof nm === 'string' && nm) {
              if (!cur.name) cur.name = nm
              else if (cur.name !== nm && !cur.name.endsWith(nm)) cur.name += nm
            }
            if (typeof tc.function?.arguments === 'string') cur.args += tc.function.arguments
          })
        }

        const ctype = res.headers.get('content-type') || ''
        if (ctype.includes('text/event-stream') && res.body) {
          const reader = res.body.getReader()
          const decoder = new TextDecoder()
          let buf = ''
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            buf += decoder.decode(value, { stream: true })
            let idx: number
            while ((idx = buf.indexOf('\n')) >= 0) {
              const line = buf.slice(0, idx).replace(/\r$/, '')
              buf = buf.slice(idx + 1)
              if (!line.startsWith('data:')) continue
              const data = line.slice(5).trim()
              if (!data || data === '[DONE]') continue
              try {
                const json = JSON.parse(data) as {
                  error?: { message?: string }
                  usage?: unknown
                  choices?: {
                    delta?: { content?: string | { text?: string }[]; reasoning_content?: string; tool_calls?: unknown }
                    message?: { content?: string | { text?: string }[]; reasoning_content?: string; tool_calls?: unknown }
                    text?: string
                  }[]
                }
                if (json.error) throw new Error(json.error.message || JSON.stringify(json.error))
                const u = normalizeUsage(json.usage)
                if (u) roundUsage = u
                const choice = (json.choices || [])[0] || {}
                const delta = (choice.delta || choice.message || {}) as { content?: string | { text?: string }[]; reasoning_content?: string; tool_calls?: unknown }
                if (typeof delta.reasoning_content === 'string') roundReasoning += delta.reasoning_content
                if (typeof delta.content === 'string') roundContent += delta.content
                else if (Array.isArray(delta.content)) roundContent += delta.content.map((p) => p?.text || '').join('')
                else if (!delta.reasoning_content && typeof choice.text === 'string') roundContent += choice.text
                absorbToolCalls(delta.tool_calls)
              } catch (e) {
                if (e instanceof SyntaxError) continue
                throw e
              }
            }
          }
        } else {
          const json = (await res.json()) as {
            error?: { message?: string }
            usage?: unknown
            choices?: {
              message?: { content?: string | { text?: string }[]; reasoning_content?: string; tool_calls?: unknown }
              text?: string
            }[]
          }
          if (json.error) throw new Error(json.error.message || JSON.stringify(json.error))
          const u = normalizeUsage(json.usage)
          if (u) roundUsage = u
          const choice = (json.choices || [])[0] || {}
          const msg = (choice.message || {}) as { content?: string | { text?: string }[]; reasoning_content?: string; tool_calls?: unknown }
          if (typeof msg.reasoning_content === 'string') roundReasoning += msg.reasoning_content
          if (typeof msg.content === 'string') roundContent += msg.content
          else if (Array.isArray(msg.content)) roundContent += msg.content.map((p) => p?.text || '').join('')
          else if (typeof choice.text === 'string') roundContent += choice.text
          absorbToolCalls(msg.tool_calls)
        }

        if (signal.aborted) {
          queue.end()
          this.runs.delete(req.runId)
          return
        }

        const cleanReasoning = stripDsmlBlocks(roundReasoning)
        if (cleanReasoning) {
          seq += 1
          queue.push({
            type: 'thinking',
            runId: req.runId,
            seq,
            title: `深度思考 · 第 ${round + 1} 步`,
            text: truncate(cleanReasoning, 8000)
          })
        }
        const roundTools = [...toolMap.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([, v]) => v)
          .filter((t) => t.name)
        const roundUsageFinal =
          roundUsage ||
          estimateUsage(
            JSON.stringify(messages).slice(-12000),
            roundContent + '\n' + roundReasoning + '\n' + JSON.stringify(roundTools.map((t) => ({ name: t.name, args: t.args })))
          )
        totalUsage = {
          promptTokens: totalUsage.promptTokens + roundUsageFinal.promptTokens,
          completionTokens: totalUsage.completionTokens + roundUsageFinal.completionTokens,
          totalTokens: totalUsage.totalTokens + roundUsageFinal.totalTokens
        }

        if (roundTools.length > 0 && tools && toolsEnabled) {
          // 中间轮的说明只是过程进展，放入执行过程，不混入最终回答正文。
          const progress = stripDsmlBlocks(roundContent)
          if (progress.trim()) {
            seq += 1
            queue.push({
              type: 'thinking',
              runId: req.runId,
              seq,
              title: `执行进展 · 第 ${round + 1} 步`,
              text: truncate(progress, 4000)
            })
          }
          messages.push({
            role: 'assistant',
            content: roundContent || null,
            tool_calls: roundTools.map((t, i) => ({
              id: t.id || `call_${round}_${i}`,
              type: 'function',
              function: { name: t.name, arguments: t.args || '{}' }
            }))
          })
          for (let i = 0; i < roundTools.length; i++) {
            const tc = roundTools[i]
            const callId = tc.id || `call_${round}_${i}`
            let argsObj: Record<string, unknown> = {}
            let parseError = ''
            try {
              const raw = (tc.args || '{}').trim() || '{}'
              const parsed = JSON.parse(raw) as unknown
              argsObj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : { value: parsed }
            } catch (e) {
              parseError = `工具参数不是合法 JSON：${e instanceof Error ? e.message : String(e)}`
            }
            seq += 1
            const toolSeq = seq
            const t0 = Date.now()
            queue.push({ type: 'tool_started', runId: req.runId, seq: toolSeq, callId, tool: tc.name, args: tc.args || '{}' })
            let result = ''
            let ok = true
            let toolExecuted = true
            if (parseError) {
              ok = false
              result = parseError
            } else {
              // 重复只读调用保护：真实故障里同一节点反复 read_file 同一范围，几十轮无新信息。
              const readOnlyTool = ['read_file', 'search_code', 'list_dir'].includes(tc.name)
              const callKey = `${tc.name}:${JSON.stringify(argsObj)}`
              const callCount = repeatedCalls.get(callKey) || 0
              repeatedCalls.set(callKey, callCount + 1)
              if (readOnlyTool && callCount >= 1) {
                result = `重复的相同${tc.name}调用已自动跳过（结果与上一次完全相同）。不要再次调用相同工具与相同的参数；请立即使用 write_file / replace_in_file 落地修改，或直接给出最终答复。`
                toolExecuted = false
              } else {
                try {
                  result = await tools.execute(tc.name, argsObj, { signal })
                } catch (e) {
                  ok = false
                  result = e instanceof Error ? e.message : String(e)
                }
              }
            }
            queue.push({
              type: 'tool_finished',
              runId: req.runId,
              seq: toolSeq,
              callId,
              tool: tc.name,
              ok,
              result: truncate(result, 6000),
              durationMs: Date.now() - t0
            })
            messages.push({
              role: 'tool',
              tool_call_id: callId,
              content:
                result.length > 8000
                  ? result.slice(0, 7800) + '\n...(工具输出已截断，仅保留关键部分；请基于已读内容继续推进，不要重复读取)'
                  : result
            })
            if (ok && tools && toolExecuted) {
              if (tc.name === 'write_file' || tc.name === 'replace_in_file') {
                hasEdited = true
                editedSinceVerify = true
                lastVerificationFailure = null
                verifiedRound = null
              }
              if (tc.name === 'run_command') {
                const outcome = tools.lastCommand
                // 只有真正编辑过源码之后的真实编译/测试成功，才算“验证通过”；只读查看 tests 目录、
                // 读取 vitest.config.ts 等绝不能触发验证后的强制收尾。
                if (outcome && hasEdited && isVerificationCommand(outcome.command)) {
                  if (outcome.exitCode === 0 && !outcome.timedOut && !outcome.cancelled) {
                    editedSinceVerify = false
                    lastVerificationFailure = null
                    verifiedRound = round
                  } else {
                    lastVerificationFailure = {
                      command: outcome.command,
                      exitCode: outcome.timedOut || outcome.cancelled ? null : outcome.exitCode
                    }
                  }
                }
              }
            }
          }
          continue
        }

        // 完全权限下修改过代码却没有成功执行任何验证时，不允许仅凭静态复核草草结束：
        // 退回继续执行针对性编译/测试，最多提醒两次，避免无限循环。
        if (toolsEnabled && needsVerification() && verificationNudges < MAX_VERIFICATION_NUDGES) {
          verificationNudges += 1
          messages.push({
            role: 'system',
            content: lastVerificationFailure
              ? `验证尚未通过：上一次验证命令「${lastVerificationFailure.command}」的退出码为 ${lastVerificationFailure.exitCode ?? '未知'}（超时/取消也可能导致无退出码）。请根据原始错误定位根因、修复后重新运行验证；如果确实无法修复，明确报告失败原因和剩余问题，不要把未通过说成已完成。`
              : '你在修改代码后还没有运行任何验证。现在直接调用 run_command 执行与改动最相关的类型检查或针对性测试，读取真实输出；如有失败，修复根因后重跑。验证通过后再给出最终答复，不要只做静态复核，也不要把命令交给用户。'
          })
          continue
        }
        if (roundContent) emitChunk(roundContent)
        if (needsVerification() && (verificationNudges >= MAX_VERIFICATION_NUDGES || !toolsEnabled)) {
          emitChunk('\n\n---\n\n> 验证提醒：本轮修改后未检测到成功的编译/测试验证，请谨慎采用或自行复核。')
        }
        finished = true
        break
      }

      if (signal.aborted) {
        queue.end()
        this.runs.delete(req.runId)
        return
      }
      if (!finished && tools) {
        emitChunk('（已达到最大工具调用轮次上限，已停止继续调用工具；请缩小问题范围后重试）')
        if (needsVerification()) emitChunk('\n\n> 验证提醒：本次修改尚未检测到成功的编译/测试验证。')
      }
      if (!allOutput.trim()) {
        emitChunk('（模型未返回可用文本内容，可能上下文或轮次耗尽；本轮不能视为完成）')
      }
      if (implementationMode && !hasEdited) {
        emitChunk('\n\n> 施工校验：本次运行没有检测到任何真实源码写入，不能视为实现完成。应按任务要求直接修改源码并运行验证，而不是只提交勘察或方案。')
      }
      if (tools) {
        // 常规修复不再自动生成补丁包/压缩包：代码已直接写入工作区，验证结果才是交付依据。
        // add by ydlixd 2026-12-22: 安全修复 L-02。
        // danger-full-access 下模型可改动工作区外的文件：这些变更不进补丁包、也无法回滚，
        // 但必须显式告知用户（改了哪些文件、是新建还是覆盖），保障知情权与事后追溯。
        const externalChanges: Array<{ abs: string; existed: boolean }> = tools.consumeExternalChanges()
        if (externalChanges.length > 0) {
          const lines = externalChanges.map(
            (c) => `- \`${c.abs}\`（${c.existed ? '已覆盖' : '新建'}）`
          )
          emitChunk(
            `---\n\n### ⚠ 工作区外的文件变更\n\n` +
              `本轮有 ${externalChanges.length} 个文件被修改在**工作区之外**（不进补丁包、不可回滚）：\n\n` +
              `${lines.join('\n')}\n\n` +
              `如非预期，请自行核对这些路径。`
          )
        }
        if (/word|docx?|\.doc/i.test(req.prompt) && allOutput.trim()) {
          if (getRunMode(modeKey).canWrite) {
            try {
              const docPath = writeWordDocument(tools.workspaceRoot, '分析方案', allOutput)
              emitChunk(`---\n\n### Word 文档已生成\n\n- 文档路径：\`${docPath}\`\n- 可直接用 Microsoft Word / WPS 打开。`)
            } catch (e) {
              emitChunk(`---\n\n（Word 文档生成失败：${e instanceof Error ? e.message : String(e)}）`)
            }
          } else {
            emitChunk('---\n\n（当前为「仅可查看」权限，未生成 Word 文件；如需生成请切换为「工作区内修改」或「完全权限」。）')
          }
        }
      }
      if (!emittedAny) {
        queue.push({ type: 'text_delta', runId: req.runId, delta: '（模型未返回可用文本内容）' })
      }
      queue.push({
        type: 'completed',
        runId: req.runId,
        durationMs: Date.now() - startedAt,
        usage: totalUsage.totalTokens > 0 ? totalUsage : estimateUsage(promptText, allOutput)
      })
      queue.end()
      this.runs.delete(req.runId)
    } catch (e) {
      this.runs.delete(req.runId)
      if (signal.aborted) {
        queue.end()
        return
      }
      queue.push({ type: 'failed', runId: req.runId, code: 'CUSTOM_MODEL_ERROR', message: e instanceof Error ? e.message : String(e) })
      queue.end()
    }
  }

  /** Anthropic Messages / Gemini GenerateContent / Ollama Chat 协议的基础对话（不支持本地工具循环） */
  private async runCustomApiProtocol(
    req: StartRequest,
    cfg: CustomModelConfig,
    protocol: CustomModelProtocol,
    signal: AbortSignal,
    queue: AsyncEventQueue<AgentEvent>,
    startedAt: number
  ): Promise<void> {
    const attachNote = req.attachments?.length ? '\n\n[附件]\n' + req.attachments.map((a) => `- ${a.name}${a.path ? ` (${a.path})` : ''}`).join('\n') : ''
    try {
      queue.push({ type: 'session_started', runId: req.runId })
      const base = cfg.baseUrl.trim().replace(/\/+$/, '')
      const promptText = req.prompt + attachNote
      const history = (req.history || []).slice(-10).filter((h) => h.content && h.content.trim())
      let system = [agentIdentityPrompt(this.manifest), modeSystemPrompt(req.mode)].filter(Boolean).join('\n\n')
      system += (system ? '\n' : '') + `当前接口协议（${protocol}）仅支持文本对话，未提供本地工具；请不要输出 DSML/function_calls 等工具调用标记，直接回答或说明需要用户提供的信息。`
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      const key = (cfg.apiKey || '').trim()
      const model = cfg.modelId
      let url = ''
      let body: Record<string, unknown> = {}
      if (protocol === 'anthropic') {
        url = base.endsWith('/messages') ? base : base + '/messages'
        headers['anthropic-version'] = '2023-06-01'
        if (key) headers['x-api-key'] = key
        const msgs: { role: 'user' | 'assistant'; content: string }[] = []
        for (const h of history) {
          const last = msgs[msgs.length - 1]
          if (last && last.role === h.role) last.content += '\n\n' + h.content
          else msgs.push({ role: h.role, content: h.content })
        }
        const last = msgs[msgs.length - 1]
        if (!last || last.role !== 'user') msgs.push({ role: 'user', content: promptText })
        else last.content = last.content.includes(req.prompt) ? last.content + (attachNote && !last.content.includes('[附件]') ? attachNote : '') : promptText
        body = { model, max_tokens: 4096, ...(system ? { system } : {}), messages: msgs, stream: false }
      } else if (protocol === 'gemini') {
        url = /:generateContent(\?|$)/.test(base) ? base : `${base}/models/${encodeURIComponent(model)}:generateContent`
        if (key) headers['x-goog-api-key'] = key
        const contents: { role: 'user' | 'model'; parts: { text: string }[] }[] = []
        for (const h of history) {
          const role = h.role === 'assistant' ? 'model' : 'user'
          const last = contents[contents.length - 1]
          if (last && last.role === role) last.parts[0].text += '\n\n' + h.content
          else contents.push({ role, parts: [{ text: h.content }] })
        }
        const last = contents[contents.length - 1]
        if (!last || last.role !== 'user') contents.push({ role: 'user', parts: [{ text: promptText }] })
        else if (!last.parts[0].text.includes(req.prompt)) last.parts[0].text = promptText
        else if (attachNote && !last.parts[0].text.includes('[附件]')) last.parts[0].text += attachNote
        body = {
          contents,
          ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
          generationConfig: { maxOutputTokens: 4096 }
        }
      } else {
        url = base.endsWith('/api/chat') ? base : base + '/api/chat'
        if (key) headers.Authorization = `Bearer ${key}`
        const msgs: { role: 'system' | 'user' | 'assistant'; content: string }[] = []
        if (system) msgs.push({ role: 'system', content: system })
        for (const h of history) {
          const last = msgs[msgs.length - 1]
          if (last && last.role !== 'system' && last.role === h.role) last.content += '\n\n' + h.content
          else msgs.push({ role: h.role, content: h.content })
        }
        const last = msgs[msgs.length - 1]
        if (!last || last.role !== 'user') msgs.push({ role: 'user', content: promptText })
        else if (!last.content.includes(req.prompt)) last.content = promptText
        else if (attachNote && !last.content.includes('[附件]')) last.content += attachNote
        body = { model, messages: msgs, stream: false }
      }

      const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal })
      if (!res.ok) {
        let detail = ''
        try {
          detail = (await res.text()).slice(0, 300)
        } catch {
          detail = ''
        }
        const limited = describeModelLimitFailure({ status: res.status, detail, modelLabel: cfg.name })
        queue.push({
          type: 'failed',
          runId: req.runId,
          code: limited?.code || `CUSTOM_MODEL_HTTP_${res.status}`,
          message:
            limited?.message ||
            `自定义模型「${cfg.name}」请求失败（HTTP ${res.status}）${detail ? '：' + detail : ''}`
        })
        queue.end()
        this.runs.delete(req.runId)
        return
      }
      const json = (await res.json()) as Record<string, unknown>
      let text = ''
      let usage: TokenUsage | undefined
      if (protocol === 'anthropic') {
        const content = Array.isArray(json.content) ? json.content : []
        text = content.map((p) => (p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string' ? (p as { text: string }).text : '')).join('')
        const u = (json.usage || {}) as Record<string, unknown>
        const p = Number(u.input_tokens) || 0
        const c = Number(u.output_tokens) || 0
        if (p || c) usage = { promptTokens: p, completionTokens: c, totalTokens: p + c }
      } else if (protocol === 'gemini') {
        const cands = Array.isArray(json.candidates) ? json.candidates : []
        const first = (cands[0] || {}) as Record<string, unknown>
        const content = (first.content || {}) as Record<string, unknown>
        const parts = Array.isArray(content.parts) ? content.parts : []
        text = parts.map((p) => (p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string' ? (p as { text: string }).text : '')).join('')
        const u = (json.usageMetadata || {}) as Record<string, unknown>
        const p = Number(u.promptTokenCount) || 0
        const c = Number(u.candidatesTokenCount) || 0
        const t = Number(u.totalTokenCount) || p + c
        if (p || c || t) usage = { promptTokens: p, completionTokens: c, totalTokens: t || p + c }
      } else {
        const msg = (json.message || {}) as Record<string, unknown>
        text = typeof msg.content === 'string' ? msg.content : ''
        const p = Number(json.prompt_eval_count) || 0
        const c = Number(json.eval_count) || 0
        if (p || c) usage = { promptTokens: p, completionTokens: c, totalTokens: p + c }
      }
      text = stripDsmlBlocks(text)
      if (text) queue.push({ type: 'text_delta', runId: req.runId, delta: text })
      else queue.push({ type: 'text_delta', runId: req.runId, delta: '（模型未返回可用文本内容）' })
      queue.push({
        type: 'completed',
        runId: req.runId,
        durationMs: Date.now() - startedAt,
        usage: usage || estimateUsage(promptText, text)
      })
      queue.end()
      this.runs.delete(req.runId)
    } catch (e) {
      this.runs.delete(req.runId)
      if (signal.aborted) {
        queue.end()
        return
      }
      queue.push({ type: 'failed', runId: req.runId, code: 'CUSTOM_MODEL_ERROR', message: e instanceof Error ? e.message : String(e) })
      queue.end()
    }
  }

  private startSimulated(req: StartRequest): AgentRun {
    const abort = new AbortController()
    this.runs.set(req.runId, { abort })
    const speed = this.env.simulateSpeed ?? 0.06
    const script = buildScript(this.manifest.key, req.prompt, req.mode)
    const stats = estimateStats(script)
    const startedAt = Date.now()

    const gen = async function* (): AsyncGenerator<AgentEvent> {
      void stats
      yield { type: 'session_started', runId: req.runId }
      let seq = 0
      for (const s of script.steps) {
        if (abort.signal.aborted) return
        const wait = Math.max(120, Math.round(s.durationMs * speed))
        await abortableDelay(wait, abort.signal)
        if (abort.signal.aborted) return
        seq += 1
        if (s.type === 'think') {
          yield { type: 'thinking', runId: req.runId, seq, title: s.title, text: s.detail, durationMs: Math.max(1000, Math.round(wait / speed)) }
        } else {
          const callId = `call-${req.runId}-${seq}`
          yield { type: 'tool_started', runId: req.runId, seq, callId, tool: s.title.replace(/^工具调用\s*·\s*/, ''), args: s.detail.replace(/^参数：/, '') }
          await abortableDelay(Math.max(80, Math.round(800 * speed)), abort.signal)
          if (abort.signal.aborted) return
          yield {
            type: 'tool_finished',
            runId: req.runId,
            seq,
            callId,
            tool: s.title.replace(/^工具调用\s*·\s*/, ''),
            ok: true,
            result: s.result || '',
            durationMs: s.durationMs
          }
        }
      }
      if (abort.signal.aborted) return
      const chunks = script.content.match(/[\s\S]{1,6}/g) || []
      for (const c of chunks) {
        if (abort.signal.aborted) return
        await abortableDelay(14, abort.signal)
        yield { type: 'text_delta', runId: req.runId, delta: c }
      }
      if (abort.signal.aborted) return
      yield { type: 'completed', runId: req.runId, durationMs: script.reportedDurationMs ?? Math.max(1000, Date.now() - startedAt) }
    }

    return {
      runId: req.runId,
      events: gen(),
      stop: async () => {
        abort.abort()
        this.runs.delete(req.runId)
      }
    }
  }

  private startProcess(req: StartRequest): AgentRun {
    const abort = new AbortController()
    const queue = new AsyncEventQueue<AgentEvent>()
    const { cmd, args, promptInArgs } = this.buildCommand(req)
    const extraEnv = this.buildEnv(req)
    const childEnv = prependNodeRuntimePath({ ...process.env, ...extraEnv, FORCE_COLOR: '0', NO_COLOR: '1' })
    // add by ydlixd 2026-12-22: 安全修复 M-03，移除 shell: true 整行拼接分支。
    // 旧实现：`spawn(\`"${cmd}" ${args.map(a => \`"${a.replace(/"/g,'\\\\"')}"\`).join(' ')}\`, { shell: true })`
    // 该写法把命令与参数拼成一整行交系统 shell 解析，仅转义了引号，未覆盖 & | ^ < > % ! 等元字符，
    // 当参数含用户可控内容（模型名 / 工作目录 / prompt / 自定义 Agent 路径）时可触发命令注入。
    // 现统一经 spawnSafe：普通可执行文件 shell: false；Windows 的 .cmd/.bat 显式走 ComSpec 并逐参转义。
    const child = spawnSafe(cmd, args.map((a) => String(a)), {
      cwd: req.cwd,
      env: childEnv,
      windowsHide: true
    })
    const startedAt = Date.now()
    const seqCtx = { n: 0, started: new Map<string, { tool: string; args: string; at: number }>() }
    let completed = false
    let failed = false
    this.runs.set(req.runId, { abort, child })

    const stderrTail: string[] = []
    const rememberTail = (line: string): void => {
      const clean = line.replace(/\x1b\[[0-9;]*m/g, '').trim()
      if (!clean) return
      stderrTail.push(clean.slice(0, 400))
      if (stderrTail.length > 16) stderrTail.shift()
    }
    const onLine = (line: string, isStderr = false): void => {
      if (isStderr) {
        rememberTail(line)
        if (!abort.signal.aborted && line.trim()) {
          queue.push({ type: 'raw_log', runId: req.runId, stream: 'stderr', line: truncate(line.replace(/\x1b\[[0-9;]*m/g, '').trim(), 1000) })
        }
        // stderr 多为 CLI 的进度/警告/错误信息，不是助手回答；此前把它当 text_delta 会导致
        // Node 升级提示、鉴权报错被拼进对话正文。失败时仍会用 stderr 尾部生成错误事件。
        return
      }
      // 个别 CLI 会把启动/交互错误写到 stdout 且退出码仍为 0，必须识别为失败而不是助手回答。
      const stdoutIssue = describeCliFailure(line, this.manifest.name, this.manifest.command)
      if (stdoutIssue?.code === 'CLI_INTERACTIVE_ONLY') {
        failed = true
        queue.push({ type: 'failed', runId: req.runId, code: stdoutIssue.code, message: stdoutIssue.message })
        return
      }
      if (abort.signal.aborted) return
      try {
        for (const ev of this.parseLine(line, req, seqCtx)) {
          if (ev.type === 'failed') {
            failed = true
            const issue = describeCliFailure(`${ev.message}\n${line}`, this.manifest.name, this.manifest.command)
            if (issue) {
              queue.push({ ...ev, code: issue.code, message: issue.message })
              continue
            }
            const limited = describeModelLimitFailureFromCli(`${ev.message}\n${line}`, this.manifest.name)
            if (limited) {
              queue.push({ ...ev, code: limited.code, message: limited.message })
              continue
            }
          }
          if (ev.type === 'completed') completed = true
          queue.push(ev)
        }
      } catch (e) {
        queue.push({ type: 'raw_log', runId: req.runId, stream: 'stderr', line: `parse error: ${String(e)}` })
      }
    }
    const makeReader = (stream: NodeJS.ReadableStream, isStderr = false): void => {
      let buf = ''
      stream.setEncoding('utf8')
      stream.on('data', (chunk: string) => {
        buf += chunk
        if (buf.length > 1_048_576) {
          queue.push({ type: 'raw_log', runId: req.runId, stream: 'stderr', line: 'output line truncated' })
          buf = buf.slice(-1024)
        }
        let idx: number
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).replace(/\r$/, '')
          buf = buf.slice(idx + 1)
          onLine(line, isStderr)
        }
      })
      stream.on('end', () => {
        if (buf.trim()) onLine(buf, isStderr)
      })
    }
    makeReader(child.stdout, false)
    makeReader(child.stderr, true)
    child.on('error', (err) => {
      queue.push({ type: 'failed', runId: req.runId, code: 'ADAPTER_START_FAILED', message: err.message })
      queue.end()
      this.runs.delete(req.runId)
    })
    child.on('exit', (code, signal) => {
      this.runs.delete(req.runId)
      if (abort.signal.aborted) {
        queue.end()
        return
      }
      if (!completed && !failed) {
        if (code === 0) queue.push({ type: 'completed', runId: req.runId, durationMs: Date.now() - startedAt })
        else {
          const meaningful = stderrTail.filter(
            (l) =>
              !/^Warning: Node\.js|^You are using Node\.js|^\(node:\d+\)|^DeprecationWarning|^Warning: 256-color support|^Both GOOGLE_API_KEY and GEMINI_API_KEY/.test(
                l
              ) && !l.includes('\uFFFD')
          )
          const detail = (meaningful.length ? meaningful : stderrTail).join(' | ').slice(-900)
          const issue = describeCliFailure(detail, this.manifest.name, this.manifest.command)
          const limited = describeModelLimitFailureFromCli(detail, this.manifest.name)
          queue.push({
            type: 'failed',
            runId: req.runId,
            code: issue?.code || limited?.code || 'PROCESS_EXITED',
            message:
              issue?.message ||
              limited?.message ||
              `进程退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）${detail ? `：${detail}` : ''}`
          })
        }
      }
      queue.end()
    })
    try {
      if (!promptInArgs) child.stdin.write(this.formatPrompt(req))
      child.stdin.end()
    } catch {
      // stdin may already be closed
    }

    return {
      runId: req.runId,
      events: queue,
      stop: () => this.stop(req.runId)
    }
  }
}
