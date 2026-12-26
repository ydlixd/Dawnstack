/**
 * 校验自定义模型 API Key 的本地格式，避免把加密存储值、掩码或含非法字符的内容发给上游导致困惑的 401。
 * 返回 null 表示通过；返回字符串表示错误原因。
 */
export function validateApiKey(apiKey: string | undefined, _protocol?: string): string | null {
  const key = String(apiKey ?? '').trim()
  if (!key) {
    // 允许留空（本地 Ollama / 免鉴权兼容服务），由上游决定是否需要鉴权
    return null
  }
  // add by ydlixd 2026-12-22: 安全修复 M-04 配套修正，新增 loc: 本机密钥密文前缀，
  // 防止用户把本机密钥密文误当作 API Key 粘贴提交。
  if (/^(enc|loc|b64):/i.test(key)) {
    return '检测到 API Key 是加密存储值（以 enc:/loc:/b64: 开头），请重新输入原始 API Key，不要从 config.json 的 apiKey 字段复制'
  }
  if (key.includes('***')) {
    return '检测到 API Key 是脱敏占位符（***），请重新输入原始 API Key'
  }
  if (/[\s\u0000-\u001f\u007f]/.test(key)) {
    return 'API Key 包含空格、换行或不可见控制字符，请检查是否复制完整'
  }
  if (/[^\x21-\x7e]/.test(key)) {
    return 'API Key 包含非 ASCII 字符（可能是中文标点或全角字符），请切换英文输入后重新填写'
  }
  if (/^["'`{[<]/.test(key) || /["'`}\]]$/.test(key)) {
    return 'API Key 首尾包含引号/括号等多余字符，请只填写原始 API Key'
  }
  return null
}
