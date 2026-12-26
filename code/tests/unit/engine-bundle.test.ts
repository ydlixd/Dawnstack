import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveBundleDir, findBundledExecutable } from '@main/services/engine-bundle.service'

describe('预置引擎包定位', () => {
  it('按不同引擎结构定位可执行文件', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-bundle-'))
    fs.mkdirSync(path.join(root, 'workbuddy'), { recursive: true })
    fs.writeFileSync(path.join(root, 'workbuddy', 'WorkBuddy.exe'), '')
    expect(findBundledExecutable(path.join(root, 'workbuddy'), 'workbuddy')).toContain('WorkBuddy.exe')
    fs.mkdirSync(path.join(root, 'opencode'), { recursive: true })
    fs.writeFileSync(path.join(root, 'opencode', 'opencode.exe'), '')
    expect(findBundledExecutable(path.join(root, 'opencode'), 'opencode')).toContain('opencode.exe')
    fs.mkdirSync(path.join(root, 'deveco', 'node_modules', '.bin'), { recursive: true })
    fs.writeFileSync(path.join(root, 'deveco', 'node_modules', '.bin', 'deveco.cmd'), '')
    expect(findBundledExecutable(path.join(root, 'deveco'), 'deveco')).toContain('deveco.cmd')
  })

  it('无压缩包目录时安全跳过', () => {
    const dir = resolveBundleDir(path.join(os.tmpdir(), 'no-such-qs-bundle'))
    expect(dir === undefined || fs.existsSync(path.join(dir, '7za.exe'))).toBe(true)
  })
})

import { spawnSync } from 'node:child_process'
import { SettingsService } from '@main/services/settings.service'
import { provisionBundledEngines } from '@main/services/engine-bundle.service'
import { AGENT_KEYS } from '@shared/agents'
import type { AgentKey } from '@shared/types'

describe('安装包预置引擎首次启动解压', () => {
  it('自动解压缺失引擎到指定目录、写入路径并重新检测', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-provision-'))
    const bundle = path.join(root, 'bundles')
    const base = path.join(root, 'ProgramFiles', 'Dawnstack', 'agents')
    fs.mkdirSync(bundle, { recursive: true })
    const sevenZip = path.resolve('node_modules/7zip-bin/win/x64/7za.exe')
    if (!fs.existsSync(sevenZip)) return
    fs.copyFileSync(sevenZip, path.join(bundle, '7za.exe'))
    // 构造 downloadable.7z（deveco）与 claude.7z
    const stage = path.join(root, 'stage')
    fs.mkdirSync(path.join(stage, 'downloadable', 'deveco', 'node_modules', '.bin'), { recursive: true })
    fs.writeFileSync(path.join(stage, 'downloadable', 'deveco', 'node_modules', '.bin', 'deveco.cmd'), '@echo deveco\r\n')
    fs.mkdirSync(path.join(stage, 'claude'), { recursive: true })
    fs.writeFileSync(path.join(stage, 'claude', 'claude.exe'), '')
    const r1 = spawnSync(sevenZip, ['a', '-t7z', path.join(bundle, 'downloadable.7z'), '.'], { cwd: path.join(stage, 'downloadable') })
    const r2 = spawnSync(sevenZip, ['a', '-t7z', path.join(bundle, 'claude.7z'), '.'], { cwd: path.join(stage, 'claude') })
    expect(r1.status).toBe(0)
    expect(r2.status).toBe(0)
    const settings = new SettingsService(root)
    settings.update({ agentInstallDir: base })
    const statuses = AGENT_KEYS.map((k) => ({ key: k, online: k !== 'deveco' && k !== 'claude', simulated: true, checkedAt: 1 }))
    let reconfigured = false
    const registry = {
      getAllStatuses: () => statuses,
      reconfigure: async () => {
        reconfigured = true
        return []
      }
    } as never
    const res = await provisionBundledEngines({ settings, registry, bundleDir: bundle, fallbackBaseDir: path.join(root, 'fallback') })
    expect(res.skipped).toBe(false)
    expect(res.extracted.sort()).toEqual(['claude', 'deveco'])
    expect(fs.existsSync(path.join(base, 'deveco', 'node_modules', '.bin', 'deveco.cmd'))).toBe(true)
    expect(fs.existsSync(path.join(base, 'claude', 'claude.exe'))).toBe(true)
    expect(settings.get().customAgentPaths.deveco).toContain('deveco.cmd')
    expect(settings.get().customAgentPaths.claude).toContain('claude.exe')
    expect(reconfigured).toBe(true)
  }, 60000)
})
