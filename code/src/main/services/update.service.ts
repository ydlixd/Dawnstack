import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import type { SettingsService } from './settings.service'
import {
  UPDATE_SIGNING_KEY_ID,
  UPDATE_SIGNING_PUBLIC_KEY,
  verifyUpdateManifestSignature
} from './update-signing'
import { PROJECT_REPOSITORY } from '@shared/project'

export const DEFAULT_UPDATE_FEED_URL = `https://api.github.com/repos/${PROJECT_REPOSITORY}/releases/latest`

export type UpdatePackageType = 'full' | 'incremental'

export interface UpdateManifestFile {
  path: string
  sha256: string
  size?: number
}

export interface UpdateManifest {
  version: string
  notes?: string
  url?: string
  sha256?: string
  size?: number
  publishedAt?: string
  mandatory?: boolean
  /** full：完整安装包；incremental：仅包含差异文件的增量补丁包 */
  type?: UpdatePackageType
  /** 增量包基线版本（当前客户端版本必须等于该版本才能应用） */
  fromVersion?: string
  /** 兼容的多个基线版本（新客户端支持从任一基线升级） */
  fromVersions?: string[]
  /** 增量包内的文件清单（相对安装根目录） */
  files?: UpdateManifestFile[]
  /** 新版本中已删除的文件（相对安装根目录） */
  deleted?: string[]
  /** 更新包文件名（用于从 GitHub Release 附件中定位） */
  file?: string
  /** 完整安装包下载地址（增量更新失败/基线不匹配时供用户手动下载） */
  fullUrl?: string
}

export interface UpdateCheckResult {
  status: 'latest' | 'available' | 'not_configured' | 'error'
  currentVersion: string
  latestVersion?: string
  notes?: string
  url?: string
  sha256?: string
  size?: number
  publishedAt?: string
  mandatory?: boolean
  type?: UpdatePackageType
  fromVersion?: string
  fromVersions?: string[]
  files?: UpdateManifestFile[]
  deleted?: string[]
  file?: string
  /** 完整安装包下载地址（自动更新失败时可在登录窗口直接下载） */
  fullUrl?: string
  message?: string
}

export interface UpdateDownloadProgress {
  transferred: number
  total: number
  percent: number
}

export interface UpdateDownloadOptions {
  onProgress?: (progress: UpdateDownloadProgress) => void
}

export interface UpdateDownloadResult {
  ok: boolean
  path?: string
  size?: number
  message?: string
}

export interface IncrementalPrepareResult {
  ok: boolean
  stageDir?: string
  files?: string[]
  deleted?: string[]
  message?: string
}

export function compareVersions(a: string, b: string): number {
  const parse = (v: string): number[] =>
    String(v || '')
      .trim()
      .replace(/^v/i, '')
      .split(/[.+-]/)
      .map((x) => parseInt(x, 10))
      .map((n) => (Number.isFinite(n) ? n : 0))
  const pa = parse(a)
  const pb = parse(b)
  const len = Math.max(pa.length, pb.length, 3)
  for (let i = 0; i < len; i++) {
    const x = pa[i] || 0
    const y = pb[i] || 0
    if (x !== y) return x > y ? 1 : -1
  }
  return 0
}

function normalizeVersion(v: unknown): string {
  return String(v ?? '')
    .trim()
    .replace(/^v/i, '')
}

function isSafeRelativePath(p: string): boolean {
  if (!p || p.includes('\0')) return false
  if (/^[a-zA-Z]:/.test(p) || p.startsWith('/') || p.startsWith('\\')) return false
  const norm = path.posix.normalize(p.replace(/\\/g, '/'))
  if (!norm || norm === '.' || norm === '..' || norm.startsWith('../')) return false
  return true
}

function parseManifestFiles(raw: unknown): UpdateManifestFile[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: UpdateManifestFile[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const r = item as Record<string, unknown>
    const rel = typeof r.path === 'string' ? r.path.replace(/\\/g, '/').trim() : ''
    const sha = typeof r.sha256 === 'string' ? r.sha256.trim().toLowerCase() : ''
    const key = rel.toLowerCase()
    if (!rel || !sha || seen.has(key)) continue
    seen.add(key)
    out.push({
      path: rel,
      sha256: sha,
      size: typeof r.size === 'number' && Number.isFinite(r.size) && r.size >= 0 ? r.size : undefined
    })
  }
  return out.length > 0 ? out : undefined
}

function parseDeletedFiles(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const rel = item.replace(/\\/g, '/').trim()
    if (!rel) continue
    const key = rel.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(rel)
  }
  return out.length > 0 ? out : undefined
}

function fileNameFromUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  try {
    const u = new URL(raw)
    const base = path.posix.basename(decodeURIComponent(u.pathname))
    return base || undefined
  } catch {
    const clean = raw.split(/[?#]/)[0]
    const base = clean.split(/[\\/]/).pop()
    return base || undefined
  }
}

/**
 * Electron 会劫持 fs 对 `*.asar` 路径的访问（把任意 app.asar 当作归档虚拟目录），
 * 导致暂存目录中的真实 `resources/app.asar` 被 stat 成 0 字节目录，从而误判“缺少文件”。
 * 对暂存区文件操作时临时开启 process.noAsar，绕过 Electron 的 asar 文件系统补丁。
 */
function withNoAsarSync<T>(fn: () => T): T {
  const proc = process as NodeJS.Process & { noAsar?: boolean }
  const prev = proc.noAsar
  proc.noAsar = true
  try {
    return fn()
  } finally {
    proc.noAsar = prev ?? false
  }
}

async function withNoAsarAsync<T>(fn: () => Promise<T>): Promise<T> {
  const proc = process as NodeJS.Process & { noAsar?: boolean }
  const prev = proc.noAsar
  proc.noAsar = true
  try {
    return await fn()
  } finally {
    proc.noAsar = prev ?? false
  }
}

function rawExistsSync(file: string): boolean {
  return withNoAsarSync(() => fs.existsSync(file))
}

function rawStatSync(file: string): fs.Stats {
  return withNoAsarSync(() => fs.statSync(file))
}

function rawRmSync(target: string): void {
  withNoAsarSync(() => fs.rmSync(target, { recursive: true, force: true }))
}

function sha256File(file: string): Promise<string> {
  return withNoAsarAsync(
    () =>
      new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256')
        const stream = fs.createReadStream(file)
        stream.on('error', reject)
        stream.on('data', (chunk) => hash.update(chunk))
        stream.on('end', () => resolve(hash.digest('hex')))
      })
  )
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isRetryableFsError(e: unknown): boolean {
  const code = (e as NodeJS.ErrnoException | undefined)?.code
  return code === 'EBUSY' || code === 'EACCES' || code === 'EPERM' || code === 'ENOENT' || code === 'EMFILE' || code === 'ENFILE'
}

async function sha256FileRetry(file: string, attempts = 12): Promise<string> {
  let last: unknown
  for (let i = 0; i < attempts; i++) {
    try {
      return await sha256File(file)
    } catch (e) {
      last = e
      if (!isRetryableFsError(e) || i === attempts - 1) throw e
      await sleepMs(150 + i * 50)
    }
  }
  throw last instanceof Error ? last : new Error(String(last))
}

async function waitForStableFile(abs: string, expectedSize?: number, timeoutMs = 12000): Promise<fs.Stats> {
  const deadline = Date.now() + timeoutMs
  let lastErr: unknown = null
  for (;;) {
    try {
      const st = rawStatSync(abs)
      if (!st.isFile()) throw new Error('目标不是文件')
      if (expectedSize !== undefined && st.size !== expectedSize) {
        lastErr = new Error(`文件大小不符（期望 ${expectedSize}，实际 ${st.size}）`)
      } else {
        // 尝试打开一次，确认文件已可读（规避杀毒软件实时扫描导致的短暂占用/不可访问）
        withNoAsarSync(() => {
          const fd = fs.openSync(abs, 'r')
          fs.closeSync(fd)
        })
        return st
      }
    } catch (e) {
      lastErr = e
    }
    if (Date.now() >= deadline) {
      throw lastErr instanceof Error ? lastErr : new Error('文件长时间不可访问')
    }
    await sleepMs(150)
  }
}

function listFilesRecursive(root: string, base = root, out: string[] = []): string[] {
  for (const entry of withNoAsarSync(() => fs.readdirSync(root, { withFileTypes: true }))) {
    const abs = path.join(root, entry.name)
    if (entry.isDirectory()) {
      listFilesRecursive(abs, base, out)
    } else if (entry.isFile()) {
      out.push(path.relative(base, abs).split(path.sep).join('/'))
    }
  }
  return out
}

/** 规范化更新清单地址：兼容历史 GitHub 网页下载地址（github.com 常不可直连，自动转为 GitHub Releases API） */
export function normalizeUpdateFeedUrl(raw: string): string {
  const v = String(raw || '').trim()
  if (!v) return ''
  const m = /^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/]+)\/releases\/(?:latest\/)?download\/(?:[^/]+\/)?update\.json\/?$/i.exec(v)
  if (m) return `https://api.github.com/repos/${m[1]}/${m[2]}/releases/latest`
  const ml = /^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/]+)\/releases\/latest\/?$/i.exec(v)
  if (ml) return `https://api.github.com/repos/${ml[1]}/${ml[2]}/releases/latest`
  return v
}

/**
 * 更新地址信任判定：仅允许 HTTPS；明文 HTTP 只放行本机回环地址（本地调试/自建镜像）。
 * 明文 HTTP 清单可被中间人篡改，进而绕过签名与 sha256 校验，故一律拒绝。
 */
