/**
 * 思考过程的统一中文展示层。
 *
 * 系统提示已经要求所有模型默认用中文思考，但 CLI / OpenAI 兼容模型仍可能返回英文
 * reasoning_content。思考原文直接出现在普通会话、Bot 子会话与工作流节点会违反产品约定，
 * 因此在事件落库/展示前统一做语言归一化：足够中文的正文原样保留；非中文正文不直接展示，
 * 而是根据其讨论的操作类型生成中文摘要，避免英文原文泄漏到任何会话界面。
 */

const HAN_RE = /[\u3400-\u4dbf\u4e00-\u9fff]/g
const LATIN_RE = /[A-Za-z]/g

export interface LocalizedThinking {
  title: string
  text: string
  /** 是否用中文摘要替代了非中文原文 */
  localized: boolean
}

export function hasChinese(text: string): boolean {
  return /[\u3400-\u4dbf\u4e00-\u9fff]/.test(text)
}

/**
 * 判断思考正文是否可作为中文内容直接展示。
 * 允许中文中夹杂代码、命令、路径和标识符；英文占主导的句子一律不直接展示。
 */
export function isChineseThinking(text: string): boolean {
  const raw = String(text || '').trim()
  if (!raw) return true
  const han = raw.match(HAN_RE)?.length || 0
  const latin = raw.match(LATIN_RE)?.length || 0
  if (han === 0) return false
  if (latin === 0) return true
  // 中文思考里常有大量英文标识符；仍要求存在成句的中文内容，避免英文句中夹杂的中文报错蒙混过关。
  return han >= 4 && han / (han + latin) >= 0.18
}

export function localizeThinkingTitle(title?: string): string {
  const raw = String(title || '').trim()
  if (!raw) return '深度思考'
  return hasChinese(raw) ? raw : '深度思考'
}

/**
 * 把任意模型的思考内容归一为可显示的中文文本。幂等：已是中文的内容不再改写。
 * 英文原文只用于本地关键词分类，不写入返回值、日志或消息记录。
 */
export function localizeThinking(text: string, title?: string): LocalizedThinking {
  const raw = String(text || '').trim()
  const localizedTitle = localizeThinkingTitle(title)
  if (!raw) return { title: localizedTitle, text: '', localized: false }
  if (isChineseThinking(raw)) return { title: localizedTitle, text: raw, localized: false }

  const lower = raw.toLowerCase()
  const actions: string[] = []
  if (/\b(?:read|open|inspect|search|grep|list|find|check|look|view|examine|scan|locate|rg)\w*\b/.test(lower)) {
    actions.push('检查相关文件、路径与现有实现')
  }
  if (/\b(?:write|edit|patch|fix|modify|replace|implement|change|update|add|remove|refactor|create)\w*\b/.test(lower)) {
    actions.push('确定需要修改的位置和实现方式')
  }
  if (/\b(?:test|verify|build|compile|lint|typecheck|vitest|pytest|tsc|validation)\w*\b/.test(lower)) {
    actions.push('考虑如何验证修改并检查结果')
  }
  if (/\b(?:error|fail|failed|issue|problem|bug|blocked|cannot|missing|mismatch)\w*\b/.test(lower)) {
    actions.push('分析失败、错误或缺失信息')
  }
  if (/\b(?:plan|next|then|strategy|approach|option|decide)\b/.test(lower)) {
    actions.push('整理下一步执行计划')
  }
  if (!actions.length) actions.push('梳理当前问题、约束和可执行步骤')
  return {
    title: localizedTitle,
    text: `**中文思考摘要**\n\n${actions.map((a) => `- ${a}`).join('\n')}\n\n> 模型原始思考不是中文，界面不直接展示原文。`,
    localized: true
  }
}
