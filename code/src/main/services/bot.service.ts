import fs from 'node:fs'
import path from 'node:path'
import { AGENT_KEYS, AGENTS } from '@shared/agents'
import { AppError } from '@shared/errors'
import { IPC } from '@shared/ipc'
import { resolveNewSessionModel } from '@shared/models'
import { DEFAULT_RUN_MODE, getRunMode, parseRunModeKey, type RunModeKey } from '@shared/modes'
import { instructionRequiresCodeChange } from '@shared/agent-playbook'
export { instructionRequiresCodeChange } from '@shared/agent-playbook'
import type {
  AgentKey,
  AttachmentRef,
  BotAttemptKind,
  BotAttemptRecord,
  BotConfig,
  BotTask,
  BotTaskGroup,
  BotTaskStep,
  SupervisorConfig,
  WorkflowRun,
  WorkflowStepRun
} from '@shared/types'
import type { AdapterRegistry } from '../adapters/registry'
import type { Broadcaster } from './broadcaster'
import { newId } from './notification.service'
import type { SettingsService } from './settings.service'
import type { WorkflowService } from './workflow.service'
import { logger } from '../utils/logger'
import { acceptanceRequirements, buildAcceptanceReworkInstruction, normalizeAcceptanceIssues, parseBotAcceptance } from './bot-acceptance'

interface BotState {
  workflowId?: string
  /** Bot 下次任务默认使用的工作目录（所有子任务都必须在此目录执行） */
  workDir?: string
  /** Bot 下次任务统一使用的模型；空字符串表示跟随各智能体默认 */
  model?: string
  /** Bot 下次任务统一使用的权限模式 */
  mode?: RunModeKey
  tasks: BotTask[]
  groups?: BotTaskGroup[]
  /** 近期调用失败（鉴权/额度/网络）的智能体，Bot 会暂时避开并改用其他健康智能体 */
  quarantinedAgents?: Record<string, AgentQuarantine>
}

interface AgentQuarantine {
  until: number
  kind: AgentFailureKind
  label: string
}

type AgentFailureKind = 'auth' | 'quota' | 'unavailable'

interface AgentIssue {
  agentKey: AgentKey
  kind: AgentFailureKind
  label: string
}

const PREFERRED_COORDINATOR: AgentKey[] = ['deepseek', 'claude', 'codex', 'gemini', 'workbuddy', 'hermes', 'opencode', 'deveco']
const PREFERRED_REVIEWER: AgentKey[] = ['claude', 'deepseek', 'codex', 'gemini', 'opencode', 'hermes', 'workbuddy']
const PREFERRED_AGGREGATOR: AgentKey[] = ['workbuddy', 'hermes', 'claude', 'deepseek', 'gemini', 'codex']
const MAX_TASKS = 30
const MAX_SUMMARY_CHARS = 120_000
const MAX_STEP_PREVIEW = 1800
const MAX_STEP_OUTPUT = 40_000
const QUARANTINE_MS = 30 * 60_000
const MAX_AUTO_ATTEMPTS = 3
const MAX_QUALITY_RETRIES = 1
/** 验收未通过后的自动返工+重新验收最大轮数；到上限仍不通过则任务失败，绝不伪装成功。 */
const MAX_ACCEPTANCE_RETRIES = 4
/** 单个 Bot 任务从开始到自动返工的总墙钟上限，防止多轮“验收→重做”无限堆积耗时。 */
const MAX_TASK_WALL_MS = 25 * 60_000
const MAX_SNAPSHOT_FILES = 60_000

const SNAPSHOT_SKIP_DIRS = new Set([
  'node_modules', '.git', '.svn', '.hg', 'target', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt',
  '.cache', '.gradle', '.mvn', '.idea', '.vscode', 'logs', 'dawnstack-output', 'dawnstack-patches',
  '__pycache__', '.venv', 'venv', '.turbo', '.parcel-cache', '.svelte-kit', 'engine-bundles', 'smoke-output',
  // 智能体做取证/探针的隐藏草稿目录、工具缓存和临时目录不是产品源码。
  '.dsh', '.tmp', '.temp', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.workbuddy', '.claude', '.agents'
])
/** 文档、图片和归档类产物不算“代码修改”，用于识别只写了方案/文档的空转交付。 */
const DOCUMENT_LIKE_EXTS = new Set([
  '.md', '.markdown', '.mdx', '.txt', '.doc', '.docx', '.pdf', '.rtf', '.odt', '.xls', '.xlsx', '.ppt', '.pptx',
  '.csv', '.tsv', '.log', '.diff', '.patch', '.zip', '.7z', '.rar', '.gz', '.tar', '.png', '.jpg', '.jpeg', '.gif',
  '.svg', '.webp', '.ico', '.bmp', '.mp4', '.mp3', '.wav', '.mov', '.avif'
])

type WorkFileSnapshot = Map<string, string>

function snapshotWorkFiles(root: string): WorkFileSnapshot {
  const out: WorkFileSnapshot = new Map()
  if (!root) return out
  let visited = 0
  const walk = (dir: string, relBase: string): void => {
    if (visited >= MAX_SNAPSHOT_FILES) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (visited >= MAX_SNAPSHOT_FILES) break
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (!SNAPSHOT_SKIP_DIRS.has(entry.name)) walk(path.join(dir, entry.name), rel)
        continue
      }
      if (!entry.isFile()) continue
      visited += 1
      try {
        const st = fs.statSync(path.join(dir, entry.name))
        out.set(rel.toLowerCase(), `${st.size}:${Math.floor(st.mtimeMs)}`)
      } catch {
        // 文件在扫描期间消失，忽略
      }
    }
  }
  walk(root, '')
  return out
}

function isGeneratedArtifactPath(rel: string): boolean {
  const base = rel.toLowerCase().split('/').pop() || rel.toLowerCase()
  return (
    base.endsWith('.tsbuildinfo') ||
    base.endsWith('.pyc') ||
    base.endsWith('.pyo') ||
    base.endsWith('.tmp') ||
    base.endsWith('~') ||
    base === '.eslintcache' ||
    base === '.stylelintcache' ||
    /^\.?tmp[-._]/.test(base)
  )
}

function isCodeChangePath(rel: string): boolean {
  if (isGeneratedArtifactPath(rel)) return false
  const lower = rel.toLowerCase()
  const base = lower.split('/').pop() || lower
  const ext = path.extname(base)
  if (!ext) return !['license', 'readme', 'notice', 'authors', 'changelog'].includes(base)
  return !DOCUMENT_LIKE_EXTS.has(ext)
}

function listChangedCodeFiles(before: WorkFileSnapshot, after: WorkFileSnapshot): string[] {
  const changed: string[] = []
  for (const [rel, sig] of after) {
    if (before.get(rel) !== sig && isCodeChangePath(rel)) changed.push(rel)
  }
  for (const rel of before.keys()) {
    if (!after.has(rel) && isCodeChangePath(rel)) changed.push(rel)
  }
  return changed.sort()
}

