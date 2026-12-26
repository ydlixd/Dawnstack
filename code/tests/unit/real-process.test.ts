import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { AgentEvent } from '@shared/events'
import type { AgentManifest } from '@shared/types'
import { AGENTS } from '@shared/agents'
import { BaseAdapter } from '@main/adapters/base-adapter'
import type { DetectResult, StartRequest } from '@main/adapters/types'

const FAKE_CLI = path.resolve(__dirname, '../fixtures/fake-cli.cjs')

/** 测试适配器：通过 node 执行假 CLI，走 BaseAdapter 的真实 spawn/解析/停止路径 */
class RealProcessAdapter extends BaseAdapter {
  readonly manifest: AgentManifest = AGENTS.deveco

  async detect(): Promise<DetectResult> {
    this.status = { online: true, path: process.execPath, simulated: false, version: 'test', checkedAt: Date.now() }
    return this.status
  }

  protected buildCommand(req: StartRequest): { cmd: string; args: string[] } {
    const extra: string[] = []
    if (req.mode === 'slow') extra.push('--slow')
    if (req.mode === 'fail') extra.push('--fail')
    if (req.mode === 'warn') extra.push('--warn')
    return { cmd: process.execPath, args: [FAKE_CLI, ...extra, '--model', req.model] }
  }
}

function req(mode = 'default'): StartRequest {
  return { runId: 'run-1', prompt: '你好，真实进程', model: 'demo/model', mode }
}

describe('BaseAdapter 真实子进程路径（spawn + NDJSON 解析）', () => {
  it('正常执行：stdin 传入提示词，输出归一化为标准事件并完成', async () => {
    const adapter = new RealProcessAdapter({ demoMode: false })
    const status = await adapter.detect()
    expect(status.online).toBe(true)
    expect(status.simulated).toBe(false)
    const run = await adapter.start(req())
    const events: AgentEvent[] = []
    for await (const ev of run.events) events.push(ev)
    const types = events.map((e) => e.type)
    expect(types[0]).toBe('session_started')
    expect(types).toContain('thinking')
    expect(types).toContain('tool_started')
    expect(types).toContain('tool_finished')
    expect(types).toContain('text_delta')
    expect(types[types.length - 1]).toBe('completed')
    const thinking = events.find((e) => e.type === 'thinking') as Extract<AgentEvent, { type: 'thinking' }>
    expect(thinking.text).toContain('收到输入长度')
    expect(thinking.text).not.toContain('长度 0')
    const text = events
      .filter((e): e is Extract<AgentEvent, { type: 'text_delta' }> => e.type === 'text_delta')
      .map((e) => e.delta)
      .join('')
    expect(text).toBe('已处理：真实子进程事件流验证通过。')
    const finished = events.find((e) => e.type === 'tool_finished') as Extract<AgentEvent, { type: 'tool_finished' }>
    expect(finished.ok).toBe(true)
    expect(finished.result).toContain('3 个文件')
    const completed = events[events.length - 1] as Extract<AgentEvent, { type: 'completed' }>
    expect(completed.durationMs).toBe(2500)
  }, 15000)

  it('stop 能终止运行中的真实子进程且不产生 completed', async () => {
    const adapter = new RealProcessAdapter({ demoMode: false })
    await adapter.detect()
    const run = await adapter.start(req('slow'))
    const events: AgentEvent[] = []
    let stopped = false
    const start = Date.now()
    for await (const ev of run.events) {
      events.push(ev)
      if (ev.type === 'thinking' && !stopped) {
        stopped = true
        await run.stop()
      }
    }
    expect(stopped).toBe(true)
    expect(Date.now() - start).toBeLessThan(8000)
    expect(events.some((e) => e.type === 'completed')).toBe(false)
  }, 15000)

  it('进程非零退出且未输出结果时合成 failed(PROCESS_EXITED)', async () => {
    const adapter = new RealProcessAdapter({ demoMode: false })
    await adapter.detect()
    const run = await adapter.start(req('fail'))
    const events: AgentEvent[] = []
    for await (const ev of run.events) events.push(ev)
    const failed = events.find((e) => e.type === 'failed') as Extract<AgentEvent, { type: 'failed' }>
    expect(failed).toBeTruthy()
    expect(failed.code).toBe('PROCESS_EXITED')
    expect(failed.message).toContain('进程退出')
    expect(events.some((e) => e.type === 'completed')).toBe(false)
  }, 10000)

  it('CLI 写到 stderr 的 Node 升级警告只进入原始日志，不拼进助手回答正文', async () => {
    const adapter = new RealProcessAdapter({ demoMode: false })
    await adapter.detect()
    const run = await adapter.start(req('warn'))
    const events: AgentEvent[] = []
    for await (const ev of run.events) events.push(ev)
    const text = events
      .filter((e): e is Extract<AgentEvent, { type: 'text_delta' }> => e.type === 'text_delta')
      .map((e) => e.delta)
      .join('')
    expect(text).toBe('已处理：真实子进程事件流验证通过。')
    expect(text).not.toContain('Warning: Node.js')
    expect(events.some((e) => e.type === 'raw_log' && e.stream === 'stderr' && e.line.includes('Warning: Node.js'))).toBe(true)
    expect(events[events.length - 1].type).toBe('completed')
  }, 15000)
})
