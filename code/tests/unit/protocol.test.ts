import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { AgentEvent } from '@shared/events'
import { AGENTS } from '@shared/agents'
import { normalizeOutputLine, type ParseContext } from '@main/adapters/protocol'
import { DevEcoAdapter, OpenCodeAdapter } from '@main/adapters/providers'

function ctxOf(runId = 'r1'): ParseContext {
  return { runId, seq: 0, started: new Map() }
}

function parseAll(lines: string[], nowSeq: number[] = []): AgentEvent[] {
  const ctx = ctxOf()
  let i = 0
  const now = (): number => (nowSeq.length ? nowSeq[Math.min(i, nowSeq.length - 1)] : 1000 + i * 100)
  const out: AgentEvent[] = []
  for (const line of lines) {
    const evs = normalizeOutputLine(line, ctx, now)
    i += 1
    out.push(...evs)
  }
  return out
}

describe('NDJSON 协议归一化（protocol.ts）', () => {
  it('解析录制样本 deveco/sample.jsonl 为完整标准事件序列', () => {
    const file = path.resolve(__dirname, '../fixtures/deveco/sample.jsonl')
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)
    const events = parseAll(lines, [1000, 2000, 3000, 4200])
    expect(events.map((e) => e.type)).toEqual([
      'session_started',
      'thinking',
      'tool_started',
      'tool_finished',
      'text_delta',
      'text_delta',
      'completed'
    ])
    const started = events[2] as Extract<AgentEvent, { type: 'tool_started' }>
    expect(started.tool).toBe('GitLog')
    expect(started.args).toContain('dawnstack')
    const finished = events[3] as Extract<AgentEvent, { type: 'tool_finished' }>
    expect(finished.ok).toBe(true)
    expect(finished.callId).toBe('call_1')
    expect(finished.result).toContain('今日提交 8 个')
    expect(finished.durationMs).toBe(1200)
    const completed = events[6] as Extract<AgentEvent, { type: 'completed' }>
    expect(completed.durationMs).toBe(48000)
    const text = events
      .filter((e): e is Extract<AgentEvent, { type: 'text_delta' }> => e.type === 'text_delta')
      .map((e) => e.delta)
      .join('')
    expect(text).toContain('工作区干净')
  })

  it('解析真实 OpenCode CLI 录制样本（step_start / text / step_finish）', () => {
    const file = path.resolve(__dirname, '../fixtures/opencode/sample.jsonl')
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)
    const events = parseAll(lines)
    expect(events.map((e) => e.type)).toEqual(['session_started', 'text_delta', 'completed'])
    const started = events[0] as Extract<AgentEvent, { type: 'session_started' }>
    expect(started.engineSessionId).toMatch(/^ses_/)
    const delta = events[1] as Extract<AgentEvent, { type: 'text_delta' }>
    expect(delta.delta).toBe('ok')
  })

  it('解析 OpenCode tool 事件（嵌套 part.state，运行中→开始，终态→结束）', () => {
    const running = '{"type":"tool","part":{"type":"tool","callID":"c1","tool":"read","state":{"status":"running","input":{"filePath":"probe-note.txt"}}}}'
    const completed = '{"type":"tool","part":{"type":"tool","callID":"c1","tool":"read","state":{"status":"completed","input":{"filePath":"probe-note.txt"},"output":"文件内容","time":{"start":1000,"end":1600}}}}'
    const ctx = ctxOf()
    const ev1 = normalizeOutputLine(running, ctx)
    expect(ev1[0]).toMatchObject({ type: 'tool_started', callId: 'c1', tool: 'read' })
    expect((ev1[0] as Extract<AgentEvent, { type: 'tool_started' }>).args).toContain('probe-note.txt')
    const ev2 = normalizeOutputLine(completed, ctx)
    expect(ev2[0]).toMatchObject({ type: 'tool_finished', callId: 'c1', tool: 'read', ok: true, durationMs: 600 })
    expect((ev2[0] as Extract<AgentEvent, { type: 'tool_finished' }>).result).toBe('文件内容')
    // reason=tool-calls 的 step_finish 不视为完成
    expect(normalizeOutputLine('{"type":"step_finish","part":{"type":"step-finish","reason":"tool-calls"}}', ctx)).toEqual([])
  })

  it('纯文本行按 text_delta 输出，未知 JSON 事件进入 raw_log', () => {
    const events = parseAll(['正在分析代码结构', '{"type":"heartbeat","ts":1}', ''])
    expect(events).toHaveLength(2)
    expect(events[0]).toMatchObject({ type: 'text_delta', delta: '正在分析代码结构\n' })
    expect(events[1]).toMatchObject({ type: 'raw_log', stream: 'stdout' })
  })

  it('无 durationMs 的 tool_result 根据开始时间补算耗时', () => {
    const ctx = ctxOf()
    let t = 1000
    const now = (): number => t
    const ev1 = normalizeOutputLine('{"type":"tool_call","id":"c9","name":"ReadFile","arguments":{"path":"a.ts"}}', ctx, now)
    t = 2500
    const ev2 = normalizeOutputLine('{"type":"tool_result","id":"c9","content":"ok"}', ctx, now)
    expect(ev1[0]).toMatchObject({ type: 'tool_started', callId: 'c9', tool: 'ReadFile' })
    expect(ev2[0]).toMatchObject({ type: 'tool_finished', callId: 'c9', ok: true, durationMs: 1500 })
  })

  it('错误与失败事件映射为 failed', () => {
    expect(parseAll(['{"type":"error","code":"E_RATE","message":"rate limited"}'])[0]).toMatchObject({
      type: 'failed',
      code: 'E_RATE',
      message: 'rate limited'
    })
    expect(parseAll(['{"type":"result","is_error":true,"error":"模型不可用"}'])[0]).toMatchObject({
      type: 'failed',
      message: '模型不可用'
    })
  })

  it('result 事件携带最终文本时转换为 text_delta + completed', () => {
    const events = parseAll(['{"type":"result","result":"最终答案","duration_ms":9000}'])
    expect(events).toHaveLength(2)
    expect(events[0]).toMatchObject({ type: 'text_delta', delta: '最终答案' })
    expect(events[1]).toMatchObject({ type: 'completed', durationMs: 9000 })
  })

  it('content 为分段数组时拼接文本', () => {
    const events = parseAll(['{"type":"assistant","content":[{"type":"text","text":"hello "},{"type":"text","text":"world"}]}'])
    expect(events[0]).toMatchObject({ type: 'text_delta', delta: 'hello world' })
  })

  it('Grok / MiniMax 的 role/content 会话记录只输出 assistant 正文，不回显 user 提示词', () => {
    expect(parseAll(['{"role":"user","content":"只回复 OK"}'])).toEqual([])
    expect(parseAll(['{"role":"assistant","content":"OK"}'])).toMatchObject([{ type: 'text_delta', delta: 'OK' }])
  })
})

