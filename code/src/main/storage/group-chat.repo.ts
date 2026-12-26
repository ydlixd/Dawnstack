import type {
  AgentKey,
  GroupChat,
  GroupChatAttachment,
  GroupChatConsensus,
  GroupChatMember,
  GroupChatMessage,
  GroupChatMode,
  GroupChatMessageRole,
  GroupChatMessageStatus
} from '@shared/types'
import { Db } from './db'

type Row = Record<string, unknown>

function rowToMember(r: Row): GroupChatMember {
  return { agentKey: String(r.agent_key) as AgentKey, role: String(r.role || '成员') }
}

function rowToMessage(r: Row): GroupChatMessage {
  return {
    id: String(r.id),
    groupId: String(r.group_id),
    seq: Number(r.seq),
    role: String(r.role) as GroupChatMessageRole,
    agentKey: r.agent_key ? (String(r.agent_key) as AgentKey) : undefined,
    roleLabel: r.role_label ? String(r.role_label) : undefined,
    content: String(r.content || ''),
    status: String(r.status || 'success') as GroupChatMessageStatus,
    errorMsg: r.error_msg ? String(r.error_msg) : undefined,
    attachments: parseAttachments(r.attachments),
    createdAt: Number(r.created_at)
  }
}

function parseAttachments(raw: unknown): GroupChatAttachment[] {
  try {
    const list = JSON.parse(String(raw || '[]')) as unknown
    if (!Array.isArray(list)) return []
    const out: GroupChatAttachment[] = []
    for (const item of list) {
      if (!item || typeof item !== 'object') continue
      const a = item as Record<string, unknown>
      const id = String(a.id || '').trim()
      const name = String(a.name || '').trim()
      if (!id || !name) continue
      const image = a.kind === 'image'
      const parsed: GroupChatAttachment = {
        id,
        name,
        size: Math.max(0, Number(a.size) || 0),
        mime: String(a.mime || (image ? 'image/*' : 'application/octet-stream')),
        kind: image ? 'image' : 'file'
      }
      if (typeof a.path === 'string' && a.path) parsed.path = a.path
      if (image && typeof a.dataUrl === 'string' && a.dataUrl) parsed.dataUrl = a.dataUrl
      out.push(parsed)
    }
    return out
  } catch {
    return []
  }
}

function parseConsensus(raw: unknown): GroupChatConsensus {
  try {
    const v = JSON.parse(String(raw || '{}')) as Partial<GroupChatConsensus>
    return {
      agreed: Array.isArray(v.agreed) ? v.agreed.map(String) : [],
      open: Array.isArray(v.open) ? v.open.map(String) : []
    }
  } catch {
    return { agreed: [], open: [] }
  }
}

export class GroupChatRepo {
  constructor(private readonly db: Db) {}

  listGroups(): GroupChat[] {
    const rows = this.db.all<Row>(
      'SELECT * FROM group_chats ORDER BY favorite DESC, updated_at DESC, created_at DESC'
    )
    return rows.map((r) => this.hydrate(r))
  }

  getGroup(id: string): GroupChat | undefined {
    const row = this.db.get<Row>('SELECT * FROM group_chats WHERE id = ?', [id])
    return row ? this.hydrate(row) : undefined
  }

