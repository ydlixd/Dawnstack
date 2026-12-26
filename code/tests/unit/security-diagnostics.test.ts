import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { SettingsService, type SecretCodec } from '@main/services/settings.service'
import { cleanupOldLogs, DiagnosticsService, redactSecrets, sanitizeSettingsForDiagnostics } from '@main/services/diagnostics.service'

const fakeCodec: SecretCodec = {
  encrypt: (text) => 'enc:' + Buffer.from(text, 'utf8').toString('base64'),
  decrypt: (text) => (text.startsWith('enc:') ? Buffer.from(text.slice(4), 'base64').toString('utf8') : text)
}

describe('凭据安全存储与日志诊断', () => {
  it('API Key 落盘加密、读取解密，并自动迁移旧明文配置', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-secret-'))
    const cfg = path.join(dir, 'config.json')
    fs.writeFileSync(
      cfg,
      JSON.stringify({
        customModels: [{ id: 'm1', name: 'Ark', modelId: 'ep-x', baseUrl: 'https://example.com/v1', apiKey: 'ark-secret-value-123', agentKeys: [], createdAt: 1 }]
      }),
      'utf8'
    )
    const svc = new SettingsService(dir, true, fakeCodec)
    expect(svc.get().customModels[0].apiKey).toBe('ark-secret-value-123')
    const raw = fs.readFileSync(cfg, 'utf8')
    expect(raw).not.toContain('ark-secret-value-123')
    expect(raw).toContain('enc:')
    svc.update({ notifyOnComplete: false })
    expect(fs.readFileSync(cfg, 'utf8')).not.toContain('ark-secret-value-123')
    const reloaded = new SettingsService(dir, true, fakeCodec)
    expect(reloaded.get().customModels[0].apiKey).toBe('ark-secret-value-123')
  })

  it('日志清理按保留天数删除超期文件', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-logs-'))
    const old = path.join(dir, 'old.log')
    const fresh = path.join(dir, 'fresh.log')
    fs.writeFileSync(old, 'old')
    fs.writeFileSync(fresh, 'fresh')
    const now = Date.now()
    fs.utimesSync(old, new Date(now - 10 * 86400000), new Date(now - 10 * 86400000))
    fs.utimesSync(fresh, new Date(now), new Date(now))
    const res = cleanupOldLogs(dir, 7, now)
    expect(res.removed).toBe(1)
    expect(fs.existsSync(old)).toBe(false)
    expect(fs.existsSync(fresh)).toBe(true)
  })

  it('日志脱敏与诊断设置脱敏', () => {
    expect(redactSecrets('key=ark-1234567890abc Authorization: Bearer abcdef123456')).not.toContain('1234567890abc')
    expect(redactSecrets('key=ark-1234567890abc Authorization: Bearer abcdef123456')).not.toContain('abcdef123456')
    expect(redactSecrets('{"apiKey":"sk-12345678"}')).toBe('{"apiKey":"***"}')
    const settings = {
      defaultModelBehavior: 'perSession',
      notifyOnComplete: true,
      logRetentionDays: 7,
      customAgentPaths: {},
      demoMode: true,
      cloud: { enabled: false, baseUrl: 'http://localhost:8080', autoSync: false },
      theme: 'system',
      customModels: [{ id: 'm1', name: 'A', modelId: 'm', baseUrl: 'https://x/v1', apiKey: 'secret', agentKeys: [], createdAt: 1 }],
      newSessionModel: '',
      notifyPanelWidth: 252,
      notifyPanelHeight: 190,
      bgMode: 'default',
      bgColor: '#f4f6fa',
      bgImage: '',
      agentInstallDir: 'D:/Program Files/Dawnstack/agents',
      updateFeedUrl: '',
      autoCheckUpdate: true
    } as const
    const sanitized = sanitizeSettingsForDiagnostics(settings as never) as { customModels: { apiKey: string }[] }
    expect(sanitized.customModels[0].apiKey).toBe('***')
  })

  it('导出诊断包含脱敏日志与环境信息', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-diag-'))
    const logDir = path.join(root, 'logs')
    const outDir = path.join(root, 'diagnostics')
    fs.mkdirSync(logDir, { recursive: true })
    fs.writeFileSync(path.join(logDir, 'dawnstack.log'), 'token ark-1234567890abcdef', 'utf8')
    const settings = new SettingsService(root, true, fakeCodec)
    const svc = new DiagnosticsService({
      logDir,
      outDir,
      appVersion: '1.0.0',
      getSettings: () => settings.get(),
      getStatuses: () => [],
      getCounts: () => ({ sessions: 1, messages: 2 })
    })
    const res = svc.exportPackage()
    expect(fs.existsSync(res.path)).toBe(true)
    expect(res.files).toBeGreaterThanOrEqual(3)
    // 临时目录中保留脱敏日志与诊断 JSON
    const dirEnt = fs.readdirSync(outDir).find((x) => x.startsWith('diagnostics-'))
    expect(dirEnt).toBeTruthy()
    const tmp = path.join(outDir, dirEnt!)
    expect(fs.readFileSync(path.join(tmp, 'logs', 'dawnstack.log'), 'utf8')).not.toContain('1234567890abcdef')
    const info = JSON.parse(fs.readFileSync(path.join(tmp, 'diagnostics.json'), 'utf8'))
    expect(info.counts).toEqual({ sessions: 1, messages: 2 })
  })
})
