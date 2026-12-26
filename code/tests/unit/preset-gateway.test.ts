import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { AGENTS } from '@shared/agents'
import type { AgentEvent } from '@shared/events'
import type { AgentManifest } from '@shared/types'
import { BaseAdapter } from '@main/adapters/base-adapter'
import type { DetectResult, StartRequest } from '@main/adapters/types'
import { detectPresetGateway, resetPresetGatewayCache } from '@main/utils/preset-gateway'

const oldUrl = process.env.DAWNSTACK_PRESET_GATEWAY_URL
const oldModel = process.env.DAWNSTACK_PRESET_GATEWAY_MODEL
const oldDisable = process.env.DAWNSTACK_PRESET_GATEWAY_DISABLE
const servers: http.Server[] = []

afterEach(async () => {
  resetPresetGatewayCache()
  if (oldUrl === undefined) delete process.env.DAWNSTACK_PRESET_GATEWAY_URL
  else process.env.DAWNSTACK_PRESET_GATEWAY_URL = oldUrl
  if (oldModel === undefined) delete process.env.DAWNSTACK_PRESET_GATEWAY_MODEL
  else process.env.DAWNSTACK_PRESET_GATEWAY_MODEL = oldModel
  if (oldDisable === undefined) delete process.env.DAWNSTACK_PRESET_GATEWAY_DISABLE
  else process.env.DAWNSTACK_PRESET_GATEWAY_DISABLE = oldDisable
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()))
})

async function startFakeGateway() {
  let requestedModel = ''
  const server = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ models: [{ slug: 'ep-gateway-test' }] }))
      return
    }
    if (req.url === '/v1/chat/completions') {
      let body = ''
      req.on('data', (c) => (body += String(c)))
      req.on('end', () => {
        try {
          requestedModel = String(JSON.parse(body).model || '')
        } catch {
          requestedModel = ''
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write('data: {"choices":[{"delta":{"content":"网关"},"finish_reason":null}]}\n\n')
        res.write('data: {"choices":[{"delta":{"content":" OK"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\n')
        res.write('data: [DONE]\n\n')
        res.end()
      })
      return
    }
    res.writeHead(404)
    res.end('not found')
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  return { url: `http://127.0.0.1:${port}/v1`, model: () => requestedModel }
}

class PresetAdapter extends BaseAdapter {
  readonly manifest: AgentManifest = AGENTS.qwen
  async detect(): Promise<DetectResult> {
    this.status = { online: true, path: 'C:/not-used/qwen.cmd', simulated: false, version: 'test', checkedAt: Date.now() }
    return this.status
  }
  protected buildCommand(): { cmd: string; args: string[] } {
    throw new Error('预置模型应走本机网关，不应启动 CLI')
  }
}

describe('预置模型免登录本机网关', () => {
  it('检测本机 OpenAI 兼容网关并读取默认模型', async () => {
    const gateway = await startFakeGateway()
    process.env.DAWNSTACK_PRESET_GATEWAY_URL = gateway.url
    resetPresetGatewayCache()
    expect(await detectPresetGateway(true)).toEqual({ baseUrl: gateway.url, modelId: 'ep-gateway-test' })
  })

  it('引擎未登录也能用预置模型直接通过本机网关返回结果', async () => {
    const gateway = await startFakeGateway()
    process.env.DAWNSTACK_PRESET_GATEWAY_URL = gateway.url
    delete process.env.DAWNSTACK_PRESET_GATEWAY_DISABLE
    resetPresetGatewayCache()
    const adapter = new PresetAdapter({ demoMode: false })
    await adapter.detect()
    const req: StartRequest = { runId: 'r-gw', prompt: '只回复 OK', model: AGENTS.qwen.defaultModel, mode: 'default' }
    const run = await adapter.start(req)
    const events: AgentEvent[] = []
    for await (const ev of run.events) events.push(ev)
    const text = events.filter((e): e is Extract<AgentEvent, { type: 'text_delta' }> => e.type === 'text_delta').map((e) => e.delta).join('')
    expect(events.some((e) => e.type === 'failed')).toBe(false)
    expect(text).toContain('网关 OK')
    expect(events[events.length - 1].type).toBe('completed')
    expect(gateway.model()).toBe('ep-gateway-test')
  })

  it('网关不可用时保持原有离线/模拟回退逻辑', async () => {
    process.env.DAWNSTACK_PRESET_GATEWAY_URL = 'http://127.0.0.1:1/v1'
    delete process.env.DAWNSTACK_PRESET_GATEWAY_DISABLE
    resetPresetGatewayCache()
    expect(await detectPresetGateway(true)).toBeNull()
  })
})
