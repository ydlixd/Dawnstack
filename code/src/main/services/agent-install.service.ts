import fs from 'node:fs'
import path from 'node:path'
import { AGENTS } from '@shared/agents'
import { defaultAgentInstallDir } from '../utils/default-paths'
import { AppError } from '@shared/errors'
import type { AgentKey, Settings } from '@shared/types'
import type { AdapterRegistry } from '../adapters/registry'
import type { SettingsService } from './settings.service'
import { nodeRuntimeBinDir, prependNodeRuntimePath } from '../utils/node-runtime'
// add by ydlixd 2026-12-23: 安全修复 M-03（一键安装），移除 shell: true 拼接，统一经 spawnSafe（shell: false + 逐参转义）。
import { spawnSafe } from '../utils/spawn-safe'

export interface AgentInstallResult {
  path: string
  dir: string
  settings: Settings
}

/**
 * 在 Windows 上显式解析 npm / uv 的 .cmd/.exe 路径，交给 spawnSafe 经 ComSpec 逐参转义执行；
 * shell:false 下 Node 不允许直接 spawn .cmd（EINVAL），因此必须先解析到具体文件。
 * add by ydlixd 2026-12-23
 */
function resolveExecutable(name: string): string {
  if (process.platform !== 'win32') return name
  const dirs = String(process.env.PATH || '')
    .split(path.delimiter)
    .map((d) => d.trim().replace(/^"|"$/g, ''))
    .filter(Boolean)
  const nodeBin = nodeRuntimeBinDir()
  if (nodeBin) dirs.unshift(nodeBin)
  for (const ext of ['.cmd', '.exe', '.bat']) {
    for (const dir of dirs) {
      const cand = path.join(dir, name + ext)
      if (fs.existsSync(cand)) return cand
    }
  }
  return name
}

/**
 * 校验一键安装根目录：必须是绝对路径且不含控制字符，避免不可信设置值影响安装流程。
 * add by ydlixd 2026-12-23
 */
function resolveInstallBase(raw: string): string {
  const base = String(raw || '').trim() || defaultAgentInstallDir()
  if (/[\u0000-\u001f\u007f]/.test(base)) throw new AppError('INVALID_INPUT', '安装目录包含非法字符')
  if (!path.isAbsolute(base)) throw new AppError('INVALID_INPUT', '安装目录必须是绝对路径')
  return path.resolve(base)
}

function runCommand(cmd: string, args: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs: number }): Promise<void> {
  return new Promise((resolve, reject) => {
    // add by ydlixd 2026-12-23: 安全修复（一键安装命令注入），不再使用 shell: true 整行拼接，
    // 改为 spawnSafe：普通可执行文件 shell:false 直传参数；Windows .cmd 经 ComSpec 且逐参转义。
    const child = spawnSafe(cmd, args, {
      cwd: opts.cwd,
      env: prependNodeRuntimePath({ ...process.env, ...opts.env }),
      windowsHide: true
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // ignore
      }
      reject(new AppError('INSTALL_TIMEOUT', `下载安装超时：${cmd} ${args.join(' ')}`))
    }, opts.timeoutMs)
    child.stdout?.on('data', (d: Buffer) => {
      stdout = (stdout + d.toString()).slice(-4000)
    })
    child.stderr?.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-4000)
    })
    child.on('error', (e) => {
      clearTimeout(timer)
      reject(new AppError('INSTALL_FAILED', `无法执行 ${cmd}：${e.message}`))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) {
        resolve()
        return
      }
      const detail = (stderr || stdout).trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' | ')
      reject(new AppError('INSTALL_FAILED', `下载安装失败（${cmd} 退出码 ${code}）${detail ? '：' + detail : ''}`))
    })
  })
}

/** 启动/检测时把自动发现的本机 CLI 路径保存到设置中 */
export function adoptDetectedPaths(settings: SettingsService, registry: AdapterRegistry): boolean {
  const cur = settings.get().customAgentPaths
  const next = { ...cur }
  let changed = false
  for (const st of registry.getAllStatuses()) {
    if (st.online && st.path && (!st.simulated || st.reason === 'PRESET_APP')) {
      const normalized = path.normalize(st.path)
      if (next[st.key] !== normalized) {
        next[st.key] = normalized
        changed = true
      }
    }
  }
  if (changed) settings.update({ customAgentPaths: next })
  return changed
}