function buildCorrectionInstruction(task: BotTask): string {
  return `${task.instruction}\n\n【强制整改要求】上一轮只产生了分析、方案、设计或文档，在 ${task.workDir || '工作目录'} 内没有检测到任何实际源码文件变更，因此不能算完成。不要再输出方案或建议清单，也不要把修改命令交给用户。请直接读取相关源码并用编辑工具实际落地修改，然后立即运行相关类型检查、测试或构建命令验证，最后如实汇报修改的文件和验证输出。`
}

function cloneTask(task: BotTask): BotTask {
  return {
    ...task,
    steps: task.steps.map((s) => ({ ...s })),
    ...(task.attachments ? { attachments: task.attachments.map((a) => ({ ...a })) } : {}),
    ...(task.attemptHistory
      ? { attemptHistory: task.attemptHistory.map((a) => ({ ...a, steps: a.steps.map((s) => ({ ...s })), ...(a.acceptanceIssues ? { acceptanceIssues: [...a.acceptanceIssues] } : {}) })) }
      : {})
  }
}

const ATTEMPT_KIND_LABEL: Record<BotAttemptKind, string> = {
  initial: '首次执行',
  'infrastructure-retry': '故障重试',
  'quality-rework': '源码落地返工',
  'acceptance-rework': '验收返工'
}

function attemptKind(task: BotTask): BotAttemptKind {
  if ((task.acceptanceRetries || 0) > 0) return 'acceptance-rework'
  if ((task.qualityRetries || 0) > 0) return 'quality-rework'
  if ((task.attempts || 1) > 1) return 'infrastructure-retry'
  return 'initial'
}

/** 给返工/重试轮次的历史上下文：只给可核对的节点状态与摘要，禁止把本轮再次当成初次调研。 */
function buildAttemptHistoryContext(history?: BotAttemptRecord[]): string {
  if (!history || history.length === 0) return ''
  const blocks = history.slice(-8).map((a) => {
    const nodes = a.steps
      .map((s) => {
        const status = s.status === 'success' ? '成功' : s.status === 'error' ? '失败' : s.status === 'stopped' ? '停止' : s.status
        const error = s.error ? `；错误：${plainTextForPrompt(s.error, 260)}` : ''
        const output = plainTextForPrompt(s.output || s.outputPreview || '', 700)
        const files = (s as BotTaskStep & { changedFiles?: string[] }).changedFiles?.slice(0, 6).join('、')
        const evidence = `${files ? `；改动：${files}` : ''}${output ? `；结果摘要：${output}` : ''}${error}`
        return `  - ${s.name}（${s.role || '节点'} / ${s.agentKey} / ${status}）：${evidence || '无正文'}`
      })
      .join('\n')
    const acceptance =
      a.acceptancePassed === false && a.acceptanceIssues?.length
        ? `\n  验收阻塞项：${a.acceptanceIssues.map((x) => plainTextForPrompt(x, 500)).join('；')}`
        : a.acceptancePassed === true
          ? '\n  独立验收：通过'
          : ''
    return `### 第 ${a.sequence} 次 · ${ATTEMPT_KIND_LABEL[a.kind]} · ${a.status}${a.error ? ` · ${plainTextForPrompt(a.error, 300)}` : ''}\n${nodes || '  - 无节点记录'}${acceptance}`
  })
  return `\n\n【Bot 此前执行记录（读取自任务持久化历史，供你承接已落地工作）】\n${blocks.join('\n')}\n\n执行要求：先基于以上真实记录区分已完成、未落地和被验收阻塞的事项；只修复尚未完成或确有问题的部分，不要重复已完成且已通过验证的工作。已有源码改动留在工作区，优先在其上增量修改；若历史显示某节点未写入/未运行测试，必须核对其实际产物，不能仅凭自述视为完成。`
}

function plainTextForPrompt(text: string, max: number): string {
  const plain = String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#>*`|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return plain.length > max ? `${plain.slice(0, max - 1)}…` : plain
}

function pickByPreference(available: AgentKey[], preferred: AgentKey[], excluded: Set<AgentKey>): AgentKey {
  const allowed = available.filter((k) => !excluded.has(k))
  const pool = allowed.length ? allowed : available
  return preferred.find((k) => pool.includes(k)) || pool[0]
}

/** 将智能体/CLI/上游调用错误归类为用户能理解的故障类型；仅基础设施类故障会自动换人重试。 */
function classifyAgentFailure(text?: string): { kind: AgentFailureKind; label: string } | null {
  const raw = String(text || '')
  if (!raw.trim()) return null
  if (
    /\b401\b|unauthori[sz]ed|unauthenticated|authentication|not logged in|login required|invalid[\s_-]*(?:api[\s_-]*)?key|incorrect api key|api[\s_-]*key.*(?:invalid|missing|required|incorrect)|missing.*(?:api[\s_-]*)?key|鉴权失败|认证失败|未登录|登录已过期/i.test(
      raw
    )
  ) {
    return { kind: 'auth', label: '鉴权失败（登录失效或 API Key 无效）' }
  }
  if (/\b429\b|rate[\s_-]*limit|too many requests|insufficient_quota|quota exceeded|额度.*(?:不足|用尽)|请求过于频繁/i.test(raw)) {
    return { kind: 'quota', label: '额度不足或请求过于频繁' }
  }
  if (
    /timed?[\s_-]*out|\btimeout\b|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|ECONNABORTED|EAI_AGAIN|network error|fetch failed|socket hang up|服务不可用|连接失败|网络异常/i.test(
      raw
    )
  ) {
    return { kind: 'unavailable', label: '网络或服务暂时不可用' }
  }
  return null
}

/** 面向 Bot 界面的简洁错误文案，避免把整段 CLI 堆栈直接倾倒给用户。 */
function friendlyErrorText(text?: string): string | undefined {
  const raw = String(text || '').trim()
  if (!raw) return undefined
  const classified = classifyAgentFailure(raw)
  if (classified) return `智能体${classified.label}。`
  const first = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean)
  if (!first) return undefined
  if (/^进程退出/.test(first)) {
    const detail = first.replace(/^进程退出（[^）]*）：\s*/, '').trim()
    if (detail && !/^(?:ile:|file:|at\s|node:|Error:|\S+\.js:\d+)/i.test(detail)) {
      return detail.length > 280 ? `${detail.slice(0, 280)}…` : detail
    }
    return '智能体进程异常退出，请检查该引擎的登录状态、模型或 API Key 配置。'
  }
  return first.length > 280 ? `${first.slice(0, 280)}…` : first
}

function diagnoseRunFailure(run: WorkflowRun): AgentIssue[] {
  const issues: AgentIssue[] = []
  const seen = new Set<string>()
  for (const step of run.steps) {
    if (step.status !== 'error') continue
    const classified = classifyAgentFailure(`${step.error || ''}\n${step.output || ''}`)
    if (!classified) continue
    const id = `${step.agentKey}:${classified.kind}`
    if (seen.has(id)) continue
    seen.add(id)
    issues.push({ agentKey: step.agentKey, kind: classified.kind, label: classified.label })
  }
  return issues
}

