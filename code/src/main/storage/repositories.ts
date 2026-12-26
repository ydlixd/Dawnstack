import type { AttachmentRef, Message, MessageRole, MessageStatus, NotificationItem, ProcessStep, Session } from '@shared/types'
import type { AgentKey } from '@shared/types'
import { normalizeModeKey } from '@shared/modes'
import { localizeThinking } from '@shared/thinking-language'
import { Db } from './db'

type Row = Record<string, unknown>

function rowToSession(r: Row): Session {
  const owner = String(r.owner || '').trim()
  return {
    id: String(r.id),
    ...(owner ? { owner } : {}),
    agentKey: String(r.agent_key) as AgentKey,
    title: String(r.title),
    model: String(r.model),
    mode: normalizeModeKey(String(r.mode)),
    pinned: Number(r.pinned) === 1,
    unread: Number(r.unread ?? 0),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    lastMessageAt: Number(r.last_message_at),
    lastPreview: String(r.last_preview),
    workDir: String(r.work_dir || '')
  }
}

function rowToStep(r: Row): ProcessStep {
  const type = String(r.type) as 'think' | 'tool'
  const title = String(r.title)
  const detail = String(r.detail)
  // 兼容升级前已落库的英文思考：读取时同样只返回中文内容或中文摘要。
  if (type === 'think') {
    const localized = localizeThinking(detail, title)
    return {
      id: String(r.id),
      seq: Number(r.seq),
      type,
      title: localized.title,
      detail: localized.text,
      durationMs: Number(r.duration_ms),
      ok: Number(r.ok) === 1
    }
  }
  return {
    id: String(r.id),
    seq: Number(r.seq),
    type,
    title,
    detail,
    durationMs: Number(r.duration_ms),
    ok: Number(r.ok) === 1
  }
}

export class SessionRepo {
  constructor(private readonly db: Db) {}

  list(keyword?: string): Session[] {
    const rows = this.db.all<Row>(
      'SELECT * FROM sessions ORDER BY pinned DESC, last_message_at DESC, created_at DESC'
    )
    const all = rows.map(rowToSession)
    const kw = (keyword || '').trim().toLowerCase()
    if (!kw) return all
    return all.filter(
      (s) => s.title.toLowerCase().includes(kw) || s.agentKey.toLowerCase().includes(kw) || s.lastPreview.toLowerCase().includes(kw) || (s.workDir || '').toLowerCase().includes(kw)
    )
  }

  get(id: string): Session | undefined {
    const r = this.db.get<Row>('SELECT * FROM sessions WHERE id = ?', [id])
    return r ? rowToSession(r) : undefined
  }

