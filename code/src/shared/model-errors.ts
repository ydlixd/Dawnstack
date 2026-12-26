export type ModelLimitKind = 'quota_exhausted' | 'rate_limited'

export interface ModelLimitFailure {
  kind: ModelLimitKind
  code: 'MODEL_QUOTA_EXHAUSTED' | 'MODEL_RATE_LIMITED'
  message: string
}

const QUOTA_PATTERNS = [
  /insufficient[_\s-]?quota/i,
  /quota[_\s-]?(?:exceeded|exhausted)/i,
  /exceeded\s+(?:your\s+)?(?:current\s+)?quota/i,
  /insufficient[_\s-]?(?:balance|credits?|funds)/i,
  /credit balance is too low/i,
  /out of credits?/i,
  /billing[_\s-]?hard[_\s-]?limit/i,
  /free[_\s-]?(?:tier|plan|usage)[^\n]{0,50}(?:limit|exhaust|quota|used up)/i,
  /(?:daily|monthly|usage)\s+(?:quota|limit)[^\n]{0,30}(?:exceeded|reached|exhausted)/i,
  /quota\s+(?:will be)?\s*exhausted/i,
  /额度|配额|余额不足|欠费|免费[^\n]{0,20}(?:用完|用尽|耗尽|超出)|超出[^\n]{0,10}(?:额度|配额)|(?:额度|配额)[^\n]{0,10}(?:用尽|用完|耗尽|超限)/
]

const RATE_PATTERNS = [
  /rate[_\s-]?limit(?:ed|_exceeded)?/i,
  /too many requests/i,
  /request[s]? per (?:minute|second|day)/i,
  /(?:rpm|tpm)\s*limit/i,
  /请求过于频繁|请求过多|频率超限|限流/
]

function cleanDetail(raw?: string): string {
  const s = String(raw || '')
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return s.length > 220 ? s.slice(0, 220) + '…' : s
}

/**
 * 将模型提供方返回的额度耗尽 / 限流错误转成用户能看懂的提示。
 * 未命中时返回 null，由调用方保留原有错误信息（例如 401 鉴权失败）。
 */
export function describeModelLimitFailure(input: {
  status?: number
  detail?: string
  modelLabel?: string
  retryAfter?: string | null
}): ModelLimitFailure | null {
  const detail = String(input.detail || '')
  const status = Number(input.status) || 0
  const label = input.modelLabel || '当前模型'
  const quotaHit = QUOTA_PATTERNS.some((re) => re.test(detail))
  const rateHit = RATE_PATTERNS.some((re) => re.test(detail))
  const exhausted = quotaHit || status === 402
  if (!exhausted && !rateHit && status !== 429) return null
  const snippet = cleanDetail(detail)
  const statusText = status ? `（HTTP ${status}）` : ''
  if (exhausted) {
    return {
      kind: 'quota_exhausted',
      code: 'MODEL_QUOTA_EXHAUSTED',
      message:
        `模型「${label}」免费额度已用尽或账户余额不足${statusText}。` +
        '请等待额度重置、充值，或切换到其他模型 / API Key 后重试。' +
        (snippet ? ` 服务端信息：${snippet}` : '')
    }
  }
  const retryAfter = input.retryAfter ? `建议 ${input.retryAfter} 秒后重试。` : '请稍后重试。'
  return {
    kind: 'rate_limited',
    code: 'MODEL_RATE_LIMITED',
    message:
      `模型「${label}」请求过于频繁，已触发厂商限流${statusText}。${retryAfter}` +
      (snippet ? ` 服务端信息：${snippet}` : '')
  }
}

/** CLI 适配器在子进程非零退出时使用：只对明确的限流/额度错误做归类。 */
export function describeModelLimitFailureFromCli(stderr: string, modelLabel?: string): ModelLimitFailure | null {
  const text = String(stderr || '')
  if (!text.trim()) return null
  const fromStatus = describeModelLimitFailure({ detail: text, modelLabel })
  return fromStatus
}

export interface CliFailureDescription {
  code: 'CLI_AUTH_REQUIRED' | 'MODEL_NOT_AVAILABLE' | 'CLI_INTERACTIVE_ONLY' | 'CLI_NOT_INSTALLED'
  message: string
}

/**
 * 将各引擎 CLI 的常见启动/登录/模型错误整理成可操作的中文提示。
 * 仅命中明确模式时返回；其它错误保留原始 stderr 供排查。
 */
export function describeCliFailure(raw: string, agentName: string, command = ''): CliFailureDescription | null {
  const text = String(raw || '')
  if (!text.trim()) return null
  const snippet = cleanDetail(text)
  const suffix = snippet ? `（原始信息：${snippet}）` : ''
  const cli = command || '对应 CLI'
  if (/Qwen OAuth free tier was discontinued|Qwen OAuth 免费额度已于/i.test(text)) {
    return {
      code: 'CLI_AUTH_REQUIRED',
      message:
        `${agentName} 当前未登录，或仍在使用已停用的 Qwen OAuth 免费额度。` +
        `请先在终端运行 ${cli}，执行 /auth 选择 Coding Plan 或其他可用服务商，然后回到客户端重试。${suffix}`
    }
  }
  if (/No auth type is selected|Please configure an auth type|Missing API key|API key required|AUTH_REQUIRED|No license or token provided|No model configured|login_required|not logged in|未登录|请先.{0,12}登录|Please run .{0,40}login|Run [`'"]?[^`'"\n]+[`'"]? and use \/login/i.test(text)) {
    return {
      code: 'CLI_AUTH_REQUIRED',
      message: `${agentName} 尚未登录或未配置认证。请先在终端运行 ${cli} 完成登录/授权，再回到客户端重试。${suffix}`
    }
  }
  if (/ProviderModelNotFoundError|Model not found|is no longer available|does not exist or you do not have access|may not exist or you may not have access|is not configured in config\.toml|Model .* does not exist/i.test(text)) {
    return {
      code: 'MODEL_NOT_AVAILABLE',
      message:
        `所选模型在当前 ${agentName} 账号或所配置的网关中不可用。` +
        `请确认已在该 CLI 登录、账号/套餐包含此模型，或在「模型」页切换到该账号可用的模型。${suffix}`
    }
  }
  if (/Interactive chat requires a terminal|stdin is not a terminal|raw mode is not supported|not a terminal/i.test(text)) {
    return {
      code: 'CLI_INTERACTIVE_ONLY',
      message: `${agentName} 需要交互式终端才能运行，当前非交互调用方式未被该 CLI 支持。${suffix}`
    }
  }
  if (/GitHub Copilot CLI was not found|CLI not found|not recognized as an internal or external command|不是内部或外部命令/i.test(text)) {
    return {
      code: 'CLI_NOT_INSTALLED',
      message: `本机未找到可用的 ${agentName} CLI，请重新安装或在「环境检测」中设置正确的可执行文件。${suffix}`
    }
  }
  return null
}
