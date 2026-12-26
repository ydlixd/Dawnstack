import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import type { CustomModelProtocol } from '@shared/types'
import { validateApiKey } from '@shared/api-key'
import { describeModelLimitFailure } from '@shared/model-errors'

// add by ydlixd 2026-12-23: 安全修复（自定义模型连通性测试 SSRF），
// 拒绝访问云元数据 / 链路本地 / 未指定 / 组播等受限地址，并禁止跟随重定向，
// 避免被注入的渲染层通过「连通性测试」探测本机或云厂商内网敏感端点。
function ipv4ToInt(ip: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)
  if (!m) return null
  const parts = m.slice(1).map(Number)
  if (parts.some((p) => p > 255)) return null
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]
}

function isBlockedIpv4(ip: string): boolean {
  const n = ipv4ToInt(ip)
  if (n === null) return true
  if (n >>> 24 === 0) return true // 0.0.0.0/8
  if (n >>> 16 === 0xa9fe) return true // 169.254.0.0/16 链路本地 / AWS·GCP·Azure 元数据
  if (n >>> 28 === 0xe || n >>> 28 === 0xf) return true // 组播 / 保留
  if (n === 0x646464c8) return true // 100.100.100.200 阿里云元数据
  return false
}

function isBlockedIpv6(ip: string): boolean {
  const s = ip.toLowerCase().split('%')[0]
  // IPv4 映射地址（::ffff:1.2.3.4 或 ::ffff:0102:0304）
  const mapped = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(s)
  if (mapped) return isBlockedIpv4(mapped[1])
  const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(s)
  if (hexMapped) {
    const hi = parseInt(hexMapped[1], 16)
    const lo = parseInt(hexMapped[2], 16)
    const ipv4 = `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`
    return isBlockedIpv4(ipv4)
  }
  if (s === '::') return true // 未指定地址（::1 回环允许用于本机模型服务）
  const first = parseInt(s.split(':')[0] || '0', 16)
  if (first >= 0xfe80 && first <= 0xfebf) return true // fe80::/10 链路本地（含 GCP/AWS IPv6 元数据）
  if (first >= 0xfec0 && first <= 0xfeff) return true // fec0::/10 站点本地
  if (s === 'fd00:ec2::254') return true // AWS IPv6 元数据
  return false
}

function isBlockedAddress(ip: string): boolean {
  const family = isIP(ip)
  if (family === 4) return isBlockedIpv4(ip)
  if (family === 6) return isBlockedIpv6(ip)
  return true
}

/** 校验探测目标地址；返回 null 表示允许，否则返回错误提示 */
export async function validateProbeTarget(rawUrl: string): Promise<string | null> {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return 'API Base URL 格式不正确'
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return 'API Base URL 需以 http:// 或 https:// 开头'
  }
  if (parsed.username || parsed.password) return 'API Base URL 不能包含用户名或密码'
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (!host) return 'API Base URL 缺少主机名'
  if (host === 'localhost' || host.endsWith('.localhost')) return null
  if (isIP(host)) return isBlockedAddress(host) ? '不支持访问云元数据 / 链路本地等受限地址' : null
  let addrs: { address: string }[]
  try {
    addrs = await lookup(host, { all: true, verbatim: true })
  } catch {
    return '无法解析 API Base URL 的主机名'
  }
  if (addrs.length === 0) return '无法解析 API Base URL 的主机名'
  if (addrs.some((a) => isBlockedAddress(a.address))) return '不支持访问云元数据 / 链路本地等受限地址'
  return null
}

export interface ModelTestConfig {
  name?: string
  protocol?: CustomModelProtocol
  modelId: string
  baseUrl: string
  apiKey?: string
  /** 仅运行时：undecryptable 表示密文来自其他电脑 / 系统用户，本机无法解密 */
  apiKeyState?: 'ok' | 'missing' | 'undecryptable'
}

