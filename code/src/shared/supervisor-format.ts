import { AGENTS } from './agents'
import { DEFAULT_RUN_MODE } from './modes'
import type { AgentKey, SupervisorPlan, SupervisorTask } from './types'

const MODE_TEXT: Record<string, string> = {
  'read-only': '仅可查看',
  'workspace-write': '工作区内修改',
  'danger-full-access': '完全权限',
  // 旧版计划 / 模板中的模式键
  default: '仅可查看',
  readonly: '仅可查看',
  plan: '仅可查看',
  code: '工作区内修改',
  auto: '工作区内修改'
}

function agentName(key: string): string {
  const k = key as AgentKey
  return AGENTS[k]?.name || key
}

function cell(v: unknown): string {
  return String(v ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
    .trim()
}

/** 将主管拆解计划格式化为标准 Markdown 文档（用于会话展示与运行报告） */
export function formatSupervisorPlanMarkdown(plan: SupervisorPlan): string {
  const lines: string[] = []
  lines.push('## 主管拆解计划', '')
  if (plan.summary) lines.push(`> ${String(plan.summary).trim()}`, '')
  lines.push(`### 子任务清单（共 ${plan.tasks.length} 项）`, '')
  lines.push('| 序号 | 子任务 | 执行智能体 | 运行模式 | 并行分组 |', '| --- | --- | --- | --- | --- |')
  plan.tasks.forEach((t, i) => {
    lines.push(
      `| ${i + 1} | ${cell(t.name)} | ${cell(agentName(t.agentKey))} | ${cell(MODE_TEXT[t.mode || DEFAULT_RUN_MODE] || t.mode || '工作区内修改')} | ${cell(t.parallelGroup || '顺序执行')} |`
    )
  })
  lines.push('', '### 各子任务说明', '')
  plan.tasks.forEach((t, i) => {
    lines.push(`#### ${i + 1}. ${t.name}`, '')
    lines.push(`- **执行智能体**：${agentName(t.agentKey)}（\`${t.agentKey}\`）`)
    lines.push(`- **运行模式**：${MODE_TEXT[t.mode || DEFAULT_RUN_MODE] || t.mode || '工作区内修改'}`)
    lines.push(`- **并行分组**：${t.parallelGroup || '顺序执行'}`)
    if (t.dependsOn && t.dependsOn.length > 0) lines.push(`- **依赖前置任务**：${t.dependsOn.map((id) => `\`${id}\``).join('、')}（等待完成后才执行）`)
    if (t.timeoutSec) lines.push(`- **超时时间**：${t.timeoutSec} 秒`)
    if (t.fileScope && t.fileScope.length > 0) lines.push(`- **文件范围**：${t.fileScope.map((x) => `\`${x}\``).join('、')}`)
    if (t.workDir) lines.push(`- **工作目录**：\`${t.workDir}\``)
    if (t.expectedResult) lines.push(`- **最终期望结果**：${String(t.expectedResult).trim()}`)
    lines.push(`- **需要修改源码**：${t.requiresEdit === true ? '是（必须真实落地并通过验证）' : t.requiresEdit === false ? '否' : '未声明'}`)
    lines.push('', '**任务内容**', '', String(t.prompt || '').trim() || '（无）', '')
  })
  lines.push('---', '', '> 系统将在全部子任务完成后自动追加「跨智能体评审 / 交叉验证」与「最终汇总定稿」节点。')
  return lines.join('\n')
}

function extractJsonObject(text: string): string | null {
  const start = text.indexOf('{')
  if (start < 0) return null
  let depth = 0
  let inStr = false
  let esc = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') inStr = true
    else if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  return null
}

/** 在渲染层识别主管规划的原始 JSON 文本并转换为可读 Markdown（兼容历史消息） */
export function tryFormatSupervisorJson(content: string): string | null {
  const text = String(content || '').trim()
  if (!text || !text.includes('"tasks"')) return null
  const candidates: string[] = []
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi
  let fm: RegExpExecArray | null
  while ((fm = fenceRe.exec(text))) candidates.push(fm[1].trim())
  const objText = extractJsonObject(text)
  if (objText) candidates.push(objText)
  candidates.push(text)
  let parsed: unknown
  let ok = false
  for (const cand of candidates) {
    try {
      parsed = JSON.parse(cand)
      ok = true
      break
    } catch {
      // try next
    }
  }
  if (!ok) return null
  const obj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
  const arrRaw = Array.isArray(parsed) ? parsed : obj && Array.isArray(obj.tasks) ? obj.tasks : null
  if (!arrRaw || arrRaw.length === 0) return null
  const tasks: SupervisorTask[] = []
  for (let i = 0; i < arrRaw.length; i++) {
    const raw = arrRaw[i]
    if (!raw || typeof raw !== 'object') return null
    const t = raw as Record<string, unknown>
    const hasShape = typeof t.agentKey === 'string' || typeof t.agent === 'string' || typeof t.prompt === 'string'
    if (!hasShape) return null
    const agentRaw = String(t.agentKey ?? t.agent ?? '')
    const key = Object.keys(AGENTS).find((k) => k === agentRaw || AGENTS[k as AgentKey].name === agentRaw) || agentRaw || 'deveco'
    const prompt = typeof t.prompt === 'string' && t.prompt.trim() ? t.prompt.trim() : typeof t.description === 'string' ? t.description.trim() : ''
    tasks.push({
      id: typeof t.id === 'string' ? t.id : `task-${i + 1}`,
      name: typeof t.name === 'string' && t.name.trim() ? t.name.trim() : `子任务 ${i + 1}`,
      agentKey: key as AgentKey,
      mode: typeof t.mode === 'string' ? t.mode : 'default',
      prompt: prompt || String(t.name || ''),
      parallelGroup: typeof t.parallelGroup === 'string' && t.parallelGroup.trim() ? t.parallelGroup.trim() : undefined,
      timeoutSec: typeof t.timeoutSec === 'number' ? t.timeoutSec : undefined,
      fileScope: Array.isArray(t.fileScope) ? t.fileScope.map(String) : undefined,
      workDir: typeof t.workDir === 'string' ? t.workDir : undefined,
      expectedResult: typeof t.expectedResult === 'string' ? t.expectedResult : undefined
    })
  }
  return formatSupervisorPlanMarkdown({
    summary: obj && typeof obj.summary === 'string' ? obj.summary.trim() : undefined,
    tasks
  })
}
