import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import { AGENTS } from '@shared/agents'
import type { AgentEvent } from '@shared/events'
import type { CustomModelConfig } from '@shared/types'
import { BaseAdapter } from '@main/adapters/base-adapter'
import { buildProtocolProbe, testCustomModelConnection } from '@main/services/custom-model-test.service'

async function withServer(
  handler: (req: http.IncomingMessage, raw: string, res: http.ServerResponse) => void,
  fn: (baseUrl: string, state: { url?: string; headers?: http.IncomingHttpHeaders; body?: Record<string, unknown> }) => Promise<void>
): Promise<void> {
  const state: { url?: string; headers?: http.IncomingHttpHeaders; body?: Record<string, unknown> } = {}
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      state.url = req.url
      state.headers = req.headers
      try {
        state.body = JSON.parse(raw) as Record<string, unknown>
      } catch {
        state.body = undefined
      }
      handler(req, raw, res)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  try {
    await fn(`http://127.0.0.1:${port}`, state)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

describe('自定义模型协议类型与连通性测试', () => {
  it('按协议构造测试请求（URL / 鉴权头 / 请求体）', () => {
    const openai = buildProtocolProbe({ protocol: 'openai', modelId: 'm1', baseUrl: 'https://api.example.com/v1/', apiKey: 'k' })
    expect(openai.url).toBe('https://api.example.com/v1/chat/completions')
    expect(openai.headers.Authorization).toBe('Bearer k')
    const anthropic = buildProtocolProbe({ protocol: 'anthropic', modelId: 'claude-x', baseUrl: 'https://api.anthropic.com/v1', apiKey: 'ak' })
    expect(anthropic.url).toBe('https://api.anthropic.com/v1/messages')
    expect(anthropic.headers['x-api-key']).toBe('ak')
    expect(anthropic.headers['anthropic-version']).toBeTruthy()
    const gemini = buildProtocolProbe({ protocol: 'gemini', modelId: 'gemini-pro', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'gk' })
    expect(gemini.url).toContain('/models/gemini-pro:generateContent')
    expect(gemini.headers['x-goog-api-key']).toBe('gk')
    const ollama = buildProtocolProbe({ protocol: 'ollama', modelId: 'llama3', baseUrl: 'http://localhost:11434' })
    expect(ollama.url).toBe('http://localhost:11434/api/chat')
    expect(ollama.body.stream).toBe(false)
  })

  it('OpenAI 兼容协议连通性测试成功', async () => {
    await withServer(
      (_req, _raw, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ model: 'm1', choices: [{ message: { content: 'pong' } }] }))
      },
      async (baseUrl, state) => {
        const res = await testCustomModelConnection({ protocol: 'openai', modelId: 'm1', baseUrl: baseUrl + '/v1', apiKey: 'k' })
        expect(res.ok).toBe(true)
        expect(res.preview).toBe('pong')
        expect(state.url).toBe('/v1/chat/completions')
        expect(state.headers?.authorization).toBe('Bearer k')
      }
    )
  })

  it('Anthropic / Gemini / Ollama 协议连通性测试与响应解析', async () => {
    await withServer(
      (req, _raw, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        if (req.url?.endsWith('/messages')) res.end(JSON.stringify({ model: 'claude-a', content: [{ type: 'text', text: 'anthropic-ok' }] }))
        else if (req.url?.includes(':generateContent')) res.end(JSON.stringify({ modelVersion: 'gemini-a', candidates: [{ content: { parts: [{ text: 'gemini-ok' }] } }] }))
        else res.end(JSON.stringify({ model: 'ollama-a', message: { content: 'ollama-ok' } }))
      },
      async (baseUrl) => {
        const a = await testCustomModelConnection({ protocol: 'anthropic', modelId: 'claude-a', baseUrl, apiKey: 'ak' })
        expect(a.ok && a.preview === 'anthropic-ok').toBe(true)
        const g = await testCustomModelConnection({ protocol: 'gemini', modelId: 'gemini-a', baseUrl, apiKey: 'gk' })
        expect(g.ok && g.preview === 'gemini-ok').toBe(true)
        const o = await testCustomModelConnection({ protocol: 'ollama', modelId: 'ollama-a', baseUrl })
        expect(o.ok && o.preview === 'ollama-ok').toBe(true)
      }
    )
  })

  it('上游错误时返回 HTTP 状态与错误信息', async () => {
    await withServer(
      (_req, _raw, res) => {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'invalid api key' } }))
      },
      async (baseUrl) => {
        const res = await testCustomModelConnection({ protocol: 'openai', modelId: 'm1', baseUrl: baseUrl + '/v1', apiKey: 'bad' })
        expect(res.ok).toBe(false)
        expect(res.error).toContain('HTTP 401')
        expect(res.error).toContain('invalid api key')
      }
    )
  })

  it('非 OpenAI 协议可作为会话模型调用（Anthropic 非流式响应）', async () => {
    class StubAdapter extends BaseAdapter {
      readonly manifest = AGENTS.deveco
    }
    await withServer(
      (_req, _raw, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ model: 'claude-x', content: [{ type: 'text', text: 'Anthropic 回复' }], usage: { input_tokens: 3, output_tokens: 2 } }))
      },
      async (baseUrl, state) => {
        const cfg: CustomModelConfig = { id: 'c1', name: 'Claude', modelId: 'claude-x', baseUrl, apiKey: 'ak', agentKeys: [], createdAt: 1, protocol: 'anthropic' }
        const adapter = new StubAdapter({ demoMode: true, resolveCustomModel: () => cfg })
        const run = await adapter.start({ runId: 'r1', prompt: '你好', model: 'claude-x', mode: 'default' })
        const events: AgentEvent[] = []
        for await (const ev of run.events) events.push(ev)
        const text = events.filter((e): e is Extract<AgentEvent, { type: 'text_delta' }> => e.type === 'text_delta').map((e) => e.delta).join('')
        expect(text).toBe('Anthropic 回复')
        expect(state.url).toBe('/messages')
        expect(state.body?.system).toBeTruthy()
        expect(events[events.length - 1].type).toBe('completed')
      }
    )
  })

  it('API Key 由其他设备加密、本机无法解密时给出重新输入指引，而不是静默空 Key 请求导致 401', async () => {
    const cfg: CustomModelConfig = {
      id: 'c1',
      name: 'Ark',
      modelId: 'ep-ark',
      baseUrl: 'https://ark.example.com/api/v3',
      apiKey: '',
      apiKeyState: 'undecryptable',
      agentKeys: [],
      createdAt: 1,
      protocol: 'openai'
    }
    const res = await testCustomModelConnection(cfg)
    expect(res.ok).toBe(false)
    expect(res.error).toContain('无法在本机解密')
    expect(res.error).toContain('重新输入原始 API Key')

    class StubAdapter extends BaseAdapter {
      readonly manifest = AGENTS.deveco
    }
    const adapter = new StubAdapter({ demoMode: true, resolveCustomModel: () => cfg })
    const run = await adapter.start({ runId: 'r1', prompt: '你好', model: 'ep-ark', mode: 'default' })
    const events: AgentEvent[] = []
    for await (const ev of run.events) events.push(ev)
    const failed = events.find((e): e is Extract<AgentEvent, { type: 'failed' }> => e.type === 'failed')
    expect(failed?.code).toBe('CUSTOM_MODEL_KEY_UNREADABLE')
    expect(failed?.message).toContain('重新输入原始 API Key')
  })
})
