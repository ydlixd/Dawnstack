import { AGENTS } from '@shared/agents'
import type { WorkflowRun, WorkflowStepRun } from '@shared/types'
import { buildDocx, DOC_PROFILES } from './docx-template'
import { buildXlsx, type XlsxSheet } from './xlsx-writer'

export interface WorkflowReportArtifacts {
  title: string
  markdown: string
  docx: Buffer
  xlsx: Buffer
  docxFilename: string
  xlsxFilename: string
}

const STATUS_TEXT: Record<string, string> = {
  pending: '待执行',
  running: '执行中',
  waiting_approval: '等待审批',
  success: '成功',
  error: '失败',
  stopped: '已停止',
  skipped: '已跳过'
}

const ROLE_TEXT: Record<string, string> = {
  supervisor: '主管规划',
  reviewer: '评审 / 交叉验证',
  summary: '最终汇总',
  approval: '人工审批',
  worker: '执行'
}

const MODE_TEXT: Record<string, string> = {
  'read-only': '仅可查看',
  'workspace-write': '工作区内修改',
  'danger-full-access': '完全权限',
  // 旧版工作流记录中的模式键：按升级后的最小权限映射展示。
  default: '仅可查看',
  readonly: '仅可查看',
  plan: '仅可查看',
  code: '工作区内修改',
  auto: '工作区内修改'
}

function localDate(ms: number): string {
  const d = new Date(ms)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function localDateTime(ms?: number): string {
  if (!ms) return '-'
  const d = new Date(ms)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

function fmtDuration(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000))
  if (sec < 60) return `${sec}s`
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return `${m}m${String(s).padStart(2, '0')}s`
}

function agentName(key: string): string {
  return AGENTS[key as keyof typeof AGENTS]?.name || key || '-'
}

function mdCell(v: unknown): string {
  return String(v ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
    .trim()
}

function mdTable(headers: string[], rows: unknown[][]): string {
  const lines = [`| ${headers.map(mdCell).join(' | ')} |`, `| ${headers.map(() => '---').join(' | ')} |`]
  for (const row of rows) lines.push(`| ${headers.map((_, i) => mdCell(row[i] ?? '')).join(' | ')} |`)
  return lines.join('\n')
}

function sanitizeFilePart(s: string): string {
  return String(s || '工作流').replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 50) || '工作流'
}

