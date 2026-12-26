import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import type {
  ReleaseArtifactSummary,
  ReleaseHistoryResult,
  ReleasePlatform,
  ReleaseRecord,
  ReleaseRemoteRecord,
  ReleaseRepoInfo,
  ReleaseScope,
  ReleaseStartInput
} from '@shared/types'
import { AppError } from '@shared/errors'
import { IPC } from '@shared/ipc'
import { BUILTIN_RELEASE_PRODUCTS, type ReleaseProductEntry } from '@shared/release-products'
import { PROJECT_REPOSITORY, PROJECT_REPOSITORY_URL } from '@shared/project'
import { compareVersions } from './update.service'
import type { Broadcaster } from './broadcaster'
import { newId } from './notification.service'
import { logger } from '../utils/logger'
import {
  RELEASE_SCOPE_LOG_LABELS as RELEASE_SCOPE_LABEL,
  RELEASE_STAGE_LABELS as RELEASE_LABEL
} from '@shared/release-stages'

export interface ReleaseCommandResult {
  code: number
  stdout: string
  stderr: string
}

export type ReleaseCommandRunner = (
  command: string,
  args: string[],
  options: { cwd?: string; timeoutMs?: number; env?: Record<string, string> }
) => Promise<ReleaseCommandResult>

export interface ReleaseServiceOptions {
  /** 便于测试：替换 git 命令执行器 */
  runCommand?: ReleaseCommandRunner
  /** 便于测试：替换 GitHub API 访问 */
  fetchImpl?: typeof fetch
  pollIntervalMs?: number
  pollTimeoutMs?: number
  /** 可选的发布状态查询地址；未设置时直接使用公开 GitHub Releases API（可配 GITHUB_TOKEN 提升限流额度）。 */
  statusEndpoint?: string
  /** 可选的发布状态服务访问令牌（仅在配置了 statusEndpoint 时使用）。 */
  adminToken?: string
  now?: () => number
  /** 便于测试或自定义部署：替换内置产品登记表 */
  productRegistry?: ReleaseProductEntry[]
}

export type { ReleaseProductEntry } from '@shared/release-products'

interface ReleaseState {
  repoDir: string
  targetRepo: string
  records: ReleaseRecord[]
  remote: ReleaseRemoteRecord[]
  remoteFetchedAt: number
}

interface ActiveRelease {
  record: ReleaseRecord
  notes: string
  cancelled: boolean
  paused: boolean
  executing: boolean
  pausedFromMessage?: string
  resumeWaiters: Set<() => void>
  listeners: Set<(record: ReleaseRecord) => void>
  promise: Promise<ReleaseRecord>
  resolve: (record: ReleaseRecord) => void
  afterPush: boolean
  changedFiles?: string[]
}

const DEFAULT_TARGET_REPO = PROJECT_REPOSITORY
/** 旧单仓库路径（未指定 products）在提交信息 Release-Product 行使用的产品 id。 */
const DEFAULT_RELEASE_PRODUCT_ID = 'dawnstack'

/** 默认目标仓库；部署者可用 DAWNSTACK_RELEASE_REPO 覆盖。 */
function defaultTargetRepo(): string {
  return String(process.env.DAWNSTACK_RELEASE_REPO || DEFAULT_TARGET_REPO).trim() || DEFAULT_TARGET_REPO
}

/** 等待 CI 构建与上传发布资产的默认上限；大型安装包与多平台产物可能耗时较长。 */
export const DEFAULT_RELEASE_POLL_TIMEOUT_MS = 120 * 60_000

export interface GiteaActionsTarget {
  apiBase: string
  owner: string
  repo: string
}

interface GiteaTask {
  id?: number
  name?: string
  status?: string
  head_branch?: string
  workflow_id?: string
  url?: string
  created_at?: string
  updated_at?: string
  run_started_at?: string
}

/** 从 git origin 地址解析本机 Gitea 的 API 地址与仓库；解析失败返回 null（跳过 CI 失败探测）。 */
export function parseGiteaRemote(remoteUrl: string): GiteaActionsTarget | null {
  const raw = String(remoteUrl || '').trim()
  if (!raw) return null
  // 本地路径（Windows 盘符、POSIX 绝对路径、file://）不是可查询的 Gitea 仓库。
  if (/^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('/') || raw.startsWith('\\\\') || /^file:/i.test(raw)) return null
  let scheme = 'https:'
  let host = ''
  let pathname = ''
  const httpMatch = /^(https?):\/\/([^/]+)\/(.+)$/i.exec(raw)
  if (httpMatch) {
    scheme = `${httpMatch[1].toLowerCase()}:`
    host = httpMatch[2]
    pathname = httpMatch[3]
  } else {
    const ssh = /^(?:ssh:\/\/)?(?:[^@/]+@)?([^:/]+)(?::\d+)?[:\/](.+)$/.exec(raw)
    if (!ssh) return null
    host = ssh[1]
    pathname = ssh[2]
  }
  const clean = pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '')
  const parts = clean.split('/').filter(Boolean)
  if (parts.length < 2) return null
  return { apiBase: `${scheme}//${host}`, owner: parts[0], repo: parts[1] }
}
const VERSION_RE = /^\d+\.\d+\.\d+(?:[-.][0-9A-Za-z.-]+)?$/

// ---------------- 需求 1 / 需求 2：多产品与多平台解析 ----------------

/** 发布平台全集，缺省即「全平台」。 */
export const RELEASE_PLATFORM_KEYS: ReleasePlatform[] = ['windows', 'macos']

const RELEASE_PLATFORM_ALIASES: Record<string, ReleasePlatform> = {
  windows: 'windows',
  win: 'windows',
  win32: 'windows',
  win64: 'windows',
  exe: 'windows',
  nsis: 'windows',
  macos: 'macos',
  mac: 'macos',
  darwin: 'macos',
  osx: 'macos',
  dmg: 'macos'
}

/**
 * 多平台归一化（数组或逗号分隔字符串、trim、小写、去重）；缺省/空值按「全平台」处理，
 * 非法值抛 INVALID_INPUT。
 */
export function resolvePlatforms(input?: ReleasePlatform[] | string[] | string | null): ReleasePlatform[] {
  if (input === undefined || input === null || input === '') return [...RELEASE_PLATFORM_KEYS]
  const rawList: unknown[] = Array.isArray(input) ? (input as unknown[]) : String(input).split(',')
  const result: ReleasePlatform[] = []
  for (const item of rawList) {
    const text = String(item === undefined || item === null ? '' : item).trim()
    if (!text) continue
    const key = RELEASE_PLATFORM_ALIASES[text.toLowerCase()]
    if (!key) throw new AppError('INVALID_INPUT', `不支持的发布平台：${text}（可选值：windows / macos）`)
    if (!result.includes(key)) result.push(key)
  }
  return result.length ? result : [...RELEASE_PLATFORM_KEYS]
}

/** 返回公开版内置的发布产品元数据。 */
export function listReleaseProducts(): ReleaseProductEntry[] {
  return BUILTIN_RELEASE_PRODUCTS.map((product) => ({
    ...product,
    releaseCommand: [...(product.releaseCommand || [])],
    downloadMatch: [...product.downloadMatch]
  }))
}

/**
 * 同一仓库 + 同一资产前缀的重复条目只按首次出现的条目发布，避免同一产品被发布两次；
 * 同仓库但资产前缀不同的产品（各自独立的安装包）仍分别发布。
 */