export interface ModelTestResult {
  ok: boolean
  protocol: CustomModelProtocol
  latencyMs: number
  model?: string
  preview?: string
  error?: string
  /** 额度耗尽或触发限流时为对应分类，便于界面展示专门提示 */
  limitKind?: 'quota_exhausted' | 'rate_limited'
}

export function normalizeBase(baseUrl: string): string {
  return String(baseUrl || '').trim().replace(/\/+$/, '')
}

/** 根据协议类型构造连通性测试请求（URL / Header / Body） */
export function buildProtocolProbe(cfg: ModelTestConfig): { url: string; headers: Record<string, string>; body: Record<string, unknown> } {
  const protocol: CustomModelProtocol = cfg.protocol || 'openai'
  const base = normalizeBase(cfg.baseUrl)
  const key = (cfg.apiKey || '').trim()
  const model = cfg.modelId.trim()
  if (protocol === 'anthropic') {
    const url = base.endsWith('/messages') ? base : base + '/messages'
    const headers: Record<string, string> = { 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' }
    if (key) headers['x-api-key'] = key
    return {
      url,
      headers,
      body: { model, max_tokens: 16, messages: [{ role: 'user', content: 'ping' }] }
    }
  }
  if (protocol === 'gemini') {
    const url = /:generateContent(\?|$)/.test(base) ? base : `${base}/models/${encodeURIComponent(model)}:generateContent`
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (key) headers['x-goog-api-key'] = key
    return {
      url,
      headers,
      body: {
        contents: [{ role: 'user', parts: [{ text: 'ping' }] }],
        generationConfig: { maxOutputTokens: 16 }
      }
    }
  }
  if (protocol === 'ollama') {
    const url = base.endsWith('/api/chat') ? base : base + '/api/chat'
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (key) headers.Authorization = `Bearer ${key}`
    return {
      url,
      headers,
      body: { model, messages: [{ role: 'user', content: 'ping' }], stream: false, options: { num_predict: 16 } }
    }
  }
  const url = base.endsWith('/chat/completions') ? base : base + '/chat/completions'
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (key) headers.Authorization = `Bearer ${key}`
  return {
    url,
    headers,
    body: { model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 16, stream: false }
  }
}

function extractError(data: unknown, fallback: string): string {
  if (typeof data === 'string') return data.slice(0, 300)
  if (data && typeof data === 'object') {
    const d = data as Record<string, unknown>
    const err = d.error
    if (typeof err === 'string') return err.slice(0, 300)
    if (err && typeof err === 'object') {
      const m = (err as Record<string, unknown>).message
      if (typeof m === 'string') return m.slice(0, 300)
    }
    if (typeof d.message === 'string') return d.message.slice(0, 300)
    if (typeof d.detail === 'string') return d.detail.slice(0, 300)
  }
  return fallback
}

function extractReply(protocol: CustomModelProtocol, json: unknown): { text: string; model?: string } {
  const d = (json || {}) as Record<string, unknown>
  if (protocol === 'anthropic') {
    const content = Array.isArray(d.content) ? d.content : []
    const text = content
      .map((p) => (p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string' ? (p as { text: string }).text : ''))
      .join('')
    return { text, model: typeof d.model === 'string' ? d.model : undefined }
  }
  if (protocol === 'gemini') {
    const cands = Array.isArray(d.candidates) ? d.candidates : []
    const first = (cands[0] || {}) as Record<string, unknown>
    const content = (first.content || {}) as Record<string, unknown>
    const parts = Array.isArray(content.parts) ? content.parts : []
    const text = parts.map((p) => (p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string' ? (p as { text: string }).text : '')).join('')
    return { text, model: typeof d.modelVersion === 'string' ? d.modelVersion : undefined }
  }
  if (protocol === 'ollama') {
    const msg = (d.message || {}) as Record<string, unknown>
    return { text: typeof msg.content === 'string' ? msg.content : '', model: typeof d.model === 'string' ? d.model : undefined }
  }
  const choices = Array.isArray(d.choices) ? d.choices : []
  const first = (choices[0] || {}) as Record<string, unknown>
  const msg = (first.message || {}) as Record<string, unknown>
  let text = ''
  if (typeof msg.content === 'string') text = msg.content
  else if (Array.isArray(msg.content)) {
    text = msg.content.map((p) => (p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string' ? (p as { text: string }).text : '')).join('')
  } else if (typeof first.text === 'string') text = first.text
  return { text, model: typeof d.model === 'string' ? d.model : undefined }
}

/** 向自定义模型发送最小请求，验证协议、地址、密钥与模型是否连通 */
export async function testCustomModelConnection(cfg: ModelTestConfig, timeoutMs = 15000): Promise<ModelTestResult> {
  const protocol: CustomModelProtocol = cfg.protocol || 'openai'
  const started = Date.now()
  const baseUrl = normalizeBase(cfg.baseUrl)
  if (cfg.apiKeyState === 'undecryptable' && !String(cfg.apiKey || '').trim()) {
    return {
      ok: false,
      protocol,
      latencyMs: 0,
      error: 'API Key 无法在本机解密（配置可能复制自其他电脑）。请在「设置 → 自定义大模型」中编辑该模型并重新输入原始 API Key。'
    }
  }
  if (!/^https?:\/\//i.test(baseUrl)) {
    return { ok: false, protocol, latencyMs: 0, error: 'API Base URL 需以 http:// 或 https:// 开头' }
  }
  if (!cfg.modelId || !cfg.modelId.trim()) {
    return { ok: false, protocol, latencyMs: 0, error: '请填写模型 ID' }
  }
  const keyError = validateApiKey(cfg.apiKey, protocol)
  if (keyError) return { ok: false, protocol, latencyMs: 0, error: keyError }
  const { url, headers, body } = buildProtocolProbe(cfg)
  const targetError = await validateProbeTarget(url)
  if (targetError) return { ok: false, protocol, latencyMs: 0, error: targetError }
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), timeoutMs)
  try {
    // redirect: 'manual'：不跟随上游重定向，防止 3xx 跳转绕过目标地址校验
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: abort.signal, redirect: 'manual' })
    if (res.status >= 300 && res.status < 400) {
      return { ok: false, protocol, latencyMs: Date.now() - started, error: `HTTP ${res.status}：出于安全考虑不跟随自定义模型地址的重定向` }
    }
    const raw = await res.text()
    let json: unknown = undefined
    try {
      json = JSON.parse(raw)
    } catch {
      json = undefined
    }
    const latencyMs = Date.now() - started
    if (!res.ok) {
      const detail = extractError(json, raw.trim() || `HTTP ${res.status}`)
      const noKey = !String(cfg.apiKey || '').trim()
      const authHint =
        res.status === 401 && noKey
          ? '（本机没有可用的 API Key：可能未填写，或配置复制自其他电脑后密文无法在本机解密；请在设置中重新输入原始 API Key）'
          : ''
      const limited = describeModelLimitFailure({
        status: res.status,
        detail: raw || detail,
        modelLabel: cfg.name || cfg.modelId,
        retryAfter: res.headers.get('retry-after')
      })
      return {
        ok: false,
        protocol,
        latencyMs,
        error: limited?.message || `HTTP ${res.status}：${detail}${authHint}`,
        ...(limited ? { limitKind: limited.kind } : {})
      }
    }
    const parsed = extractReply(protocol, json)
    return {
      ok: true,
      protocol,
      latencyMs,
      model: parsed.model,
      preview: parsed.text.slice(0, 120) || '（连接成功，返回内容为空）'
    }
  } catch (e) {
    const latencyMs = Date.now() - started
    const msg = e instanceof Error ? (e.name === 'AbortError' ? `请求超时（${Math.round(timeoutMs / 1000)} 秒）` : e.message) : String(e)
    return { ok: false, protocol, latencyMs, error: msg }
  } finally {
    clearTimeout(timer)
  }
}