  create(s: Session): Session {
    this.db.run(
      `INSERT INTO sessions (id, agent_key, title, model, mode, pinned, last_preview, created_at, updated_at, last_message_at, work_dir, owner)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [s.id, s.agentKey, s.title, s.model, s.mode, s.pinned ? 1 : 0, s.lastPreview, s.createdAt, s.updatedAt, s.lastMessageAt, s.workDir || '', s.owner || '']
    )
    return s
  }

  /** 旧版本的会话没有账号归属；在账号首次登录新版本时一次性认领为该账号的历史数据。 */
  claimUnowned(owner: string): number {
    const key = String(owner || '').trim()
    if (!key) return 0
    const row = this.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM sessions WHERE owner IS NULL OR owner = ''")
    const count = Number(row?.c) || 0
    if (count > 0) this.db.run("UPDATE sessions SET owner = ? WHERE owner IS NULL OR owner = ''", [key])
    return count
  }

  update(id: string, patch: Partial<Pick<Session, 'title' | 'model' | 'mode' | 'pinned' | 'lastPreview' | 'updatedAt' | 'lastMessageAt' | 'workDir'>>): void {
    const cur = this.get(id)
    if (!cur) return
    const next = { ...cur, ...patch }
    this.db.run(
      `UPDATE sessions SET title = ?, model = ?, mode = ?, pinned = ?, last_preview = ?, updated_at = ?, last_message_at = ?, work_dir = ? WHERE id = ?`,
      [next.title, next.model, next.mode, next.pinned ? 1 : 0, next.lastPreview, next.updatedAt, next.lastMessageAt, next.workDir || '', id]
    )
  }

  delete(id: string): void {
    this.db.run('DELETE FROM sessions WHERE id = ?', [id])
  }
}

export class MessageRepo {
  constructor(private readonly db: Db) {}

  listBySession(sessionId: string, limit = 200, beforeSeq?: number): Message[] {
    const rows = beforeSeq
      ? this.db.all<Row>('SELECT * FROM messages WHERE session_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?', [sessionId, beforeSeq, limit])
      : this.db.all<Row>('SELECT * FROM messages WHERE session_id = ? ORDER BY seq DESC LIMIT ?', [sessionId, limit])
    const msgs = rows.map((r) => this.rowToMessage(r)).reverse()
    for (const m of msgs) {
      if (m.role === 'assistant') m.steps = this.listSteps(m.id)
    }
    return msgs
  }

  listAllBySession(sessionId: string): Message[] {
    const rows = this.db.all<Row>('SELECT * FROM messages WHERE session_id = ? ORDER BY seq ASC', [sessionId])
    const msgs = rows.map((r) => this.rowToMessage(r))
    for (const m of msgs) {
      if (m.role === 'assistant') m.steps = this.listSteps(m.id)
    }
    return msgs
  }

  get(id: string): Message | undefined {
    const r = this.db.get<Row>('SELECT * FROM messages WHERE id = ?', [id])
    if (!r) return undefined
    const m = this.rowToMessage(r)
    if (m.role === 'assistant') m.steps = this.listSteps(m.id)
    return m
  }

  countAll(): number {
    const r = this.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM messages')
    return Number(r?.c) || 0
  }

  nextSeq(sessionId: string): number {
    const r = this.db.get<{ mx: number | null }>('SELECT MAX(seq) AS mx FROM messages WHERE session_id = ?', [sessionId])
    return (r?.mx ?? 0) + 1
  }

  append(m: Omit<Message, 'seq'> & { seq?: number }): Message {
    const seq = m.seq ?? this.nextSeq(m.sessionId)
    const msg: Message = { ...m, seq }
    this.db.run(
      `INSERT INTO messages (id, session_id, seq, role, content, model, status, think_count, call_count, duration_ms, error_msg, created_at, prompt_tokens, completion_tokens, total_tokens, attachments)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        msg.id,
        msg.sessionId,
        seq,
        msg.role,
        msg.content,
        msg.model ?? null,
        msg.status,
        msg.thinkCount,
        msg.callCount,
        msg.durationMs,
        msg.errorMsg ?? null,
        msg.createdAt,
        msg.promptTokens ?? 0,
        msg.completionTokens ?? 0,
        msg.totalTokens ?? 0,
        JSON.stringify(msg.attachments || [])
      ]
    )
    if (msg.steps?.length) this.replaceSteps(msg.id, msg.steps)
    return msg
  }

  update(id: string, patch: Partial<Pick<Message, 'content' | 'status' | 'thinkCount' | 'callCount' | 'durationMs' | 'errorMsg' | 'model' | 'promptTokens' | 'completionTokens' | 'totalTokens'>>): void {
    const cur = this.get(id)
    if (!cur) return
    const n = { ...cur, ...patch }
    this.db.run(
      `UPDATE messages SET content = ?, status = ?, think_count = ?, call_count = ?, duration_ms = ?, error_msg = ?, model = ?, prompt_tokens = ?, completion_tokens = ?, total_tokens = ? WHERE id = ?`,
      [
        n.content,
        n.status,
        n.thinkCount,
        n.callCount,
        n.durationMs,
        n.errorMsg ?? null,
        n.model ?? null,
        n.promptTokens ?? 0,
        n.completionTokens ?? 0,
        n.totalTokens ?? 0,
        id
      ]
    )
  }

  listSteps(messageId: string): ProcessStep[] {
    return this.db
      .all<Row>('SELECT * FROM message_steps WHERE message_id = ? ORDER BY seq ASC', [messageId])
      .map(rowToStep)
  }

  replaceSteps(messageId: string, steps: ProcessStep[]): void {
    this.db.run('DELETE FROM message_steps WHERE message_id = ?', [messageId])
    for (const s of steps) {
      this.db.run(
        `INSERT INTO message_steps (id, message_id, seq, type, title, detail, duration_ms, ok) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [s.id, messageId, s.seq, s.type, s.title, s.detail, s.durationMs, s.ok ? 1 : 0]
      )
    }
  }

  deleteBySession(sessionId: string): void {
    this.db.run('DELETE FROM messages WHERE session_id = ?', [sessionId])
  }

  markRunningInterrupted(): void {
    this.db.run(`UPDATE messages SET status = 'interrupted', error_msg = '应用上次退出时任务被中断' WHERE status = 'running'`)
  }

  private rowToMessage(r: Row): Message {
    let attachments: AttachmentRef[] = []
    if (typeof r.attachments === 'string' && r.attachments) {
      try {
        const parsed = JSON.parse(r.attachments) as unknown
        if (Array.isArray(parsed)) attachments = parsed.filter((a): a is AttachmentRef => !!a && typeof a === 'object' && typeof (a as AttachmentRef).name === 'string')
      } catch {
        attachments = []
      }
    }
    return {
      id: String(r.id),
      sessionId: String(r.session_id),
      seq: Number(r.seq),
      role: String(r.role) as MessageRole,
      content: String(r.content),
      model: r.model == null ? undefined : String(r.model),
      status: String(r.status) as MessageStatus,
      thinkCount: Number(r.think_count),
      callCount: Number(r.call_count),
      durationMs: Number(r.duration_ms),
      errorMsg: r.error_msg == null ? undefined : String(r.error_msg),
      createdAt: Number(r.created_at),
      promptTokens: Number(r.prompt_tokens ?? 0) || undefined,
      completionTokens: Number(r.completion_tokens ?? 0) || undefined,
      totalTokens: Number(r.total_tokens ?? 0) || undefined,
      ...(attachments.length ? { attachments } : {})
    }
  }
}

export class NotificationRepo {
  constructor(private readonly db: Db) {}

  list(limit = 100): NotificationItem[] {
    return this.db
      .all<Row>('SELECT * FROM notifications ORDER BY created_at DESC LIMIT ?', [limit])
      .map((r) => ({
        id: String(r.id),
        type: String(r.type) as NotificationItem['type'],
        title: String(r.title),
        detail: String(r.detail || ''),
        read: Number(r.read) === 1,
        createdAt: Number(r.created_at)
      }))
  }

  add(n: NotificationItem): void {
    this.db.run('INSERT INTO notifications (id, type, title, detail, read, created_at) VALUES (?, ?, ?, ?, ?, ?)', [
      n.id, n.type, n.title, n.detail || '', n.read ? 1 : 0, n.createdAt
    ])
  }

  markRead(id?: string): void {
    if (id) this.db.run('UPDATE notifications SET read = 1 WHERE id = ?', [id])
    else this.db.run('UPDATE notifications SET read = 1')
  }

  prune(max = 100): void {
    const rows = this.db.all<{ id: string }>('SELECT id FROM notifications ORDER BY created_at DESC LIMIT -1 OFFSET ?', [max])
    for (const r of rows) this.db.run('DELETE FROM notifications WHERE id = ?', [r.id])
  }
}
