import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentEvent } from '@shared/events'
import type { AgentManifest, CustomModelConfig } from '@shared/types'
import { AGENTS } from '@shared/agents'
import { BaseAdapter } from '@main/adapters/base-adapter'
import type { DetectResult } from '@main/adapters/types'

class StubAdapter extends BaseAdapter {
  readonly manifest: AgentManifest = AGENTS.deveco
  async detect(): Promise<DetectResult> {
    this.status = { online: true, simulated: true }
    return this.status
  }
}

class PresetIdentityStubAdapter extends BaseAdapter {
  readonly manifest: AgentManifest = AGENTS.qwen
  async detect(): Promise<DetectResult> {
    this.status = { online: true, simulated: true }
    return this.status
  }
}

interface Captured {
  url?: string
  auth?: string
  body?: { model: string; messages: { role: string; content: string }[]; stream: boolean }
}

async function withServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, captured: Captured) => void,
  fn: (baseUrl: string, captured: Captured) => Promise<void>
): Promise<void> {
  const captured: Captured = {}
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      captured.url = req.url
      captured.auth = req.headers.authorization
      try {
        captured.body = JSON.parse(raw)
      } catch {
        captured.body = undefined
      }
      handler(req, res, captured)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  try {
    await fn(`http://127.0.0.1:${port}/v1`, captured)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

function makeCfg(baseUrl: string): CustomModelConfig {
  return { id: 'cm_test', name: '测试模型', modelId: 'my-model', baseUrl, apiKey: 'test-key', agentKeys: [], createdAt: 1 }
}

async function collect(adapter: StubAdapter, text = '你好'): Promise<AgentEvent[]> {
  const run = await adapter.start({ runId: 'r1', prompt: text, model: 'my-model', mode: 'default' })
  const events: AgentEvent[] = []
  for await (const ev of run.events) events.push(ev)
  return events
}

describe('自定义大模型直连（OpenAI 兼容接口）', () => {
  afterEach(() => {
    // 每个用例独立 server，无需额外清理
  })

  it('SSE 流式响应：解析 reasoning_content 与 content 增量并完成', async () => {
    await withServer(
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write('data: {"choices":[{"delta":{"reasoning_content":"先分析一下"}}]}\n\n')
        res.write('data: {"choices":[{"delta":{"content":"你好"}}]}\n\n')
        res.write('data: {"choices":[{"delta":{"content":"，世界"}}]}\n\n')
        res.write('data: [DONE]\n\n')
        res.end()
      },
      async (baseUrl, captured) => {
        let cfg = makeCfg(baseUrl)
        const adapter = new StubAdapter({ demoMode: true, resolveCustomModel: (_k, m) => (m === 'my-model' ? cfg : undefined) })
        const events = await collect(adapter, '打个招呼')
        expect(captured.url).toBe('/v1/chat/completions')
        expect(captured.auth).toBe('Bearer test-key')
        expect(captured.body?.model).toBe('my-model')
        expect(captured.body?.stream).toBe(true)
        expect(captured.body?.messages[captured.body.messages.length - 1]).toMatchObject({ role: 'user', content: '打个招呼' })
        expect(events.map((e) => e.type)).toEqual(['session_started', 'thinking', 'text_delta', 'completed'])
        const think = events[1] as Extract<AgentEvent, { type: 'thinking' }>
        expect(think.text).toBe('先分析一下')
        const text = events
          .filter((e): e is Extract<AgentEvent, { type: 'text_delta' }> => e.type === 'text_delta')
          .map((e) => e.delta)
          .join('')
        expect(text).toBe('你好，世界')
        cfg = makeCfg(baseUrl) // 避免未使用告警
      }
    )
  })

  it('非流式 JSON 响应同样可用，并自动补全 /chat/completions 路径', async () => {
    await withServer(
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ choices: [{ message: { content: '非流式回复' } }] }))
      },
      async (baseUrl, captured) => {
        // baseUrl 已带 /v1，转成完整地址传入（不带 /chat/completions）
        const adapter = new StubAdapter({ demoMode: true, resolveCustomModel: () => makeCfg(baseUrl) })
        const events = await collect(adapter)
        expect(captured.url).toBe('/v1/chat/completions')
        const text = events.find((e) => e.type === 'text_delta') as Extract<AgentEvent, { type: 'text_delta' }>
        expect(text.delta).toBe('非流式回复')
        expect(events[events.length - 1].type).toBe('completed')
      }
    )
  })

  it('HTTP 错误返回 failed 事件并携带状态码', async () => {
    await withServer(
      (_req, res) => {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'invalid api key' } }))
      },
      async (baseUrl) => {
        const adapter = new StubAdapter({ demoMode: true, resolveCustomModel: () => makeCfg(baseUrl) })
        const events = await collect(adapter)
        const failed = events.find((e) => e.type === 'failed') as Extract<AgentEvent, { type: 'failed' }>
        expect(failed.code).toBe('CUSTOM_MODEL_HTTP_401')
        expect(failed.message).toContain('测试模型')
        expect(failed.message).toContain('invalid api key')
      }
    )
  })

  it('额度耗尽返回明确的额度错误，不切换模拟回复也不伪造完成', async () => {
    await withServer(
      (_req, res) => {
        res.writeHead(429, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            error: { message: 'You exceeded your current quota, please check your plan and billing details.', type: 'insufficient_quota' }
          })
        )
      },
      async (baseUrl) => {
        const adapter = new StubAdapter({ demoMode: true, resolveCustomModel: () => makeCfg(baseUrl) })
        const events = await collect(adapter)
        const failed = events.find((e) => e.type === 'failed') as Extract<AgentEvent, { type: 'failed' }>
        expect(failed.code).toBe('MODEL_QUOTA_EXHAUSTED')
        expect(failed.message).toContain('免费额度已用尽或账户余额不足')
        expect(failed.message).toContain('测试模型')
        expect(events.some((e) => e.type === 'completed' || e.type === 'text_delta')).toBe(false)
      }
    )
  })

  it('按 agentKeys 限定适用 Agent；未命中的模型仍走模拟引擎', async () => {
    const cfg = makeCfg('http://127.0.0.1:9/v1')
    cfg.agentKeys = ['opencode']
    const adapter = new StubAdapter({
      demoMode: true,
      simulateSpeed: 0.0001,
      resolveCustomModel: (key, model) => (cfg.agentKeys.length === 0 || cfg.agentKeys.includes(key)) && model === cfg.modelId ? cfg : undefined
    })
    // deveco 不适用自定义模型 → 回退模拟引擎
    await adapter.detect()
    const run = await adapter.start({ runId: 'r2', prompt: '今天做了什么', model: 'my-model', mode: 'default' })
    const events: AgentEvent[] = []
    for await (const ev of run.events) events.push(ev)
    expect(events.some((e) => e.type === 'thinking')).toBe(true)
    expect(events[events.length - 1].type).toBe('completed')
  })

  it('代码模式通过本地工具循环读取工程并给出最终回答', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-custom-tool-'))
    fs.writeFileSync(path.join(root, 'demo.txt'), 'hello tool', 'utf8')
    let calls = 0
    await withServer(
      (_req, res) => {
        calls += 1
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        if (calls === 1) {
          res.write('data: {"choices":[{"delta":{"reasoning_content":"先查看工程目录"}}]}\n\n')
          res.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"list_dir","arguments":"{\\"path\\":\\".\\"}"}}]}}]}\n\n')
        } else {
          res.write('data: {"choices":[{"delta":{"content":"分析完成：工程包含 demo.txt"}}]}\n\n')
        }
        res.write('data: [DONE]\n\n')
        res.end()
      },
      async (baseUrl, captured) => {
        const adapter = new StubAdapter({ demoMode: true, resolveCustomModel: () => makeCfg(baseUrl) })
        const run = await adapter.start({ runId: 'r-tool', prompt: `请分析工程 ${root}`, model: 'my-model', mode: 'code' })
        const events: AgentEvent[] = []
        for await (const ev of run.events) events.push(ev)
        expect(calls).toBe(2)
        expect(captured.body).toBeTruthy()
        expect(events.some((e) => e.type === 'tool_started')).toBe(true)
        const finished = events.find((e) => e.type === 'tool_finished') as Extract<AgentEvent, { type: 'tool_finished' }>
        expect(finished.ok).toBe(true)
        expect(finished.result).toContain('demo.txt')
        const text = events.filter((e): e is Extract<AgentEvent, { type: 'text_delta' }> => e.type === 'text_delta').map((e) => e.delta).join('')
        expect(text).toContain('分析完成')
      }
    )
  })

  it('模型输出 DSML 工具标记时自动清理，不展示原始标记', async () => {
    await withServer(
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write('data: {"choices":[{"delta":{"content":"先说明结论。"}}]}\n\n')
        res.write('data: {"choices":[{"delta":{"content":"<｜｜DSML｜｜ calls>\\n<｜｜DSML｜｜ invoke name=\\"bash\\">ls</｜｜DSML｜｜ invoke>\\n</｜｜DSML｜｜ calls>"}}]}\n\n')
        res.write('data: [DONE]\n\n')
        res.end()
      },
      async (baseUrl) => {
        const adapter = new StubAdapter({ demoMode: true, resolveCustomModel: () => makeCfg(baseUrl) })
        const events = await collect(adapter, '你好')
        const text = events.filter((e): e is Extract<AgentEvent, { type: 'text_delta' }> => e.type === 'text_delta').map((e) => e.delta).join('')
        expect(text).toBe('先说明结论。')
        expect(text).not.toContain('DSML')
      }
    )
  })

  it('自定义大模型请求注入 Agent 身份提示（通义千问）', async () => {
    await withServer(
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write('data: {"choices":[{"delta":{"content":"我是通义千问的 AI 助手"}}]}\n\n')
        res.write('data: [DONE]\n\n')
        res.end()
      },
      async (baseUrl, captured) => {
        const adapter = new PresetIdentityStubAdapter({ demoMode: true, resolveCustomModel: () => makeCfg(baseUrl) })
        const run = await adapter.start({ runId: 'r-identity', prompt: '你是谁', model: 'my-model', mode: 'default' })
        const events: AgentEvent[] = []
        for await (const ev of run.events) events.push(ev)
        const sys = captured.body?.messages[0]
        expect(sys?.role).toBe('system')
        expect(sys?.content).toContain('通义千问')
        expect(sys?.content).toContain('Qwen')
        expect(events[events.length - 1].type).toBe('completed')
      }
    )
  })

  it('完全权限：修改后未验证不能直接结束，会继续调用 run_command，且不自动生成补丁包', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-custom-verify-'))
    fs.writeFileSync(path.join(root, 'app.ts'), 'export const value = 1\n', 'utf8')
    fs.mkdirSync(path.join(root, 'tests'), { recursive: true })
    fs.writeFileSync(path.join(root, 'tests', 'verify.test.mjs'), "import test from 'node:test'\ntest('ok', () => {})\n", 'utf8')
    const requests: Array<{ tools?: { function: { name: string } }[]; messages: { role: string; content: string | null }[] }> = []
    let calls = 0
    await withServer(
      (_req, res, captured) => {
        calls += 1
        requests.push(captured.body as unknown as (typeof requests)[number])
        res.writeHead(200, { 'Content-Type': 'application/json' })
        if (calls === 1) {
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: '先做最小修改。',
                    tool_calls: [
                      {
                        id: 'call_write',
                        type: 'function',
                        function: { name: 'write_file', arguments: JSON.stringify({ path: 'app.ts', content: 'export const value = 2\n' }) }
                      }
                    ]
                  }
                }
              ]
            })
          )
        } else if (calls === 2) {
          // 模型想只凭“静态修改”就结束，客户端应要求它继续实际验证。
          res.end(JSON.stringify({ choices: [{ message: { content: '已修复，未运行测试。' } }] }))
        } else if (calls === 3) {
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: '现在运行验证。',
                    tool_calls: [
                      {
                        id: 'call_verify',
                        type: 'function',
                        function: { name: 'run_command', arguments: JSON.stringify({ command: 'C:\\PROGRA~1\\nodejs\\node.exe --test tests/verify.test.mjs' }) }
                      }
                    ]
                  }
                }
              ]
            })
          )
        } else {
          res.end(JSON.stringify({ choices: [{ message: { content: '根因：初始值错误。已修改 app.ts，并已执行验证命令，退出码 0。' } }] }))
        }
      },
      async (baseUrl) => {
        const adapter = new StubAdapter({ demoMode: true, resolveCustomModel: () => makeCfg(baseUrl) })
        const run = await adapter.start({ runId: 'r-verify', prompt: `请修复 ${root} 中的值`, model: 'my-model', mode: 'danger-full-access' })
        const events: AgentEvent[] = []
        for await (const ev of run.events) events.push(ev)

        expect(calls).toBe(4)
        expect(requests[0].tools?.map((t) => t.function.name)).toContain('run_command')
        expect(requests[0].messages.some((m) => m.role === 'system' && String(m.content).includes('run_command'))).toBe(true)
        expect(requests[2].messages.some((m) => m.role === 'system' && String(m.content).includes('还没有运行任何验证'))).toBe(true)
        expect(fs.readFileSync(path.join(root, 'app.ts'), 'utf8')).toBe('export const value = 2\n')

        const finished = events.filter((e): e is Extract<AgentEvent, { type: 'tool_finished' }> => e.type === 'tool_finished')
        expect(finished.map((e) => e.tool)).toEqual(['write_file', 'run_command'])
        expect(finished[1].ok).toBe(true)
        expect(finished[1].result).toContain('[exit code: 0]')

        const text = events
          .filter((e): e is Extract<AgentEvent, { type: 'text_delta' }> => e.type === 'text_delta')
          .map((e) => e.delta)
          .join('')
        expect(text).toContain('根因：初始值错误')
        expect(text).toContain('退出码 0')
        expect(text).not.toContain('先做最小修改')
        expect(text).not.toContain('现在运行验证')
        expect(text).not.toContain('已修复，未运行测试')
        expect(text).not.toContain('修复补丁包')
        expect(fs.existsSync(path.join(root, 'dawnstack-patches'))).toBe(false)
        const progress = events
          .filter((e): e is Extract<AgentEvent, { type: 'thinking' }> => e.type === 'thinking')
          .map((e) => e.text)
          .join('\n')
        expect(progress).toContain('先做最小修改')
        expect(progress).toContain('现在运行验证')
        expect(events[events.length - 1].type).toBe('completed')
      }
    )
  })

  it('实现任务：仍在勘察阶段就注入施工提醒，随后真实写文件并运行验证', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-custom-implement-'))
    fs.writeFileSync(path.join(root, 'app.ts'), 'export const value = 1\n', 'utf8')
    fs.mkdirSync(path.join(root, 'tests'), { recursive: true })
    fs.writeFileSync(path.join(root, 'tests', 'verify.test.mjs'), "import test from 'node:test'\ntest('ok', () => {})\n", 'utf8')
    let calls = 0
    const requests: Array<{ tools?: { function: { name: string } }[]; messages: Array<{ role: string; content: string | null }> }> = []
    await withServer(
      (_req, res, captured) => {
        calls += 1
        const body = captured.body as unknown as (typeof requests)[number]
        requests.push(body)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        if (calls <= 8) {
          // 模拟真实故障：模型连续只读勘察，48 轮限额时很可能整轮都花在读取上。
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: null,
                    tool_calls: [{ id: `read_${calls}`, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'app.ts' }) } }]
                  }
                }
              ]
            })
          )
        } else if (calls === 9) {
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: '已定位；开始落地修改。',
                    tool_calls: [
                      { id: 'write_1', type: 'function', function: { name: 'replace_in_file', arguments: JSON.stringify({ path: 'app.ts', old_text: 'value = 1', new_text: 'value = 2' }) } }
                    ]
                  }
                }
              ]
            })
          )
        } else if (calls === 10) {
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: '修改完成，现在运行验证。',
        tool_calls: [{ id: 'verify_1', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: 'C:\\PROGRA~1\\nodejs\\node.exe --test tests/verify.test.mjs' }) } }]
                  }
                }
              ]
            })
          )
        } else {
          res.end(JSON.stringify({ choices: [{ message: { content: '根因：value 初始值错误。已实际修改 app.ts 并通过 run_command 验证。' } }] }))
        }
      },
      async (baseUrl) => {
        const adapter = new StubAdapter({ demoMode: true, resolveCustomModel: () => makeCfg(baseUrl) })
        const run = await adapter.start({
          runId: 'r-implement',
          prompt: `请实现修复 ${root} 的 app.ts，并运行验证`,
          model: 'my-model',
          mode: 'danger-full-access',
          requiresEdit: true
        })
        const events: AgentEvent[] = []
        for await (const ev of run.events) events.push(ev)
        expect(calls).toBe(11)
        expect(requests[0].messages.some((m) => m.role === 'system' && String(m.content).includes('实现任务必须真正落地'))).toBe(true)
        expect(requests[0].tools?.map((t) => t.function.name)).toEqual(expect.arrayContaining(['write_file', 'replace_in_file', 'run_command']))
        expect(requests[8].messages.some((m) => m.role === 'system' && String(m.content).includes('施工提醒 · 第 9 轮'))).toBe(true)
        expect(requests[8].tools?.map((t) => t.function.name)).toContain('replace_in_file')
        expect(requests[9].messages.some((m) => m.role === 'tool' && String(m.content).includes('已'))).toBe(true)
        expect(fs.readFileSync(path.join(root, 'app.ts'), 'utf8')).toBe('export const value = 2\n')
        const finished = events.filter((e): e is Extract<AgentEvent, { type: 'tool_finished' }> => e.type === 'tool_finished')
        expect(finished.map((e) => e.tool)).toEqual(expect.arrayContaining(['read_file', 'replace_in_file', 'run_command']))
        expect(finished.find((e) => e.tool === 'run_command')?.result).toContain('[exit code: 0]')
        const text = events.filter((e): e is Extract<AgentEvent, { type: 'text_delta' }> => e.type === 'text_delta').map((e) => e.delta).join('')
        expect(text).toContain('已实际修改 app.ts')
        expect(text).not.toContain('没有检测到任何真实源码写入')
        expect(events[events.length - 1].type).toBe('completed')
      }
    )
  })

  it('实现任务轮次预算为 96：连续 52 轮只读勘察后仍可继续并最终作答', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-custom-budget-'))
    fs.writeFileSync(path.join(root, 'app.ts'), 'export const value = 1\n', 'utf8')
    let calls = 0
    await withServer(
      (_req, res) => {
        calls += 1
        res.writeHead(200, { 'Content-Type': 'application/json' })
        if (calls <= 52) {
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: null,
                    tool_calls: [{ id: `read_${calls}`, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'app.ts' }) } }]
                  }
                }
              ]
            })
          )
        } else {
          res.end(JSON.stringify({ choices: [{ message: { content: '已完成分析。' } }] }))
        }
      },
      async (baseUrl) => {
        const adapter = new StubAdapter({ demoMode: true, resolveCustomModel: () => makeCfg(baseUrl) })
        const run = await adapter.start({ runId: 'r-budget', prompt: `请修复 ${root} 这个工程`, model: 'my-model', mode: 'danger-full-access', requiresEdit: true })
        const events: AgentEvent[] = []
        for await (const ev of run.events) events.push(ev)
        // 旧实现 48 轮就被迫收尾；现在 52 轮勘察后仍能正常完成最终回答。
        expect(calls).toBe(53)
        const text = events.filter((e): e is Extract<AgentEvent, { type: 'text_delta' }> => e.type === 'text_delta').map((e) => e.delta).join('')
        expect(text).toContain('已完成分析')
        expect(text).not.toContain('已达到最大工具调用轮次上限')
        expect(text).toContain('没有检测到任何真实源码写入')
        expect(events[events.length - 1].type).toBe('completed')
      }
    )
  })


  it('只读查看 tests 目录不会被误判为编辑后验证通过，也不会提前关闭工具', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-custom-readonly-'))
    fs.mkdirSync(path.join(root, 'tests'), { recursive: true })
    fs.writeFileSync(path.join(root, 'tests', 'demo.test.ts'), '// read only probe\n', 'utf8')
    fs.writeFileSync(path.join(root, 'vitest.config.ts'), 'export default {}\n', 'utf8')
    const commands = ['dir /b tests', 'type vitest.config.ts', 'git diff -- tests', ...Array.from({ length: 8 }, (_, i) => `echo inspect ${i + 1}`)]
    let calls = 0
    const requests: Array<{ messages: Array<{ role: string; content: string | null }> }> = []
    await withServer(
      (_req, res, captured) => {
        calls += 1
        requests.push(captured.body as unknown as (typeof requests)[number])
        res.writeHead(200, { 'Content-Type': 'application/json' })
        if (calls <= commands.length) {
          res.end(JSON.stringify({ choices: [{ message: { content: null, tool_calls: [{ id: `ro_${calls}`, type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: commands[calls - 1] }) } }] } }] }))
        } else {
          res.end(JSON.stringify({ choices: [{ message: { content: '只读勘察完成，尚未修改文件。' } }] }))
        }
      },
      async (baseUrl) => {
        const adapter = new StubAdapter({ demoMode: true, resolveCustomModel: () => makeCfg(baseUrl) })
        const run = await adapter.start({ runId: 'r-readonly', prompt: `请只读查看 ${root} 的测试配置`, model: 'my-model', mode: 'danger-full-access', requiresEdit: false, maxToolRounds: 12 })
        const events: AgentEvent[] = []
        for await (const ev of run.events) events.push(ev)
        expect(calls).toBe(12)
        const systemText = requests.flatMap((r) => r.messages.filter((m) => m.role === 'system').map((m) => String(m.content || ''))).join('\n')
        expect(systemText).not.toContain('实现改动已通过编译/测试验证并完成收尾轮次')
        expect(systemText).not.toContain('已达到本轮时间/Token 预算')
        const finished = events.filter((e): e is Extract<AgentEvent, { type: 'tool_finished' }> => e.type === 'tool_finished')
        expect(finished).toHaveLength(11)
        const text = events.filter((e): e is Extract<AgentEvent, { type: 'text_delta' }> => e.type === 'text_delta').map((e) => e.delta).join('')
        expect(text).toContain('只读勘察完成')
        expect(text).not.toContain('已达到最大工具调用轮次上限')
      }
    )
  })

  it('发送图片：OpenAI 兼容模型以多模态 image_url 收到用户图片并正常回复', async () => {
    const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    await withServer(
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '我看到了这张蓝色按钮截图。' } }] }))
      },
      async (baseUrl, captured) => {
        const adapter = new StubAdapter({ demoMode: true, resolveCustomModel: () => makeCfg(baseUrl) })
        const run = await adapter.start({
          runId: 'r-image',
          prompt: '请查看我发送的截图并说明界面有什么问题',
          model: 'my-model',
          mode: 'read-only',
          attachments: [{ name: 'shot.png', size: 68, kind: 'image', mime: 'image/png', dataUrl: PNG }]
        })
        const events: AgentEvent[] = []
        for await (const ev of run.events) events.push(ev)
        const messages = (captured.body as unknown as { messages: Array<{ role: string; content: unknown }> }).messages
        const lastUser = [...messages].reverse().find((m) => m.role === 'user')
        expect(Array.isArray(lastUser?.content)).toBe(true)
        const parts = lastUser?.content as Array<{ type: string; text?: string; image_url?: { url: string } }>
        expect(parts[0]).toMatchObject({ type: 'text' })
        expect(parts[0].text).toContain('请查看我发送的截图')
        expect(parts.some((p) => p.type === 'image_url' && p.image_url?.url === PNG)).toBe(true)
        const text = events.filter((e): e is Extract<AgentEvent, { type: 'text_delta' }> => e.type === 'text_delta').map((e) => e.delta).join('')
        expect(text).toContain('蓝色按钮截图')
        expect(events[events.length - 1].type).toBe('completed')
      }
    )
  })

})