function cleanMarkdown(md: string): string {
  let s = String(md || '').trim()
  if (/^```(?:markdown|md)?\s*\n/i.test(s)) s = s.replace(/^```(?:markdown|md)?\s*\n/i, '').replace(/\n```\s*$/i, '')
  return s
}

function demoteHeadings(md: string, levels: number): string {
  return String(md || '').replace(/^(#{1,6})(\s+)/gm, (_m, hashes: string, sp: string) => `${'#'.repeat(Math.min(6, hashes.length + levels))}${sp}`)
}

function truncate(s: string, max: number): string {
  const text = String(s || '')
  return text.length > max ? text.slice(0, max) + `\n\n…（内容较长，已截断，完整内容见执行节点输出或原始会话）` : text
}

function tokenTotal(run: WorkflowRun): number {
  return run.steps.reduce((sum, st) => sum + (st.totalTokens || 0), 0)
}

function finalStepOf(run: WorkflowRun): WorkflowStepRun | undefined {
  return (
    [...run.steps].reverse().find((st) => st.role === 'summary') ||
    [...run.steps].reverse().find((st) => st.kind !== 'approval' && st.status === 'success') ||
    run.steps[run.steps.length - 1]
  )
}

/** 方案/汇报类内置模板（不含漏洞扫描，漏洞扫描走专用代码走查模板） */
export function isBuiltinWorkflowName(name: string): boolean {
  return /^(每日工作汇总|方案评审（双 Agent）|三方协同（产出 → 评审\/加工 → 汇总）|并行协同（并行分析 → 汇总）|主管调度（自动拆解 → 并行执行 → 评审汇总）)/.test(String(name || '').trim())
}

/** 提取 Markdown 表格，用于 Excel 工作簿分表与节点输出结构化 */
export function extractMarkdownTables(markdown: string): { headers: string[]; rows: string[][] }[] {
  const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n')
  const out: { headers: string[]; rows: string[][] }[] = []
  const splitRow = (line: string): string[] => {
    let s = line.trim()
    if (s.startsWith('|')) s = s.slice(1)
    if (s.endsWith('|')) s = s.slice(0, -1)
    const cells: string[] = []
    let cur = ''
    let esc = false
    for (const ch of s) {
      if (esc) {
        cur += ch
        esc = false
      } else if (ch === '\\') {
        esc = true
      } else if (ch === '|') {
        cells.push(cur.trim())
        cur = ''
      } else cur += ch
    }
    cells.push(cur.trim())
    return cells
  }
  const isSep = (line: string): boolean => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line)
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*\|.+\|\s*$/.test(lines[i]) || i + 1 >= lines.length || !isSep(lines[i + 1])) continue
    const headers = splitRow(lines[i])
    i += 2
    const rows: string[][] = []
    while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
      const cells = splitRow(lines[i])
      while (cells.length < headers.length) cells.push('')
      rows.push(cells.slice(0, headers.length))
      i++
    }
    i--
    if (headers.length) out.push({ headers, rows })
  }
  return out
}

function stepSummaryOutput(run: WorkflowRun): string {
  const st = finalStepOf(run)
  return st?.output ? cleanMarkdown(st.output) : ''
}

function buildConclusionLines(run: WorkflowRun): string[] {
  const ok = run.steps.filter((s) => s.status === 'success').length
  const err = run.steps.filter((s) => s.status === 'error').length
  const skip = run.steps.filter((s) => s.status === 'skipped').length
  const dur = run.finishedAt ? run.finishedAt - run.startedAt : Date.now() - run.startedAt
  const finalStep = finalStepOf(run)
  const lines = [
    `1. 工作流「${run.workflowName}」执行状态：${STATUS_TEXT[run.status] || run.status}；共 ${run.steps.length} 个节点，成功 ${ok}、失败 ${err}、跳过 ${skip}。`,
    `2. 本次执行耗时 ${fmtDuration(dur)}，累计 Token ${tokenTotal(run).toLocaleString()}；最终交付节点为「${finalStep?.name || '-'}」（${finalStep ? agentName(finalStep.agentKey) : '-'}）。`
  ]
  if (err > 0) lines.push(`3. 存在 ${err} 个失败节点，请查看第 5 章节点执行结果与错误信息后决定是否重新执行。`)
  else lines.push('3. 所有执行节点均已完成，最终交付内容见第 4 章；交付物清单见第 6 章。')
  if (run.artifacts?.length) lines.push(`4. 本次共生成 ${run.artifacts.length} 项共享产物（文档 / 补丁 / 汇总文件），可在第 6 章查看。`)
  return lines
}

/** 生成 CodeSentry 风格的工作流执行报告 Markdown（Word / Excel 共用） */
export function buildWorkflowReportMarkdown(run: WorkflowRun): { title: string; markdown: string } {
  const title = `${run.workflowName}执行报告`
  const date = localDate(run.finishedAt || run.startedAt)
  const duration = run.finishedAt ? run.finishedAt - run.startedAt : 0
  const modeText = run.mode === 'supervisor' ? '主管自动调度' : '固定流程'
  const finalStep = finalStepOf(run)
  const ok = run.steps.filter((s) => s.status === 'success').length
  const err = run.steps.filter((s) => s.status === 'error').length
  const skip = run.steps.filter((s) => s.status === 'skipped').length
  const lines: string[] = []
  const push = (...xs: string[]): void => {
    lines.push(...xs)
  }

  push('# 文档信息', '')
  push('## 修订记录', '')
  push(mdTable(['版本', '日期', '修订说明', '编制/修订'], [['V1.0', date, '基于本次工作流执行结果生成', 'Dawnstack 工作流']]), '')
  push('## 执行基本信息', '')
  push(
    mdTable(
      ['项目', '内容'],
      [
        ['工作流名称', run.workflowName],
        ['执行编号', run.id],
        ['编排模式', modeText],
        ['执行状态', STATUS_TEXT[run.status] || run.status],
        ['任务输入', truncate(String(run.input || '（空）').replace(/\s+/g, ' '), 300)],
        ['执行时间', `${localDateTime(run.startedAt)} ~ ${localDateTime(run.finishedAt)}`],
        ['执行耗时', fmtDuration(duration)],
        ['节点数量', `${run.steps.length} 个（成功 ${ok} / 失败 ${err} / 跳过 ${skip}）`],
        ['Token 总用量', tokenTotal(run).toLocaleString()],
        ['工作目录', run.steps.map((s) => s.workDir || '').find(Boolean) || '（未指定）'],
        ['共享产物', `${run.artifacts?.length || 0} 项`],
        ['报告生成时间', localDateTime(Date.now())]
      ]
    ),
    ''
  )

  push('# 第 1 章  执行概述', '')
  push('## 1.1  执行背景与目标', '')
  push(`本报告由 Dawnstack 工作流「${run.workflowName}」自动执行生成，用于记录任务输入、节点执行过程、最终交付内容与共享产物，便于结果复核、归档与后续跟踪。`, '')
  push('## 1.2  任务输入与范围', '')
  push(`任务输入：${run.input || '（未提供）'}。执行模式：${modeText}；共执行 ${run.steps.length} 个节点${run.supervisorPlan ? `（主管拆解 ${run.supervisorPlan.tasks.length} 个子任务）` : ''}。`, '')
  push('## 1.3  执行依据', '')
  if (run.supervisorPlan?.summary) push(`- 主管拆解思路：${run.supervisorPlan.summary}`)
  push(`- 工作流编排：${modeText}${run.variables && Object.keys(run.variables).length ? `；共享变量 ${Object.keys(run.variables).join('、')}` : ''}`)
  push(`- 执行节点：${run.steps.map((s) => `「${s.name}」（${agentName(s.agentKey)}）`).join('、') || '（无）'}`, '')
  push('## 1.4  执行方法与统计口径', '')
  push('每个节点使用独立会话与上下文执行；并行分组节点同时执行，存在依赖关系的节点按顺序执行；节点耗时取开始至结束时间，Token 为各节点输入与输出 Token 之和；最终交付内容取最终汇总节点输出（无汇总节点时取最后成功节点输出）。', '')

  push('# 第 2 章  总体结论', '')
  push('## 2.1  执行概览', '')
  push(
    mdTable(['指标', '数值'], [
      ['执行状态', STATUS_TEXT[run.status] || run.status],
      ['节点总数', String(run.steps.length)],
      ['成功 / 失败 / 跳过', `${ok} / ${err} / ${skip}`],
      ['执行耗时', fmtDuration(duration)],
      ['Token 总量', tokenTotal(run).toLocaleString()],
      ['共享产物', `${run.artifacts?.length || 0} 项`],
      ['最终交付节点', finalStep ? `${finalStep.name}（${agentName(finalStep.agentKey)}）` : '-']
    ]),
    ''
  )
  push('## 2.2  主要结论', '')
  for (const ln of buildConclusionLines(run)) push(ln)
  push('')

  push('# 第 3 章  节点执行统计', '')
  push(
    mdTable(
      ['序号', '节点名称', '执行智能体', '类型 / 模式', '并行分组', '状态', '耗时', 'Token', '输出字符数'],
      run.steps.map((st, i) => {
        const role = ROLE_TEXT[st.role || 'worker'] || '执行'
        const mode = st.kind === 'approval' ? '审批节点' : MODE_TEXT[st.mode || 'default'] || st.mode || '仅可查看'
        return [
          String(i + 1),
          st.name,
          st.kind === 'approval' ? '人工审批' : agentName(st.agentKey),
          `${st.kind === 'approval' ? '审批' : role + ' · '}${mode}`,
          st.parallelGroup || '顺序',
          STATUS_TEXT[st.status] || st.status,
          st.durationMs ? fmtDuration(st.durationMs) : '-',
          st.totalTokens ? st.totalTokens.toLocaleString() : '-',
          String((st.output || '').length)
        ]
      })
    ),
    ''
  )
  push('')

  push('# 第 4 章  最终交付内容', '')
  if (finalStep) {
    push(`## 4.1  ${finalStep.name}（${agentName(finalStep.agentKey)}）`, '')
    const out = cleanMarkdown(finalStep.output || '')
    if (out) push(demoteHeadings(truncate(out, 60000), 2), '')
    else push(finalStep.error ? `该节点执行失败：${finalStep.error}` : '该节点暂无输出内容。', '')
  } else {
    push('本次运行没有可用的最终交付节点。', '')
  }

  push('# 第 5 章  各节点执行结果', '')
  if (run.steps.length === 0) push('本次运行未记录执行节点。', '')
  run.steps.forEach((st, i) => {
    push(`## 5.${i + 1}  步骤 ${i + 1} · ${st.name}（${st.kind === 'approval' ? '人工审批' : agentName(st.agentKey)}）`, '')
    push(
      mdTable(
        ['项目', '内容'],
        [
          ['节点角色', ROLE_TEXT[st.role || 'worker'] || '执行'],
          ['运行模式', st.kind === 'approval' ? '审批节点' : MODE_TEXT[st.mode || 'default'] || st.mode || '仅可查看'],
          ['执行状态', `${STATUS_TEXT[st.status] || st.status}${st.error ? `（${st.error}）` : ''}`],
          ['耗时 / Token', `${st.durationMs ? fmtDuration(st.durationMs) : '-'} / ${st.totalTokens ? st.totalTokens.toLocaleString() : '-'}`],
          ['工作目录', st.workDir || '-']
        ]
      ),
      ''
    )
    if (st.prompt) push('**任务提示词**', '', `> ${truncate(String(st.prompt).replace(/\r?\n/g, ' '), 400)}`, '')
    const out = cleanMarkdown(st.output || '')
    if (out) push(demoteHeadings(truncate(out, 50000), 3), '')
    else push(st.error ? `执行失败：${st.error}` : '（无输出）', '')
  })

  push('# 第 6 章  交付物清单', '')
  if (run.artifacts?.length) {
    push(
      mdTable(
        ['序号', '产物名称', '类型', '所属步骤', '大小', '说明'],
        run.artifacts.map((a, i) => [
          String(i + 1),
          a.name,
          a.kind,
          a.stepName || (a.stepIndex !== undefined ? `步骤 ${a.stepIndex + 1}` : '-'),
          a.size ? `${(a.size / 1024).toFixed(1)} KB` : '-',
          a.summary || a.path || '-'
        ])
      ),
      ''
    )
  } else {
    push('本次运行未登记共享产物。', '')
  }
  if (run.integration && run.integration.status !== 'not_applicable') {
    push(
      mdTable(
        ['项目', '内容'],
        [
          ['工程隔离方式', run.integration.mode === 'worktree' ? 'Git Worktree' : '目录副本'],
          ['合并状态', run.integration.status],
          ['冲突文件', run.integration.conflictedFiles?.join('、') || '无']
        ]
      ),
      ''
    )
  }

  push('# 第 7 章  风险与后续建议', '')
  if (err > 0) push(`- 本次有 ${err} 个节点执行失败，请查看第 5 章对应节点的错误信息，修正后重新执行工作流。`)
  if (skip > 0) push(`- 本次有 ${skip} 个节点被跳过，请确认条件分支配置是否符合预期。`)
  if (run.integration?.status === 'conflict') push('- 工程合并存在冲突，请按冲突报告人工处理后重新合并或回滚。')
  if (run.integration?.status === 'rejected') push('- 合并前 Diff 审核被驳回，隔离变更尚未合并到工程目录。')
  if (run.status === 'stopped') push('- 工作流被手动停止，未执行节点已标记为停止，可重新执行。')
  if (err === 0 && skip === 0 && run.status === 'success') push('- 本次执行全部节点成功完成；建议归档本报告及交付物，并按最终交付内容推进后续工作。')
  push('- 若输入、模型或规则基线发生变化，建议重新执行工作流并对比报告结论。', '')
  push('## 7.1  后续行动建议', '')
  push('1. 复核第 4 章最终交付内容与第 6 章交付物清单，确认成果满足任务目标；2. 对失败/跳过节点或遗留风险项制定处理计划；3. 将本报告与关键产物归档，作为后续版本对比与审计依据。', '')

  push('# 附录 A  节点提示词摘要', '')
  run.steps.forEach((st, i) => {
    push(`### A.${i + 1}  步骤 ${i + 1} · ${st.name}`, '')
    push(truncate(String(st.prompt || '（未记录提示词）'), 1500), '')
  })

  push('# 附录 B  数据来源与统计口径', '')
  push(`- 数据来源：Dawnstack 本地工作流运行记录（运行 ID：${run.id}；工作流 ID：${run.workflowId}）`)
  push(`- 生成时间：${localDateTime(Date.now())}`)
  push(`- 统计口径：耗时 = 结束时间 - 开始时间；Token = 各节点提示词与输出 Token 之和；交付内容取最终汇总节点或最后成功节点输出。`)
  push(`- 文档标准：参照 CodeSentry 代码审查文档版式（封面 → 文档信息 → 修订记录 → 执行基本信息 → 目录 → 正文 → 附录）。`)
  push('', '—— 报告完 ——')
  return { title, markdown: lines.join('\n') }
}