describe('各 Agent 适配器启动命令', () => {
  const req = { runId: 'r1', prompt: 'hi', model: 'demo/model', mode: 'default' }

  it('DevEco / OpenCode 构建包含模型参数的命令', () => {
    const dev = new DevEcoAdapter({ demoMode: true })
    const devCmd = dev.getCommand(req)
    expect(devCmd.args).toEqual(['run', '--format', 'json', '--model', 'demo/model'])

    const oc = new OpenCodeAdapter({ demoMode: true })
    const ocCmd = oc.getCommand(req)
    expect(ocCmd.args).toEqual(['run', '--format', 'json', '--model', 'demo/model'])
    expect(ocCmd.env.XDG_DATA_HOME).toContain('opencode-data')
    expect(ocCmd.cmd).toBe(AGENTS.opencode.command)
  })

  it('支持环境变量覆盖启动参数（空格分隔或 JSON 数组）', () => {
    const dev = new DevEcoAdapter({ demoMode: true })
    const old = process.env.DAWNSTACK_ARGS_DEVECO
    try {
      process.env.DAWNSTACK_ARGS_DEVECO = '--custom --flag value'
      expect(dev.getCommand(req).args).toEqual(['--custom', '--flag', 'value'])
      process.env.DAWNSTACK_ARGS_DEVECO = '["--json", "--model", "x"]'
      expect(dev.getCommand(req).args).toEqual(['--json', '--model', 'x'])
    } finally {
      if (old === undefined) delete process.env.DAWNSTACK_ARGS_DEVECO
      else process.env.DAWNSTACK_ARGS_DEVECO = old
    }
  })
})
