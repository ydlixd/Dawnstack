import fs from 'node:fs'
import path from 'node:path'
import { resolveAgentManifest } from '@shared/agents'
import type { Message, Session } from '@shared/types'
import { formatDuration } from '@shared/format'
import { AppError } from '@shared/errors'

export function buildSessionMarkdown(session: Session, messages: Message[]): string {
  const agent = resolveAgentManifest(session.agentKey)
  const lines: string[] = []
  lines.push(`# ${session.title}`)
  lines.push('')
  lines.push(`> Agent：${agent.name}　|　模型：${session.model}　|　导出时间：${new Date().toLocaleString('zh-CN')}`)
  lines.push('')
  for (const m of messages) {
    if (m.role === 'user') {
      lines.push('## 用户')
      lines.push('')
      lines.push(m.content)
      lines.push('')
    } else {
      lines.push(`## ${agent.name}${m.model ? ` · ${m.model}` : ''}`)
      lines.push('')
      if (m.status === 'success') {
        lines.push(`> ✓ 成功 · 深度思考 ${m.thinkCount} 次 · 调用 ${m.callCount} 次 · ${formatDuration(m.durationMs)}`)
      } else if (m.status === 'stopped') {
        lines.push(`> ■ 已停止 · 深度思考 ${m.thinkCount} 次 · 调用 ${m.callCount} 次 · ${formatDuration(m.durationMs)}`)
      } else if (m.status === 'error' || m.status === 'interrupted') {
        lines.push(`> ✗ 失败 · ${m.errorMsg || '执行中断'}`)
      }
      lines.push('')
      lines.push(m.content || '（无内容）')
      lines.push('')
    }
  }
  return lines.join('\n')
}

export class ExportService {
  constructor(
    private readonly dataDir: string,
    private readonly getSession: (id: string) => Session,
    private readonly listMessages: (sessionId: string) => Message[]
  ) {}

  exportMarkdown(sessionId: string): { path: string } {
    try {
      const session = this.getSession(sessionId)
      const messages = this.listMessages(sessionId)
      const md = buildSessionMarkdown(session, messages)
      const dir = path.join(this.dataDir, 'exports')
      fs.mkdirSync(dir, { recursive: true })
      const safeTitle = session.title.replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40) || 'session'
      const file = path.join(dir, `${safeTitle}-${Date.now()}.md`)
      fs.writeFileSync(file, md, 'utf8')
      return { path: file }
    } catch (e) {
      throw new AppError('EXPORT_FAILED', e instanceof Error ? e.message : String(e))
    }
  }
}