function buildWorkflowReportXlsxSheets(run: WorkflowRun, title: string): XlsxSheet[] {
  const date = localDate(run.finishedAt || run.startedAt)
  const duration = run.finishedAt ? run.finishedAt - run.startedAt : 0
  const modeText = run.mode === 'supervisor' ? '主管自动调度' : '固定流程'
  const finalStep = finalStepOf(run)
  const finalOut = finalStep?.output || ''
  const overview: (string | number)[][] = [
    [title],
    [`执行 ${run.id}｜${modeText}｜${STATUS_TEXT[run.status] || run.status}`],
    [],
    ['工作流名称', run.workflowName],
    ['执行编号', run.id],
    ['编排模式', modeText],
    ['执行状态', STATUS_TEXT[run.status] || run.status],
    ['任务输入', run.input || '（空）'],
    ['开始时间', localDateTime(run.startedAt)],
    ['结束时间', localDateTime(run.finishedAt)],
    ['执行耗时', fmtDuration(duration)],
    ['节点数量', run.steps.length],
    ['Token 总用量', tokenTotal(run)],
    ['报告版本', 'V1.0'],
    ['生成时间', localDateTime(Date.now())],
    [],
    ['修订记录'],
    ['版本', '日期', '修订说明', '编制/修订'],
  ['V1.0', date, '基于本次工作流执行结果生成', 'Dawnstack 工作流'],
    [],
    ['主要结论'],
    ...buildConclusionLines(run).map((x) => [x])
  ]
  const stats: (string | number)[][] = [
    ['执行统计'],
    [],
    ['指标', '数值'],
    ['节点总数', run.steps.length],
    ['成功节点', run.steps.filter((s) => s.status === 'success').length],
    ['失败节点', run.steps.filter((s) => s.status === 'error').length],
    ['跳过节点', run.steps.filter((s) => s.status === 'skipped').length],
    ['执行耗时', fmtDuration(duration)],
    ['Token 总量', tokenTotal(run)],
    [],
    ['节点执行统计'],
    ['序号', '节点名称', '执行智能体', '类型 / 模式', '并行分组', '状态', '耗时', 'Token', '输出字符数'],
    ...run.steps.map((st, i) => [
      i + 1,
      st.name,
      st.kind === 'approval' ? '人工审批' : agentName(st.agentKey),
      st.kind === 'approval' ? '审批节点' : `${ROLE_TEXT[st.role || 'worker'] || '执行'} · ${MODE_TEXT[st.mode || 'default'] || st.mode || '仅可查看'}`,
      st.parallelGroup || '顺序',
      STATUS_TEXT[st.status] || st.status,
      st.durationMs ? fmtDuration(st.durationMs) : '-',
      st.totalTokens || 0,
      (st.output || '').length
    ])
  ]
  const stepSheet: (string | number)[][] = [
    ['节点执行结果'],
    [],
    ['序号', '节点名称', '执行智能体', '角色', '运行模式', '状态', '耗时', 'Token', '工作目录', '输出摘要'],
    ...run.steps.map((st, i) => [
      i + 1,
      st.name,
      st.kind === 'approval' ? '人工审批' : agentName(st.agentKey),
      ROLE_TEXT[st.role || 'worker'] || '执行',
      st.kind === 'approval' ? '审批节点' : MODE_TEXT[st.mode || 'default'] || st.mode || '仅可查看',
      STATUS_TEXT[st.status] || st.status,
      st.durationMs ? fmtDuration(st.durationMs) : '-',
      st.totalTokens || 0,
      st.workDir || '-',
      truncate(String(st.output || st.error || '').replace(/\s+/g, ' '), 500)
    ])
  ]
  const finalContent: (string | number)[][] = [
    [`最终交付内容：${finalStep ? `${finalStep.name}（${agentName(finalStep.agentKey)}）` : '-'}`],
    [],
    ...cleanMarkdown(finalOut)
      .split('\n')
      .map((ln) => [ln])
  ]
  if (finalContent.length === 2) finalContent.push(['（无最终交付内容）'])
  const artifactRows: (string | number)[][] = [
    ['交付物清单'],
    [],
    ['序号', '产物名称', '类型', '所属步骤', '大小（字节）', '路径', '说明'],
    ...(run.artifacts || []).map((a, i) => [
      i + 1,
      a.name,
      a.kind,
      a.stepName || (a.stepIndex !== undefined ? `步骤 ${a.stepIndex + 1}` : '-'),
      a.size || 0,
      a.path || '-',
      a.summary || '-'
    ])
  ]
  if (!run.artifacts?.length) artifactRows.push(['（本次运行未登记共享产物）'])
  const appendix: (string | number)[][] = [
    ['附录'],
    [],
    ['一、节点提示词摘要'],
    ['序号', '节点名称', '执行智能体', '提示词摘要'],
    ...run.steps.map((st, i) => [i + 1, st.name, agentName(st.agentKey), truncate(String(st.prompt || '').replace(/\s+/g, ' '), 1000)]),
    [],
    ['二、数据来源与统计口径'],
  ['数据来源', `Dawnstack 工作流运行记录（${run.id}）`],
    ['统计口径', '耗时 = 结束时间 - 开始时间；Token = 各节点 Token 之和；交付内容取最终汇总节点或最后成功节点输出'],
    ['文档标准', 'CodeSentry 代码审查文档版式（封面 / 文档信息 / 修订记录 / 目录 / 章节 / 附录）']
  ]
  if (run.integration && run.integration.status !== 'not_applicable') {
    appendix.push([], ['三、工程协同'], ['隔离方式', run.integration.mode === 'worktree' ? 'Git Worktree' : '目录副本'], ['合并状态', run.integration.status], ['冲突文件', run.integration.conflictedFiles?.join('、') || '无'])
  }
  const tables = extractMarkdownTables(finalOut)
  const tableSheets: XlsxSheet[] = tables.slice(0, 12).map((t, i) => ({
    name: `交付内容表格${i + 1}`,
    rows: [[`最终交付内容表格 ${i + 1}`], [], t.headers, ...t.rows],
    titleRows: [1],
    headerRows: [3]
  }))
  return [
    { name: '报告概览', rows: overview, titleRows: [1, 17, 21], headerRows: [18] },
    { name: '执行统计', rows: stats, titleRows: [1, 9], headerRows: [3, 11] },
    { name: '节点执行结果', rows: stepSheet, titleRows: [1], headerRows: [3] },
    { name: '最终交付内容', rows: finalContent, titleRows: [1] },
    ...tableSheets,
    { name: '交付物清单', rows: artifactRows, titleRows: [1], headerRows: [3] },
    { name: '附录', rows: appendix, titleRows: [1, 3, 10] }
  ]
}