  private hydrate(row: Row): GroupChat {
    const id = String(row.id)
    const members = this.db
      .all<Row>('SELECT agent_key, role FROM group_chat_members WHERE group_id = ? ORDER BY sort ASC, rowid ASC', [id])
      .map(rowToMember)
    const messages = this.db
      .all<Row>('SELECT * FROM group_chat_messages WHERE group_id = ? ORDER BY seq ASC', [id])
      .map(rowToMessage)
    return {
      id,
      name: String(row.name),
      topic: String(row.topic || ''),
      mode: String(row.mode || 'roundtable') as GroupChatMode,
      members,
      messages,
      consensus: parseConsensus(row.consensus),
      running: Number(row.running) === 1,
      favorite: Number(row.favorite) === 1,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at)
    }
  }

  createGroup(input: {
    id: string
    name: string
    topic: string
    mode: GroupChatMode
    members: GroupChatMember[]
    now: number
  }): GroupChat {
    this.db.tx(() => {
      this.db.run(
        `INSERT INTO group_chats (id, name, topic, mode, consensus, running, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
        [input.id, input.name, input.topic, input.mode, JSON.stringify({ agreed: [], open: [] }), input.now, input.now]
      )
      input.members.forEach((m, i) => {
        this.db.run('INSERT INTO group_chat_members (group_id, agent_key, role, sort) VALUES (?, ?, ?, ?)', [
          input.id,
          m.agentKey,
          m.role || '成员',
          i
        ])
      })
      this.appendMessage({
        id: `${input.id}-sys`,
        groupId: input.id,
        role: 'system',
        content: '群聊已创建 · 仅本群成员共享本轮讨论上下文',
        status: 'success',
        createdAt: input.now
      })
    })
    return this.getGroup(input.id) as GroupChat
  }

  deleteGroup(id: string): void {
    // 显式清理成员、消息与共识所在主表，不依赖连接是否开启外键级联。
    this.db.tx(() => {
      this.db.run('DELETE FROM group_chat_messages WHERE group_id = ?', [id])
      this.db.run('DELETE FROM group_chat_members WHERE group_id = ?', [id])
      this.db.run('DELETE FROM group_chats WHERE id = ?', [id])
    })
  }

  setFavorite(id: string, favorite: boolean): void {
    // 收藏只改变置顶顺序，不改变讨论的最后活动时间。
    this.db.run('UPDATE group_chats SET favorite = ? WHERE id = ?', [favorite ? 1 : 0, id])
  }

  setMode(id: string, mode: GroupChatMode): void {
    this.db.run('UPDATE group_chats SET mode = ?, updated_at = ? WHERE id = ?', [mode, Date.now(), id])
  }

  setRunning(id: string, running: boolean): void {
    this.db.run('UPDATE group_chats SET running = ?, updated_at = ? WHERE id = ?', [running ? 1 : 0, Date.now(), id])
  }

  setConsensus(id: string, consensus: GroupChatConsensus): void {
    this.db.run('UPDATE group_chats SET consensus = ?, updated_at = ? WHERE id = ?', [JSON.stringify(consensus), Date.now(), id])
  }

  touch(id: string): void {
    this.db.run('UPDATE group_chats SET updated_at = ? WHERE id = ?', [Date.now(), id])
  }

  addMember(groupId: string, member: GroupChatMember): void {
    const row = this.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM group_chat_members WHERE group_id = ?', [groupId])
    this.db.run('INSERT INTO group_chat_members (group_id, agent_key, role, sort) VALUES (?, ?, ?, ?)', [
      groupId,
      member.agentKey,
      member.role || '成员',
      Number(row?.c) || 0
    ])
    this.touch(groupId)
  }

  removeMember(groupId: string, agentKey: AgentKey): void {
    this.db.run('DELETE FROM group_chat_members WHERE group_id = ? AND agent_key = ?', [groupId, agentKey])
    this.touch(groupId)
  }

  nextSeq(groupId: string): number {
    const row = this.db.get<{ mx: number | null }>('SELECT MAX(seq) AS mx FROM group_chat_messages WHERE group_id = ?', [groupId])
    return (Number(row?.mx) || 0) + 1
  }

  appendMessage(input: {
    id: string
    groupId: string
    role: GroupChatMessageRole
    agentKey?: AgentKey
    roleLabel?: string
    content: string
    status: GroupChatMessageStatus
    errorMsg?: string
    attachments?: GroupChatAttachment[]
    createdAt: number
  }): GroupChatMessage {
    const seq = this.nextSeq(input.groupId)
    this.db.run(
      `INSERT INTO group_chat_messages (id, group_id, seq, role, agent_key, role_label, content, status, error_msg, created_at, attachments)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.id,
        input.groupId,
        seq,
        input.role,
        input.agentKey ?? null,
        input.roleLabel ?? null,
        input.content,
        input.status,
        input.errorMsg ?? null,
        input.createdAt,
        JSON.stringify(input.attachments || [])
      ]
    )
    this.touch(input.groupId)
    return { ...input, seq }
  }

  updateMessage(
    id: string,
    patch: Partial<Pick<GroupChatMessage, 'content' | 'status' | 'errorMsg' | 'roleLabel'>>
  ): void {
    const cur = this.db.get<Row>('SELECT * FROM group_chat_messages WHERE id = ?', [id])
    if (!cur) return
    const msg = rowToMessage(cur)
    const next = { ...msg, ...patch }
    this.db.run('UPDATE group_chat_messages SET content = ?, status = ?, error_msg = ?, role_label = ? WHERE id = ?', [
      next.content,
      next.status,
      next.errorMsg ?? null,
      next.roleLabel ?? null,
      id
    ])
    this.touch(next.groupId)
  }

  resetRunning(): void {
    this.db.run('UPDATE group_chats SET running = 0 WHERE running = 1')
  }
}
