export interface TokenUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

/** 粗略估算文本 token 数：CJK 约 1 字 1 token，其他字符约 4 字符 1 token */
export function estimateTokens(text: string): number {
  if (!text) return 0
  let cjk = 0
  let other = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) || 0
    if (
      (code >= 0x2e80 && code <= 0x9fff) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xffef) ||
      (code >= 0x20000 && code <= 0x2fa1f)
    ) {
      cjk += 1
    } else {
      other += 1
    }
  }
  const total = Math.round(cjk + other / 4)
  return total > 0 ? total : 1
}

export function estimateUsage(promptText: string, completionText: string, reasoningText = ''): TokenUsage {
  const promptTokens = estimateTokens(promptText)
  const completionTokens = estimateTokens(completionText + (reasoningText ? '\n' + reasoningText : ''))
  return { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens }
}

export function normalizeUsage(raw: unknown): TokenUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const u = raw as Record<string, unknown>
  const num = (v: unknown): number => {
    const n = Number(v)
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 0
  }
  const promptTokens = num(u.prompt_tokens ?? u.input_tokens ?? u.promptTokens)
  const completionTokens = num(u.completion_tokens ?? u.output_tokens ?? u.completionTokens)
  const totalTokens = num(u.total_tokens ?? u.totalTokens) || promptTokens + completionTokens
  if (!promptTokens && !completionTokens && !totalTokens) return undefined
  return { promptTokens, completionTokens, totalTokens }
}

/** 按输入/输出每百万 token 单价（元）估算费用 */
export function estimateCost(promptTokens: number, completionTokens: number, inputPricePerM: number, outputPricePerM: number): number {
  const inP = Number.isFinite(inputPricePerM) ? Math.max(0, inputPricePerM) : 0
  const outP = Number.isFinite(outputPricePerM) ? Math.max(0, outputPricePerM) : 0
  const cost = (Math.max(0, promptTokens) / 1_000_000) * inP + (Math.max(0, completionTokens) / 1_000_000) * outP
  return Math.round(cost * 1_000_000) / 1_000_000
}

export function formatCost(cost: number): string {
  const v = Number.isFinite(cost) && cost > 0 ? cost : 0
  if (v === 0) return '¥0.00'
  if (v < 0.01) return '¥' + v.toFixed(4)
  return '¥' + v.toFixed(2)
}

export function formatTokens(n: number): string {
  const v = Math.max(0, Math.round(Number(n) || 0))
  if (v >= 1_000_000) return (v / 1_000_000).toFixed(v >= 10_000_000 ? 1 : 2).replace(/\.0+$/, '') + 'M'
  if (v >= 10_000) return (v / 1000).toFixed(1).replace(/\.0$/, '') + 'K'
  if (v >= 1000) return (v / 1000).toFixed(2).replace(/\.?0+$/, '') + 'K'
  return String(v)
}