/** 生成内置模板工作流的最终 Word + Excel 报告（CodeSentry 风格） */
export function buildWorkflowReportArtifacts(run: WorkflowRun): WorkflowReportArtifacts {
  const { title, markdown } = buildWorkflowReportMarkdown(run)
  const date = localDate(run.finishedAt || run.startedAt)
  const profile = DOC_PROFILES.find((p) => p.key === 'workflow') || DOC_PROFILES[DOC_PROFILES.length - 1]
  const docx = buildDocx({
    title,
    markdown,
    profile,
    version: '1.0',
    date,
    docNumber: 'QS-WF-001',
    theme: 'codesentry',
    cover: {
      title,
      subtitle: `执行 ${run.id}｜${run.mode === 'supervisor' ? '主管自动调度' : '固定流程'}｜${STATUS_TEXT[run.status] || run.status}`,
      label: '工作流执行报告',
      meta: `${run.id} ｜ V1.0`,
      classification: '密级：内部公开',
  note: '本报告由 Dawnstack 工作流自动生成，仅用于内部使用',
      headerText: '',
      footerLabel: `${title}（V1.0）`
    }
  })
  const sheets = buildWorkflowReportXlsxSheets(run, title)
  const xlsx = buildXlsx(sheets, { theme: 'codesentry' })
  const safe = sanitizeFilePart(title)
  const stamp = date.replace(/[^\d]/g, '') || new Date().toISOString().slice(0, 10).replace(/-/g, '')
  return { title, markdown, docx, xlsx, docxFilename: `${safe}_${stamp}.docx`, xlsxFilename: `${safe}_${stamp}.xlsx` }
}