function describeRunFailure(run: WorkflowRun): string {
  const issues = diagnoseRunFailure(run)
  if (issues.length) {
    return issues
      .map((issue) => `智能体「${AGENTS[issue.agentKey]?.name || issue.agentKey}」${issue.label}。`)
      .join(' ')
  }
  const failed = run.steps.find((s) => s.status === 'error')
  return friendlyErrorText(run.error || failed?.error) || '任务没有顺利完成，请检查智能体状态后重试。'
}

function toStepPreview(output: string): string {
  const text = String(output || '').trim()
  if (!text) return ''
  return text.length > MAX_STEP_PREVIEW ? text.slice(0, MAX_STEP_PREVIEW) + '\n…（已截断，可到执行会话查看完整结果）' : text
}

function mapStep(s: WorkflowStepRun): BotTaskStep {
  return {
    index: s.index,
    name: s.name,
    agentKey: s.agentKey,
    role: s.role,
    status: s.status,
    startedAt: s.startedAt,
    finishedAt: s.finishedAt,
    durationMs: s.durationMs,
    error: friendlyErrorText(s.error),
    outputPreview: toStepPreview(s.output),
    output: s.role === 'summary' ? undefined : String(s.output || '').trim().slice(0, MAX_STEP_OUTPUT),
    sessionId: s.sessionId,
    stepId: s.stepId,
    workDir: s.workDir,
    expectedResult: s.expectedResult,
    dependsOn: s.dependsOn,
    parallelGroup: s.parallelGroup,
    requiresEdit: s.requiresEdit,
    prompt: s.role === 'worker' && s.prompt ? String(s.prompt).trim().slice(0, 4000) : undefined,
    progress: s.progress,
    stage: s.stage
  }
}

function applyRun(task: BotTask, run: WorkflowRun): void {
  const steps = run.steps.map(mapStep)
  const completed = steps.filter((s) => s.status !== 'pending' && s.status !== 'running' && s.status !== 'waiting_approval').length
  const running = [...steps].reverse().find((s) => s.status === 'running')
  const waiting = [...steps].reverse().find((s) => s.status === 'waiting_approval')
  const failed = [...steps].reverse().find((s) => s.status === 'error')
  const summaryStep = [...run.steps].reverse().find((s) => s.role === 'summary' && s.status === 'success')
  const planStep = run.steps.find((s) => s.role === 'supervisor')
  task.status = run.status
  task.updatedAt = run.finishedAt || Date.now()
  task.finishedAt = run.finishedAt
  task.progress =
    run.status === 'success'
      ? 100
      : run.status === 'running'
        ? steps.length
          ? Math.min(99, Math.round((completed / steps.length) * 100))
          : 0
        : steps.length
          ? Math.round((completed / steps.length) * 100)
          : 0
  task.currentStep = running?.name || waiting?.name
  task.steps = steps
  task.planSummary = planStep?.output ? toStepPreview(planStep.output).slice(0, 8000) : task.planSummary
  task.summary = run.status === 'success' ? String(summaryStep?.output || '').trim().slice(0, MAX_SUMMARY_CHARS) : ''
  if (run.status === 'error') task.error = describeRunFailure(run)
  else if (run.status === 'stopped') task.error = run.error || '任务已停止'
  else task.error = undefined
}

/**
 * Bot 自动调度服务：把用户的自然语言目标交给工作流引擎的主管（Supervisor）拆解，
 * 只允许分发到当前在线的智能体；持续同步各步骤进度，并在完成后返回最终汇总。
 */
export class BotService {
  private readonly file: string
  private state: BotState
  private activeTaskId: string | null = null
  private timer: NodeJS.Timeout | null = null
  private disposed = false
  /** 每个任务开始前的工作目录源码快照，用于核验智能体是否真的落地了修改 */
  private readonly baselines = new Map<string, WorkFileSnapshot>()

  constructor(
    dataDir: string,
    private readonly workflow: WorkflowService,
    private readonly registry: AdapterRegistry,
    private readonly settings: SettingsService,
    private readonly bus: Broadcaster,
    private readonly pollMs = 500
  ) {
    this.file = path.join(dataDir, 'bot-tasks.json')
    this.state = this.load()
    let repaired = false
    for (const task of this.state.tasks) {
      // 旧版本把结构化阻塞项直接 JSON.stringify 成了字符串，且墙钟终止时误写成“返工 4 轮”。
      // 载入时原地迁移已有记录，使用户在历史面板看到的文字与真实轮次一致。
      if (Array.isArray(task.acceptanceIssues)) {
        const normalized = normalizeAcceptanceIssues(task.acceptanceIssues)
        if (normalized.join('\n') !== task.acceptanceIssues.join('\n')) {
          task.acceptanceIssues = normalized
          repaired = true
        }
      }
      if (
        task.status === 'error' &&
        (task.acceptanceRetries || 0) < MAX_ACCEPTANCE_RETRIES &&
        task.acceptancePassed === false &&
        /独立验收已自动返工 4 轮后仍未通过/.test(task.error || '')
      ) {
        const finished = task.finishedAt || task.updatedAt || Date.now()
        const minutes = Math.max(0, Math.round((finished - task.createdAt) / 60_000))
        task.error = `独立验收未通过；已自动返工 ${task.acceptanceRetries || 0} 轮，任务累计 ${minutes} 分钟，达到自动返工总时长上限 ${Math.round(MAX_TASK_WALL_MS / 60_000)} 分钟，未再启动下一轮（并未用满 ${MAX_ACCEPTANCE_RETRIES} 轮次数上限）。最近阻塞项：${(task.acceptanceIssues || []).slice(0, 3).join('；')}`
        repaired = true
      }
      // 旧版本只保存最近一轮 steps；载入时从 workflow.runs 恢复/校正该任务的历史尝试。
      // 已归档但超出 runs 保留窗口的更早记录继续保留，不用空结果覆盖。
      if (task.workflowId) {
        const prior = this.workflow
          .runs()
          .filter((r) => r.workflowId === task.workflowId && r.startedAt >= task.createdAt - 2000)
          .sort((a, b) => a.startedAt - b.startedAt)
          .slice(-12)
        if (prior.length > 0) {
          const archived = new Map((task.attemptHistory || []).map((a) => [a.runId, a]))
          const fresh = prior.map((run, idx) => {
            const old = archived.get(run.id)
            if (old) archived.delete(run.id)
            return this.attemptFromRun(task, run, old?.sequence || idx + 1, old?.kind)
          })
          const preserved = task.attemptHistory?.length ? [...archived.values()] : []
          task.attemptHistory = [...fresh, ...preserved].sort((a, b) => a.sequence - b.sequence).slice(-12)
          repaired = true
        }
      }
      if (task.status === 'running') {
        task.status = 'error'
        task.error = '应用退出导致任务中断，请重新下达指令'
        task.updatedAt = Date.now()
        repaired = true
      }
    }
    if (repaired) this.persist()
    this.timer = setInterval(() => this.refreshActive(), pollMs)
    this.timer.unref?.()
  }

