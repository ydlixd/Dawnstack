import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { AGENTS } from '@shared/agents'
import type { AdapterRegistry } from '@main/adapters/registry'
import { ProbeService } from '@main/services/probe.service'

const FAKE_CLI = path.resolve(__dirname, '../fixtures/fake-cli.cjs')
const FAKE_TEXT = path.resolve(__dirname, '../fixtures/fake-text-cli.cjs')

function stubRegistry(args: string[], status: { online: boolean; simulated?: boolean; hint?: string }): AdapterRegistry {
  const adapter = {
    manifest: AGENTS.deveco,
    getCommand: () => ({ cmd: process.execPath, args })
  }
  return {
    get: () => adapter,
    getStatus: () => ({ key: 'deveco', checkedAt: Date.now(), ...status })
  } as unknown as AdapterRegistry
}

describe('客户端内协议探测（ProbeService）', () => {
  it('真实子进程输出 NDJSON 时给出 NDJSON 事件流结论并统计事件', async () => {
    const svc = new ProbeService(stubRegistry([FAKE_CLI], { online: true, simulated: false }))
    const rep = await svc.probe('deveco', '探测输入')
    expect(rep.simulated).toBe(false)
    expect(rep.verdict).toContain('NDJSON 事件流')
    expect(rep.exitCode).toBe(0)
    expect(rep.stdoutLines).toBe(7)
    expect(rep.jsonLines).toBe(7)
    expect(rep.textLines).toBe(0)
    expect(rep.counts.session).toBe(1)
    expect(rep.counts.thinking).toBe(1)
    expect(rep.counts.tool_started).toBe(1)
    expect(rep.counts.tool_finished).toBe(1)
    expect(rep.counts.completed).toBe(1)
    expect(rep.counts.text).toBeGreaterThanOrEqual(2)
    expect(rep.sampleLines.length).toBeGreaterThan(0)
  }, 15000)

  it('纯文本输出判定为文本降级模式', async () => {
    const svc = new ProbeService(stubRegistry([FAKE_TEXT], { online: true, simulated: false }))
    const rep = await svc.probe('deveco')
    expect(rep.verdict).toContain('纯文本输出')
    expect(rep.textLines).toBe(3)
    expect(rep.jsonLines).toBe(0)
    expect(rep.counts.completed).toBe(0)
  }, 15000)

  it('演示模拟模式直接返回提示性结论', async () => {
    const svc = new ProbeService(stubRegistry([FAKE_CLI], { online: true, simulated: true }))
    const rep = await svc.probe('deveco')
    expect(rep.simulated).toBe(true)
    expect(rep.verdict).toContain('演示模拟模式')
  })

  it('Agent 离线时抛出 AGENT_OFFLINE', async () => {
    const svc = new ProbeService(stubRegistry([FAKE_CLI], { online: false, hint: '未安装 CLI' }))
    await expect(svc.probe('deveco')).rejects.toMatchObject({ code: 'AGENT_OFFLINE' })
  })
})