function buildStepReportMarkdown(run: WorkflowRun, st: WorkflowStepRun): { title: string; markdown: string } {
  const title = `${run.workflowName} · ${st.name}`
  const date = localDate(run.finishedAt || run.startedAt)
  const lines: string[] = []
  lines.push('# 文档信息', '')
  lines.push('## 修订记录', '')
  lines.push(mdTable(['版本', '日期', '修订说明', '编制/修订'], [['V1.0', date, '基于节点执行结果生成', 'Dawnstack 工作流']]), '')
  lines.push('## 基本信息', '')
  lines.push(
    mdTable(
      ['项目', '内容'],
      [
        ['所属工作流', run.workflowName],
        ['执行编号', run.id],
        ['步骤序号', `步骤 ${st.index + 1}`],
        ['节点名称', st.name],
        ['执行智能体', st.kind === 'approval' ? '人工审批' : agentName(st.agentKey)],
        ['节点角色', ROLE_TEXT[st.role || 'worker'] || '执行'],
        ['运行模式', st.kind === 'approval' ? '审批节点' : MODE_TEXT[st.mode || 'default'] || st.mode || '仅可查看'],
        ['执行状态', `${STATUS_TEXT[st.status] || st.status}${st.error ? `（${st.error}）` : ''}`],
        ['耗时 / Token', `${st.durationMs ? fmtDuration(st.durationMs) : '-'} / ${st.totalTokens ? st.totalTokens.toLocaleString() : '-'}`],
        ['工作目录', st.workDir || '-']
      ]
    ),
    ''
  )
  lines.push('# 第 1 章  节点概述', '')
  lines.push(`本报告对应工作流「${run.workflowName}」步骤 ${st.index + 1}「${st.name}」（${st.kind === 'approval' ? '人工审批' : agentName(st.agentKey)}）的执行结果，任务输入为：${run.input || '（空）'}。`, '')
  lines.push('# 第 2 章  执行结果', '')
  const out = cleanMarkdown(st.output || '')
  if (out) lines.push(demoteHeadings(truncate(out, 50000), 2), '')
  else lines.push(st.error ? `执行失败：${st.error}` : '该节点暂无输出内容。', '')
  lines.push('# 附录 A  节点提示词', '')
  lines.push(truncate(String(st.prompt || '（未记录提示词）'), 4000), '')
  return { title, markdown: lines.join('\n') }
}

