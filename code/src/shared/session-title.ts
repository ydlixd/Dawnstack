const GREETING_RE = /^(?:你好|您好|嗨|哈喽|hi|hello|hey)[\s,，!！.。:：~～\-]*/i
const FILLER_RES: RegExp[] = [
  /^(?:请问|麻烦(?:你|您)?|请(?:你|您)?)[\s,，:：]*/,
  /^(?:帮我|帮忙|请帮我)[\s,，:：]*/,
  /^(?:我想问一下|我想问问|我想问|我想知道|我想了解|我想)[\s,，:：]*/,
  /^(?:能不能|能否|可不可以|可以帮我|可以)[\s,，:：]*/
]

/**
 * 从用户问题中提炼会话标题：去掉客套/请求前缀、折叠空白、取首句主要内容并截断。
 * 纯本地规则，不依赖模型；用于新会话首条消息自动命名。
 */
export function extractSessionTitle(input: string, maxLen = 24): string {
  let text = String(input ?? '')
    .replace(/\[附件\][^\n]*/g, ' ')
    .replace(/```[a-zA-Z0-9_-]*/g, ' ')
    .replace(/`/g, '')
    .replace(/[\t\r\n]+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim()
  if (!text) return ''

  const greet = text.match(GREETING_RE)
  if (greet) {
    const rest = text.slice(greet[0].length).trim()
    if (rest.length >= 2) text = rest
  }
  for (let i = 0; i < 4; i++) {
    let changed = false
    for (const re of FILLER_RES) {
      const m = text.match(re)
      if (m) {
        const rest = text.slice(m[0].length).trim()
        if (rest.length >= 2) {
          text = rest
          changed = true
          break
        }
      }
    }
    if (!changed) break
  }
  // 取首个完整句子；若首句过短（如“你好”），保留全文首段
  const sentence = text.match(/^([^。！？!?]{2,})/)
  if (sentence) {
    const first = sentence[1].trim()
    if (first.length >= 4) text = first
  }
  text = text.replace(/^[\s,，、:：;；~～-]+|[\s,，、:：;；~～-]+$/g, '')
  if (!text) return ''
  if (text.length > maxLen) text = text.slice(0, Math.max(1, maxLen - 1)).trimEnd() + '…'
  return text
}
