import type { SupervisorPlan } from '@shared/types'

/** 评审节点输出的机器可读验收结论（位于 BOT_ACCEPTANCE_JSON: 之后）。 */
export interface BotAcceptanceCheck {
  name: string
  kind?: string
  command?: string
  exitCode?: number | null
  passed?: boolean
  result?: string
  evidence?: string
}

export interface BotAcceptanceVerdict {
  passed: boolean
  /** 结构化结论是否有效（false 表示评审没有按协议返回，不可视为通过）。 */
  structured: boolean
  blockingIssues: string[]
  checks: BotAcceptanceCheck[]
  uiTested: boolean
  loginTested: boolean
  uiEvidence: string[]
}

function formatAcceptanceItem(item: unknown): string {
  if (typeof item === 'string') {
    const raw = item.trim()
    if (!raw) return ''
    // 兼容旧记录：当时把对象阻塞项 JSON.stringify 成字符串存了，现在还原为可读中文。
    if (raw.startsWith('{')) {
      try {
        const parsed = JSON.parse(raw) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return formatAcceptanceItem(parsed)
      } catch {
        // 普通文本以 { 开头也没关系，继续按原文返回
      }
    }
    return raw
  }
  if (item == null) return ''
  if (typeof item === 'object' && !Array.isArray(item)) {
    const r = item as Record<string, unknown>
    const text = (...keys: string[]): string => {
      for (const key of keys) {
        if (typeof r[key] === 'string' && (r[key] as string).trim()) return (r[key] as string).trim()
      }
      return ''
    }
    const id = text('id', 'code')
    const title = text('title', 'name', 'summary', 'message', 'issue')
    const detail = text('detail', 'description', 'reason', 'result')
    const fix = text('fix', 'suggestion', 'remediation', 'action')
    const files = Array.isArray(r.files) ? r.files.map((x) => String(x || '').trim()).filter(Boolean) : typeof r.files === 'string' && r.files.trim() ? [r.files.trim()] : []
    if (title || detail || fix) {
      const parts = [
        `${id ? `[${id}] ` : ''}${title || '验收阻塞项'}`,
        detail ? `详情：${detail}` : '',
        files.length ? `相关位置：${files.slice(0, 8).join('、')}` : '',
        fix ? `修复方向：${fix}` : ''
      ].filter(Boolean)
      const rendered = parts.join('；')
      return rendered.length > 1800 ? `${rendered.slice(0, 1799)}…` : rendered
    }
  }
  try {
    const rendered = JSON.stringify(item)
    return (rendered || '').length > 1200 ? `${rendered!.slice(0, 1199)}…` : rendered || ''
  } catch {
    return String(item)
  }
}

function stringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(formatAcceptanceItem).filter(Boolean)
  if (typeof value === 'string' && value.trim()) return [formatAcceptanceItem(value)].filter(Boolean)
  return []
}

/** 供 Bot 历史记录迁移/展示复用：把字符串或 {id,title,detail,files,fix} 对象统一转成中文文本。 */
export function normalizeAcceptanceIssues(value: unknown): string[] {
  return stringList(value)
}

function extractJsonObjectAfterLastMarker(output: string, marker: string): Record<string, unknown> | null {
  const raw = String(output || '')
  let before = raw.length
  while (before > 0) {
    const markerIndex = raw.lastIndexOf(marker, before - 1)
    if (markerIndex < 0) return null
    before = markerIndex
    const start = raw.indexOf('{', markerIndex + marker.length)
    if (start < 0) return null
    let depth = 0
    let inString = false
    let escaped = false
    for (let i = start; i < raw.length; i += 1) {
      const ch = raw[i]
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inString = false
        continue
      }
      if (ch === '"') {
        inString = true
        continue
      }
      if (ch === '{') depth += 1
      else if (ch === '}') {
        depth -= 1
        if (depth === 0) {
          try {
            const parsed = JSON.parse(raw.slice(start, i + 1)) as unknown
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
          } catch {
            // 继续找前一个标记或让调用方判定结论缺失
          }
          break
        }
      }
    }
  }
  return null
}

function normalizeCheck(raw: unknown): BotAcceptanceCheck | null {
  if (typeof raw === 'string' && raw.trim()) return { name: raw.trim() }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const name = typeof r.name === 'string' ? r.name.trim() : ''
  if (!name) return null
  const check: BotAcceptanceCheck = { name }
  if (typeof r.kind === 'string') check.kind = r.kind
  if (typeof r.command === 'string') check.command = r.command
  if (typeof r.exitCode === 'number' || r.exitCode === null) check.exitCode = r.exitCode as number | null
  if (typeof r.passed === 'boolean') check.passed = r.passed
  if (typeof r.result === 'string') check.result = r.result
  if (typeof r.evidence === 'string') check.evidence = r.evidence
  return check
}

/**
 * 判断原始需求（含主管拆解出的子任务）是否涉及真实界面操作/登录验收。
 * 纯后端库任务不强制 UI；管理端、桌面客户端、页面交互等需求必须真正打开界面验收。
 */
