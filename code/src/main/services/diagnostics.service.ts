import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import type { AgentStatus, Settings } from '@shared/types'

export function redactSecrets(text: string): string {
  return String(text || '')
    .replace(/(sk-|ark-)[A-Za-z0-9_-]{8,}/g, '$1***')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]{8,}/gi, '$1***')
    .replace(/("apiKey"\s*:\s*")[^"]*(")/gi, '$1***$2')
}

export function sanitizeSettingsForDiagnostics(settings: Settings): Record<string, unknown> {
  return {
    ...settings,
    // add by ydlixd 2026-12-22: 安全修复 M-01，可移植备份密文（apiKeyPortable）与 apiKey 同等对待，
    // 不得随诊断包外泄；否则本机密钥密文被导出后可离线暴力分析（源目录 .secret.key 亦可能被一并打包）。
    customModels: (settings.customModels || []).map((c) => {
      const out: Record<string, unknown> = { ...c, apiKey: c.apiKey ? '***' : '' }
      if (out.apiKeyPortable) out.apiKeyPortable = '***'
      return out
    }),
    cloud: { ...settings.cloud }
  }
}

/** 清理超过保留天数的本地日志文件 */
export function cleanupOldLogs(logDir: string, retentionDays: number, now = Date.now()): { removed: number; days: number } {
  const days = Math.min(30, Math.max(1, Math.round(Number(retentionDays) || 7)))
  const cutoff = now - days * 86400000
  let removed = 0
  const walk = (dir: string): void => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      const abs = path.join(dir, ent.name)
      if (ent.isDirectory()) {
        walk(abs)
        continue
      }
      if (!ent.isFile()) continue
      try {
        const st = fs.statSync(abs)
        if (st.mtimeMs < cutoff) {
          fs.unlinkSync(abs)
          removed += 1
        }
      } catch {
        // ignore
      }
    }
  }
  walk(logDir)
  // 清理空的子目录
  try {
    for (const ent of fs.readdirSync(logDir, { withFileTypes: true })) {
      if (ent.isDirectory()) {
        const sub = path.join(logDir, ent.name)
        if (fs.readdirSync(sub).length === 0) fs.rmdirSync(sub)
      }
    }
  } catch {
    // ignore
  }
  return { removed, days }
}

export class DiagnosticsService {
  constructor(
    private readonly opts: {
      logDir: string
      outDir: string
      appVersion: string
      getSettings: () => Settings
      getStatuses: () => AgentStatus[]
      getCounts?: () => { sessions: number; messages: number }
    }
  ) {}

  cleanupLogs(): { removed: number; days: number } {
    return cleanupOldLogs(this.opts.logDir, this.opts.getSettings().logRetentionDays)
  }

  /** 导出脱敏诊断包（日志 + 环境信息 + 设置脱敏 + Agent 状态） */
  exportPackage(): { path: string; files: number; message: string } {
    const stamp = (() => {
      const d = new Date()
      const p = (n: number): string => String(n).padStart(2, '0')
      return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
    })()
    fs.mkdirSync(this.opts.outDir, { recursive: true })
    const tmpDir = path.join(this.opts.outDir, `diagnostics-${stamp}`)
    const logsOut = path.join(tmpDir, 'logs')
    fs.mkdirSync(logsOut, { recursive: true })
    let files = 0
    try {
      const entries = fs.readdirSync(this.opts.logDir, { withFileTypes: true })
      for (const ent of entries) {
        if (!ent.isFile()) continue
        const src = path.join(this.opts.logDir, ent.name)
        let content = ''
        try {
          content = redactSecrets(fs.readFileSync(src, 'utf8'))
        } catch {
          continue
        }
        fs.writeFileSync(path.join(logsOut, ent.name), content, 'utf8')
        files += 1
      }
    } catch {
      // no logs
    }
    const settings = this.opts.getSettings()
    const info = {
      generatedAt: new Date().toISOString(),
      appVersion: this.opts.appVersion,
      platform: process.platform,
      arch: process.arch,
      osRelease: os.release(),
      node: process.versions.node,
      electron: process.versions.electron,
      counts: this.opts.getCounts?.() || null,
      settings: sanitizeSettingsForDiagnostics(settings),
      agents: this.opts.getStatuses().map((s) => ({ key: s.key, online: s.online, simulated: s.simulated, reason: s.reason, path: s.path || '' }))
    }
    fs.writeFileSync(path.join(tmpDir, 'diagnostics.json'), JSON.stringify(info, null, 2), 'utf8')
    fs.writeFileSync(
      path.join(tmpDir, 'README.txt'),
      'Dawnstack 诊断包\r\n包含：日志（已脱敏）、diagnostics.json（环境信息、脱敏设置、Agent 状态、数据统计）。\r\n请勿公开分享包含路径或业务信息的诊断包。\r\n',
      'utf8'
    )
    files += 2
    const zipPath = path.join(this.opts.outDir, `dawnstack-diagnostics-${stamp}.zip`)
    let finalPath = tmpDir
    try {
      if (process.platform === 'win32') {
        const src = path.join(tmpDir, '*')
        execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Compress-Archive -Path '${src.replace(/'/g, "''")}' -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`], { timeout: 60000, stdio: 'ignore' })
      } else {
        execFileSync('zip', ['-r', '-q', zipPath, '.'], { cwd: tmpDir, timeout: 60000, stdio: 'ignore' })
      }
      if (fs.existsSync(zipPath)) finalPath = zipPath
    } catch {
      finalPath = tmpDir
    }
    return { path: finalPath, files, message: `诊断包已导出：${finalPath}` }
  }
}
