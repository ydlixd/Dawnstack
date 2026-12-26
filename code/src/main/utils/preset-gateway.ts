/**
 * 预置模型统一入口：检测本机 Wetokens 等 OpenAI 兼容网关。
 *
 * 预置模型本身不携带任何密钥；若本机网关可用，客户端直接通过该网关调用，
 * 不再要求用户先登录每个 CLI。网关不可用时仍回退到原有 CLI 登录/鉴权流程。
 */
export interface PresetGatewayEndpoint {
  baseUrl: string
  modelId: string
}

const DEFAULT_GATEWAY_URL = 'http://127.0.0.1:15722/v1'
const CACHE_MS = 15_000
let cached: { at: number; value: PresetGatewayEndpoint | null } | null = null

export async function detectPresetGateway(force = false): Promise<PresetGatewayEndpoint | null> {
  if (process.env.DAWNSTACK_PRESET_GATEWAY_DISABLE === '1') return null
  // 自动化测试默认不访问真实本机网关，避免模拟引擎用例被真实模型输出替换。
  if (process.env.VITEST && !process.env.DAWNSTACK_PRESET_GATEWAY_URL) return null
  const now = Date.now()
  if (!force && cached && now - cached.at < CACHE_MS) return cached.value
  const baseUrl = String(process.env.DAWNSTACK_PRESET_GATEWAY_URL || DEFAULT_GATEWAY_URL).trim().replace(/\/+$/, '')
  if (!baseUrl) {
    cached = { at: now, value: null }
    return null
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 1500)
  try {
    const res = await fetch(`${baseUrl}/models`, {
      headers: { Accept: 'application/json' },
      signal: controller.signal
    })
    if (!res.ok) {
      cached = { at: now, value: null }
      return null
    }
    const payload = (await res.json()) as unknown
    const list: Record<string, unknown>[] = Array.isArray(payload)
      ? (payload as Record<string, unknown>[])
      : payload && typeof payload === 'object'
        ? Array.isArray((payload as { models?: unknown }).models)
          ? ((payload as { models: Record<string, unknown>[] }).models)
          : Array.isArray((payload as { data?: unknown }).data)
            ? ((payload as { data: Record<string, unknown>[] }).data)
            : []
        : []
    const explicit = String(process.env.DAWNSTACK_PRESET_GATEWAY_MODEL || '').trim()
    const modelId =
      explicit ||
      String(list[0]?.slug || list[0]?.id || list[0]?.name || '').trim()
    const value = modelId ? { baseUrl, modelId } : null
    cached = { at: now, value }
    return value
  } catch {
    cached = { at: now, value: null }
    return null
  } finally {
    clearTimeout(timer)
  }
}

export function resetPresetGatewayCache(): void {
  cached = null
}
