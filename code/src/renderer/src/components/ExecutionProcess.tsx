import { useMemo, useState } from 'react'
import type { ProcessStep } from '@shared/types'
import {
  buildProcessEntries,
  reasoningSummary,
  summarizeToolArgs,
  toolDisplayName,
  type ProcessEntry,
  type ReasoningEntry,
  type ToolEntry
} from '@shared/execution-process'
import { formatDuration } from '@shared/format'
import { Markdown } from './Markdown'
import { Icon } from './icons'

/**
 * 会话执行过程，结构与交互参照 DeepSeek Harness：
 * - 行是低对比度的单行披露项：图标 + 标题 + 分隔点 + 一行摘要，不做成彩色卡片；
 * - 思考默认折叠，展开后为缩进紧凑 Markdown；
 * - 工具调用默认折叠，展开后显示无样式噪音的参数 / 结果文本卡片；
 * - 行内不显示密集的原始 JSON 和长段英文思考。
 */

function toolIcon(entry: ToolEntry): string {
  const name = entry.name.toLowerCase()
  if (name.includes('gitlog') || name.includes('gitstatus')) return 'list'
  if (name.includes('test') || name.includes('status')) return 'circleCheck'
  if (name.includes('select')) return 'sliders'
  if (name.includes('dir') || name.includes('glob')) return 'folder'
  if (name.includes('search') || name.includes('grep') || name.includes('list')) return 'search'
  if (name.includes('write') || name.includes('replace') || name.includes('edit')) return 'code'
  if (name.includes('command') || name.includes('bash') || name.includes('shell') || name.includes('exec') || name.includes('test')) return 'terminal'
  if (name.includes('web') || name.includes('fetch')) return 'external'
  if (name.includes('read')) return 'file'
  return 'sparkles'
}

function ThinkRow({
  entry,
  active,
  open,
  onToggle
}: {
  entry: ReasoningEntry
  active: boolean
  open: boolean
  onToggle: () => void
}): React.JSX.Element {
  const summary = reasoningSummary(entry.text)
  return (
    <div className={`agent-proc-item ${open ? 'is-open' : ''} ${active ? 'is-active' : ''}`} data-kind="reasoning">
      <button
        type="button"
        className="agent-proc-row"
        aria-expanded={open}
        aria-label={`${open ? '收起' : '展开'}思考过程`}
        onClick={onToggle}
      >
        <span className="agent-proc-lead">
          <Icon name="sparkles" size={14} />
        </span>
        <span className="agent-proc-title">思考</span>
        {summary ? (
          <>
            <span className="agent-proc-sep" aria-hidden="true" />
            <span className="agent-proc-summary">{summary}</span>
          </>
        ) : null}
      </button>
      {open ? (
        <div className="agent-proc-reasoning">
          <Markdown content={entry.text} />
        </div>
      ) : null}
    </div>
  )
}

function ToolRow({
  entry,
  active,
  open,
  onToggle
}: {
  entry: ToolEntry
  active: boolean
  open: boolean
  onToggle: () => void
}): React.JSX.Element {
  const pending = !entry.hasResult
  const state = !entry.ok ? 'error' : pending && active ? 'running' : pending ? 'pending' : 'ok'
  const summary = entry.ok
    ? summarizeToolArgs(entry.name, entry.argsRaw)
    : reasoningSummary(entry.result) || summarizeToolArgs(entry.name, entry.argsRaw)
  return (
    <div
      className={`agent-proc-item agent-proc-tool ${open ? 'is-open' : ''} is-${state}`}
      data-kind="tool"
      data-tool={entry.name}
    >
      <button
        type="button"
        className="agent-proc-row"
        aria-expanded={open}
        aria-label={`${open ? '收起' : '展开'}${entry.title}详情`}
        title={`${entry.title}${summary ? '：' + summary : ''}`}
        onClick={onToggle}
      >
        <span className="agent-proc-lead">
          <Icon name={toolIcon(entry)} size={14} />
        </span>
        <span className="agent-proc-title">{entry.title}</span>
        {summary ? (
          <>
            <span className="agent-proc-sep" aria-hidden="true" />
            <span className="agent-proc-summary">{summary}</span>
          </>
        ) : null}
      </button>
      {open ? (
        <div className="agent-proc-detail">
          {entry.argsPretty ? (
            <section className="agent-proc-section">
              <div className="agent-proc-section-label">参数</div>
              <pre>{entry.argsPretty}</pre>
            </section>
          ) : null}
          {entry.hasResult ? (
            <section className={`agent-proc-section ${entry.ok ? '' : 'is-error'}`}>
              <div className="agent-proc-section-label">{entry.ok ? '结果' : '错误'}</div>
              <pre>{entry.result || '（无返回内容）'}</pre>
            </section>
          ) : (
            <section className="agent-proc-section agent-proc-waiting">
              <span className="agent-proc-pulse" aria-hidden="true" />
              {entry.ok ? '等待工具返回结果…' : '工具未能执行'}
            </section>
          )}
        </div>
      ) : null}
    </div>
  )
}

export function ExecutionProcess({ steps, running }: { steps: ProcessStep[]; running: boolean }): React.JSX.Element | null {
  const entries = useMemo(() => buildProcessEntries(steps), [steps])
  const [openRows, setOpenRows] = useState<Record<string, boolean>>({})
  const toggleRow = (id: string): void => setOpenRows((prev) => ({ ...prev, [id]: !prev[id] }))
  if (!entries.length) return null
  return (
    <div className="proc-list agent-proc-list" role="list" aria-label="执行过程">
      {entries.map((entry: ProcessEntry, index) => {
        const active = running && index === entries.length - 1
        const open = Boolean(openRows[entry.id])
        return entry.kind === 'reasoning' ? (
          <ThinkRow key={entry.id} entry={entry} active={active} open={open} onToggle={() => toggleRow(entry.id)} />
        ) : (
          <ToolRow key={entry.id} entry={entry} active={active} open={open} onToggle={() => toggleRow(entry.id)} />
        )
      })}
    </div>
  )
}

/** 执行的简洁阶段名：原始工具名保留在步骤详情中，默认界面展示中文。 */
export function localizedPhase(phase: string): string {
  const raw = String(phase || '').trim()
  if (!raw) return '正在执行'
  const match = /^调用工具\s+(.+)$/.exec(raw)
  if (match) {
    const name = match[1].trim()
    return `正在使用「${toolDisplayName(name)}」工具`
  }
  return raw
}

/** 展示用时（完成后），统一走共享格式；不足 1 秒按 1 秒显示，避免出现误导性的 0 秒。 */
export function displayRunDuration(ms: number): string {
  return formatDuration(Math.max(1000, Number(ms) || 0))
}