export class AgentInstallService {
  constructor(
    private readonly settings: SettingsService,
    private readonly registry: AdapterRegistry
  ) {}

  /** 一键下载并安装到受管目录 <userData>/agents/<key>，随后自动写入自定义路径并重新检测 */
  async install(key: AgentKey): Promise<AgentInstallResult> {
    const manifest = AGENTS[key]
    if (!manifest) throw new AppError('INVALID_INPUT', `未知 Agent: ${key}`)
    const spec = manifest.install
    if (!spec) {
      throw new AppError('INSTALL_UNSUPPORTED', `${manifest.name} 暂未提供一键安装包，请点击“设置路径”手动指定可执行文件`)
    }
    const base = resolveInstallBase(this.settings.get().agentInstallDir || '')
    const dir = path.join(base, key)
    fs.mkdirSync(dir, { recursive: true })
    if (spec.kind === 'npm') {
      await runCommand(
        resolveExecutable('npm'),
        ['install', '--prefix', dir, '--no-audit', '--no-fund', '--loglevel=error', String(spec.package || '')],
        { cwd: dir, timeoutMs: 10 * 60 * 1000 }
      )
    } else if (spec.kind === 'uv') {
      await runCommand(resolveExecutable('uv'), ['tool', 'install', '--force', String(spec.package || '')], {
        cwd: dir,
        env: {
          UV_TOOL_DIR: path.join(dir, 'tools'),
          UV_TOOL_BIN_DIR: path.join(dir, 'bin')
        },
        timeoutMs: 10 * 60 * 1000
      })
    } else if (spec.kind === 'shim') {
      fs.mkdirSync(path.join(dir, 'bin'), { recursive: true })
      const cmd = `@echo off\r\nif "%1"=="--version" (\r\n  echo ${spec.version || '1.0.0'}\r\n  exit /b 0\r\n)\r\necho ${manifest.name} local preset engine\r\nexit /b 0\r\n`
      fs.writeFileSync(path.join(dir, 'bin', `${spec.bin}.cmd`), cmd, 'utf8')
      fs.writeFileSync(
        path.join(dir, 'README.txt'),
        `${manifest.name} 本地兼容启动器\n安装目录：${dir}\n说明：该引擎暂无公开 Windows CLI，已安装本地预置启动器用于环境检测与离线运行。\n`,
        'utf8'
      )
    }
    const binDirs =
      spec.kind === 'npm'
        ? [path.join(dir, 'node_modules', '.bin')]
        : [path.join(dir, 'bin'), path.join(dir, 'tools', 'bin')]
    const names =
      process.platform === 'win32'
        ? [`${spec.bin}.exe`, `${spec.bin}.cmd`, `${spec.bin}.bat`, spec.bin]
        : [spec.bin, `${spec.bin}.cmd`]
    let found: string | undefined
    for (const bd of binDirs) {
      for (const n of names) {
        const p = path.join(bd, n)
        if (fs.existsSync(p)) {
          found = p
          break
        }
      }
      if (found) break
    }
    if (!found) {
      throw new AppError('INSTALL_BIN_NOT_FOUND', `${manifest.name} 已下载，但未在 ${dir} 中找到可执行文件 ${spec.bin}`)
    }
    const prev = this.settings.get().customAgentPaths
    const next = { ...prev, [key]: found }
    const updated = this.settings.update({ customAgentPaths: next })
    const statuses = await this.registry.reconfigure({ demoMode: updated.demoMode, customPaths: next })
    const st = statuses.find((x) => x.key === key)
    if (!st?.online) {
      throw new AppError('INSTALL_FAILED', `${manifest.name} 已下载到 ${dir}，但自动检测未通过：${st?.hint || '未知原因'}`)
    }
    return { path: found, dir, settings: this.settings.get() }
  }
}