/** 步骤级 Word 文档（CodeSentry 风格） */
export function buildWorkflowStepDocx(run: WorkflowRun, st: WorkflowStepRun): { filename: string; content: Buffer } {
  const { title, markdown } = buildStepReportMarkdown(run, st)
  const date = localDate(run.finishedAt || run.startedAt)
  const profile = DOC_PROFILES.find((p) => p.key === 'workflow') || DOC_PROFILES[DOC_PROFILES.length - 1]
  const docx = buildDocx({
    title,
    markdown,
    profile,
    version: '1.0',
    date,
    docNumber: 'QS-WF-001',
    theme: 'codesentry',
    cover: {
      title,
      subtitle: `执行 ${run.id}｜步骤 ${st.index + 1}｜${STATUS_TEXT[st.status] || st.status}`,
      label: '节点执行报告',
      meta: `${run.id} ｜ 步骤 ${st.index + 1}`,
      classification: '密级：内部公开',
  note: '本报告由 Dawnstack 工作流自动生成，仅用于内部使用',
      headerText: '',
      footerLabel: `${run.workflowName} · ${st.name}（V1.0）`
    }
  })
  const filename = `${sanitizeFilePart(run.workflowName)}-步骤${st.index + 1}-${sanitizeFilePart(st.name)}.docx`
  return { filename, content: docx }
}

