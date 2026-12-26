import { AGENT_KEYS } from './agents'
import { MODEL_PROTOCOLS } from './model-protocols'
import { validateApiKey } from './api-key'
import type { AgentKey, CustomModelConfig, CustomModelProtocol } from './types'

/** 批量导入的单个条目：解析成功时带 data；重复已有模型时填写 duplicateOf；无效时带 error。 */
export interface ImportEntry {
  data?: CustomModelConfig
  error?: string
  duplicateOf?: string
}

function normalizeImportBase(url: string): string {
  return String(url || '').trim().replace(/\/+$/, '')
}

/** 解析批量导入的 JSON（数组，或带 customModels / models 数组的对象），并对照现有模型标记重复项。 */
export function parseImportEntries(text: string, existingModels: CustomModelConfig[]): { entries: ImportEntry[]; error?: string } {
  const cleaned = String(text || '').replace(/^\uFEFF/, '').trim()
  if (!cleaned) return { entries: [], error: '请先选择 JSON 文件，或粘贴要导入的 JSON 内容。' }
  let parsed: unknown
  try {
    parsed = JSON.parse(cleaned)
  } catch (e) {
    return { entries: [], error: `JSON 解析失败：${e instanceof Error ? e.message : '格式不正确'}` }
  }
  let rawList: unknown
  if (Array.isArray(parsed)) rawList = parsed
  else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>
    if (Array.isArray(obj.customModels)) rawList = obj.customModels
    else if (Array.isArray(obj.models)) rawList = obj.models
  }
  if (!Array.isArray(rawList)) return { entries: [], error: '没有找到模型数组：请使用 JSON 数组，或包含 customModels 数组的对象。' }
  if (rawList.length === 0) return { entries: [], error: '文件里没有可导入的模型条目。' }

  const activeKeys = new Set<string>(AGENT_KEYS)
  const allowedProtocols = new Set<string>(MODEL_PROTOCOLS.map((p) => p.key))
  const seen = new Set<string>()
  const entries: ImportEntry[] = rawList.map((raw): ImportEntry => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: '不是一个模型对象' }
    const r = raw as Record<string, unknown>
    const name = typeof r.name === 'string' ? r.name.trim() : ''
    const modelId = typeof r.modelId === 'string' ? r.modelId.trim() : ''
    const baseUrl = normalizeImportBase(typeof r.baseUrl === 'string' ? r.baseUrl : '')
    if (!name || !modelId || !baseUrl) return { error: '缺少必填字段（name / modelId / baseUrl）' }
    if (!/^https?:\/\//i.test(baseUrl)) return { error: 'baseUrl 需以 http:// 或 https:// 开头' }
    if (baseUrl.length > 300 || name.length > 60 || modelId.length > 120) return { error: '字段长度超出限制' }

    const rawProtocol = typeof r.protocol === 'string' ? r.protocol.trim() : ''
    if (rawProtocol && !allowedProtocols.has(rawProtocol)) return { error: `不支持的协议类型：${rawProtocol}` }
    const protocol = (rawProtocol || 'openai') as CustomModelProtocol

    let apiKey = ''
    if (r.apiKey !== undefined && r.apiKey !== null) {
      if (typeof r.apiKey !== 'string') return { error: 'apiKey 必须是字符串' }
      apiKey = r.apiKey.trim()
      if (apiKey.length > 300) return { error: 'apiKey 长度超出限制' }
      const keyError = validateApiKey(apiKey, protocol)
      if (keyError) return { error: `apiKey：${keyError}` }
    }

    let agentKeys: AgentKey[] = []
    if (r.agentKeys !== undefined && r.agentKeys !== null) {
      if (!Array.isArray(r.agentKeys)) return { error: 'agentKeys 必须是引擎标识数组' }
      const unknown = r.agentKeys.filter((k) => typeof k !== 'string' || !activeKeys.has(k))
      if (unknown.length > 0) return { error: `所属引擎包含未知标识：${unknown.slice(0, 3).join('、')}` }
      agentKeys = Array.from(new Set(r.agentKeys as AgentKey[]))
    }

    if (r.enabled !== undefined && typeof r.enabled !== 'boolean') return { error: 'enabled 必须是布尔值' }
    const enabled = r.enabled !== false

    const readPrice = (v: unknown): number | null | string => {
      if (v === undefined || v === null || v === '') return null
      const n = Number(v)
      if (!Number.isFinite(n) || n < 0 || n > 100000) return '价格需为 0–100000 的数字'
      return n
    }
    const inputPrice = readPrice(r.inputPricePerM)
    if (typeof inputPrice === 'string') return { error: `输入单价：${inputPrice}` }
    const outputPrice = readPrice(r.outputPricePerM)
    if (typeof outputPrice === 'string') return { error: `输出单价：${outputPrice}` }

    const key = `${modelId}||${baseUrl}`
    if (seen.has(key)) return { error: '文件内重复（模型 ID + Base URL 相同）' }
    seen.add(key)

    const existing = existingModels.find((m) => m.modelId === modelId && normalizeImportBase(m.baseUrl) === baseUrl)
    return {
      duplicateOf: existing?.name,
      data: {
        id: '',
        name,
        modelId,
        baseUrl,
        apiKey,
        agentKeys,
        createdAt: 0,
        enabled,
        inputPricePerM: inputPrice ?? 0,
        outputPricePerM: outputPrice ?? 0,
        protocol,
        apiKeyState: apiKey ? 'ok' : 'missing'
      }
    }
  })
  return { entries }
}