  private attemptFromRun(task: BotTask, run: WorkflowRun, sequence: number, kindOverride?: BotAttemptKind): BotAttemptRecord {
    const inferredKind: BotAttemptKind =
      sequence <= 1
        ? 'initial'
        : (task.acceptanceRetries || 0) > 0
          ? 'acceptance-rework'
          : (task.qualityRetries || 0) > 0
            ? 'quality-rework'
            : 'infrastructure-retry'
    const summaryStep = [...run.steps].reverse().find((s) => s.role === 'summary' && s.status === 'success')
    const reviewerStep = [...run.steps].reverse().find((s) => s.role === 'reviewer')
    const acceptance = reviewerStep?.output ? parseBotAcceptance(reviewerStep.output, acceptanceRequirements(task.instruction, run.supervisorPlan)) : null
    return {
      runId: run.id,
      sequence,
      kind: kindOverride || inferredKind,
      status: run.status,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      instruction: String(run.input || '')
        .replace(/\n\n【Bot 此前执行记录[^\n]*】[\s\S]*$/, '')
        .slice(0, 12000),
      error: task.runId === run.id ? task.error : run.error,
      summary: String(summaryStep?.output || '').trim().slice(0, MAX_SUMMARY_CHARS),
      ...(acceptance ? { acceptancePassed: acceptance.passed, acceptanceIssues: acceptance.blockingIssues } : {}),
      steps: run.steps.map((s) => {
        const mapped = mapStep(s)
        return { ...mapped, ...(s.changedFiles?.length ? { changedFiles: s.changedFiles.slice(0, 40) } : {}) }
      })
    }
  }

  /** 每次 run 结束立即归档，重试/返工清空 steps 也不会丢失上一轮节点、错误与验收阻塞项。 */
  private recordAttemptHistory(task: BotTask, run: WorkflowRun): void {
    const history = [...(task.attemptHistory || [])]
    const existing = history.findIndex((x) => x.runId === run.id)
    const sequence = existing >= 0 ? history[existing].sequence : history.length + 1
    const kind = existing >= 0 ? history[existing].kind : attemptKind(task)
    const record = this.attemptFromRun(task, run, sequence, kind)
    if (existing >= 0) history[existing] = record
    else history.push(record)
    task.attemptHistory = history.slice(-12)
  }

  private updateAttemptAcceptance(task: BotTask, runId: string, passed: boolean, issues: string[]): void {
    const entry = task.attemptHistory?.find((x) => x.runId === runId)
    if (!entry) return
    entry.acceptancePassed = passed
    entry.acceptanceIssues = passed ? [] : [...issues]
  }

  dispose(): void {
    this.disposed = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  private load(): BotState {
    try {
      if (!fs.existsSync(this.file)) return { tasks: [] }
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<BotState>
      return {
        workflowId: typeof parsed.workflowId === 'string' ? parsed.workflowId : undefined,
        workDir: typeof parsed.workDir === 'string' && parsed.workDir.trim() ? parsed.workDir : undefined,
        model: typeof parsed.model === 'string' ? parsed.model : undefined,
        mode: parseRunModeKey(String(parsed.mode || '')) || undefined,
        tasks: Array.isArray(parsed.tasks) ? parsed.tasks.slice(0, MAX_TASKS).filter((t) => t && typeof t.id === 'string') : [],
        groups: Array.isArray(parsed.groups)
          ? parsed.groups
              .filter((g) => g && typeof g.id === 'string' && typeof g.name === 'string')
              .map((g) => ({
                id: g.id,
                name: g.name.slice(0, 40),
                collapsed: !!g.collapsed,
                createdAt: Number(g.createdAt) || Date.now(),
                updatedAt: Number(g.updatedAt) || Date.now()
              }))
              .slice(0, 100)
          : [],
        quarantinedAgents:
          parsed.quarantinedAgents && typeof parsed.quarantinedAgents === 'object'
            ? (parsed.quarantinedAgents as Record<string, AgentQuarantine>)
            : {}
      }
    } catch {
      return { tasks: [] }
    }
  }

  private persist(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      fs.writeFileSync(this.file, JSON.stringify(this.state, null, 2), 'utf8')
    } catch (e) {
      logger.warn('[bot] persist failed', e)
    }
  }

  private emit(task: BotTask): void {
    try {
      this.bus.emit(IPC.evtBot, cloneTask(task))
    } catch (e) {
      logger.warn('[bot] emit failed', e)
    }
  }

  private activeTask(): BotTask | undefined {
    return this.activeTaskId ? this.state.tasks.find((t) => t.id === this.activeTaskId) : undefined
  }

  private onlineAgents(): AgentKey[] {
    return AGENT_KEYS.filter((key) => {
      const manifest = AGENTS[key]
      return !!manifest && !manifest.legacy && this.registry.getStatus(key).online
    })
  }

  getWorkDir(): string {
    return this.state.workDir || ''
  }

  /** 设置 Bot 默认工作目录（每次任务都可重新选择）；必须已存在的目录。 */
  setWorkDir(raw: string): string {
    const input = String(raw || '').trim()
    if (!input) throw new AppError('BOT_NO_WORKDIR', '请选择 Bot 的工作目录')
    const dir = path.resolve(input)
    let st: fs.Stats
    try {
      st = fs.statSync(dir)
    } catch {
      throw new AppError('BOT_NO_WORKDIR', `工作目录不存在：${dir}`)
    }
    if (!st.isDirectory()) throw new AppError('BOT_NO_WORKDIR', `工作目录不是文件夹：${dir}`)
    this.state.workDir = dir
    this.persist()
    return dir
  }

  private defaultModelFromSettings(): string {
    const s = this.settings.get()
    const explicit = String(s.newSessionModel || '').trim()
    if (explicit) return explicit
    const first = (Array.isArray(s.customModels) ? s.customModels : []).find((c) => c.enabled !== false)
    return first?.modelId || ''
  }

  /** Bot 当前生效的模型；空字符串表示各智能体跟随自身默认模型。 */
  getSelectedModel(): string {
    return this.state.model !== undefined ? this.state.model : this.defaultModelFromSettings()
  }

  getSelectedMode(): RunModeKey {
    return this.state.mode || DEFAULT_RUN_MODE
  }

  getConfig(): BotConfig {
    return { workDir: this.getWorkDir(), model: this.getSelectedModel(), mode: this.getSelectedMode() }
  }