/** 步骤级 Excel 工作簿：概览 + 输出内容 + 自动拆分的 Markdown 表格 + 提示词 */
export function buildWorkflowStepXlsx(run: WorkflowRun, st: WorkflowStepRun): { filename: string; content: Buffer } {
  const date = localDate(run.finishedAt || run.startedAt)
  const title = `${run.workflowName} · 步骤 ${st.index + 1} ${st.name}`
  const overview: (string | number)[][] = [
    [title],
    [`执行 ${run.id}｜${STATUS_TEXT[st.status] || st.status}｜${agentName(st.agentKey)}`],
    [],
    ['所属工作流', run.workflowName],
    ['执行编号', run.id],
    ['步骤序号', st.index + 1],
    ['节点名称', st.name],
    ['执行智能体', st.kind === 'approval' ? '人工审批' : agentName(st.agentKey)],
    ['节点角色', ROLE_TEXT[st.role || 'worker'] || '执行'],
    ['运行模式', st.kind === 'approval' ? '审批节点' : MODE_TEXT[st.mode || 'default'] || st.mode || '仅可查看'],
    ['执行状态', STATUS_TEXT[st.status] || st.status],
    ['耗时', st.durationMs ? fmtDuration(st.durationMs) : '-'],
    ['Token 用量', st.totalTokens || 0],
    ['工作目录', st.workDir || '-'],
    ['错误信息', st.error || '无'],
    [],
    ['修订记录'],
    ['版本', '日期', '修订说明', '编制/修订'],
  ['V1.0', date, '基于节点执行结果生成', 'Dawnstack 工作流']
  ]
  const out = cleanMarkdown(st.output || '')
  const outSheet: (string | number)[][] = [['输出内容'], [], ...out.split('\n').map((ln) => [ln])]
  if (!out) outSheet.push([st.error ? `执行失败：${st.error}` : '（无输出）'])
  const tables = extractMarkdownTables(out)
  const tableSheets: XlsxSheet[] = tables.slice(0, 12).map((t, i) => ({
    name: `输出表格${i + 1}`,
    rows: [[`输出表格 ${i + 1}`], [], t.headers, ...t.rows],
    titleRows: [1],
    headerRows: [3]
  }))
  const promptSheet: (string | number)[][] = [['节点提示词'], [], ...String(st.prompt || '（未记录提示词）').split('\n').map((ln) => [ln])]
  const sheets: XlsxSheet[] = [
    { name: '报告概览', rows: overview, titleRows: [1, 17], headerRows: [18] },
    { name: '输出内容', rows: outSheet, titleRows: [1] },
    ...tableSheets,
    { name: '节点提示词', rows: promptSheet, titleRows: [1] }
  ]
  const filename = `${sanitizeFilePart(run.workflowName)}-步骤${st.index + 1}-${sanitizeFilePart(st.name)}.xlsx`
  return { filename, content: buildXlsx(sheets, { theme: 'codesentry' }) }
}