function dedupeByRepo(entries: ReleaseProductEntry[]): ReleaseProductEntry[] {
  const seen = new Set<string>()
  const result: ReleaseProductEntry[] = []
  for (const entry of entries) {
    const repo = path.resolve(entry.repoDir || '')
    const key = `${process.platform === 'win32' ? repo.toLowerCase() : repo}|${(entry.assetPrefix || '').toLowerCase()}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push(entry)
  }
  return result
}

function escapeRegExp(value: string): string {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 需求 1：归一化产品 id 列表（去空、去重，保持传入顺序）。空值返回空数组。 */
export function normalizeProductIds(input?: string[] | string | null): string[] {
  if (input === undefined || input === null) return []
  const rawList: unknown[] = Array.isArray(input) ? (input as unknown[]) : String(input).split(',')
  const result: string[] = []
  for (const item of rawList) {
    const text = String(item === undefined || item === null ? '' : item).trim()
    if (!text) continue
    if (!result.includes(text)) result.push(text)
  }
  return result
}

/** 产品 id → 源码目录的显式映射项（多工程源码目录发布）。 */
export interface ReleaseProductRepo {
  productId?: string
  repoDir: string
}

/**
 * 归一化多工程源码目录：去空、转绝对路径、按平台大小写规则去重（保持传入顺序）。
 * 缺省（未传或空数组）返回空数组，调用方据此走旧的 `repoDir` 单目录路径。
 */
export function normalizeRepoDirs(input?: unknown): string[] {
  const list: unknown[] = Array.isArray(input) ? input : []
  const result: string[] = []
  const seen = new Set<string>()
  for (const item of list) {
    const text = String(item === undefined || item === null ? '' : item).trim()
    if (!text) continue
    const abs = path.resolve(text)
    const key = process.platform === 'win32' ? abs.toLowerCase() : abs
    if (seen.has(key)) continue
    seen.add(key)
    result.push(abs)
  }
  return result
}

/** 归一化产品与源码目录的显式映射（丢弃空目录，目录转绝对路径）。 */
export function normalizeProductRepos(input?: unknown): ReleaseProductRepo[] {
  const list: unknown[] = Array.isArray(input) ? input : []
  const result: ReleaseProductRepo[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const raw = item as { productId?: unknown; repoDir?: unknown }
    const text = String(raw.repoDir === undefined || raw.repoDir === null ? '' : raw.repoDir).trim()
    if (!text) continue
    const productId = String(raw.productId === undefined || raw.productId === null ? '' : raw.productId).trim()
    result.push(productId ? { productId, repoDir: path.resolve(text) } : { repoDir: path.resolve(text) })
  }
  return result
}

/**
 * 多工程源码目录解析结果。
 * 缺省语义：`used=false` 时全部沿用旧的 `repoDir` 单目录路径，行为与改造前完全一致。
 */
interface ReleaseRepoPlan {
  used: boolean
  /** 旧单目录路径最终使用的仓库（未使用新字段时为 undefined，保持原样） */
  singleRepoDir?: string
  /** 归一化后的全部源码目录（按使用顺序去重） */
  repoDirs: string[]
  /** 产品 id → 源码目录 */
  byProduct: Map<string, string>
  /** 产品 id 与源码目录的映射列表（按 products 顺序，供记录落盘与历史还原） */
  productRepos: ReleaseProductRepo[]
}

/** 把多工程源码目录信息落到发布记录上（未使用多目录时什么都不写，旧记录结构不变）。 */
function stampRepoPlan(record: ReleaseRecord, plan?: ReleaseRepoPlan): void {
  if (!plan?.used) return
  if (plan.repoDirs.length > 0) record.repoDirs = [...plan.repoDirs]
  if (plan.productRepos.length > 0) record.productRepos = plan.productRepos.map((item) => ({ ...item }))
}

/** 校验目录可用性：非法/缺失目录直接给出明确的 INVALID_INPUT 提示。 */
function assertRepoDirUsable(dir: string): string {
  let stat: fs.Stats | null = null
  try {
    stat = fs.statSync(dir)
  } catch {
    stat = null
  }
  if (!stat) throw new AppError('INVALID_INPUT', `源码目录不存在：${dir}`)
  if (!stat.isDirectory()) throw new AppError('INVALID_INPUT', `所选源码路径不是目录：${dir}`)
  return dir
}

/**
 * 解析多工程源码目录选择：
 * - 未传 `repoDirs` / `productRepos`：`used=false`，沿用旧 `repoDir` 单目录路径；
 * - 传了 `productRepos`：按产品 id 显式映射（优先级最高）；
 * - 传了 `repoDirs`：只有一个目录时用于全部未显式映射的产品；多个目录时按 `products` 顺序一一对应；
 * - 未选择产品的单目录发布：取 `repoDirs[0]`（`repoDir` 显式传入时仍优先用 `repoDir`）。
 */
function resolveRepoPlan(input: ReleaseStartInput, productIds: string[]): ReleaseRepoPlan {
  const repoDirs = normalizeRepoDirs(input.repoDirs)
  const productRepos = normalizeProductRepos(input.productRepos)
  const used = repoDirs.length > 0 || productRepos.length > 0
  const byProduct = new Map<string, string>()
  const plan: ReleaseRepoPlan = { used, repoDirs: [], byProduct, productRepos: [] }
  if (!used) return plan

  for (const dir of [...repoDirs, ...productRepos.map((p) => p.repoDir)]) assertRepoDirUsable(dir)

  if (productIds.length === 0) {
    if (productRepos.length > 0) {
      throw new AppError('INVALID_INPUT', '已指定产品与源码目录映射（productRepos），但未选择需要发布的产品')
    }
    if (repoDirs.length > 1) {
      throw new AppError('INVALID_INPUT', `选择了 ${repoDirs.length} 个工程源码目录，请同时选择需要发布的产品`)
    }
    const single = repoDirs[0]
    if (single) {
      plan.singleRepoDir = single
      plan.repoDirs = [single]
    }
    return plan
  }


  for (const item of productRepos) {
    if (!item.productId) {
      throw new AppError('INVALID_INPUT', 'productRepos 中的每一项都需要提供 productId，无法确定对应的产品')
    }
    if (!productIds.includes(item.productId)) {
      throw new AppError('INVALID_INPUT', `productRepos 中的产品 ${item.productId} 不在本次发布的产品列表中`)
    }
    const existed = byProduct.get(item.productId)
    if (existed && (process.platform === 'win32' ? existed.toLowerCase() !== item.repoDir.toLowerCase() : existed !== item.repoDir)) {
      throw new AppError('INVALID_INPUT', `产品 ${item.productId} 同时指定了多个源码目录：${existed} / ${item.repoDir}`)
    }
    byProduct.set(item.productId, item.repoDir)
  }

  const pending = productIds.filter((id) => !byProduct.has(id))
  if (pending.length > 0) {
    if (repoDirs.length === 1) {
      for (const id of pending) byProduct.set(id, repoDirs[0])
    } else if (repoDirs.length === productIds.length) {
      productIds.forEach((id, i) => {
        if (!byProduct.has(id)) byProduct.set(id, repoDirs[i])
      })
    } else if (repoDirs.length === 0) {
      // 只给了 productRepos：未映射的产品回退到登记表默认仓库
    } else {
      throw new AppError(
        'INVALID_INPUT',
        `选择了 ${repoDirs.length} 个工程源码目录，但仍有 ${pending.length} 个产品未指定目录（${pending.join('、')}）；请用 repoDirs 按产品顺序一一对应，或用 productRepos 显式映射`
      )
    }
  }

  const dirs: string[] = []
  const seen = new Set<string>()
  for (const id of productIds) {
    const dir = byProduct.get(id)
    if (!dir) continue
    const key = process.platform === 'win32' ? dir.toLowerCase() : dir
    if (seen.has(key)) continue
    seen.add(key)
    dirs.push(dir)
  }
  plan.repoDirs = dirs
  plan.productRepos = productIds
    .map((id) => ({ productId: id, repoDir: byProduct.get(id) || '' }))
    .filter((item) => !!item.repoDir)
  return plan
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function stripV(value: string): string {
  return String(value || '').trim().replace(/^v/i, '')
}

/** 发布日志可能包含带凭据的 Git 远端 URL，返回给界面前统一脱敏。 */
function redactSecrets(text: string): string {
  return String(text || '')
    .replace(/(https?:\/\/)[^@\s/]+@/gi, '$1***@')
    .replace(/\b(gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,})\b/g, '$1***')
}

function nextPatch(version: string): string {
  const parts = stripV(version).split(/[+-]/)[0].split('.').map((x) => Number.parseInt(x, 10) || 0)
  while (parts.length < 3) parts.push(0)
  return `${parts[0]}.${parts[1]}.${parts[2] + 1}`
}

function repoFromPackageUrl(url: string): string {
  const m = /github\.com[/:]([^/]+)\/([^/#?]+?)(?:\.git)?\/?$/i.exec(String(url || '').trim())
  return m ? `${m[1]}/${m[2].replace(/\.git$/i, '')}` : ''
}

function defaultRunner(): ReleaseCommandRunner {
  return (command, args, options) =>
    new Promise((resolve) => {
      execFile(
        command,
        args,
        {
          cwd: options.cwd,
          timeout: options.timeoutMs || 120_000,
          windowsHide: true,
          encoding: 'utf8',
          maxBuffer: 16 * 1024 * 1024,
          env: { ...process.env, ...(options.env || {}) }
        },
        (error, stdout, stderr) => {
          const code = error && typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === 'number'
            ? Number((error as unknown as { code: number }).code)
            : error
              ? 1
              : 0
          resolve({ code, stdout: String(stdout || ''), stderr: String(stderr || error?.message || '') })
        }
      )
    })
}

/**
 * 发布版本服务：把 dawnstack-release skill 的流程做成应用内可运行的节点能力。
 * 负责仓库检查、版本/说明准备、提交推送 main 与标签，并轮询发布服务确认资产已完整上传。
 */
export class ReleaseService {
  private readonly file: string
  private state: ReleaseState
  private readonly active = new Map<string, ActiveRelease>()
  private readonly cmd: ReleaseCommandRunner
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number
  private readonly pollIntervalMs: number
  private readonly pollTimeoutMs: number
  private readonly statusEndpoint: string
  private readonly adminToken: string
  /** 产品登记表（公开版内置 Dawnstack，可在测试或部署时注入） */
  private readonly products: ReleaseProductEntry[]
  /** 需求 1：进行中的产品批次（batchId → 批次内串行结果），便于外部等待整批完成 */
  private readonly batches = new Map<string, Promise<ReleaseRecord[]>>()
  /** 需求 1：批次级进度监听（run() 的 onProgress 需要收到批内每条记录） */
  private readonly batchListeners = new Map<string, Set<(record: ReleaseRecord) => void>>()

  constructor(
    dataDir: string,
    private readonly bus: Broadcaster,
    options: ReleaseServiceOptions = {}
  ) {
    this.file = path.join(dataDir, 'release-runs.json')
    this.cmd = options.runCommand || defaultRunner()
    this.fetchImpl = options.fetchImpl || fetch
    this.now = options.now || (() => Date.now())
    this.pollIntervalMs = options.pollIntervalMs ?? 6000
    this.pollTimeoutMs = options.pollTimeoutMs ?? DEFAULT_RELEASE_POLL_TIMEOUT_MS
    this.statusEndpoint = String(options.statusEndpoint || process.env.DAWNSTACK_RELEASE_STATUS_URL || '').trim()
    this.adminToken = String(options.adminToken || process.env.DAWNSTACK_DOWNLOAD_ADMIN_TOKEN || '').trim()
    this.products = options.productRegistry || listReleaseProducts()
    this.state = this.load()
    let changed = false
    for (const record of this.state.records) {
      // 旧版本会把应用退出时的运行任务改成 interrupted；升级后这类任务应自动续传，
      // 而不是永久停在“已中断”。用户主动取消的记录不会被迁移。
      if (record.status === 'interrupted' && /应用退出导致发布任务中断/.test(`${record.message || ''}\n${record.error || ''}`)) {
        record.status = 'running'
        record.error = undefined
        record.finishedAt = undefined
        if (record.afterPush === undefined) record.afterPush = record.progress >= 50 || ['ci', 'publish', 'verify'].includes(record.stage)
        changed = true
      }
      if (record.status === 'running') {
        // 旧版本记录可能缺少续传上下文；按已到达阶段推断。
        if (record.afterPush === undefined) record.afterPush = ['ci', 'publish', 'verify'].includes(record.stage)
        this.addLog(record, 'info', '应用重新启动，发布任务将自动续传')
        changed = true
      }
    }
    if (changed) this.persist()
    // 应用退出/重新登录后，自动接上未完成的发布任务（暂停中的任务保持暂停，等待用户点击继续）。
    void this.resumePending()
  }

  private defaultState(): ReleaseState {
    return {
      repoDir: '',
      targetRepo: defaultTargetRepo(),
      records: [],
      remote: [],
      remoteFetchedAt: 0
    }
  }

  private makeActive(record: ReleaseRecord): ActiveRelease {
    let resolvePromise!: (record: ReleaseRecord) => void
    const promise = new Promise<ReleaseRecord>((resolve) => {
      resolvePromise = resolve
    })
    return {
      record,
      notes: record.releaseNotes || '',
      cancelled: false,
      paused: record.status === 'paused',
      executing: false,
      resumeWaiters: new Set(),
      listeners: new Set(),
      promise,
      resolve: resolvePromise,
      afterPush: !!record.afterPush,
      changedFiles: record.changedFiles
    }
  }

  /** 应用重启/重新登录后接上未完成的发布任务。 */
  private async resumePending(): Promise<void> {
    for (const record of this.state.records) {
      if ((record.status === 'running' || record.status === 'paused') && !this.active.has(record.id)) {
        void this.resumeRecord(record.id)
      }
    }
  }

  private async resumeRecord(id: string): Promise<void> {
    const record = this.state.records.find((r) => r.id === id)
    if (!record || (record.status !== 'running' && record.status !== 'paused')) return
    let active = this.active.get(id)
    if (!active) {
      active = this.makeActive(record)
      this.active.set(id, active)
      this.emit(record)
    }
    if (active.paused) return
    try {
      const info = await this.inspect(record.repoDir, record.version)
      await this.execute(active, info)
    } catch (e) {
      if (this.active.get(id) === active) {
        const msg = redactSecrets(e instanceof Error ? e.message : String(e))
        record.status = 'error'
        record.stage = 'failed'
        record.message = `发布失败：${msg}`
        record.error = msg
        record.finishedAt = this.now()
        this.addLog(record, 'error', msg)
        this.persist()
        this.emit(record)
        this.active.delete(id)
        active.resolve(clone(record))
      }
    }
  }

  private load(): ReleaseState {
    try {
      if (!fs.existsSync(this.file)) return this.defaultState()
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<ReleaseState>
      if (!raw || typeof raw !== 'object') return this.defaultState()
      return {
        repoDir: typeof raw.repoDir === 'string' ? raw.repoDir : '',
        targetRepo: typeof raw.targetRepo === 'string' && raw.targetRepo ? raw.targetRepo : defaultTargetRepo(),
        records: Array.isArray(raw.records) ? raw.records.slice(0, 40) : [],
        remote: Array.isArray(raw.remote) ? raw.remote.slice(0, 60) : [],
        remoteFetchedAt: Number(raw.remoteFetchedAt) || 0
      }
    } catch (e) {
      logger.warn('[release] load state failed', e)
      return this.defaultState()
    }
  }

  private persist(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      fs.writeFileSync(this.file, JSON.stringify(this.state, null, 2), 'utf8')
    } catch (e) {
      logger.warn('[release] persist state failed', e)
    }
  }

  private async git(repoDir: string, args: string[], timeoutMs = 120_000): Promise<ReleaseCommandResult> {
    return this.cmd('git', args, { cwd: repoDir, timeoutMs })
  }

  private async gitText(repoDir: string, args: string[], timeoutMs?: number): Promise<string> {
    const res = await this.git(repoDir, args, timeoutMs)
    return res.code === 0 ? res.stdout.trim() : ''
  }

  private recordsClone(): ReleaseRecord[] {
    return this.state.records.map((r) => clone(r))
  }

  records(): ReleaseRecord[] {
    return this.recordsClone()
  }

  activeRecord(): ReleaseRecord | null {
    for (const item of this.active.values()) return clone(item.record)
    const current = this.state.records.find((r) => r.status === 'running' || r.status === 'paused')
    return current ? clone(current) : null
  }

  private emit(record: ReleaseRecord): void {
    const snapshot = clone(record)
    this.bus.emit(IPC.evtReleaseProgress, snapshot)
    const active = this.active.get(record.id)
    if (active) {
      for (const listener of active.listeners) {
        try {
          listener(clone(record))
        } catch {
          // 忽略单个监听器异常
        }
      }
    }
  }

  private addLog(record: ReleaseRecord, level: 'info' | 'warn' | 'error', text: string): void {
    record.logs.push({ at: this.now(), level, text: redactSecrets(String(text)).slice(0, 1000) })
    if (record.logs.length > 240) record.logs = record.logs.slice(-240)
  }

  private setProgress(record: ReleaseRecord, stage: string, progress: number, message: string): void {
    record.stage = stage
    record.progress = Math.max(0, Math.min(100, Math.round(progress)))
    record.message = message
    this.addLog(record, 'info', `${RELEASE_LABEL[stage] || stage}：${message}`)
    this.persist()
    this.emit(record)
  }

  /** 检查 Git 仓库状态，计算推荐版本并给出发布前检查结果。 */
  async inspect(rawRepoDir?: string, version?: string): Promise<ReleaseRepoInfo> {
    const input = String(rawRepoDir ?? this.state.repoDir ?? process.env.DAWNSTACK_RELEASE_REPO_DIR ?? process.cwd()).trim()
    let repoDir = input ? path.resolve(input) : path.resolve(process.cwd())
    const empty: ReleaseRepoInfo = {
      repoDir,
      isGit: false,
      branch: '',
      headShort: '',
      remoteUrl: '',
      targetRepo: this.state.targetRepo || defaultTargetRepo(),
      packageVersion: '',
      latestTag: '',
      suggestedVersion: '',
      dirtyCount: 0,
      requiredFilesOk: false,
      problems: [],
      existingNotes: '',
      suggestedNotes: '',
      runnerHint: ''
    }
    if (!fs.existsSync(repoDir)) {
      empty.problems.push(`目录不存在：${repoDir}`)
      return empty
    }
    const top = await this.gitText(repoDir, ['rev-parse', '--show-toplevel'])
    if (!top) {
      empty.problems.push('所选目录不是 Git 工作区')
      return empty
    }
    repoDir = path.resolve(top)
    const [branch, headShort, statusText, remoteUrl, tagList] = await Promise.all([
      this.gitText(repoDir, ['rev-parse', '--abbrev-ref', 'HEAD']),
      this.gitText(repoDir, ['rev-parse', '--short', 'HEAD']),
      this.gitText(repoDir, ['status', '--porcelain']),
      this.gitText(repoDir, ['remote', 'get-url', 'origin']),
      this.gitText(repoDir, ['tag', '--list', 'v*', '--sort=-v:refname'])
    ])
    const latestTag = tagList.split(/\r?\n/).map((x) => x.trim()).find((x) => /^v\d+\.\d+\.\d+/.test(x)) || ''
    let packageVersion = ''
    let targetRepo = this.state.targetRepo || defaultTargetRepo()
    const problems: string[] = []
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(repoDir, 'code', 'package.json'), 'utf8')) as {
        version?: string
        repository?: { url?: string }
      }
      packageVersion = stripV(String(pkg.version || ''))
      const parsedRepo = repoFromPackageUrl(String(pkg.repository?.url || ''))
      if (parsedRepo) targetRepo = parsedRepo
    } catch {
      problems.push('无法读取 code/package.json（缺少版本号或文件不存在）')
    }
    const requiredFiles = [
      ['code/package.json', '客户端版本文件'],
      ['scripts/bump-version.cjs', '版本脚本'],
      ['scripts/package-windows.cjs', 'Windows 打包脚本'],
      ['scripts/package-macos.cjs', 'macOS 打包脚本'],
      ['scripts/publish-github-release.cjs', '发布上传脚本'],
      ['.gitea/workflows/release.yml', 'Windows 发布流水线'],
      ['.gitea/workflows/release-macos.yml', 'macOS 发布流水线'],
      ['ci/update-baselines/v1.0.18-macos.json', 'macOS 增量基线']
    ] as const
    for (const [rel, label] of requiredFiles) {
      if (!fs.existsSync(path.join(repoDir, rel))) problems.push(`缺少${label}：${rel}`)
    }
    const dirtyCount = statusText.split(/\r?\n/).filter((x) => x.trim()).length
    if (dirtyCount > 0) problems.push(`工作区有 ${dirtyCount} 个未提交的改动`)
    if (branch && branch !== 'main') problems.push(`当前分支为 ${branch}，请切换到 main 分支后再发布`)
    if (!remoteUrl) problems.push('未配置 origin 远程仓库')
    let base = packageVersion || stripV(latestTag)
    if (latestTag && compareVersions(stripV(latestTag), base) > 0) base = stripV(latestTag)
    const suggestedVersion = base ? (tagList.split(/\r?\n/).map((x) => x.trim()).includes(`v${base}`) ? nextPatch(base) : base) : ''
    const wantVersion = stripV(version || suggestedVersion)
    let existingNotes = ''
    if (wantVersion) {
      const notesPath = path.join(repoDir, 'docs', 'release-notes', `v${wantVersion}.txt`)
      try {
        if (fs.existsSync(notesPath)) existingNotes = fs.readFileSync(notesPath, 'utf8')
      } catch {
        existingNotes = ''
      }
    }
    let suggestedNotes = existingNotes
    if (!suggestedNotes && wantVersion) {
      const logText = await this.gitText(repoDir, ['log', '-12', '--pretty=format:%s'])
      const commits = logText
        .split(/\r?\n/)
        .map((x) => x.trim())
        .filter(Boolean)
        .map((x) => `- ${x}`)
      suggestedNotes = [
        `Dawnstack v${wantVersion} 发布说明`,
        '',
        '更新内容',
        ...(commits.length ? commits : ['- 修复已知问题并改进使用体验']),
        '',
        '升级说明',
        `- 上一版本：${packageVersion || '未知'}`,
        `- 项目主页：${PROJECT_REPOSITORY_URL}`,
        `- 发布页：${PROJECT_REPOSITORY_URL}/releases`
      ].join('\n')
    }
    const runner = path.join(repoDir, 'build', 'gitea-runner', 'act_runner.exe')
    const runnerHint = fs.existsSync(runner)
      ? `已发现本机发布 Runner：${runner}（发布期间需保持在线）`
      : '未检测到本机 build/gitea-runner Runner；请确认远程发布服务可以处理 v* 标签'
    const isGit = true
    const info: ReleaseRepoInfo = {
      repoDir,
      isGit,
      branch,
      headShort,
      remoteUrl: redactSecrets(remoteUrl),
      targetRepo,
      packageVersion,
      latestTag,
      suggestedVersion,
      dirtyCount,
      requiredFilesOk: problems.length === 0,
      problems,
      existingNotes,
      suggestedNotes,
      runnerHint
    }
    this.state.repoDir = repoDir
    this.state.targetRepo = targetRepo
    this.persist()
    return info
  }

  /**
   * 启动发布任务；立即返回记录，实际进度通过 evtReleaseProgress 推送。
   * 需求 1：`products` 缺省（未传或空数组）走原有单产品单仓库路径；传入产品 id 时建立批次并批内串行发布。
   */
  async start(input: ReleaseStartInput): Promise<ReleaseRecord> {
    if (this.activeRecord()) throw new AppError('INVALID_INPUT', '已有发布任务正在进行，请等待完成')
    // 需求 2：先归一化平台，非法值直接抛 INVALID_INPUT（批次与单产品路径共用）。
    const platforms = resolvePlatforms(input.platforms)
    const explicitPlatforms = input.platforms !== undefined && input.platforms !== null
    const productIds = normalizeProductIds(input.products)
    // 多工程源码目录：缺省（未传 repoDirs/productRepos）时 plan.used=false，后续完全走旧的 repoDir 单目录路径。
    const plan = resolveRepoPlan(input, productIds)
    if (productIds.length === 0) {
      return this.startOne(input, { platforms, explicitPlatforms, repoDir: plan.singleRepoDir, plan })
    }
    const entries = dedupeByRepo(productIds.map((id) => this.requireProduct(id, plan.byProduct.get(id))))
    return this.startBatch(entries, input, platforms, explicitPlatforms, plan)
  }

  /**
   * 需求 1：按产品登记表解析发布仓库。
   * 未登记或未配置 repoDir 属配置错误，直接抛 INVALID_INPUT；
   * 目录不存在等可用性问题由 startOne 的仓库检查给出明确错误，从而遵循 stopOnError 策略。
   */
  private requireProduct(productId: string, repoDirOverride?: string): ReleaseProductEntry {
    const entry = this.products.find((p) => p.id === productId)
    if (!entry) {
      throw new AppError('INVALID_INPUT', `未在内置产品登记表中找到产品：${productId}`)
    }
    // 多工程源码目录：入参显式指定的目录优先于登记表默认 repoDir（已由 resolveRepoPlan 校验存在性与合法性）。
    if (repoDirOverride) return repoDirOverride === entry.repoDir ? entry : { ...entry, repoDir: repoDirOverride }
    if (!entry.repoDir) {
      throw new AppError('INVALID_INPUT', `产品 ${productId} 未在登记表中配置 repoDir，无法定位发布仓库`)
    }
    return entry
  }

  /** 需求 1：多产品批次——建立 batchId、逐产品建立记录、批内串行执行，按 stopOnError 处理失败。 */
  private async startBatch(
    entries: ReleaseProductEntry[],
    input: ReleaseStartInput,
    platforms: ReleasePlatform[],
    explicitPlatforms: boolean,
    plan?: ReleaseRepoPlan
  ): Promise<ReleaseRecord> {
    // 多产品批次一旦开始首个产品就会被真实推送；先在启动任何产品之前拦截后续产品的已知不兼容配置。
    const batchScope: ReleaseScope = input.scope === 'full' || input.scope === 'incremental' ? input.scope : 'both'
    for (const entry of entries) {
      if (entry.releaseDriver !== 'native') continue
      if (explicitPlatforms && platforms.length < RELEASE_PLATFORM_KEYS.length) {
        throw new AppError('INVALID_INPUT', `产品 ${entry.name || entry.id} 的原生发布器会构建其全部官方平台，暂不支持只发布所选平台；请全选平台或取消该产品后再发布`)
      }
      if (batchScope !== 'both') {
        throw new AppError('INVALID_INPUT', `产品 ${entry.name || entry.id} 的原生发布器暂不支持仅全量/仅增量；请选择「全部发布」或取消该产品后再发布`)
      }
    }
    const batchId = newId('batch')
    // 需求 1 / R-8：stopOnError 默认 true（fail-fast），只有显式传 false 才继续后续产品。
    const stopOnError = input.stopOnError !== false
    let first: ReleaseRecord
    let firstFailure: ReleaseRecord | null = null
    try {
      first = await this.startOne(input, { platforms, explicitPlatforms, product: entries[0], batchId, plan })
    } catch (e) {
      const msg = redactSecrets(e instanceof Error ? e.message : String(e))
      // 首个产品无法启动：fail-fast 时整批终止；stopOnError=false 时记录错误并继续后续产品。
      const firstEntry = entries[0]
      if (stopOnError) {
        firstFailure = this.pushFailedRecord(firstEntry, input, platforms, batchId, msg, plan)
        for (const entry of entries.slice(1)) {
          this.pushCancelledRecord(
            entry,
            input,
            platforms,
            batchId,
            `批次已终止：首个产品（${firstEntry.name || firstEntry.id}）发布未启动：${msg}`,
            plan
          )
        }
        throw e
      }
      firstFailure = this.pushFailedRecord(firstEntry, input, platforms, batchId, msg, plan)
      first = firstFailure
    }
    const rest = entries.slice(1)
    const batchPromise = (async (): Promise<ReleaseRecord[]> => {
      const results: ReleaseRecord[] = [firstFailure ? clone(firstFailure) : await this.waitFor(first.id)]
      for (const entry of rest) {
        const previous = results[results.length - 1]
        if (stopOnError && previous.status !== 'success') {
          results.push(
            this.pushCancelledRecord(
              entry,
              input,
              platforms,
              batchId,
              `批次已终止：前一个产品（${previous.productName || previous.productId || previous.repoDir}）状态为 ${previous.status}，stopOnError=true`,
              plan
            )
          )
          continue
        }
        if (!stopOnError && previous.status !== 'success') {
          logger.warn('[release] batch continues after failure', batchId, previous.id)
        }
        try {
          // 批内串行：startOne 不检查 activeRecord()/并发判定，因此不会被误判为「已有发布进行中」。
          const started = await this.startOne(input, { platforms, explicitPlatforms, product: entry, batchId, plan })
          results.push(await this.waitFor(started.id))
        } catch (e) {
          const msg = redactSecrets(e instanceof Error ? e.message : String(e))
          results.push(this.pushFailedRecord(entry, input, platforms, batchId, msg, plan))
        }
      }
      return results
    })()
    this.batches.set(batchId, batchPromise)
    void batchPromise
      .catch((e) => logger.warn('[release] unexpected batch error', e))
      .finally(() => this.batches.delete(batchId))
    return clone(first)
  }

  /** 需求 1：批次内未执行产品记录为已取消，并写入日志便于区分产品。 */
  private pushCancelledRecord(
    entry: ReleaseProductEntry,
    input: ReleaseStartInput,
    platforms: ReleasePlatform[],
    batchId: string,
    reason: string,
    plan?: ReleaseRepoPlan
  ): ReleaseRecord {
    const record = this.buildPlaceholderRecord(entry, input, platforms, batchId, 'cancelled', plan)
    record.message = `已取消发布：${reason}`
    record.error = reason
    this.addLog(record, 'error', `[${entry.name || entry.id}] 批次取消：${reason}`)
    this.state.records.unshift(record)
    this.state.records = this.state.records.slice(0, 40)
    this.persist()
    this.emit(record)
    return record
  }

  /** 需求 1：批次内某个产品启动/执行失败时记录错误（stopOnError=false 时继续后续产品）。 */
  private pushFailedRecord(
    entry: ReleaseProductEntry,
    input: ReleaseStartInput,
    platforms: ReleasePlatform[],
    batchId: string,
    msg: string,
    plan?: ReleaseRepoPlan
  ): ReleaseRecord {
    const record = this.buildPlaceholderRecord(entry, input, platforms, batchId, 'error', plan)
    record.stage = 'failed'
    record.message = `发布失败：${msg}`
    record.error = msg
    record.finishedAt = this.now()
    this.addLog(record, 'error', `[${entry.name || entry.id}] 发布失败：${msg}`)
    this.state.records.unshift(record)
    this.state.records = this.state.records.slice(0, 40)
    this.persist()
    this.emit(record)
    return record
  }

  /** 构造一条未真正执行过的批次记录（用于取消/启动失败），带上产品与批次标识。 */
  private buildPlaceholderRecord(
    entry: ReleaseProductEntry,
    input: ReleaseStartInput,
    platforms: ReleasePlatform[],
    batchId: string,
    status: ReleaseRecord['status'],
    plan?: ReleaseRepoPlan
  ): ReleaseRecord {
    const scope: ReleaseScope = input.scope === 'full' || input.scope === 'incremental' ? input.scope : 'both'
    const version = stripV(String(input.version || entry.version || ''))
    const placeholder: ReleaseRecord = {
      id: newId('rel'),
      version,
      tag: version ? `v${version}` : '',
      repoDir: entry.repoDir,
      branch: 'main',
      targetRepo: this.state.targetRepo || defaultTargetRepo(),
      scope,
      status,
      stage: status === 'cancelled' ? 'failed' : 'prepare',
      progress: 0,
      message: '',
      logs: [],
      startedAt: this.now(),
      finishedAt: this.now(),
      source: input.source || 'page',
      productId: entry.id,
      productName: entry.name || entry.id,
      batchId,
      platforms
    }
    stampRepoPlan(placeholder, plan)
    return placeholder
  }

  /**
   * 单个产品（或旧路径的当前仓库）的实际启动逻辑；不检查并发判定，
   * 批次内串行调用时不会被 activeRecord() 误判为「已有发布进行中」。
   */
  private async startOne(
    input: ReleaseStartInput,
    meta: {
      platforms: ReleasePlatform[]
      explicitPlatforms: boolean
      product?: ReleaseProductEntry
      batchId?: string
      /** 多工程源码目录解析结果；缺省/未使用多目录时保持旧单目录路径 */
      plan?: ReleaseRepoPlan
      /** 单产品旧路径下由多目录字段解析出的唯一目录（等价 repoDir） */
      repoDir?: string
    }
  ): Promise<ReleaseRecord> {
    if (meta.product && meta.product.releaseDriver === 'native') return this.startNative(input, { ...meta, product: meta.product })
    const scope: ReleaseScope = input.scope === 'full' || input.scope === 'incremental' ? input.scope : 'both'
    // 需求 1：多产品发布时版本/标签/提交/资产校验都走该产品自己的仓库。
    // 多工程源码目录：产品条目上的 repoDir 已由 requireProduct 用入参映射覆盖，旧路径仍回退 input.repoDir。
    const repoDir = meta.product ? meta.product.repoDir : (meta.repoDir || input.repoDir)
    const rawVersion = stripV(String(input.version || meta.product?.version || ''))
    const info = await this.inspect(repoDir, rawVersion)
    const version = rawVersion || info.suggestedVersion
    if (!VERSION_RE.test(version)) throw new AppError('INVALID_INPUT', '版本号格式无效，应为 X.Y.Z')
    if (!info.isGit) throw new AppError('INVALID_INPUT', info.problems[0] || '所选目录不是 Git 工作区')
    if (info.dirtyCount > 0) throw new AppError('INVALID_INPUT', `Git 工作区有 ${info.dirtyCount} 个未提交改动，请先提交或暂存后再发布`)
    if (info.branch !== 'main') throw new AppError('INVALID_INPUT', `当前分支为 ${info.branch || '未知'}，发布版本必须在 main 分支`)
    if (!info.targetRepo) throw new AppError('INVALID_INPUT', '未找到发布目标仓库（请检查 code/package.json 的 repository.url）')
    const missing = info.problems.filter((p) => p.includes('缺少') || p.includes('无法读取') || p.includes('未配置 origin'))
    if (missing.length) throw new AppError('INVALID_INPUT', `发布前检查未通过：${missing.join('；')}`)
    if (compareVersions(version, info.packageVersion) < 0) {
      throw new AppError('INVALID_INPUT', `目标版本 v${version} 低于当前 package.json 的 v${info.packageVersion}`)
    }
    const existingTags = await this.gitText(info.repoDir, ['tag', '--list', `v${version}`])
    if (existingTags.split(/\r?\n/).includes(`v${version}`)) {
      throw new AppError('INVALID_INPUT', `标签 v${version} 已存在，请填写新的版本号`)
    }
    const noteText = String(input.notes || '').trim()
    const finalNotes = noteText || info.existingNotes.trim() || info.suggestedNotes.trim()
    if (!finalNotes) throw new AppError('INVALID_INPUT', '无法生成发布说明，请填写发布说明或准备 docs/release-notes 文件')
    if (input.scope !== undefined && !['full', 'incremental', 'both'].includes(input.scope)) {
      throw new AppError('INVALID_INPUT', '发布范围无效')
    }
    const now = this.now()
    const record: ReleaseRecord = {
      id: newId('rel'),
      version,
      tag: `v${version}`,
      repoDir: info.repoDir,
      branch: info.branch,
      targetRepo: info.targetRepo,
      scope,
      status: 'running',
      stage: 'prepare',
      progress: 3,
      message: `准备发布 v${version}（${RELEASE_SCOPE_LABEL[scope]}）`,
      logs: [],
      startedAt: now,
      source: input.source || 'page',
      releaseNotes: finalNotes
    }
    // 需求 1：只有多产品/显式指定时才写产品与批次字段，旧记录结构保持不变。
    if (meta.product) {
      record.productId = meta.product.id
      record.productName = meta.product.name || meta.product.id
    }
    if (meta.batchId) record.batchId = meta.batchId
    // 需求 2：显式传入平台才落到记录上，旧路径记录结构与旧版本一致（缺省视为全平台）。
    if (meta.explicitPlatforms) record.platforms = meta.platforms
    // 多工程源码目录：仅在使用多目录字段时落盘，旧记录结构保持不变。
    stampRepoPlan(record, meta.plan)
    const productLabel = meta.product ? ` · 产品 ${meta.product.name || meta.product.id}` : ''
    this.addLog(
      record,
      'info',
      `开始发布 v${version} · ${RELEASE_SCOPE_LABEL[scope]} · 平台 ${meta.platforms.join(',')} · 仓库 ${info.repoDir}${productLabel}`
    )
    this.state.records.unshift(record)
    this.state.records = this.state.records.slice(0, 40)
    this.state.repoDir = info.repoDir
    this.state.targetRepo = info.targetRepo
    const active = this.makeActive(record)
    this.active.set(record.id, active)
    // 需求 1：批内记录的进度动态转发给批次级监听器（注册时机无关，首条记录也不漏）。
    if (meta.batchId) {
      const batchId = meta.batchId
      active.listeners.add((snapshot) => {
        const listeners = this.batchListeners.get(batchId)
        if (!listeners) return
        for (const listener of listeners) listener(snapshot)
      })
    }
    this.persist()
    this.emit(record)
    void this.execute(active, info).catch((e) => {
      // execute 自身负责收尾；此处只记录意外异常
      logger.warn('[release] unexpected execute error', e)
    })
    return clone(record)
  }

  /**
   * 外部产品（例如 CodeGuard）不套用 Dawnstack 的仓库布局与打包约定：
   * 由产品登记表中的 releaseCommand 调用该产品自己的发布器，完成版本同步、构建、推送、上传与校验。
   * Dawnstack 只负责批次编排、预检、日志、状态与记录。
   */
  private async startNative(
    input: ReleaseStartInput,
    meta: {
      platforms: ReleasePlatform[]
      explicitPlatforms: boolean
      product: ReleaseProductEntry
      batchId?: string
      /** 多工程源码目录解析结果（仅用于把多目录选择落到记录上） */
      plan?: ReleaseRepoPlan
    }
  ): Promise<ReleaseRecord> {
    const product = meta.product
    const repoDir = path.resolve(product.repoDir || '')
    const template = product.releaseCommand || []
    if (template.length === 0) throw new AppError('INVALID_INPUT', `产品 ${product.name || product.id} 未配置原生命令 releaseCommand，无法发布`)
    if (!fs.existsSync(repoDir)) throw new AppError('INVALID_INPUT', `产品 ${product.name || product.id} 的仓库目录不存在：${repoDir}`)
    if (meta.explicitPlatforms && meta.platforms.length < RELEASE_PLATFORM_KEYS.length) {
      throw new AppError('INVALID_INPUT', `产品 ${product.name || product.id} 的原生发布器会构建其全部官方平台，暂不支持只发布所选平台；请全选平台或只发布 Dawnstack`)
    }
    const scope: ReleaseScope = input.scope === 'full' || input.scope === 'incremental' ? input.scope : 'both'
    if (scope !== 'both') throw new AppError('INVALID_INPUT', `产品 ${product.name || product.id} 的原生发布器不支持仅全量/仅增量；请选择「全部发布」`)
    const top = await this.gitText(repoDir, ['rev-parse', '--show-toplevel'])
    if (!top) throw new AppError('INVALID_INPUT', `产品 ${product.name || product.id} 的目录不是 Git 工作区`)
    const realRepo = path.resolve(top)
    const [branch, statusText, remoteUrl, latestTag] = await Promise.all([
      this.gitText(realRepo, ['rev-parse', '--abbrev-ref', 'HEAD']),
      this.gitText(realRepo, ['status', '--porcelain', '--untracked-files=normal']),
      this.gitText(realRepo, ['remote', 'get-url', 'origin']),
      this.gitText(realRepo, ['tag', '--list', 'v*', '--sort=-v:refname'])
    ])
    if (branch !== 'main') throw new AppError('INVALID_INPUT', `产品 ${product.name || product.id} 当前分支为 ${branch || '未知'}，发布必须在 main 分支`)
    const dirtyCount = statusText.split(/\r?\n/).filter((x) => x.trim()).length
    if (dirtyCount > 0) throw new AppError('INVALID_INPUT', `产品 ${product.name || product.id} 工作区有 ${dirtyCount} 个未提交改动，请先提交或暂存后再发布`)
    if (!remoteUrl) throw new AppError('INVALID_INPUT', `产品 ${product.name || product.id} 未配置 origin`)
    const versionFile = product.versionFile || 'VERSION'
    let baseVersion = ''
    try {
      baseVersion = stripV(fs.readFileSync(path.join(realRepo, versionFile), 'utf8').trim())
    } catch {
      throw new AppError('INVALID_INPUT', `产品 ${product.name || product.id} 缺少版本文件 ${versionFile}`)
    }
    if (!VERSION_RE.test(baseVersion)) throw new AppError('INVALID_INPUT', `产品 ${product.name || product.id} 的版本文件格式无效：${baseVersion}`)
    // 共享版本号输入只属于主产品 Dawnstack；同批其它产品必须按自己的版本序列自动递增，避免把 1.3.x 强加到 2.x 产品。
    const sameRepo = !!input.repoDir && path.resolve(input.repoDir).toLowerCase() === realRepo.toLowerCase()
    const requested = !meta.batchId && sameRepo ? stripV(String(input.version || '')) : ''
    const version = requested || nextPatch(baseVersion)
    if (!VERSION_RE.test(version) || compareVersions(version, baseVersion) <= 0) {
      throw new AppError('INVALID_INPUT', `产品 ${product.name || product.id} 目标版本 v${version} 必须高于当前 v${baseVersion}`)
    }
    if (latestTag.split(/\r?\n/).map((x) => x.trim()).includes(`v${version}`)) {
      throw new AppError('INVALID_INPUT', `产品 ${product.name || product.id} 标签 v${version} 已存在`)
    }
    const record: ReleaseRecord = {
      id: newId('rel'),
      version,
      tag: `v${version}`,
      repoDir: realRepo,
      branch,
      targetRepo: defaultTargetRepo(),
      scope,
      status: 'running',
      stage: 'prepare',
      progress: 3,
      message: `准备由 ${product.name || product.id} 原生发布器发布 v${version}`,
      logs: [],
      startedAt: this.now(),
      source: input.source || 'page',
      releaseNotes: String(input.notes || '').trim() || `${product.name || product.id} v${version} 自动发布`,
      productId: product.id,
      productName: product.name || product.id,
      platforms: meta.platforms
    }
    if (meta.batchId) record.batchId = meta.batchId
    stampRepoPlan(record, meta.plan)
    this.addLog(record, 'info', `开始发布 ${product.name || product.id} v${version}：调用其原生发布器（构建、推送、上传与校验由该工具完成）`)
    this.state.records.unshift(record)
    this.state.records = this.state.records.slice(0, 40)
    const active = this.makeActive(record)
    this.active.set(record.id, active)
    if (meta.batchId) {
      const batchId = meta.batchId
      active.listeners.add((snapshot) => {
        const listeners = this.batchListeners.get(batchId)
        if (listeners) for (const listener of listeners) listener(snapshot)
      })
    }
    this.persist()
    this.emit(record)
    void this.executeNative(active, product, template, version, String(input.notes || '').trim()).catch((e) => {
      logger.warn('[release] unexpected native execute error', e)
    })
    return clone(record)
  }

  private async executeNative(
    active: ActiveRelease,
    product: ReleaseProductEntry,
    template: string[],
    version: string,
    notes: string
  ): Promise<void> {
    const record = active.record
    active.executing = true
    try {
      this.setProgress(record, 'ci', 20, `${product.name || product.id} 原生发布器开始构建并推送（日志将在其完成后汇总）`)
      const args = template.slice(1).map((arg) =>
        arg
          .replace(/\{version\}/g, version)
          .replace(/\{notes\}/g, notes)
          .replace(/\{timeoutSec\}/g, '2700')
      )
      const result = await this.cmd(template[0], args, { cwd: record.repoDir, timeoutMs: 45 * 60_000 })
      const lines = `${result.stdout || ''}\n${result.stderr || ''}`
        .split(/\r?\n/)
        .map((x) => redactSecrets(x.trimEnd()))
        .filter(Boolean)
      // 全部日志过大时保留结尾（含错误和发布地址），同时保留开头以识别版本与前检。
      const shown = lines.length > 120 ? [...lines.slice(0, 20), '…（中间日志省略）', ...lines.slice(-100)] : lines
      for (const line of shown) this.addLog(record, result.code === 0 ? 'info' : 'warn', line.slice(0, 1000))
      if (active.cancelled) {
        record.status = 'cancelled'
        record.stage = 'failed'
        record.message = '发布已取消（原生产品发布器可能仍在远端继续）'
        record.error = record.message
        record.finishedAt = this.now()
        this.addLog(record, 'error', record.message)
        this.persist()
        this.emit(record)
        return
      }
      if (result.code !== 0) {
        const tail = lines.slice(-6).join(' | ').slice(0, 800)
        throw new Error(`${product.name || product.id} 原生发布器退出码 ${result.code}${tail ? `：${tail}` : ''}`)
      }
      record.commit = (await this.gitText(record.repoDir, ['rev-parse', '--short', 'HEAD'])) || undefined
      const changed = await this.gitText(record.repoDir, ['show', '--name-only', '--pretty=format:', 'HEAD'])
      record.changedFiles = changed.split(/\r?\n/).map((x) => x.trim()).filter(Boolean).map((rel) => path.join(record.repoDir, rel))
      const urls = lines.join('\n').match(/https:\/\/github\.com\/[^\s]+\/releases\/tag\/[^\s]+/g)
      record.releaseUrl = urls?.[urls.length - 1] || `https://github.com/${record.targetRepo || defaultTargetRepo()}/releases/tag/${record.tag}`
      this.finishSuccess(active)
    } catch (e) {
      const msg = redactSecrets(e instanceof Error ? e.message : String(e))
      record.status = 'error'
      record.stage = 'failed'
      record.message = `发布失败：${msg}`
      record.error = msg
      record.finishedAt = this.now()
      this.addLog(record, 'error', msg)
      this.persist()
      this.emit(record)
    } finally {
      active.executing = false
      this.active.delete(record.id)
      active.resolve(clone(record))
      this.persist()
    }
  }

  /** 等待某个发布任务结束；可传入实时进度回调（工作流节点使用）。 */
  async waitFor(id: string, onProgress?: (record: ReleaseRecord) => void): Promise<ReleaseRecord> {
    const active = this.active.get(id)
    if (!active) {
      const record = this.state.records.find((r) => r.id === id)
      if (!record) throw new AppError('INVALID_INPUT', '发布记录不存在')
      if (record.status === 'running' || record.status === 'paused') {
        void this.resumeRecord(id)
        const resumed = this.active.get(id)
        if (resumed) {
          if (onProgress) resumed.listeners.add(onProgress)
          try {
            return clone(await resumed.promise)
          } finally {
            if (onProgress) resumed.listeners.delete(onProgress)
          }
        }
      }
      return clone(record)
    }
    if (onProgress) active.listeners.add(onProgress)
    try {
      return clone(await active.promise)
    } finally {
      if (onProgress) active.listeners.delete(onProgress)
    }
  }

  async run(input: ReleaseStartInput, onProgress?: (record: ReleaseRecord) => void): Promise<ReleaseRecord> {
    const started = await this.start(input)
    // 需求 1：多产品批次会串行执行全部产品，run 必须等整批结束再返回（返回批次最后一条记录）。
    if (!started.batchId) return this.waitFor(started.id, onProgress)
    if (onProgress) {
      const set = this.batchListeners.get(started.batchId) || new Set<(record: ReleaseRecord) => void>()
      set.add(onProgress)
      this.batchListeners.set(started.batchId, set)
    }
    try {
      const results = await this.waitForBatch(started.batchId)
      return results.length ? results[results.length - 1] : clone(started)
    } finally {
      if (onProgress) this.batchListeners.get(started.batchId)?.delete(onProgress)
    }
  }

  /** 需求 1：等待整批产品发布结束，返回批内每条记录的最终状态（按执行顺序）。 */
  async waitForBatch(batchId: string): Promise<ReleaseRecord[]> {
    const pending = this.batches.get(batchId)
    if (pending) return (await pending).map((r) => clone(r))
    return this.state.records
      .filter((r) => r.batchId === batchId)
      .map((r) => clone(r))
      .reverse()
  }

  /** 唤醒暂停中的发布任务，让它重新检查 paused/cancelled 状态。 */
  private wakePaused(active: ActiveRelease): void {
    for (const wake of active.resumeWaiters) wake()
    active.resumeWaiters.clear()
  }

  /** 发布循环在安全检查点等待暂停解除；取消时抛出异常走统一收尾。 */
  private async waitIfPaused(active: ActiveRelease): Promise<void> {
    while (active.paused && !active.cancelled) {
      await new Promise<void>((resolve) => active.resumeWaiters.add(resolve))
    }
    if (active.cancelled) throw new AppError('INVALID_INPUT', '发布已取消')
  }

  pause(id: string): { ok: boolean; message?: string } {
    const active = this.active.get(id)
    if (!active) return { ok: false, message: '发布任务已结束' }
    if (active.cancelled) return { ok: false, message: '发布任务已取消' }
    if (active.paused) return { ok: true, message: '发布任务已暂停' }
    active.paused = true
    active.pausedFromMessage = active.record.message
    active.record.status = 'paused'
    active.record.pausedAt = this.now()
    active.record.message = active.afterPush ? '发布已暂停（远端 CI 可能仍在构建）' : '发布已暂停，点击「继续发布」恢复'
    this.addLog(active.record, 'info', active.afterPush ? '用户暂停了发布等待（远端构建可能继续）' : '用户暂停了发布任务')
    this.persist()
    this.emit(active.record)
    return { ok: true }
  }

  resume(id: string): { ok: boolean; message?: string } {
    let active = this.active.get(id)
    const record = this.state.records.find((r) => r.id === id)
    if (!active) {
      // 已失败但标签已推送的任务：允许重新检查发布结果（例如 CI 重跑成功或 Release 稍后出现）。
      if (record && record.status === 'error' && record.afterPush) {
        record.status = 'running'
        record.stage = 'ci'
        record.error = undefined
        record.finishedAt = undefined
        record.message = '重新检查发布结果，等待发布服务状态…'
        this.addLog(record, 'info', '用户重新检查发布结果')
        this.persist()
        this.emit(record)
        void this.resumeRecord(id)
        active = this.active.get(id)
      } else if (record && (record.status === 'paused' || record.status === 'running')) {
        void this.resumeRecord(id)
        active = this.active.get(id)
      }
      if (!active) return { ok: false, message: '发布任务已结束' }
    }
    if (!active.paused) return { ok: true, message: '发布任务正在运行' }
    active.paused = false
    active.record.status = 'running'
    active.record.pausedAt = undefined
    active.record.message = active.pausedFromMessage || (active.afterPush ? '继续等待发布服务构建与上传…' : '继续发布任务…')
    this.addLog(active.record, 'info', '用户继续发布任务')
    this.persist()
    this.emit(active.record)
    this.wakePaused(active)
    if (!active.executing) {
      void this.resumeRecord(id)
    }
    return { ok: true }
  }

  cancel(id: string): { ok: boolean; message?: string } {
    const active = this.active.get(id)
    if (!active) {
      const record = this.state.records.find((r) => r.id === id)
      if (record && record.status === 'paused') {
        record.status = 'cancelled'
        record.stage = 'failed'
        record.message = record.afterPush ? '发布已取消（标签已推送，远端构建可能继续）' : '发布已取消'
        record.error = record.message
        record.finishedAt = this.now()
        this.addLog(record, 'error', record.message)
        this.persist()
        this.emit(record)
        return { ok: true }
      }
      return { ok: false, message: '发布任务已结束' }
    }
    if (active.cancelled) return { ok: true }
    active.cancelled = true
    active.paused = false
    this.wakePaused(active)
    const note = active.afterPush ? '发布已取消（标签已推送，远端构建可能继续）' : '发布已取消'
    if (!active.executing) {
      active.record.status = 'cancelled'
      active.record.stage = 'failed'
      active.record.message = note
      active.record.error = note
      active.record.finishedAt = this.now()
      this.addLog(active.record, 'error', note)
      this.persist()
      this.emit(active.record)
      this.active.delete(id)
      active.resolve(clone(active.record))
    }
    return { ok: true, message: note }
  }

  private async writeText(file: string, content: string): Promise<void> {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content, 'utf8')
  }

  /** 按发布 skill 的约定更新版本号、README、增量基线与发布说明。 */
  private async prepareReleaseFiles(
    active: ActiveRelease,
    info: ReleaseRepoInfo
  ): Promise<void> {
    const record = active.record
    const repoDir = record.repoDir
    const version = record.version
    const prev = info.packageVersion
    const changed: string[] = []
    if (prev !== version) {
      this.setProgress(record, 'version', 16, `更新版本号 ${prev} → ${version}`)
      const pkgPath = path.join(repoDir, 'code', 'package.json')
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as Record<string, unknown>
      pkg.version = version
      await this.writeText(pkgPath, JSON.stringify(pkg, null, 2) + '\n')
      changed.push(pkgPath)
      const readmePath = path.join(repoDir, 'README.md')
      if (fs.existsSync(readmePath)) {
        const before = fs.readFileSync(readmePath, 'utf8')
        const after = before.replace(/Dawnstack-\d+\.\d+\.\d+-windows-x64\.exe/g, `Dawnstack-${version}-windows-x64.exe`)
        if (after !== before) {
          await this.writeText(readmePath, after)
          changed.push(readmePath)
        }
      }
      const workflowPath = path.join(repoDir, '.gitea', 'workflows', 'release.yml')
      if (fs.existsSync(workflowPath)) {
        const before = fs.readFileSync(workflowPath, 'utf8')
        const m = /--from-versions\s+"([^"]*)"/.exec(before)
        if (m) {
          const list = m[1]
            .split(',')
            .map((x) => x.trim())
            .filter(Boolean)
          if (prev && !list.includes(prev)) list.push(prev)
          const after = before.replace(m[0], `--from-versions "${list.join(',')}"`)
          if (after !== before) {
            await this.writeText(workflowPath, after)
            changed.push(workflowPath)
          }
        }
      }
      const skillPath = path.join(repoDir, '.dsh', 'skills', 'dawnstack-release', 'SKILL.md')
      if (fs.existsSync(skillPath)) {
        const before = fs.readFileSync(skillPath, 'utf8')
        const heading = '## 版本历史参考'
        const summary = recordSummary(active.notes)
        const entry = `- v${version}：${summary}`
        if (before.includes(heading) && !before.includes(`- v${version}：`)) {
          const after = before.replace(heading, `${heading}\n\n${entry}`)
          await this.writeText(skillPath, after)
          changed.push(skillPath)
        }
      }
      record.commit = undefined
    }
    const notesPath = path.join(repoDir, 'docs', 'release-notes', `v${version}.txt`)
    const notesContent = active.notes.trim() ? active.notes.trim() + '\n' : ''
    const currentNotes = fs.existsSync(notesPath) ? fs.readFileSync(notesPath, 'utf8') : ''
    if (notesContent && notesContent.trim() !== currentNotes.trim()) {
      this.setProgress(record, 'notes', 24, `写入发布说明 docs/release-notes/v${version}.txt`)
      await this.writeText(notesPath, notesContent)
      changed.push(notesPath)
    } else if (!fs.existsSync(notesPath)) {
      throw new AppError('INVALID_INPUT', `缺少发布说明：docs/release-notes/v${version}.txt`)
    }
    active.changedFiles = changed
    record.changedFiles = changed
    this.persist()
  }

  private async execute(active: ActiveRelease, info: ReleaseRepoInfo): Promise<void> {
    const record = active.record
    active.executing = true
    try {
      await this.waitIfPaused(active)
      if (active.afterPush) {
        await this.waitForPublished(active)
        this.finishSuccess(active)
        return
      }
      if (record.commit) {
        await this.pushAndWait(active)
        return
      }
      this.setProgress(record, 'prepare', 8, '仓库检查通过，开始准备发布')
      await this.prepareReleaseFiles(active, info)
      await this.waitIfPaused(active)
      this.setProgress(record, 'commit', 32, '提交版本号、发布说明与发布流水线配置')
      // 上次发布可能已经在工作区写好这些文件，但提交失败；此时本次 prepare 不会再改写它们。
      // 因此不能只依赖“本次刚改过的文件”，要按发布准备文件清单检查工作区相对 HEAD 的差异并强制暂存。
      const notesRel = `docs/release-notes/v${record.version}.txt`
      const candidates = Array.from(
        new Set([
          ...(active.changedFiles || []),
          path.join(record.repoDir, 'code', 'package.json'),
          path.join(record.repoDir, 'README.md'),
          path.join(record.repoDir, '.gitea', 'workflows', 'release.yml'),
          path.join(record.repoDir, '.dsh', 'skills', 'dawnstack-release', 'SKILL.md'),
          path.join(record.repoDir, 'docs', 'release-notes', `v${record.version}.txt`)
        ])
      ).filter((p) => fs.existsSync(p))
      const relCandidates = candidates.map((p) => path.relative(record.repoDir, p).replace(/\\/g, '/'))
      // 发布说明、技能文档等路径可能被本机 .git/info/exclude / .gitignore 忽略；发布准备文件必须强制加入提交。
      const add = await this.git(record.repoDir, ['add', '-f', '--', ...relCandidates])
      if (add.code !== 0) throw new AppError('INVALID_INPUT', `git add 失败：${add.stderr || add.stdout}`)
      const staged = await this.git(record.repoDir, ['diff', '--cached', '--name-only'])
      const stagedPaths = staged.stdout
        .split(/\r?\n/)
        .map((x) => x.trim())
        .filter(Boolean)
      if (staged.code !== 0 || stagedPaths.length === 0) {
        throw new AppError('INVALID_INPUT', `发布准备没有产生可提交的改动：工作区已经是 v${record.version}，缺少可提交的发布说明或版本配置变更，请检查 ${notesRel}`)
      }
      active.changedFiles = stagedPaths.map((rel) => path.join(record.repoDir, rel))
      record.changedFiles = active.changedFiles
      await this.waitIfPaused(active)
      const summary = recordSummary(active.notes)
      // 需求 2 / 需求 1：把平台与产品一并写进提交信息，CI 与脚本按同一格式解析（缺省平台=全平台）。
      const commitPlatforms = resolvePlatforms(record.platforms).join(',')
      const commitProduct = record.productId || this.productIdForRepo(record.repoDir) || DEFAULT_RELEASE_PRODUCT_ID
      const trailers = [
        `Release-Scope: ${record.scope}`,
        `Release-Platforms: ${commitPlatforms}`,
        `Release-Product: ${commitProduct}`
      ].join('\n')
      const commit = await this.git(record.repoDir, [
        'commit',
        '-m',
        `release: 准备 v${record.version} 发布`,
        '-m',
        `${summary}\n\n${trailers}`,
        '-m',
        'Release-By: Dawnstack 发布版本节点'
      ])
      if (commit.code !== 0) throw new AppError('INVALID_INPUT', `git commit 失败：${commit.stderr || commit.stdout}`)
      // 推送前确认发布说明真的进入提交，禁止再有“空提交 + 标签已推 + CI 缺发布说明”的半成品发布。
      const committedNotes = await this.git(record.repoDir, ['ls-tree', '-r', '--name-only', 'HEAD', '--', notesRel])
      if (committedNotes.code !== 0 || !committedNotes.stdout.split(/\r?\n/).map((x) => x.trim()).includes(notesRel)) {
        throw new AppError('INVALID_INPUT', `发布提交缺少发布说明：${notesRel}，已在推送前终止发布`)
      }
      const short = await this.gitText(record.repoDir, ['rev-parse', '--short', 'HEAD'])
      record.commit = short || undefined
      await this.pushAndWait(active)
    } catch (e) {
      if (active.cancelled) {
        const note = active.afterPush ? '发布已取消（标签已推送，远端构建可能继续）' : '发布已取消'
        record.status = 'cancelled'
        record.stage = 'failed'
        record.message = note
        record.error = note
        record.finishedAt = this.now()
        this.addLog(record, 'error', note)
        this.persist()
        this.emit(record)
      } else {
        const msg = redactSecrets(e instanceof Error ? e.message : String(e))
        record.status = 'error'
        record.stage = 'failed'
        record.message = `发布失败：${msg}`
        record.error = msg
        record.finishedAt = this.now()
        this.addLog(record, 'error', record.error)
        this.persist()
        this.emit(record)
      }
    } finally {
      active.executing = false
      this.active.delete(record.id)
      active.resolve(clone(record))
      this.persist()
    }
  }

  private finishSuccess(active: ActiveRelease): void {
    const record = active.record
    if (record.status === 'success') return
    record.status = 'success'
    record.finishedAt = this.now()
    record.stage = 'done'
    record.progress = 100
    record.message = `v${record.version} 发布完成`
    record.error = undefined
    record.pausedAt = undefined
    record.afterPush = true
    this.addLog(record, 'info', record.message)
    this.persist()
    this.emit(record)
  }

  /** 提交后的推送阶段；应用重启后可从这里续传。 */
  private async pushAndWait(active: ActiveRelease): Promise<void> {
    const record = active.record
    await this.waitIfPaused(active)
    this.setProgress(record, 'push', 42, '推送 main 分支与发布标签')
    const pushMain = await this.git(record.repoDir, ['push', 'origin', 'HEAD:main'], 180_000)
    if (pushMain.code !== 0) throw new AppError('INVALID_INPUT', `git push main 失败：${pushMain.stderr || pushMain.stdout}`)
    await this.waitIfPaused(active)
    let hasTag = (await this.gitText(record.repoDir, ['tag', '--list', record.tag])).split(/\r?\n/).includes(record.tag)
    if (!hasTag) {
      const fetched = await this.git(record.repoDir, ['fetch', 'origin', `refs/tags/${record.tag}:refs/tags/${record.tag}`], 60_000)
      hasTag = fetched.code === 0
    }
    if (!hasTag) {
      const tag = await this.git(record.repoDir, ['tag', '-a', record.tag, '-m', `Dawnstack ${record.tag}`])
      if (tag.code !== 0) throw new AppError('INVALID_INPUT', `创建标签 ${record.tag} 失败：${tag.stderr || tag.stdout}`)
    }
    await this.waitIfPaused(active)
    const pushTag = await this.git(record.repoDir, ['push', 'origin', `refs/tags/${record.tag}`], 180_000)
    if (pushTag.code !== 0) throw new AppError('INVALID_INPUT', `推送标签 ${record.tag} 失败：${pushTag.stderr || pushTag.stdout}`)
    active.afterPush = true
    record.afterPush = true
    this.setProgress(record, 'ci', 50, `已推送标签 ${record.tag}，发布服务正在构建（${RELEASE_SCOPE_LABEL[record.scope]}）`)
    await this.waitForPublished(active)
    this.finishSuccess(active)
  }

  private async fetchRelease(targetRepo: string, tag: string): Promise<{ status: number; data?: Record<string, unknown>; error?: string }> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10_000)
    try {
      const token = process.env.DAWNSTACK_GITHUB_TOKEN || process.env.GH_TOKEN || ''
      // 配置了状态服务且没有 GitHub Token 时走状态服务；否则直接使用公开 GitHub Releases API。
      const useStatusService = !token && !!this.statusEndpoint
      const url = useStatusService
        ? `${this.statusEndpoint}?tag=${encodeURIComponent(tag)}`
        : `https://api.github.com/repos/${targetRepo}/releases/tags/${encodeURIComponent(tag)}`
      const headers: Record<string, string> = {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'Dawnstack-Release-Node/1.0'
      }
      if (token) headers.Authorization = `Bearer ${token}`
      else if (useStatusService && this.adminToken) headers.Authorization = `Bearer ${this.adminToken}`
      const res = await this.fetchImpl(url, { headers, signal: controller.signal })
      if (res.status === 404) return { status: 404 }
      if (!res.ok) return { status: res.status, error: `HTTP ${res.status}` }
      const data = (await res.json()) as Record<string, unknown>
      if (typeof data.html_url !== 'string' || !data.html_url) {
        data.html_url = `https://github.com/${targetRepo}/releases/tag/${encodeURIComponent(tag)}`
      }
      return { status: res.status, data }
    } catch (e) {
      return { status: 0, error: e instanceof Error ? e.message : String(e) }
    } finally {
      clearTimeout(timer)
    }
  }

  private async waitForPublished(active: ActiveRelease): Promise<void> {
    const record = active.record
    // 本机 Gitea 的 Actions 任务列表：若主发布流水线已经失败或取消，及时报错，而不是空等到超时。
    // 在计算超时截止时间之前解析，避免把解析耗时算进等待时间（暂停期间尤其敏感）。
    const actionsTarget = await this.resolveActionsTarget(record)
    let deadline = this.now() + this.pollTimeoutMs
    const waitPaused = async (): Promise<void> => {
      const started = this.now()
      await this.waitIfPaused(active)
      // 用户暂停的时间不计入发布超时。
      deadline += Math.max(0, this.now() - started)
    }
    let lastCount = -1
    let saw = false
    let lastError = ''
    let lastCiHint = ''
    let lastProgressAt = this.now()
    // record.status 可能由并发的状态自愈（history → reconcile）改写；用函数读取，避免被 TypeScript 错误收窄。
    const alreadySucceeded = (): boolean => record.status === 'success'
    while (this.now() < deadline) {
      // 历史查询的状态校正可能已经依据完整资产把本任务判为成功；此时尽快退出等待。
      if (alreadySucceeded()) return
      await waitPaused()
      if (alreadySucceeded()) return
      const got = await this.fetchRelease(record.targetRepo, record.tag)
      await waitPaused()
      if (alreadySucceeded()) return
      if (got.data) {
        saw = true
        const assets = Array.isArray(got.data.assets) ? (got.data.assets as Record<string, unknown>[]) : []
        const summary: ReleaseArtifactSummary[] = assets.map((a) => ({
          name: String(a.name || ''),
          size: Number(a.size) || 0,
          digest: typeof a.digest === 'string' ? a.digest.replace(/^sha256:/i, '') : undefined,
          downloadUrl: typeof a.browser_download_url === 'string' ? a.browser_download_url : undefined
        }))
        record.artifacts = summary
        record.releaseUrl = typeof got.data.html_url === 'string' ? got.data.html_url : record.releaseUrl
        const uploaded = assets.filter((a) => String(a.state || 'uploaded') === 'uploaded' && Number(a.size) > 0).length
        const draft = !!got.data.draft
        const complete = this.assetsComplete(assets, record.scope, record.platforms, this.assetPrefixFor(record))
        if (complete && !draft) {
          // 需求 2：只有本次发布确实包含 macOS 时才提示 macOS 资产缺失。
          const selectedPlatforms = resolvePlatforms(record.platforms)
          if (selectedPlatforms.includes('macos') && !assets.some((a) => /macos/i.test(String(a.name || '')))) {
            this.addLog(record, 'warn', '未检测到 macOS 发布资产（可能尚未配置 macOS runner）；按已上传平台校验通过')
          }
          record.progress = 90
          record.stage = 'verify'
          record.message = '发布资产已上传，正在核对摘要'
          this.addLog(record, 'info', record.message)
          this.persist()
          this.emit(record)
          await this.verifyChecksums(record, assets)
          return
        }
        if (uploaded !== lastCount || record.stage !== 'publish') {
          lastCount = uploaded
          record.stage = 'publish'
          record.progress = Math.max(record.progress, draft ? 68 : 80)
          record.message = `发布记录已创建，正在上传资产（${uploaded}/${assets.length}）`
          this.addLog(record, 'info', record.message)
          this.persist()
          this.emit(record)
        }
      } else {
        if (got.status === 404) {
          if (lastCount !== -2) {
            lastCount = -2
            this.addLog(record, 'info', '发布服务正在构建与打包，等待 v* 标签的 Release 出现…')
          }
          if (actionsTarget) {
            const failed = await this.fetchFailedReleaseTask(actionsTarget, record.tag)
            await waitPaused()
            if (failed) {
              const state = failed.status === 'cancelled' ? '已被取消' : '执行失败'
              const where = failed.url ? `，查看 Actions 日志：${failed.url}` : '，请查看 Actions 日志'
              this.addLog(record, 'error', `CI 发布流水线任务 ${failed.name} ${state}${where}`)
              this.persist()
              this.emit(record)
              throw new AppError('INVALID_INPUT', `CI 发布流水线任务 ${failed.name} ${state}${where}`)
            }
          }
          // 每 5 分钟记录一次已等待时长，便于在长构建期间确认任务仍在推进。
          if (this.now() - lastProgressAt >= 5 * 60_000) {
            lastProgressAt = this.now()
            const minutes = Math.floor(Math.max(0, this.now() - record.startedAt) / 60_000)
            const hint = `仍在等待 CI 构建与发布资产（已等待约 ${minutes} 分钟）`
            if (hint !== lastCiHint) {
              lastCiHint = hint
              this.addLog(record, 'info', hint)
              this.persist()
            }
          }
          const elapsed = Math.max(0, this.now() - record.startedAt)
          const progress = Math.min(66, 50 + Math.floor(elapsed / 1000 / 3))
          if (progress !== record.progress) {
            record.progress = progress
            this.persist()
            this.emit(record)
          }
        } else if (got.error && got.error !== lastError) {
          lastError = got.error
          this.addLog(record, 'warn', `读取发布服务状态失败（${got.error}），将继续重试`)
          this.persist()
          this.emit(record)
        }
      }
      await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs))
      await waitPaused()
    }
    if (alreadySucceeded()) return
    const where = saw ? '发布记录已创建但资产未在限定时间内上传完成' : '发布服务尚未生成 Release'
    throw new AppError('INVALID_INPUT', `等待发布完成超时（${Math.round(this.pollTimeoutMs / 60000)} 分钟）：${where}。请检查 Runner 与 Actions 日志。`)
  }

  /** 解析仓库 origin 指向的本机 Gitea；不是 HTTP(S) 远程仓库时返回 null。 */
  private async resolveActionsTarget(record: ReleaseRecord): Promise<GiteaActionsTarget | null> {
    try {
      const remote = await this.gitText(record.repoDir, ['remote', 'get-url', 'origin'], 10_000)
      return parseGiteaRemote(remote)
    } catch {
      return null
    }
  }

  /**
   * 查询该标签的 release 工作流任务：仅关注负责发布资产的主 release 任务，
   * 不把等待 macOS runner 的 release-macos 任务当作失败。查询失败时返回 null，不影响正常轮询。
   */
  private async fetchFailedReleaseTask(
    target: GiteaActionsTarget,
    tag: string
  ): Promise<{ name: string; status: string; url?: string } | null> {
    const tasks = await this.fetchGiteaTasks(target, 1, 50)
    if (!tasks) return null
    const task = tasks.find((t) => {
      const workflow = String(t.workflow_id || '')
      return String(t.head_branch || '') === tag && /(^|\/)release\.ya?ml$/i.test(workflow) && !/macos/i.test(workflow)
    })
    if (!task) return null
    const status = String(task.status || '').toLowerCase()
    if (status !== 'failure' && status !== 'cancelled') return null
    return {
      name: String(task.name || 'release'),
      status,
      url: typeof task.url === 'string' && /^https?:\/\//i.test(task.url) ? task.url : undefined
    }
  }

  /** 读取本机 Gitea Actions 的任务列表（一页）。失败返回 null，不影响主流程。 */
  private async fetchGiteaTasks(target: GiteaActionsTarget, page: number, limit: number): Promise<GiteaTask[] | null> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10_000)
    try {
      const url = `${target.apiBase}/api/v1/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/actions/tasks?limit=${limit}&page=${page}`
      const res = await this.fetchImpl(url, {
        headers: { Accept: 'application/json', 'User-Agent': 'Dawnstack-Release-Node/1.0' },
        signal: controller.signal
      })
      if (!res.ok) return null
      const data = (await res.json()) as { workflow_runs?: GiteaTask[] }
      return Array.isArray(data.workflow_runs) ? data.workflow_runs : []
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * 读取每个版本主 release 流水线的耗时（成功的那次任务：updated_at − run_started_at）。
   * 用于发布页面「历史发布记录」展示每次发布版本的耗时；取不到时返回空表。
   */
  private async fetchGiteaReleaseDurations(repoDir: string): Promise<Map<string, { durationMs: number; startedAt: string; finishedAt: string }>> {
    const result = new Map<string, { durationMs: number; startedAt: string; finishedAt: string }>()
    if (!repoDir) return result
    let remote = ''
    try {
      remote = await this.gitText(repoDir, ['remote', 'get-url', 'origin'], 10_000)
    } catch {
      return result
    }
    const target = parseGiteaRemote(remote)
    if (!target) return result
    const seen = new Set<string>()
    for (let page = 1; page <= 5; page++) {
      const tasks = await this.fetchGiteaTasks(target, page, 50)
      if (!tasks || tasks.length === 0) break
      for (const task of tasks) {
        const workflow = String(task.workflow_id || '')
        if (!/(^|\/)release\.ya?ml$/i.test(workflow) || /macos/i.test(workflow)) continue
        if (String(task.status || '').toLowerCase() !== 'success') continue
        const tag = String(task.head_branch || '')
        if (!/^v\d/i.test(tag) || seen.has(tag)) continue
        const start = Date.parse(String(task.run_started_at || task.created_at || ''))
        const end = Date.parse(String(task.updated_at || ''))
        if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue
        seen.add(tag)
        result.set(tag, {
          durationMs: end - start,
          startedAt: new Date(start).toISOString(),
          finishedAt: new Date(end).toISOString()
        })
      }
      if (tasks.length < 50) break
    }
    return result
  }

  /**
   * 需求 2：只校验被选中平台的发布资产。
   * - `platforms` 缺省（旧记录）时按全平台处理，语义与旧实现一致：至少一个平台齐全即可。
   * - `platforms` 显式给出时，未选中平台缺失既不阻塞也不算失败。
   * - 产物正则按产品 `assetPrefix` 与可选 `downloadMatch` 生成，自定义产品同样可校验。
   */
  private assetsComplete(
    assets: Record<string, unknown>[],
    scope: ReleaseScope,
    platforms?: ReleasePlatform[],
    assetPrefix = 'Dawnstack'
  ): boolean {
    if (assets.length === 0) return false
    if (assets.some((a) => String(a.state || 'uploaded') !== 'uploaded' || Number(a.size) <= 0)) return false
    const names = assets.map((a) => String(a.name || ''))
    const selected = platforms && platforms.length ? platforms : [...RELEASE_PLATFORM_KEYS]
    const prefix = escapeRegExp(assetPrefix || 'Dawnstack')
    const extraPatterns = this.downloadMatchFor(assetPrefix)
    const needsFull = scope === 'full' || scope === 'both'
    const needsIncremental = scope === 'incremental' || scope === 'both'
    const matchesExtra = (key: ReleasePlatform, name: string): boolean => {
      const hint = key === 'macos' ? /macos|mac\b|darwin|osx|dmg/i : /windows|win32|win64|setup|\.exe$|\.msi$/i
      return extraPatterns.some((re) => hint.test(name) && re.test(name))
    }
    const platformComplete = (key: ReleasePlatform): boolean => {
      const manifest = key === 'macos' ? 'update-macos.json' : 'update.json'
      const checksum = key === 'macos' ? 'SHA256SUMS-macos.txt' : 'SHA256SUMS.txt'
      if (!names.includes(manifest) || !names.includes(checksum)) return false
      if (needsFull) {
        const installer =
          key === 'macos'
            ? new RegExp(`^${prefix}-.*macos.*\\.(?:dmg|zip)$`, 'i')
            : new RegExp(`^${prefix}-(?:.*windows.*|Setup-.*)\\.(?:exe|msi|zip)$`, 'i')
        const found =
          names.some((n) => installer.test(n)) ||
          // 产品登记表可通过 downloadMatch 声明额外的产物文件名。
          names.some((n) => matchesExtra(key, n) && !/-Update-/i.test(n))
        if (!found) return false
      }
      if (needsIncremental) {
        const incremental =
          key === 'macos'
            ? new RegExp(`^${prefix}-Update-.*-macos-aarch64\\.zip$`, 'i')
            : new RegExp(`^${prefix}-Update-.*\\.7z$`, 'i')
        if (!names.some((n) => incremental.test(n))) return false
      }
      return true
    }
    // 选中平台中至少一个齐全即视为完成；未选平台完全不参与判定。
    return selected.some(platformComplete)
  }

  /** 需求 2：取登记表中该产品声明的产物下载匹配正则（作为产物校验的补充匹配源）。 */
  private downloadMatchFor(assetPrefix: string): RegExp[] {
    const entry = this.products.find((p) => p.assetPrefix === assetPrefix)
    const result: RegExp[] = []
    for (const pattern of entry?.downloadMatch || []) {
      try {
        result.push(new RegExp(pattern, 'i'))
      } catch {
        // 登记表里的非法正则忽略，不影响既有校验
      }
    }
    return result
  }

  /** 需求 2：按记录所属产品取产物名前缀（缺省为 Dawnstack，兼容旧记录）。 */
  private assetPrefixFor(record: ReleaseRecord): string {
    if (record.productId) {
      const entry = this.products.find((p) => p.id === record.productId)
      if (entry?.assetPrefix) return entry.assetPrefix
    }
    const byRepo = this.products.find((p) => p.repoDir && path.resolve(p.repoDir) === path.resolve(record.repoDir || ''))
    return byRepo?.assetPrefix || 'Dawnstack'
  }

  /** 需求 1：按仓库目录反查产品 id，供提交信息 Release-Product 使用（旧路径也能标注）。 */
  private productIdForRepo(repoDir: string): string {
    const found = this.products.find((p) => p.repoDir && path.resolve(p.repoDir) === path.resolve(repoDir || ''))
    return found?.id || ''
  }

  private async verifyChecksums(record: ReleaseRecord, assets: Record<string, unknown>[]): Promise<void> {
    const sums = assets.find((a) => String(a.name || '') === 'SHA256SUMS.txt')
    const url = typeof sums?.browser_download_url === 'string' ? sums.browser_download_url : ''
    const digests = new Map<string, string>()
    for (const a of assets) {
      const name = String(a.name || '')
      const digest = typeof a.digest === 'string' ? a.digest.replace(/^sha256:/i, '').toLowerCase() : ''
      if (name && digest) digests.set(name, digest)
    }
    if (!url || digests.size === 0) {
      this.addLog(record, 'warn', '发布资产已齐全，但发布服务未返回摘要信息，跳过摘要比对')
      return
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 12_000)
    try {
      const res = await this.fetchImpl(url, { signal: controller.signal, headers: { 'User-Agent': 'Dawnstack-Release-Node/1.0' } })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const text = await res.text()
      let checked = 0
      for (const line of text.split(/\r?\n/)) {
        const m = /^([a-f0-9]{64})\s+\*?(.+)$/i.exec(line.trim())
        if (!m) continue
        const expected = m[1].toLowerCase()
        const name = m[2].trim()
        const actual = digests.get(name)
        if (!actual) continue
        if (actual !== expected) throw new AppError('INVALID_INPUT', `发布资产 ${name} 的 SHA-256 与 SHA256SUMS.txt 不一致`)
        checked++
      }
      this.addLog(record, 'info', checked > 0 ? `SHA256SUMS.txt 核对通过：已比对 ${checked} 个发布资产摘要` : '已读取 SHA256SUMS.txt，未找到可比对的摘要字段')
    } catch (e) {
      if (e instanceof AppError) throw e
      this.addLog(record, 'warn', `未能下载 SHA256SUMS.txt 进行摘要核对（${e instanceof Error ? e.message : String(e)}），以发布服务返回的资产状态为准`)
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * 以发布服务（完整资产状态接口）为准做状态自愈：
   * - 应用退出/重启导致中断或失败但标签已推送的任务；
   * - 仍在 running / paused 的已推送任务（例如旧版客户端的资产名判定过期、
   *   等待循环异常或终端事件丢失）。只要服务端已非草稿且所需资产齐全，就同步为成功，
   *   同时唤醒可能仍在等待的循环，避免界面永久卡在“上传资产 9/9”。
   */
  private async reconcileInterrupted(): Promise<void> {
    let changed = false
    const updated: ReleaseRecord[] = []
    for (const record of this.state.records) {
      const waitingAfterPush = (record.status === 'running' || record.status === 'paused') && !!record.afterPush
      if (record.status !== 'interrupted' && record.status !== 'error' && !waitingAfterPush) continue
      if (!record.tag || !record.targetRepo) continue
      const got = await this.fetchRelease(record.targetRepo, record.tag)
      if (!got.data || got.data.draft) continue
      const assets = Array.isArray(got.data.assets) ? (got.data.assets as Record<string, unknown>[]) : []
      if (!this.assetsComplete(assets, record.scope, record.platforms, this.assetPrefixFor(record))) continue
      const active = this.active.get(record.id)
      if (active) {
        const snapshot = assets.map((a) => ({
          name: String(a.name || ''),
          size: Number(a.size) || 0,
          digest: typeof a.digest === 'string' ? a.digest.replace(/^sha256:/i, '') : undefined,
          downloadUrl: typeof a.browser_download_url === 'string' ? a.browser_download_url : undefined
        }))
        record.artifacts = snapshot
        record.releaseUrl =
          typeof got.data.html_url === 'string' && got.data.html_url
            ? got.data.html_url
            : record.releaseUrl || `https://github.com/${record.targetRepo}/releases/tag/${encodeURIComponent(record.tag)}`
        active.paused = false
        this.addLog(record, 'info', '发布服务已完成全部资产，同步发布状态为成功')
        this.finishSuccess(active)
        this.wakePaused(active)
        if (!active.executing) {
          this.active.delete(record.id)
          active.resolve(clone(record))
        }
        changed = true
        continue
      }
      record.artifacts = assets.map((a) => ({
        name: String(a.name || ''),
        size: Number(a.size) || 0,
        digest: typeof a.digest === 'string' ? a.digest.replace(/^sha256:/i, '') : undefined,
        downloadUrl: typeof a.browser_download_url === 'string' ? a.browser_download_url : undefined
      }))
      record.releaseUrl =
        typeof got.data.html_url === 'string' && got.data.html_url
          ? got.data.html_url
          : `https://github.com/${record.targetRepo}/releases/tag/${encodeURIComponent(record.tag)}`
      record.status = 'success'
      record.stage = 'done'
      record.progress = 100
      record.message = `v${record.version} 发布完成（已同步发布服务状态）`
      record.error = undefined
      record.finishedAt = this.now()
      this.addLog(record, 'info', '应用重启后检测到发布已完成，状态已同步为成功')
      updated.push(record)
      changed = true
    }
    if (changed) {
      this.state.remoteFetchedAt = 0
      this.persist()
      // 只广播本次真正改写的记录，避免启动时把所有历史成功版本再次弹成新通知。
      for (const record of updated) this.emit(record)
    }
  }

  /** 读取远端发布记录（可选状态服务或公开 GitHub Releases），失败时回退到上次缓存。 */
  async remoteHistory(force = false): Promise<{ items: ReleaseRemoteRecord[]; error?: string }> {
    const now = this.now()
    if (!force && this.state.remote.length > 0 && now - this.state.remoteFetchedAt < 120_000) {
      return { items: clone(this.state.remote) }
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10_000)
    try {
      const token = process.env.DAWNSTACK_GITHUB_TOKEN || process.env.GH_TOKEN || ''
      const workerBase = this.statusEndpoint.replace(/\/api\/release-status\/?$/, '')
      const useStatusService = !token && !!this.statusEndpoint
      const url = useStatusService
        ? `${workerBase}/api/releases`
        : `https://api.github.com/repos/${this.state.targetRepo}/releases?per_page=30`
      const headers: Record<string, string> = {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'Dawnstack-Release-Node/1.0'
      }
      if (token) headers.Authorization = `Bearer ${token}`
      else if (useStatusService && this.adminToken) headers.Authorization = `Bearer ${this.adminToken}`
      const res = await this.fetchImpl(url, { headers, signal: controller.signal })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const payload = (await res.json()) as unknown
      const list = Array.isArray(payload)
        ? payload
        : payload && typeof payload === 'object' && Array.isArray((payload as { releases?: unknown }).releases)
          ? (payload as { releases: unknown[] }).releases
          : null
      if (!Array.isArray(list)) throw new Error('发布服务返回格式异常')
      const items: ReleaseRemoteRecord[] = list
        .filter((r) => r && typeof r === 'object' && !(r as { draft?: boolean }).draft)
        .map((raw) => {
          const r = raw as Record<string, unknown>
          const tag = String(r.tag_name || r.tag || '')
          const assetsRaw = Array.isArray(r.assets) ? (r.assets as Record<string, unknown>[]) : []
          return {
            tag,
            version: stripV(tag),
            name: String(r.name || tag),
            publishedAt: String(r.published_at || r.publishedAt || r.created_at || ''),
            url: String(r.html_url || r.url || `https://github.com/${this.state.targetRepo}/releases/tag/${encodeURIComponent(tag)}`),
            notes: String(r.body || r.notes || ''),
            prerelease: !!r.prerelease,
            draft: !!r.draft,
            assets: assetsRaw.map((a) => ({
              name: String(a.name || ''),
              size: Number(a.size) || 0,
              digest: typeof a.digest === 'string' ? a.digest.replace(/^sha256:/i, '') : undefined,
              downloadUrl:
                typeof a.browser_download_url === 'string'
                  ? a.browser_download_url
                  : useStatusService && typeof a.download === 'string'
                    ? `${workerBase}${a.download}`
                    : undefined
            }))
          }
        })
      // 每次发布版本的耗时：取本机 Gitea Actions 中该标签主 release 任务（成功）的开始 / 结束时间。
      // 取不到时保留上次缓存的值；仍没有则界面不显示耗时。
      const previous = new Map(this.state.remote.map((r) => [r.tag, r]))
      try {
        const repoDir = this.state.repoDir || this.state.records.find((r) => r.repoDir)?.repoDir || ''
        const durations = await this.fetchGiteaReleaseDurations(repoDir)
        for (const item of items) {
          const current = durations.get(item.tag)
          const cached = previous.get(item.tag)
          if (current) {
            item.durationMs = current.durationMs
            item.startedAt = current.startedAt
            item.finishedAt = current.finishedAt
          } else if (cached?.durationMs) {
            item.durationMs = cached.durationMs
            item.startedAt = cached.startedAt
            item.finishedAt = cached.finishedAt
          }
        }
      } catch {
        // 耗时是增强信息，读取失败不影响历史记录展示
      }
      this.state.remote = items
      this.state.remoteFetchedAt = now
      this.persist()
      return { items: clone(items) }
    } catch (e) {
      return {
        items: clone(this.state.remote),
        error: `读取历史发布记录失败：${e instanceof Error ? e.message : String(e)}`
      }
    } finally {
      clearTimeout(timer)
    }
  }

  async history(force = false): Promise<ReleaseHistoryResult> {
    await this.reconcileInterrupted()
    const remote = await this.remoteHistory(force)
    return {
      repoDir: this.state.repoDir,
      records: this.recordsClone(),
      remote: remote.items,
      ...(remote.error ? { remoteError: remote.error } : {})
    }
  }
}

function recordSummary(notes: string): string {
  const lines = String(notes || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .filter((l) => !/^[#=`-]{2,}/.test(l) || /^-\s+/.test(l))
  const first = lines.find((l) => /^[-*]?\s*\S/.test(l)) || '发布新版本'
  return first.replace(/^[-*]\s*/, '').slice(0, 90)
}