  /** 设置 Bot 统一模型；之后分派的所有节点都会使用该模型。 */
  setModel(raw: string): string {
    const model = String(raw || '').trim()
    if (model) {
      const s = this.settings.get()
      const customModels = Array.isArray(s.customModels) ? s.customModels : []
      const customOk = customModels.some(
        (c) => c.enabled !== false && c.modelId === model && !!String(c.baseUrl || '').trim() && c.apiKeyState !== 'undecryptable'
      )
      const presetOk = AGENT_KEYS.some((key) => key in AGENTS && (AGENTS[key].models.includes(model) || model.startsWith(`${key}/`)))
      if (!customOk && !presetOk) throw new AppError('INVALID_INPUT', '所选模型不可用或已被停用')
    }
    this.state.model = model
    this.persist()
    return model
  }

  /** 设置 Bot 统一权限模式；所有子任务（含主管、评审、汇总）都会使用该权限。 */
  setMode(raw: string): RunModeKey {
    const mode = parseRunModeKey(String(raw || ''))
    if (!mode) throw new AppError('INVALID_INPUT', '无效的权限模式')
    this.state.mode = mode
    this.persist()
    return mode
  }

  private validDirectory(dir: string): boolean {
    try {
      return !!dir && fs.statSync(dir).isDirectory()
    } catch {
      return false
    }
  }