export function acceptanceRequirements(instruction: string, plan?: SupervisorPlan): { requiresUi: boolean; requiresLogin: boolean } {
  const taskText = (plan?.tasks || []).map((t) => `${t.name}\n${t.expectedResult || ''}\n${t.prompt || ''}`).join('\n')
  const text = `${instruction}\n${taskText}`
  // 注意：不要在运行时主进程中写入已去除的节点名称，避免污染会话验收判断。
  const requiresUi = /(界面|页面|窗口|按钮|弹窗|表单|输入框|复选框|下拉|勾选|多选|导航|菜单|客户端|浏览器|网页|前端|门户|运营管理系统|\bUI\b|frontend|Electron)/i.test(
    text
  )
  const mentionsAccount = /(登录|登陆|管理员|后台|运营管理|控制台|账号|账户|\blogin\b|sign[\s-]*in|\badmin\b)/i.test(text)
  return { requiresUi, requiresLogin: requiresUi && mentionsAccount }
}

/** 解析独立评审节点返回的验收协议，并对自相矛盾的结论保持不通过。 */
export function parseBotAcceptance(
  output: string,
  opts: { requiresUi?: boolean; requiresLogin?: boolean } = {}
): BotAcceptanceVerdict {
  const obj = extractJsonObjectAfterLastMarker(String(output || ''), 'BOT_ACCEPTANCE_JSON')
  if (!obj) {
    return {
      passed: false,
      structured: false,
      blockingIssues: ['独立验收节点没有返回有效的 BOT_ACCEPTANCE_JSON 验收结论，无法确认所有测试与界面验收均已通过。'],
      checks: [],
      uiTested: false,
      loginTested: false,
      uiEvidence: []
    }
  }
  const issues = stringList(obj.blockingIssues ?? obj.blocking_issues ?? obj.issues)
  const checks = (Array.isArray(obj.checks) ? obj.checks : []).map(normalizeCheck).filter((c): c is BotAcceptanceCheck => !!c)
  const uiTested = obj.uiTested === true || obj.ui_tested === true
  const loginTested = obj.loginTested === true || obj.login_tested === true
  const uiEvidence = stringList(obj.uiEvidence ?? obj.ui_evidence)
  const claimedPass = obj.passed === true
  let passed = claimedPass
  const blockingIssues = [...issues]
  if (claimedPass && blockingIssues.length > 0) {
    passed = false
    blockingIssues.push('验收结论自相矛盾：passed=true 但 blockingIssues 非空。')
  }
  if (claimedPass && checks.length === 0) {
    passed = false
    blockingIssues.push('验收结论缺少 checks：没有任何可核实的测试或操作检查项。')
  }
  const failedChecks = checks.filter((c) => c.passed === false || (typeof c.exitCode === 'number' && c.exitCode !== 0))
  if (claimedPass && failedChecks.length > 0) {
    passed = false
    for (const c of failedChecks) blockingIssues.push(`检查未通过：${c.name}${c.result ? `（${c.result}）` : ''}`)
  }
  if (claimedPass && opts.requiresUi && !uiTested) {
    passed = false
    blockingIssues.push('需求涉及界面/客户端操作，但验收未提供已真实操作界面的结论（uiTested 必须为 true）。')
  }
  if (claimedPass && opts.requiresUi && uiEvidence.length === 0) {
    passed = false
    blockingIssues.push('界面验收缺少 uiEvidence（真实操作、截图或运行日志证据）。')
  }
  if (claimedPass && opts.requiresLogin && !loginTested) {
    passed = false
    blockingIssues.push('该验收需要登录操作，但验收未确认已实际登录或复用已登录会话（loginTested 必须为 true）。')
  }
  if (!passed && blockingIssues.length === 0) blockingIssues.push('验收节点判定未通过，但未列出阻塞问题；需要重新执行全量验收。')
  return { passed, structured: true, blockingIssues: Array.from(new Set(blockingIssues)), checks, uiTested, loginTested, uiEvidence }
}

/** 把独立验收未通过的阻塞问题交回实现节点，要求继续修复并重新执行真实界面验收。 */
export function buildAcceptanceReworkInstruction(original: string, issues: string[]): string {
  const list = issues.slice(0, 24).map((issue, i) => `${i + 1}. ${issue}`).join('\n')
  return `${original}\n\n【独立验收未通过 · 必须继续修复并重新验收】\n上一轮全量验收未通过，阻塞问题如下：\n${list || '1. 验收节点未给出明确通过结论，请重新完整验收。'}\n\n请逐项修复以上阻塞问题并真正编辑源码（不能只改报告/文档或声称已修复）。完成后必须重新执行相关类型检查、单元测试、构建；涉及界面或客户端的需求必须实际启动应用/服务，使用可用的测试/演示账号登录或复用已登录会话，在真实界面上操作所有受影响的流程并保存截图/日志证据。仍有无法修复的问题时如实报告，不能谎称通过。只有全部原始需求落地且全部验收通过才算完成。`
}