export function isTrustedUpdateUrl(raw: string): boolean {
  const v = String(raw || '').trim()
  if (!v) return false
  if (/^https:\/\//i.test(v)) return true
  return /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(v)
}

export class UpdateService {
  private lastManifest: UpdateManifest | null = null
  private lastFeedUrl = ''

  constructor(
    private readonly settings: SettingsService,
    private readonly userDataDir: string,
    private readonly currentVersion: string,
    private readonly signingPublicKey: string = String(
      process.env.DAWNSTACK_UPDATE_SIGNING_PUBLIC_KEY || UPDATE_SIGNING_PUBLIC_KEY
    ).replace(/\\n/g, '\n'),
    private readonly signingKeyId: string = String(
      process.env.DAWNSTACK_UPDATE_SIGNING_KEY_ID || UPDATE_SIGNING_KEY_ID
    ).trim()
  ) {}

  feedUrl(override?: string): string {
    const candidates = [override, this.settings.get().updateFeedUrl, process.env.DAWNSTACK_UPDATE_URL, DEFAULT_UPDATE_FEED_URL]
    for (const c of candidates) {
      const v = normalizeUpdateFeedUrl(String(c ?? ''))
      if (v) return v
    }
    return ''
  }

  async check(override?: string): Promise<UpdateCheckResult> {
    const currentVersion = this.currentVersion
    const configuredFeed = this.feedUrl(override)
    if (!configuredFeed) {
      return { status: 'not_configured', currentVersion, message: '尚未配置更新清单 URL（可在 设置 中填写）' }
    }
    if (!isTrustedUpdateUrl(configuredFeed)) {
      return {
        status: 'error',
        currentVersion,
        message: '更新清单地址必须是 https:// 开头（明文 http:// 仅允许本机回环地址）'
      }
    }
    // 自定义/历史清单不可达时自动回退到默认 GitHub Releases API 清单（显式覆盖地址时不回退）
    const feeds = [configuredFeed]
    if (!String(override || '').trim() && configuredFeed !== DEFAULT_UPDATE_FEED_URL) feeds.push(DEFAULT_UPDATE_FEED_URL)
    let lastError: UpdateCheckResult | null = null
    for (const feed of feeds) {
      const result = await this.checkSingleFeed(feed)
      if (result.status !== 'error') return result
      lastError = result
    }
    return lastError || { status: 'error', currentVersion, message: '检查更新失败' }
  }

  private async checkSingleFeed(feed: string): Promise<UpdateCheckResult> {
    const currentVersion = this.currentVersion
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), 15000)
    try {
      const res = await fetch(feed, { signal: abort.signal, headers: { Accept: 'application/json', 'User-Agent': 'Dawnstack-Desktop' } })
      const text = await res.text()
      if (!res.ok) return { status: 'error', currentVersion, message: `检查更新失败（HTTP ${res.status}）` }
      let raw: unknown
      try {
        raw = JSON.parse(text)
      } catch {
        return { status: 'error', currentVersion, message: '更新清单不是合法 JSON' }
      }
      if (!raw || typeof raw !== 'object') return { status: 'error', currentVersion, message: '更新清单格式不正确' }
      let m = raw as Record<string, unknown>
      let signedObject: Record<string, unknown> = m
      let fullUrl: string | undefined
      // 兼容 GitHub Releases API（/repos/{owner}/{repo}/releases/latest）返回结构
      if (typeof m.tag_name === 'string' && Array.isArray(m.assets)) {
        const assets = (m.assets as Record<string, unknown>[]).filter((a) => a && typeof a === 'object')
        const findAsset = (pred: (name: string) => boolean): Record<string, unknown> | undefined =>
          assets.find((a) => typeof a.name === 'string' && pred(String(a.name)))
        let assetManifest: Record<string, unknown> = {}
        const updateAsset = findAsset((n) => n.toLowerCase() === 'update.json')
        if (updateAsset && typeof updateAsset.url === 'string') {
          try {
            const ar = await fetch(updateAsset.url, {
              signal: abort.signal,
              headers: { Accept: 'application/octet-stream', 'User-Agent': 'Dawnstack-Desktop' },
              redirect: 'follow'
            })
            if (ar.ok) {
              const aj = (await ar.json()) as unknown
              if (aj && typeof aj === 'object' && !Array.isArray(aj)) assetManifest = aj as Record<string, unknown>
            }
          } catch {
            // 忽略 update.json 读取失败，回退到 Release 信息
          }
        }
        if (Object.keys(assetManifest).length > 0) signedObject = assetManifest
        const version = normalizeVersion(assetManifest.version || m.tag_name)
        if (!version) return { status: 'error', currentVersion, message: 'GitHub Release 缺少版本信息' }
        const type: UpdatePackageType = assetManifest.type === 'incremental' ? 'incremental' : 'full'
        const hintName =
          (typeof assetManifest.file === 'string' ? path.basename(assetManifest.file.replace(/\\/g, '/')) : '') ||
          fileNameFromUrl(assetManifest.url)
        let pkgAsset: Record<string, unknown> | undefined
        if (type === 'incremental') {
          pkgAsset =
            (hintName ? findAsset((n) => n.toLowerCase() === hintName.toLowerCase()) : undefined) ||
            findAsset((n) => /^(?:Dawnstack|QianShou)-Update-.*\.(7z|zip)$/i.test(n)) ||
            findAsset((n) => /\.(7z|zip)$/i.test(n))
        } else {
          pkgAsset =
            (hintName ? findAsset((n) => n.toLowerCase() === hintName.toLowerCase()) : undefined) ||
            findAsset((n) => n.toLowerCase() === `dawnstack-${version}-windows-x64.zip`.toLowerCase()) ||
            findAsset((n) => n.toLowerCase() === `dawnstack-${version}-windows-x64.exe`.toLowerCase()) ||
            findAsset((n) => /^Dawnstack-.*-windows-.*\.(exe|msi|zip)$/i.test(n)) ||
            findAsset((n) => n.toLowerCase() === `dawnstack-setup-${version}.exe`.toLowerCase()) ||
            findAsset((n) => n.toLowerCase() === `qianshou-setup-${version}.exe`.toLowerCase()) ||
            findAsset((n) => /^(?:Dawnstack|QianShou)-Setup-.*\.(exe|msi|zip|dmg|pkg)$/i.test(n)) ||
            findAsset((n) => /\.(exe|msi|zip|dmg|pkg)$/i.test(n))
        }
        const assetUrl = pkgAsset && typeof pkgAsset.url === 'string' ? pkgAsset.url : undefined
        const digest = pkgAsset && typeof pkgAsset.digest === 'string' ? pkgAsset.digest.replace(/^sha256:/i, '').toLowerCase() : undefined
        const fullAsset =
          findAsset((n) => n.toLowerCase() === `dawnstack-${version}-windows-x64.zip`.toLowerCase()) ||
          findAsset((n) => n.toLowerCase() === `dawnstack-${version}-windows-x64.exe`.toLowerCase()) ||
          findAsset((n) => /^Dawnstack-.*-windows-.*\.(exe|msi|zip)$/i.test(n)) ||
          findAsset((n) => n.toLowerCase() === `dawnstack-setup-${version}.exe`.toLowerCase()) ||
          findAsset((n) => n.toLowerCase() === `qianshou-setup-${version}.exe`.toLowerCase()) ||
          findAsset((n) => /^(?:Dawnstack|QianShou)-Setup-.*\.(exe|msi|zip)$/i.test(n))
        const fullAssetUrl =
          fullAsset && typeof fullAsset.browser_download_url === 'string' ? fullAsset.browser_download_url : undefined
        const manifestFullUrl =
          typeof assetManifest.fullUrl === 'string' && /^https?:\/\//i.test(assetManifest.fullUrl.trim())
            ? assetManifest.fullUrl.trim()
            : undefined
        fullUrl = manifestFullUrl || fullAssetUrl
        m = {
          version,
          type,
          fromVersion: assetManifest.fromVersion,
          fromVersions: assetManifest.fromVersions,
          files: assetManifest.files,
          deleted: assetManifest.deleted,
          // GitHub API 返回的附件下载地址（/releases/assets/{id}）不含扩展名；
          // 保留真实附件文件名（hintName），让下载后的文件扩展名与 zip / exe / 7z 一致。
          file: assetManifest.file || hintName || undefined,
          notes: typeof assetManifest.notes === 'string' ? assetManifest.notes : typeof m.body === 'string' ? m.body : undefined,
          url: assetUrl || (typeof assetManifest.url === 'string' ? assetManifest.url : undefined),
          sha256: typeof assetManifest.sha256 === 'string' ? assetManifest.sha256 : digest,
          size:
            typeof assetManifest.size === 'number' && Number.isFinite(assetManifest.size)
              ? assetManifest.size
              : pkgAsset && typeof pkgAsset.size === 'number' && Number.isFinite(pkgAsset.size)
                ? pkgAsset.size
                : undefined,
          publishedAt:
            typeof assetManifest.publishedAt === 'string'
              ? assetManifest.publishedAt
              : typeof m.published_at === 'string'
                ? String(m.published_at).slice(0, 10)
                : undefined,
          mandatory: assetManifest.mandatory === true,
          fullUrl
        }
      }
      if (!fullUrl && typeof m.fullUrl === 'string' && /^https?:\/\//i.test(m.fullUrl.trim())) {
        fullUrl = m.fullUrl.trim()
      }
      const version = normalizeVersion(m.version)
      if (!version) return { status: 'error', currentVersion, message: '更新清单缺少 version 字段' }
      const type: UpdatePackageType = m.type === 'incremental' ? 'incremental' : 'full'
      const fromVersion = normalizeVersion(m.fromVersion) || undefined
      const fromVersions = Array.isArray(m.fromVersions)
        ? Array.from(new Set((m.fromVersions as unknown[]).map((v) => normalizeVersion(v)).filter(Boolean)))
        : undefined
      const files = parseManifestFiles(m.files)
      const deleted = parseDeletedFiles(m.deleted)
      const file = typeof m.file === 'string' && m.file.trim() ? path.basename(m.file.trim().replace(/\\/g, '/')) : undefined
      const manifest: UpdateManifest = {
        version,
        notes: typeof m.notes === 'string' ? m.notes : undefined,
        url: typeof m.url === 'string' ? m.url.trim() : undefined,
        sha256: typeof m.sha256 === 'string' ? m.sha256.trim().toLowerCase() : undefined,
        size: typeof m.size === 'number' && Number.isFinite(m.size) && m.size >= 0 ? m.size : undefined,
        publishedAt: typeof m.publishedAt === 'string' ? m.publishedAt : undefined,
        mandatory: m.mandatory === true,
        type,
        fromVersion,
        fromVersions: fromVersions && fromVersions.length > 0 ? fromVersions : undefined,
        files,
        deleted,
        file,
        fullUrl
      }
      if (type === 'incremental') {
        if (!manifest.fromVersion) {
          return { status: 'error', currentVersion, latestVersion: version, fullUrl, message: '增量更新清单缺少 fromVersion 基线版本' }
        }
        if (!manifest.files || manifest.files.length === 0) {
          return { status: 'error', currentVersion, latestVersion: version, fullUrl, message: '增量更新清单缺少 files 文件校验列表' }
        }
        if (manifest.files.some((f) => !isSafeRelativePath(f.path))) {
          return { status: 'error', currentVersion, latestVersion: version, fullUrl, message: '增量更新清单包含非法文件路径' }
        }
        if (manifest.files.some((f) => !/^[a-f0-9]{64}$/.test(f.sha256))) {
          return { status: 'error', currentVersion, latestVersion: version, fullUrl, message: '增量更新清单包含无效的文件 SHA-256' }
        }
        if (manifest.deleted?.some((p) => !isSafeRelativePath(p))) {
          return { status: 'error', currentVersion, latestVersion: version, fullUrl, message: '增量更新清单包含非法删除路径' }
        }
      }
      // 注意：this.lastManifest / lastFeedUrl 的赋值必须在「sha256 / 签名 / 基线 / 地址校验全部通过之后」，
      // 否则校验失败分支虽然 return 了 error，但 download() / prepareIncremental() 仍能拿到
      // 未通过校验的清单继续下载与安装（安全修复 M-06 的顺序补强）。
      const cmp = compareVersions(version, currentVersion)
      if (cmp > 0) {
        // 全量包与增量包一律要求 sha256：缺失或非法即拒绝，避免下载到未经完整性校验的安装包。
        // 放在 cmp > 0 分支内，避免「已是最新版本」被误报成清单错误。
        if (!manifest.sha256 || !/^[a-f0-9]{64}$/.test(manifest.sha256)) {
          return {
            status: 'error',
            currentVersion,
            latestVersion: version,
            type,
            fullUrl,
            message: '更新清单缺少有效的 sha256 校验值，已拒绝该更新源'
          }
        }
        // 公开版默认不内置签名公钥，此时只强制 HTTPS 与清单 SHA-256；部署者显式配置公钥后
        // 才要求清单带签名并通过 Ed25519 校验（不再把旧发布密钥当作默认信任根）。
        if (String(this.signingPublicKey || '').trim()) {
          const signed = signedObject && typeof signedObject.signature === 'object' && signedObject.signature !== null
          if (!signed) {
            return {
              status: 'error',
              currentVersion,
              latestVersion: version,
              type,
              fromVersion: manifest.fromVersion,
              fullUrl,
              message: '更新清单缺少数字签名，已拒绝该更新源（已配置更新签名公钥）'
            }
          }
          const sigCheck = verifyUpdateManifestSignature(signedObject, this.signingPublicKey, this.signingKeyId)
          if (!sigCheck.ok) {
            return {
              status: 'error',
              currentVersion,
              latestVersion: version,
              type,
              fromVersion: manifest.fromVersion,
              fullUrl,
              message: `更新清单数字签名校验失败：${sigCheck.message || '签名无效'}`
            }
          }
        }
        const baselines = Array.from(new Set([manifest.fromVersion, ...(manifest.fromVersions || [])].filter((v): v is string => !!v)))
        if (type === 'incremental' && !baselines.some((v) => compareVersions(currentVersion, v) === 0)) {
          const listText = baselines.map((v) => `v${v}`).join(' / ')
          return {
            status: 'error',
            currentVersion,
            latestVersion: version,
            type,
            fromVersion: manifest.fromVersion,
            fromVersions: manifest.fromVersions,
            fullUrl,
            message: `发现新版本 v${version}，但增量更新包仅支持从 ${listText} 升级（当前 v${currentVersion}），请安装完整安装包`
          }
        }
        if (!manifest.url || !/^https?:\/\//i.test(manifest.url)) {
          return { status: 'error', currentVersion, latestVersion: version, fullUrl, message: '发现新版本，但更新清单中的下载地址无效' }
        }
        // 所有校验（sha256 / 签名 / 基线 / 下载地址）通过后才缓存清单，供 download() 与 prepareIncremental() 使用
        this.lastManifest = manifest
        this.lastFeedUrl = feed
        return {
          status: 'available',
          currentVersion,
          latestVersion: version,
          notes: manifest.notes,
          url: manifest.url,
          sha256: manifest.sha256,
          size: manifest.size,
          publishedAt: manifest.publishedAt,
          mandatory: manifest.mandatory,
          type: manifest.type,
          fromVersion: manifest.fromVersion,
          fromVersions: manifest.fromVersions,
          files: manifest.files,
          deleted: manifest.deleted,
          file: manifest.file,
          fullUrl: manifest.fullUrl
        }
      }
      return {
        status: 'latest',
        currentVersion,
        latestVersion: version,
        notes: manifest.notes,
        publishedAt: manifest.publishedAt,
        fullUrl: manifest.fullUrl,
        message: `当前已是最新版本 v${currentVersion}`
      }
    } catch (e) {
      const cause = (e as { cause?: { code?: string; message?: string } } | undefined)?.cause
      const base = e instanceof Error ? (e.name === 'AbortError' ? '检查更新超时' : e.message) : String(e)
      const msg = base === 'fetch failed' && cause ? `fetch failed（${cause.code || cause.message || '网络不可达'}）` : base
      return { status: 'error', currentVersion, message: `检查更新失败：${msg}` }
    } finally {
      clearTimeout(timer)
    }
  }

  /** 下载最近一次 check() 发现的新版本更新包并校验 SHA-256 */
  async download(opts?: UpdateDownloadOptions): Promise<UpdateDownloadResult> {
    const manifest = this.lastManifest
    if (!manifest?.url || !manifest.version) return { ok: false, message: '请先执行“检查更新”' }
    if (!/^https?:\/\//i.test(manifest.url)) return { ok: false, message: '下载地址无效' }
    // 硬性前置校验：任何缺少 sha256 的清单都不允许下载，避免绕过 check() 后的完整性与真实性缺口
    if (!manifest.sha256 || !/^[a-f0-9]{64}$/.test(manifest.sha256)) {
      return { ok: false, message: '更新清单缺少有效的 sha256 校验值，已拒绝下载' }
    }
    // 上方已完成校验，这里再做一次显式字符串化：避免 TS 在某些控制流下仍把 sha256 视为 string | undefined
    const expectedSha = String(manifest.sha256 || '').toLowerCase()
    const dir = path.join(this.userDataDir, 'updates')
    fs.mkdirSync(dir, { recursive: true })
    const safeVersion = manifest.version.replace(/[^0-9A-Za-z._-]/g, '_')
    const ext = /\.(exe|msi|zip|7z|dmg|pkg)(\?|$)/i.exec(manifest.file || manifest.url)?.[1]?.toLowerCase() || 'exe'
    const prefix = manifest.type === 'incremental' ? 'Dawnstack-Update' : 'Dawnstack-Setup'
    const target = path.join(dir, `${prefix}-${safeVersion}.${ext}`)
    const tmp = target + '.download'
    const notify = (transferred: number, total: number, force = false): void => {
      if (!opts?.onProgress) return
      try {
        const percent = total > 0 ? Math.min(100, Math.floor((transferred / total) * 100)) : 0
        opts.onProgress({ transferred, total, percent })
      } catch {
        // 进度回调异常不影响下载
      }
    }
    if (fs.existsSync(target)) {
      try {
        const existingSha = await sha256File(target)
        if (existingSha.toLowerCase() === expectedSha) {
          const existingSize = fs.statSync(target).size
          notify(existingSize, existingSize, true)
          return { ok: true, path: target, size: existingSize, message: `已存在校验通过的更新包：${target}` }
        }
      } catch {
        // 忽略缓存校验失败，重新下载
      }
    }
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), 30 * 60 * 1000)
    try {
      const isGithubAsset = /^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/releases\/assets\//i.test(manifest.url)
      const headers: Record<string, string> = {
        'User-Agent': 'Dawnstack-Desktop',
        ...(isGithubAsset ? { Accept: 'application/octet-stream' } : {})
      }
      // 分片并发下载：GitHub Release 附件与更新服务端均支持 Range，可显著提升单连接受限网络下的下载速度
      const envConnections = Number(process.env.DAWNSTACK_UPDATE_CONNECTIONS || 8)
      const connections = Math.max(1, Math.min(16, Number.isFinite(envConnections) ? Math.floor(envConnections) : 8))
      const declaredTotal = Number(manifest.size || 0)
      if (declaredTotal >= 512 * 1024 && connections > 1) {
        notify(0, declaredTotal, true)
        const parallel = await this.downloadParallel(manifest.url, tmp, declaredTotal, connections, headers, (t, tot) => notify(t, tot), abort.signal)
        if (parallel.status === 'ok') {
          const digest = await sha256File(tmp).catch(() => '')
          if (digest.toLowerCase() !== expectedSha) {
            try {
              fs.unlinkSync(tmp)
            } catch {
              // ignore
            }
            return { ok: false, message: '更新包 SHA-256 校验失败，已删除下载文件' }
          }
          const size = fs.statSync(tmp).size
          fs.renameSync(tmp, target)
          notify(size, declaredTotal || size, true)
          return { ok: true, path: target, size, message: `已下载：${target}` }
        }
        if (parallel.status === 'error') {
          if (abort.signal.aborted) return { ok: false, message: '下载失败：下载超时' }
          return { ok: false, message: `下载失败：${parallel.message || '分片下载失败'}` }
        }
        // 服务端不支持 Range：回退单连接下载
      }
      const res = await fetch(manifest.url, {
        signal: abort.signal,
        headers
      })
      if (!res.ok || !res.body) return { ok: false, message: `下载失败（HTTP ${res.status}）` }
      const headerTotal = Number(res.headers.get('content-length') || 0)
      const total = Number.isFinite(headerTotal) && headerTotal > 0 ? headerTotal : Number(manifest.size || 0)
      notify(0, total, true)
      const hash = crypto.createHash('sha256')
      const reader = res.body.getReader()
      const fd = fs.openSync(tmp, 'w')
      let size = 0
      let lastNotifyAt = 0
      let lastPercent = -1
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (value) {
            fs.writeSync(fd, Buffer.from(value))
            hash.update(value)
            size += value.byteLength
            const now = Date.now()
            const pct = total > 0 ? Math.floor((size / total) * 100) : -1
            if (now - lastNotifyAt >= 120 || (pct >= 0 && pct >= lastPercent + 1)) {
              lastNotifyAt = now
              lastPercent = pct
              notify(size, total)
            }
          }
        }
      } finally {
        fs.closeSync(fd)
      }
      const digest = hash.digest('hex')
      if (digest.toLowerCase() !== expectedSha) {
        try {
          fs.unlinkSync(tmp)
        } catch {
          // ignore
        }
        return { ok: false, message: '更新包 SHA-256 校验失败，已删除下载文件' }
      }
      fs.renameSync(tmp, target)
      notify(size, total || size, true)
      return { ok: true, path: target, size, message: `已下载：${target}` }
    } catch (e) {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp)
      } catch {
        // ignore
      }
      const msg = e instanceof Error ? (e.name === 'AbortError' ? '下载超时' : e.message) : String(e)
      return { ok: false, message: `下载失败：${msg}` }
    } finally {
      clearTimeout(timer)
    }
  }

  /** 多连接 Range 分片下载到临时文件；服务端不支持 Range 时返回 unsupported 以便回退单连接 */
  private async downloadParallel(
    url: string,
    tmp: string,
    total: number,
    connections: number,
    headers: Record<string, string>,
    notify: (transferred: number, total: number) => void,
    outerSignal: AbortSignal
  ): Promise<{ status: 'ok' | 'unsupported' | 'error'; message?: string }> {
    const chunkSize = Math.max(1024 * 1024, Math.min(8 * 1024 * 1024, Math.ceil(total / (connections * 2))))
    const ranges: Array<{ start: number; end: number }> = []
    for (let start = 0; start < total; start += chunkSize) {
      ranges.push({ start, end: Math.min(total - 1, start + chunkSize - 1) })
    }
    const inner = new AbortController()
    const onOuterAbort = (): void => inner.abort()
    if (outerSignal.aborted) inner.abort()
    else outerSignal.addEventListener('abort', onOuterAbort, { once: true })
    const fd = fs.openSync(tmp, 'w')
    let nextIndex = 0
    let transferred = 0
    let unsupported = false
    let finished = false
    let lastNotifyAt = 0
    const notifyThrottled = (): void => {
      const now = Date.now()
      if (now - lastNotifyAt >= 120) {
        lastNotifyAt = now
        notify(transferred, total)
      }
    }
    try {
      await new Promise<void>((resolve, reject) => {
        let active = 0
        const fail = (err: Error): void => {
          if (finished) return
          finished = true
          inner.abort()
          reject(err)
        }
        const worker = async (): Promise<void> => {
          active++
          try {
            while (!finished) {
              const idx = nextIndex++
              if (idx >= ranges.length) break
              const { start, end } = ranges[idx]
              let chunkDone = false
              for (let attempt = 0; attempt < 4 && !finished; attempt++) {
                try {
                  const res = await fetch(url, {
                    signal: inner.signal,
                    headers: { ...headers, Range: `bytes=${start}-${end}` }
                  })
                  if (res.status === 200) {
                    unsupported = true
                    try {
                      await res.body?.cancel()
                    } catch {
                      // ignore
                    }
                    fail(new Error('RANGE_UNSUPPORTED'))
                    return
                  }
                  if (res.status !== 206 || !res.body) throw new Error(`HTTP ${res.status}`)
                  const contentRange = res.headers.get('content-range') || ''
                  if (contentRange && !contentRange.startsWith(`bytes ${start}-${end}/`)) {
                    throw new Error('Range 响应区间不匹配')
                  }
                  const reader = res.body.getReader()
                  let pos = start
                  for (;;) {
                    const { done, value } = await reader.read()
                    if (done) break
                    if (value) {
                      const buf = Buffer.from(value)
                      let off = 0
                      while (off < buf.length) {
                        const n = fs.writeSync(fd, buf, off, buf.length - off, pos + off)
                        off += n
                      }
                      pos += buf.length
                      transferred += buf.length
                      notifyThrottled()
                    }
                  }
                  if (pos !== end + 1) throw new Error(`分片长度不匹配（${pos - start}/${end - start + 1}）`)
                  chunkDone = true
                  break
                } catch (e) {
                  if (finished) return
                  if (attempt >= 3 || inner.signal.aborted) throw e
                  await new Promise((r) => setTimeout(r, 350 * (attempt + 1)))
                }
              }
              if (!chunkDone) throw new Error('分片下载失败')
            }
          } catch (e) {
            if (unsupported) {
              fail(new Error('RANGE_UNSUPPORTED'))
            } else {
              fail(e instanceof Error ? e : new Error(String(e)))
            }
          } finally {
            active--
            if (!finished && active === 0) {
              finished = true
              resolve()
            }
          }
        }
        const workerCount = Math.min(connections, ranges.length)
        for (let i = 0; i < workerCount; i++) void worker()
      })
      if (unsupported) {
        try {
          fs.closeSync(fd)
        } catch {
          // ignore
        }
        try {
          fs.unlinkSync(tmp)
        } catch {
          // ignore
        }
        return { status: 'unsupported' }
      }
      fs.ftruncateSync(fd, total)
      fs.closeSync(fd)
      notify(total, total)
      return { status: 'ok' }
    } catch (e) {
      try {
        fs.closeSync(fd)
      } catch {
        // ignore
      }
      try {
        fs.unlinkSync(tmp)
      } catch {
        // ignore
      }
      if (unsupported) return { status: 'unsupported' }
      return { status: 'error', message: e instanceof Error ? e.message : String(e) }
    } finally {
      outerSignal.removeEventListener('abort', onOuterAbort)
    }
  }

  /**
   * 解压增量更新包到独立暂存目录，并按清单逐文件校验 SHA-256 / 大小。
   * 校验通过后由重启助手在应用退出后覆盖安装目录。
   */
  async prepareIncremental(packagePath: string, extractorPath: string): Promise<IncrementalPrepareResult> {
    const manifest = this.lastManifest
    if (!manifest || manifest.type !== 'incremental') {
      return { ok: false, message: '当前更新清单不是增量更新包' }
    }
    if (!manifest.files || manifest.files.length === 0) {
      return { ok: false, message: '增量更新清单缺少 files 文件校验列表' }
    }
    if (!packagePath || !fs.existsSync(packagePath)) {
      return { ok: false, message: '增量更新包不存在' }
    }
    if (!extractorPath || !fs.existsSync(extractorPath)) {
      return { ok: false, message: '缺少更新解压工具（7za.exe）' }
    }
    const safeVersion = manifest.version.replace(/[^0-9A-Za-z._-]/g, '_')
    // 每次使用独立暂存目录，避免上一轮残留文件被杀毒/索引进程占用导致覆盖失败
    const stageDir = path.join(this.userDataDir, 'updates', `stage-${safeVersion}-${Date.now().toString(36)}`)
    const cleanup = async (): Promise<void> => {
      for (let i = 0; i < 12; i++) {
        try {
          rawRmSync(stageDir)
          if (!rawExistsSync(stageDir)) return
        } catch {
          // 可能被杀毒软件/索引服务短暂占用，重试
        }
        await sleepMs(150 + i * 50)
      }
    }
    // 顺带清理旧版固定名称暂存目录（失败不影响本次更新）
    try {
      rawRmSync(path.join(this.userDataDir, 'updates', `stage-${safeVersion}`))
    } catch {
      // ignore
    }
    fs.mkdirSync(stageDir, { recursive: true })
    try {
      await new Promise<void>((resolve, reject) => {
        const child = spawn(extractorPath, ['x', packagePath, `-o${stageDir}`, '-y', '-bb0'], { windowsHide: true })
        let stderr = ''
        child.stderr?.on('data', (d) => {
          stderr += String(d)
          if (stderr.length > 4000) stderr = stderr.slice(-4000)
        })
        const timer = setTimeout(() => {
          try {
            child.kill()
          } catch {
            // ignore
          }
          reject(new Error('解压超时'))
        }, 5 * 60 * 1000)
        child.on('error', (e) => {
          clearTimeout(timer)
          reject(e)
        })
        child.on('close', (code) => {
          clearTimeout(timer)
          if (code === 0) resolve()
          else reject(new Error(stderr.trim() || `解压失败（退出码 ${code}）`))
        })
      })
      const stageRoot = path.resolve(stageDir)
      const declared = new Map(manifest.files.map((f) => [path.posix.normalize(f.path).toLowerCase(), f]))
      // 刚解压完成时杀毒软件可能正在实时扫描，短暂锁定/延迟暴露文件：等待文件稳定并可读后再校验
      const waitDeadline = Date.now() + 12000
      let actualFiles: string[] = []
      for (;;) {
        try {
          actualFiles = listFilesRecursive(stageDir)
          const declaredKeys = new Set(manifest.files.map((f) => path.posix.normalize(f.path).toLowerCase()))
          let ready = true
          for (const f of manifest.files) {
            const abs = path.resolve(stageRoot, ...f.path.split('/'))
            if (!rawExistsSync(abs)) {
              ready = false
              break
            }
          }
          if (ready) {
            for (const rel of actualFiles) {
              if (!declaredKeys.has(path.posix.normalize(rel).toLowerCase())) {
                throw new Error(`增量更新包包含未声明文件：${rel}`)
              }
            }
            break
          }
          if (Date.now() >= waitDeadline) throw new Error(`增量更新包缺少文件：${manifest.files.map((f) => f.path).join('、')}`)
          await sleepMs(200)
        } catch (e) {
          if (e instanceof Error && e.message.startsWith('增量更新包包含未声明文件')) throw e
          if (Date.now() >= waitDeadline) {
            const missing = manifest.files.find((f) => !rawExistsSync(path.resolve(stageRoot, ...f.path.split('/'))))
            throw new Error(`增量更新包缺少文件：${missing ? missing.path : (e instanceof Error ? e.message : String(e))}`)
          }
          await sleepMs(200)
        }
      }
      for (const f of manifest.files) {
        if (!isSafeRelativePath(f.path)) throw new Error(`非法文件路径：${f.path}`)
        const abs = path.resolve(stageRoot, ...f.path.split('/'))
        if (!abs.startsWith(stageRoot + path.sep)) throw new Error(`非法文件路径：${f.path}`)
        let stableErr: unknown = null
        try {
          const st = await waitForStableFile(abs, f.size, 12000)
          if (f.size === undefined) void st
        } catch (e) {
          stableErr = e
        }
        if (stableErr) {
          if (!rawExistsSync(abs)) throw new Error(`增量更新包缺少文件：${f.path}`)
          if (stableErr instanceof Error && /期望/.test(stableErr.message)) throw new Error(`文件大小校验失败：${f.path}`)
          throw new Error(`增量更新包文件不可访问：${f.path}（${stableErr instanceof Error ? stableErr.message : String(stableErr)}）`)
        }
        if (f.size !== undefined) {
          const size = rawStatSync(abs).size
          if (size !== f.size) throw new Error(`文件大小校验失败：${f.path}`)
        }
        const digest = await sha256FileRetry(abs)
        if (digest.toLowerCase() !== f.sha256.toLowerCase()) throw new Error(`文件 SHA-256 校验失败：${f.path}`)
      }
      for (const rel of manifest.deleted || []) {
        if (!isSafeRelativePath(rel)) throw new Error(`非法删除路径：${rel}`)
      }
      return {
        ok: true,
        stageDir,
        files: manifest.files.map((f) => f.path),
        deleted: manifest.deleted || []
      }
    } catch (e) {
      await cleanup()
      return { ok: false, message: e instanceof Error ? e.message : String(e) }
    }
  }

  get feed(): string {
    return this.lastFeedUrl
  }
}