  /**
   * 从用户指令中解析“需要处理的具体目录”，优先级：
   * 1. 指令里的绝对路径 / 带引号路径（文件则取其所在目录）；
   * 2. 相对路径（ .\xxx / ../xxx ）按当前 Bot 目录解析；
   * 3. 工程目录名（如 code-review-java）：在当前工作目录及相邻工程、上一级目录中匹配真实存在的文件夹；
   * 4. 都没有时再由界面选择/已保存的工作目录兜底。
   */
  private detectWorkDirFromInstruction(text: string): string | null {
    const source = String(text || '')
    const clean = (raw: string): string => raw.trim().replace(/[`"'”’]+$/g, '').replace(/[，。；、,;：）)\]]+$/g, '').trim()
    const candidates: string[] = []
    // quoted windows/absolute POSIX paths
    for (const m of source.matchAll(/[`"'“‘]([A-Za-z]:[\\/][^`"'”’\r\n]+)[`"'”’]/g)) candidates.push(m[1])
    for (const m of source.matchAll(/[`"'“‘](\/[^\s`"'”’]+)[`"'”’]/g)) candidates.push(m[1])
    // plain windows absolute paths (do not cut drive colon); stop at whitespace / Chinese punctuation / brackets
    candidates.push(...(source.match(/[A-Za-z]:[\\/][^\s\r\n"'`<>|，。；：）)]+/g) || []))
    // plain posix absolute paths (exclude URLs like http://)
    for (const m of source.matchAll(/(?:^|[\s`"'（(：:，,、])(\/(?:[^\s`"'<>|，。；：）)\/]+\/)*[^\s`"'<>|，。；：）)\/]+)/g)) candidates.push(m[1])

    const existingDirs: string[] = []
    const existingFiles: string[] = []
    for (const raw of candidates) {
      const candidate = path.normalize(clean(raw))
      try {
        const st = fs.statSync(candidate)
        if (st.isDirectory()) existingDirs.push(path.resolve(candidate))
        else if (st.isFile()) existingFiles.push(path.resolve(candidate))
      } catch {
        // not an existing path
      }
    }
    if (existingDirs.length) return existingDirs[existingDirs.length - 1]
    if (existingFiles.length) return path.dirname(existingFiles[existingFiles.length - 1])

    // relative paths such as .\project, ../project or `project/subdir`
    const base = this.state.workDir && this.validDirectory(this.state.workDir) ? this.state.workDir : ''
    if (base) {
      const relativeRe = /(?:^|[\s`"'（(：:，,、])((?:\.{1,2}[\\/]|(?:[\w.-]+[\\/]))[\w.\-\\/]+)/g
      let m: RegExpExecArray | null
      const relCandidates: string[] = []
      while ((m = relativeRe.exec(source))) relCandidates.push(m[1])
      for (const raw of relCandidates.reverse()) {
        const c = path.resolve(base, clean(raw))
        if (this.validDirectory(c)) return c
        try {
          if (fs.statSync(c).isFile()) return path.dirname(c)
        } catch {
          // ignore
        }
      }
    }

    // project directory name mentioned in the instruction; check immediate child/sibling folders only (bounded).
    const bases = new Set<string>()
    const genericNames = new Set([
      'code', 'src', 'source', 'docs', 'doc', 'test', 'tests', 'build', 'dist', 'target', 'out', 'bin', 'lib',
      'apps', 'packages', 'scripts', 'server', 'client', 'web', 'data', 'resources', 'logs', 'node_modules', '.git'
    ])
    const addBase = (dir: string): void => {
      if (dir && this.validDirectory(dir)) bases.add(path.resolve(dir))
    }
    if (base) {
      addBase(base)
      addBase(path.dirname(base))
      addBase(path.dirname(path.dirname(base)))
    }
    addBase(process.cwd())
    addBase(path.dirname(process.cwd()))
    const lowerSource = source.toLowerCase()
    const matches: Array<{ name: string; dir: string }> = []
    for (const dir of bases) {
      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const name = entry.name
        if (genericNames.has(name.toLowerCase()) || name.startsWith('.')) continue
        if (name.length < 3) continue
        if (!lowerSource.includes(name.toLowerCase())) continue
        // Ensure the folder is not already covered by a path we failed to parse; exact directory still valid.
        matches.push({ name, dir: path.join(dir, name) })
      }
    }
    if (matches.length) {
      matches.sort((a, b) => b.name.length - a.name.length)
      return path.resolve(matches[0].dir)
    }
    return null
  }

  private resolveWorkDir(instruction: string, override?: string): string {
    // 任务描述里明确写出的目录优先，避免界面里保存的旧目录覆盖本次要处理的工程。
    const detected = this.detectWorkDirFromInstruction(instruction)
    if (detected) {
      this.state.workDir = detected
      this.persist()
      return detected
    }
    const requested = String(override || '').trim()
    if (requested) return this.setWorkDir(requested)
    const stored = this.state.workDir
    if (stored && this.validDirectory(stored)) return stored
    throw new AppError('BOT_NO_WORKDIR', '请先为 Bot 选择工作目录：每个分发的子任务都必须指定明确的工作目录。')
  }

  private pruneQuarantine(): void {
    const map = this.state.quarantinedAgents || {}
    let changed = false
    const now = Date.now()
    for (const [key, entry] of Object.entries(map)) {
      if (!entry || typeof entry.until !== 'number' || entry.until <= now) {
        delete map[key]
        changed = true
      }
    }
    this.state.quarantinedAgents = map
    if (changed) this.persist()
  }

  private quarantineAgents(issues: AgentIssue[]): void {
    const map = this.state.quarantinedAgents || (this.state.quarantinedAgents = {})
    const until = Date.now() + QUARANTINE_MS
    for (const issue of issues) map[issue.agentKey] = { until, kind: issue.kind, label: issue.label }
    this.persist()
  }

  /**
   * 选择 Bot 可用的智能体团队：
   * 1. 只使用在线且未处于故障隔离期的智能体；
   * 2. 选定模型时，只允许能够使用该模型的智能体参与（自定义模型的 agentKeys 为空表示全部引擎可用）；
   * 3. 未选定模型时，优先使用已配置可用自定义模型的智能体，避免选中未登录的本机 CLI。
   * 4. 将所选模型和权限写入 supervisor 配置，强制主管、执行、评审、汇总所有节点都用同一套。
   */
  private chooseTeam(modelOverride?: string, modeOverride?: string): { cfg: SupervisorConfig; available: AgentKey[] } {
    const online = this.onlineAgents()
    this.pruneQuarantine()
    const quarantined = this.state.quarantinedAgents || {}
    const settings = this.settings.get()
    const customModels = Array.isArray(settings.customModels) ? settings.customModels : []
    const selectedModel = (modelOverride !== undefined ? String(modelOverride || '') : this.getSelectedModel()).trim()
    const selectedMode = parseRunModeKey(String(modeOverride !== undefined ? modeOverride : this.getSelectedMode())) || DEFAULT_RUN_MODE

    let eligible: AgentKey[] = online
    if (selectedModel) {
      const customDef = customModels.find(
        (c) => c.enabled !== false && c.modelId === selectedModel && !!String(c.baseUrl || '').trim() && c.apiKeyState !== 'undecryptable'
      )
      if (customDef) {
        const allowedForModel = Array.isArray(customDef.agentKeys) ? customDef.agentKeys : []
        eligible = online.filter((key) => allowedForModel.length === 0 || allowedForModel.includes(key))
        if (!eligible.length) {
          throw new AppError(
            'BOT_NO_AGENT',
            `所选模型「${customDef.name || selectedModel}」没有可用的在线智能体。请切换模型、把该模型设为全部引擎可用，或等待对应引擎上线。`
          )
        }
      } else {
        eligible = online.filter((key) => AGENTS[key].models.includes(selectedModel) || selectedModel.startsWith(`${key}/`))
        if (!eligible.length) {
          throw new AppError('BOT_NO_AGENT', `所选模型「${selectedModel}」当前没有可用的在线智能体，请切换模型后重试。`)
        }
      }
    } else if (customModels.length) {
      const customCapable = online.filter((key) => {
        const model = resolveNewSessionModel(settings, key)
        return customModels.some(
          (c) =>
            c.enabled !== false &&
            !!String(c.baseUrl || '').trim() &&
            !!String(c.modelId || '').trim() &&
            c.modelId === model &&
            (c.agentKeys.length === 0 || c.agentKeys.includes(key))
        )
      })
      if (customCapable.length) eligible = customCapable
    }

    const available = eligible.filter((key) => !quarantined[key])
    if (!available.length) {
      if (eligible.length) {
        const reasons = eligible.map((key) => `${AGENTS[key]?.name || key}（${quarantined[key]?.label || '暂不可用'}）`).join('、')
        throw new AppError('BOT_NO_AGENT', `当前可用的智能体均暂不可用：${reasons}。请检查对应引擎的登录状态或 API Key 配置后重试。`)
      }
      throw new AppError('BOT_NO_AGENT', '当前没有在线可用的智能体。请先在「引擎」页安装或配置至少一个智能体后再让 Bot 工作。')
    }

    const preferred = settings.preferredNewSessionEngine
    const coordinator = (preferred && available.includes(preferred) ? preferred : pickByPreference(available, PREFERRED_COORDINATOR, new Set())) as AgentKey
    const used = new Set<AgentKey>([coordinator])
    const reviewer = pickByPreference(available, PREFERRED_REVIEWER, used)
    used.add(reviewer)
    const aggregator = pickByPreference(available, PREFERRED_AGGREGATOR, used)
    return {
      available,
      cfg: {
        agentKey: coordinator,
        reviewerAgentKey: reviewer,
        aggregatorAgentKey: aggregator,
        model: selectedModel || undefined,
        reviewerModel: selectedModel || undefined,
        aggregatorModel: selectedModel || undefined,
        forcedModel: selectedModel || undefined,
        forcedMode: selectedMode,
        maxNodes: Math.min(6, Math.max(1, available.length >= 3 ? 6 : 4)),
        timeoutSec: 1200,
        allowedAgents: available
      }
    }
  }

  private refreshActive(): void {
    if (this.disposed) return
    let changed = false
    for (const task of this.state.tasks) {
      if (task.status !== 'running' || !task.runId) continue
      const run = this.workflow.runs().find((r) => r.id === task.runId)
      if (!run) continue
      const before = JSON.stringify(task)
      applyRun(task, run)
      if (JSON.stringify(task) !== before) {
        changed = true
        this.emit(task)
      }
      if (task.status !== 'running') this.activeTaskId = null
    }
    if (changed) this.persist()
  }

  list(): BotTask[] {
    this.refreshActive()
    return this.state.tasks.map(cloneTask)
  }

  async send(instructionRaw: string, workDirRaw?: string, attachments?: AttachmentRef[]): Promise<BotTask> {
    const instruction = String(instructionRaw || '').trim()
    if (!instruction) throw new AppError('INVALID_INPUT', '请告诉 Bot 要完成什么任务')
    if (instruction.length > 20000) throw new AppError('INVALID_INPUT', '指令过长（最多 20000 字）')
    this.refreshActive()
    const running = this.state.tasks.find((t) => t.status === 'running')
    if (running) throw new AppError('BOT_BUSY', 'Bot 正在执行当前任务，请等待完成或先停止后再下达新指令。')
    this.activeTaskId = null
    // 在写入任务记录前先确认至少有一个可用智能体，避免空任务占着执行中状态。
    const workDir = this.resolveWorkDir(instruction, workDirRaw)
    const model = this.getSelectedModel()
    const mode = this.getSelectedMode()
    this.chooseTeam(model, mode)
    const now = Date.now()
    const task: BotTask = {
      id: newId('bot'),
      instruction,
      ...(attachments && attachments.length ? { attachments: attachments.map((a) => ({ ...a })) } : {}),
      status: 'running',
      createdAt: now,
      updatedAt: now,
      workflowId: '',
      workDir,
      model,
      mode,
      progress: 0,
      steps: [],
      summary: '',
      attempts: 1,
      recoveredIssues: []
    }
    this.state.tasks.unshift(task)
    this.state.tasks = this.state.tasks.slice(0, MAX_TASKS)
    this.activeTaskId = task.id
    this.persist()
    this.emit(task)
    return this.startAttempt(task)
  }

  /** 启动一次（或故障后的再次）调度尝试：重新选人/保存工作流并记录新 run。 */
  private async startAttempt(task: BotTask, instructionOverride?: string): Promise<BotTask> {
    if (task.model === undefined) task.model = this.getSelectedModel()
    if (task.mode === undefined) task.mode = this.getSelectedMode()
    const team = this.chooseTeam(task.model, task.mode)
    if (!task.workDir) task.workDir = this.resolveWorkDir(task.instruction)
    const existing = this.state.workflowId ? this.workflow.list().find((w) => w.id === this.state.workflowId) : undefined
    const wf = this.workflow.save({
      ...(existing ? { id: existing.id } : {}),
      name: 'Bot 自动调度',
      description: 'Bot 根据自然语言指令自动拆解任务、选择在线智能体执行、交叉评审并汇总结果。',
      mode: 'supervisor',
      supervisor: team.cfg,
      variables: {},
      workDir: task.workDir,
      steps: []
    })
    this.state.workflowId = wf.id
    task.workflowId = wf.id
    task.coordinatorAgentKey = team.cfg.agentKey
    task.reviewerAgentKey = team.cfg.reviewerAgentKey
    task.aggregatorAgentKey = team.cfg.aggregatorAgentKey
    task.status = 'running'
    task.error = undefined
    task.finishedAt = undefined
    task.currentStep = undefined
    task.progress = 0
    task.steps = []
    task.summary = ''
    task.planSummary = undefined
    task.runId = undefined
    task.updatedAt = Date.now()
    this.activeTaskId = task.id
    this.persist()
    this.emit(task)

    const previousRunIds = new Set(this.workflow.runs().filter((r) => r.workflowId === wf.id).map((r) => r.id))
    if (!this.baselines.has(task.id) && task.workDir && this.validDirectory(task.workDir)) {
      this.baselines.set(task.id, snapshotWorkFiles(task.workDir))
    }
    let runPromise: Promise<WorkflowRun>
    try {
      const historyContext = buildAttemptHistoryContext(task.attemptHistory)
      const runInput = instructionOverride || task.instruction
      runPromise = this.workflow.run(
        wf.id,
        historyContext && !runInput.includes('【Bot 此前执行记录') ? runInput + historyContext : runInput,
        undefined,
        task.attachments || []
      )
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      task.status = 'error'
      task.error = friendlyErrorText(message) || message
      task.updatedAt = Date.now()
      task.finishedAt = task.updatedAt
      this.activeTaskId = null
      this.persist()
      this.emit(task)
      return cloneTask(task)
    }
    // WorkflowService.run 会在第一次 await 前把 run 写入 runs()，用新增 run 识别本次任务。
    for (let i = 0; i < 20 && !task.runId; i += 1) {
      const run = this.workflow.runs().find((r) => r.workflowId === wf.id && !previousRunIds.has(r.id))
      if (run) {
        task.runId = run.id
        applyRun(task, run)
        break
      }
      await new Promise((resolve) => setImmediate(resolve))
    }
    this.persist()
    this.emit(task)
    void runPromise.then((run) => this.handleRunFinished(task.id, run)).catch((e) => this.handleRunRejected(task.id, e))
    return cloneTask(task)
  }

  /**
   * 工作流结束后处理结果：鉴权失败/额度不足/网络不可用属于“智能体不可用”而非任务失败。
   * 将故障智能体隔离一段时间，自动改派其余健康智能体重跑（最多 3 次尝试）；普通业务错误不重试。
   */
  private async handleRunFinished(taskId: string, run: WorkflowRun): Promise<void> {
    const current = this.state.tasks.find((t) => t.id === taskId)
    if (!current) return
    applyRun(current, run)
    this.recordAttemptHistory(current, run)
    if (run.status === 'success') {
      const baseline = this.baselines.get(current.id)
      if (baseline) {
        try {
          const after = snapshotWorkFiles(current.workDir || '')
          current.changedFiles = listChangedCodeFiles(baseline, after).slice(0, 200)
        } catch {
          current.changedFiles = current.changedFiles || []
        }
      }
      // 实现类指令做了几轮评审/汇总却没有任何源码落地时，不能当作完成；自动退回要求返工一次。
      const mustChangeCode = instructionRequiresCodeChange(current.instruction)
      if (mustChangeCode && (current.changedFiles || []).length === 0) {
        if ((current.qualityRetries || 0) < MAX_QUALITY_RETRIES) {
          current.qualityRetries = (current.qualityRetries || 0) + 1
          current.status = 'running'
          current.error = undefined
          current.summary = ''
          current.finishedAt = undefined
          current.updatedAt = Date.now()
          this.persist()
          this.emit(current)
          try {
            await this.startAttempt(current, buildCorrectionInstruction(current))
          } catch (e) {
            current.status = 'error'
            current.error = e instanceof Error ? e.message : String(e)
            current.updatedAt = Date.now()
            current.finishedAt = current.updatedAt
            this.baselines.delete(current.id)
            if (this.activeTaskId === current.id) this.activeTaskId = null
            this.persist()
            this.emit(current)
          }
          return
        }
        current.status = 'error'
        current.error = '本轮只输出了分析、方案或文档，没有在工程中检测到任何实际的源码修改，不能视为完成。Bot 已自动要求返工一次仍未落地，请确认所选权限是否允许修改，并缩小任务范围后重试。'
        current.updatedAt = Date.now()
        current.finishedAt = current.updatedAt
        this.baselines.delete(current.id)
        if (this.activeTaskId === current.id) this.activeTaskId = null
        this.persist()
        this.emit(current)
        return
      }
      // 独立评审必须返回真实的全量验收结论；未通过时自动退回实现节点修复并重新验收，直到通过或到返工上限。
      const reviewerStep = [...run.steps].reverse().find((s) => s.role === 'reviewer')
      const acceptance = parseBotAcceptance(reviewerStep?.output || '', acceptanceRequirements(current.instruction, run.supervisorPlan))
      current.acceptancePassed = acceptance.passed
      current.acceptanceIssues = acceptance.blockingIssues
      this.updateAttemptAcceptance(current, run.id, acceptance.passed, acceptance.blockingIssues)
      if (!acceptance.passed) {
        const retriesUsed = current.acceptanceRetries || 0
        const elapsedWall = Date.now() - current.createdAt
        if (retriesUsed < MAX_ACCEPTANCE_RETRIES && elapsedWall < MAX_TASK_WALL_MS) {
          current.acceptanceRetries = (current.acceptanceRetries || 0) + 1
          current.status = 'running'
          current.error = undefined
          current.summary = ''
          current.finishedAt = undefined
          current.updatedAt = Date.now()
          this.persist()
          this.emit(current)
          try {
            await this.startAttempt(current, buildAcceptanceReworkInstruction(current.instruction, acceptance.blockingIssues))
          } catch (e) {
            current.status = 'error'
            current.error = e instanceof Error ? e.message : String(e)
            current.updatedAt = Date.now()
            current.finishedAt = current.updatedAt
            this.baselines.delete(current.id)
            if (this.activeTaskId === current.id) this.activeTaskId = null
            this.persist()
            this.emit(current)
          }
          return
        }
        current.status = 'error'
        current.error =
          retriesUsed >= MAX_ACCEPTANCE_RETRIES
            ? `独立验收已自动返工 ${retriesUsed} 轮后仍未通过：${acceptance.blockingIssues.slice(0, 3).join('；')}`
            : `独立验收未通过；已自动返工 ${retriesUsed} 轮，任务累计 ${Math.round(elapsedWall / 60_000)} 分钟，达到自动返工总时长上限 ${Math.round(MAX_TASK_WALL_MS / 60_000)} 分钟，未再启动下一轮（并未用满 ${MAX_ACCEPTANCE_RETRIES} 轮次数上限）。最近阻塞项：${acceptance.blockingIssues.slice(0, 3).join('；')}`
        current.updatedAt = Date.now()
        current.finishedAt = current.updatedAt
        this.baselines.delete(current.id)
        if (this.activeTaskId === current.id) this.activeTaskId = null
        this.persist()
        this.emit(current)
        return
      }
      this.baselines.delete(current.id)
    }
    if (run.status === 'error' && (current.attempts || 1) < MAX_AUTO_ATTEMPTS) {
      const issues = diagnoseRunFailure(run)
      if (issues.length) {
        this.quarantineAgents(issues)
        const notes = issues.map((issue) => `${AGENTS[issue.agentKey]?.name || issue.agentKey}：${issue.label}`)
        current.recoveredIssues = Array.from(new Set([...(current.recoveredIssues || []), ...notes]))
        current.attempts = (current.attempts || 1) + 1
        current.error = undefined
        current.finishedAt = undefined
        current.updatedAt = Date.now()
        this.persist()
        try {
          await this.startAttempt(current)
        } catch (e) {
          current.status = 'error'
          current.error = e instanceof Error ? e.message : String(e)
          current.updatedAt = Date.now()
          current.finishedAt = current.updatedAt
          if (this.activeTaskId === current.id) this.activeTaskId = null
          this.persist()
          this.emit(current)
        }
        return
      }
    }
    if (run.status === 'error' && (current.attempts || 1) > 1) {
      current.error = `${current.error || '任务执行失败'}（已自动重试 ${(current.attempts || 1) - 1} 次）`
    }
    if (this.activeTaskId === current.id) this.activeTaskId = null
    this.persist()
    this.emit(current)
  }

  private handleRunRejected(taskId: string, error: unknown): void {
    const current = this.state.tasks.find((t) => t.id === taskId)
    if (!current) return
    const message = error instanceof Error ? error.message : String(error)
    current.status = 'error'
    current.error = friendlyErrorText(message) || message
    current.updatedAt = Date.now()
    current.finishedAt = current.updatedAt
    if (this.activeTaskId === current.id) this.activeTaskId = null
    this.baselines.delete(taskId)
    this.persist()
    this.emit(current)
  }

  listGroups(): BotTaskGroup[] {
    return (this.state.groups || []).map((g) => ({ ...g }))
  }

  createGroup(rawName: string): BotTaskGroup[] {
    const name = String(rawName || '').trim().slice(0, 40)
    if (!name) throw new AppError('INVALID_INPUT', '分组名称不能为空')
    const groups = this.state.groups || (this.state.groups = [])
    if (groups.some((g) => g.name.toLowerCase() === name.toLowerCase())) throw new AppError('INVALID_INPUT', '已存在同名分组')
    if (groups.length >= 100) throw new AppError('INVALID_INPUT', '分组数量已达上限')
    const now = Date.now()
    groups.push({ id: newId('bgrp'), name, collapsed: false, createdAt: now, updatedAt: now })
    this.persist()
    return this.listGroups()
  }

  renameGroup(id: string, rawName: string): BotTaskGroup[] {
    const name = String(rawName || '').trim().slice(0, 40)
    if (!name) throw new AppError('INVALID_INPUT', '分组名称不能为空')
    const groups = this.state.groups || []
    const target = groups.find((g) => g.id === id)
    if (!target) throw new AppError('INVALID_INPUT', '分组不存在或已删除')
    if (groups.some((g) => g.id !== id && g.name.toLowerCase() === name.toLowerCase())) throw new AppError('INVALID_INPUT', '已存在同名分组')
    target.name = name
    target.updatedAt = Date.now()
    this.persist()
    return this.listGroups()
  }

  deleteGroup(id: string): BotTaskGroup[] {
    const groups = this.state.groups || (this.state.groups = [])
    const idx = groups.findIndex((g) => g.id === id)
    if (idx < 0) throw new AppError('INVALID_INPUT', '分组不存在或已删除')
    groups.splice(idx, 1)
    for (const task of this.state.tasks) {
      if (task.groupId === id) {
        delete task.groupId
        this.emit(task)
      }
    }
    this.persist()
    return this.listGroups()
  }

  setGroupCollapsed(id: string, collapsed: boolean): BotTaskGroup[] {
    const target = (this.state.groups || []).find((g) => g.id === id)
    if (!target) throw new AppError('INVALID_INPUT', '分组不存在或已删除')
    target.collapsed = !!collapsed
    target.updatedAt = Date.now()
    this.persist()
    return this.listGroups()
  }

  moveTaskToGroup(taskId: string, groupId: string | null): BotTask {
    const task = this.state.tasks.find((t) => t.id === taskId)
    if (!task) throw new AppError('INVALID_INPUT', '任务不存在或已删除')
    if (groupId) {
      if (!(this.state.groups || []).some((g) => g.id === groupId)) throw new AppError('INVALID_INPUT', '目标分组不存在或已删除')
      task.groupId = groupId
    } else {
      delete task.groupId
    }
    this.persist()
    this.emit(task)
    return cloneTask(task)
  }

  deleteTask(taskId: string): BotTask[] {
    const idx = this.state.tasks.findIndex((t) => t.id === taskId)
    if (idx < 0) return this.list()
    const task = this.state.tasks[idx]
    if (task.status === 'running') throw new AppError('BOT_BUSY', 'Bot 正在执行该任务，请先停止后再删除。')
    this.state.tasks.splice(idx, 1)
    if (this.activeTaskId === taskId) this.activeTaskId = null
    this.baselines.delete(taskId)
    this.persist()
    return this.list()
  }

  async stop(): Promise<BotTask | null> {
    this.refreshActive()
    const task = this.activeTask()
    if (!task || task.status !== 'running') return task ? cloneTask(task) : null
    if (task.runId) {
      try {
        await this.workflow.cancel(task.runId)
      } catch (e) {
        logger.warn('[bot] cancel failed', e)
      }
    }
    task.status = 'stopped'
    task.error = '已手动停止'
    task.updatedAt = Date.now()
    task.finishedAt = task.updatedAt
    this.activeTaskId = null
    this.baselines.delete(task.id)
    this.persist()
    this.emit(task)
    return cloneTask(task)
  }
}
