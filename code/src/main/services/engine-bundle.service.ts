import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { AGENTS } from '@shared/agents'
import { defaultAgentInstallDir } from '../utils/default-paths'
import type { AgentKey } from '@shared/types'
import type { AdapterRegistry } from '../adapters/registry'
import type { SettingsService } from './settings.service'

interface BundlePlan {
  archive: string
  keys: AgentKey[]
  /** true 表示压缩包内是多个引擎目录，直接解压到 agents 根目录 */
  multi?: boolean
}

const LOCAL_PLANS: { archive: string; key: AgentKey }[] = [
  { archive: 'workbuddy.7z', key: 'workbuddy' },
  { archive: 'deepseek.7z', key: 'deepseek' },
  { archive: 'opencode.7z', key: 'opencode' },
  { archive: 'claude.7z', key: 'claude' },
  { archive: 'codex.7z', key: 'codex' },
  { archive: 'gemini.7z', key: 'gemini' },
  { archive: 'copilot.7z', key: 'copilot' }
]

const PLANS: BundlePlan[] = [
  {
    archive: 'downloadable.7z',
    keys: ['deveco', 'kimi', 'hermes', 'cursor', 'grok', 'aider', 'qwen', 'doubao', 'glm', 'comate', 'spark', 'hunyuan', 'minimax'],
    multi: true
  },
  ...LOCAL_PLANS.map((p) => ({ archive: p.archive, keys: [p.key] }))
]

export interface ProvisionResult {
  bundleDir?: string
  extracted: AgentKey[]
  failed: string[]
  skipped: boolean
}

export function resolveBundleDir(extra?: string): string | undefined {
  const candidates = [
    extra,
    process.env.DAWNSTACK_ENGINE_BUNDLES_DIR,
    process.resourcesPath ? path.join(process.resourcesPath, 'engine-bundles') : '',
    path.join(__dirname, '../../engine-bundles'),
    path.join(__dirname, '../../../engine-bundles')
  ].filter((p): p is string => !!p)
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, '7za.exe')) && fs.existsSync(path.join(dir, 'downloadable.7z'))) return dir
  }
  return undefined
}

export function findBundledExecutable(dir: string, key: AgentKey): string | undefined {
  const manifest = AGENTS[key]
  if (!manifest) return undefined
  const candidates: string[] = []
  if (manifest.bundleBin) candidates.push(path.join(dir, manifest.bundleBin))
  if (manifest.install) {
    const spec = manifest.install
    const bin = spec.bin
    const names =
      process.platform === 'win32'
        ? [`${bin}.exe`, `${bin}.cmd`, `${bin}.bat`, bin]
        : [bin, `${bin}.cmd`]
    const binDirs = spec.kind === 'npm' ? [path.join(dir, 'node_modules', '.bin')] : [path.join(dir, 'bin')]
    for (const bd of binDirs) for (const n of names) candidates.push(path.join(bd, n))
  }
  return candidates.find((p) => fs.existsSync(p))
}

function extract7z(sevenZip: string, archive: string, dest: string): Promise<void> {
  if (!fs.existsSync(archive)) return Promise.reject(new Error(`缺少引擎压缩包：${path.basename(archive)}`))
  return new Promise((resolve, reject) => {
    fs.mkdirSync(dest, { recursive: true })
    const child = spawn(sevenZip, ['x', archive, `-o${dest}`, '-y', '-bb0'], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let err = ''
    child.stderr?.on('data', (d: Buffer) => {
      err = (err + d.toString()).slice(-2000)
    })
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // ignore
      }
      reject(new Error(`解压超时：${path.basename(archive)}`))
    }, 10 * 60 * 1000)
    child.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(new Error(`解压失败（${code}）：${path.basename(archive)} ${err.trim().slice(-300)}`))
    })
  })
}

function ensureWritableDir(preferred: string, fallback?: string): string {
  const tryDir = (dir: string): boolean => {
    try {
      fs.mkdirSync(dir, { recursive: true })
      fs.accessSync(dir, fs.constants.W_OK)
      return true
    } catch {
      return false
    }
  }
  if (tryDir(preferred)) return preferred
  if (fallback && tryDir(fallback)) return fallback
  throw new Error(`无法写入引擎安装目录：${preferred}（以及回退目录）`)
}

/**
 * 首次启动时，将安装包内预置的引擎压缩包自动解压到指定目录（默认用户主目录下的 Dawnstack/agents），
 * 自动写入路径并重新检测；本机已检测可用的引擎不会重复解压。
 */
export async function provisionBundledEngines(opts: {
  settings: SettingsService
  registry: AdapterRegistry
  fallbackBaseDir?: string
  bundleDir?: string
  onProgress?: (message: string) => void
}): Promise<ProvisionResult> {
  const { settings, registry, fallbackBaseDir, onProgress } = opts
  const bundleDir = resolveBundleDir(opts.bundleDir)
  const missing = new Set(registry.getAllStatuses().filter((s) => !s.online).map((s) => s.key))
  if (!bundleDir) return { extracted: [], failed: [], skipped: true }
  if (missing.size === 0) return { bundleDir, extracted: [], failed: [], skipped: true }

  let base = path.resolve(String(settings.get().agentInstallDir || '').trim() || defaultAgentInstallDir())
  try {
    base = ensureWritableDir(base, fallbackBaseDir ? path.resolve(fallbackBaseDir) : undefined)
  } catch (e) {
    return { bundleDir, extracted: [], failed: [e instanceof Error ? e.message : String(e)], skipped: false }
  }
  const sevenZip = path.join(bundleDir, '7za.exe')
  const extracted: AgentKey[] = []
  const failed: string[] = []
  const foundPaths: Partial<Record<AgentKey, string>> = {}

  for (const plan of PLANS) {
    const targetKeys = plan.keys.filter((k) => missing.has(k))
    if (!targetKeys.length) continue
    const archive = path.join(bundleDir, plan.archive)
    if (!fs.existsSync(archive)) {
      failed.push(`${plan.archive}(缺失)`)
      continue
    }
    const needExtract = targetKeys.some((k) => !findBundledExecutable(path.join(base, k), k))
    if (needExtract) {
      const dest = plan.multi ? base : path.join(base, targetKeys[0])
      onProgress?.(`正在解压预置引擎：${plan.archive}`)
      try {
        await extract7z(sevenZip, archive, dest)
      } catch (e) {
        failed.push(`${plan.archive}(${e instanceof Error ? e.message : String(e)})`)
        continue
      }
    }
    for (const key of targetKeys) {
      const exe = findBundledExecutable(path.join(base, key), key)
      if (exe) foundPaths[key] = path.normalize(exe)
    }
  }

  const keys = Object.keys(foundPaths) as AgentKey[]
  if (keys.length) {
    const prev = settings.get().customAgentPaths
    settings.update({ customAgentPaths: { ...prev, ...foundPaths } })
    await registry.reconfigure({ demoMode: settings.get().demoMode, customPaths: settings.get().customAgentPaths })
    extracted.push(...keys)
  }
  return { bundleDir, extracted, failed, skipped: false }
}
