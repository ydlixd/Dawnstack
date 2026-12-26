import { AGENT_KEYS, resolveAgentManifest } from './agents'
import type { AgentKey, Session } from './types'

export type SessionGroupBy = 'none' | 'agent' | 'date' | 'workdir' | 'workflow'
export type SessionSortOrder = 'desc' | 'asc'

export interface SessionGroup {
  key: string
  label: string
  /** 悬停提示（如完整工作目录路径） */
  title?: string
  agentKey?: AgentKey
  count: number
  sessions: Session[]
}

function startOfDay(ts: number): number {
  const d = new Date(ts)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

export function dateGroupInfo(ts: number, now = Date.now()): { key: string; label: string; order: number } {
  const dayStart = startOfDay(ts)
  const todayStart = startOfDay(now)
  const diffDays = Math.round((todayStart - dayStart) / 86400000)
  if (diffDays <= 0) return { key: 'today', label: '今天', order: todayStart }
  if (diffDays === 1) return { key: 'yesterday', label: '昨天', order: todayStart - 86400000 }
  const d = new Date(ts)
  const nowYear = new Date(now).getFullYear()
  const y = d.getFullYear()
  const m = d.getMonth() + 1
  const day = d.getDate()
  return {
    key: `date-${y}-${m}-${day}`,
    label: y === nowYear ? `${m}月${day}日` : `${y}年${m}月${day}日`,
    order: dayStart
  }
}

/** 从工作流节点会话标题中解析工作流名称（工作流创建会话标题格式：工作流·<工作流名>·<节点名>） */
export function workflowNameOfSession(session: Pick<Session, 'title'>): string {
  const title = String(session.title || '').trim()
  if (!title.startsWith('工作流·')) return ''
  const rest = title.slice('工作流·'.length)
  const idx = rest.indexOf('·')
  const name = (idx >= 0 ? rest.slice(0, idx) : rest).trim()
  return name || '未命名工作流'
}

/** 按日期排序会话：置顶优先；同置顶状态按最近活动时间排序（默认降序） */
export function sortSessionsByDate(list: Session[], order: SessionSortOrder = 'desc'): Session[] {
  return [...list].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    const diff = b.lastMessageAt - a.lastMessageAt
    if (diff !== 0) return order === 'desc' ? diff : -diff
    return b.createdAt - a.createdAt
  })
}

/**
 * 会话分组：
 * - none：单组，保留调用方传入顺序
 * - agent：按引擎分组，组内按日期降序；组间按最近会话时间降序
 * - date：按日期分组（今天/昨天/月日），组间按日期降序，组内按日期降序
 */
export function groupSessions(list: Session[], groupBy: SessionGroupBy, now = Date.now()): SessionGroup[] {
  if (groupBy === 'none') {
    return [{ key: 'all', label: '', count: list.length, sessions: list }]
  }
  const sorted = sortSessionsByDate(list, 'desc')
  if (groupBy === 'agent') {
    const map = new Map<AgentKey, Session[]>()
    for (const s of sorted) {
      const arr = map.get(s.agentKey)
      if (arr) arr.push(s)
      else map.set(s.agentKey, [s])
    }
    const groups: SessionGroup[] = []
    for (const [agentKey, sessions] of map.entries()) {
      groups.push({ key: `agent-${agentKey}`, label: resolveAgentManifest(agentKey).name, agentKey, count: sessions.length, sessions })
    }
    groups.sort((a, b) => Math.max(...b.sessions.map((s) => s.lastMessageAt)) - Math.max(...a.sessions.map((s) => s.lastMessageAt)))
    return groups
  }
  if (groupBy === 'workflow') {
    const map = new Map<string, Session[]>()
    for (const s of sorted) {
      const wfName = workflowNameOfSession(s)
      const key = wfName ? `wf-${wfName}` : '__regular__'
      const arr = map.get(key)
      if (arr) arr.push(s)
      else map.set(key, [s])
    }
    const groups: SessionGroup[] = []
    for (const [key, sessions] of map.entries()) {
      const isRegular = key === '__regular__'
      groups.push({
        key: `workflow-${key}`,
        label: isRegular ? '普通会话' : key.slice(3),
        title: isRegular ? '非工作流创建的会话' : `工作流：${key.slice(3)}`,
        count: sessions.length,
        sessions
      })
    }
    groups.sort((a, b) => {
      if (a.key === 'workflow-__regular__') return 1
      if (b.key === 'workflow-__regular__') return -1
      return Math.max(...b.sessions.map((s) => s.lastMessageAt)) - Math.max(...a.sessions.map((s) => s.lastMessageAt))
    })
    return groups
  }
  if (groupBy === 'workdir') {
    const map = new Map<string, Session[]>()
    for (const s of sorted) {
      const dir = (s.workDir || '').trim()
      const key = dir || '__none__'
      const arr = map.get(key)
      if (arr) arr.push(s)
      else map.set(key, [s])
    }
    const groups: SessionGroup[] = []
    for (const [dir, sessions] of map.entries()) {
      const label = dir === '__none__' ? '未设置工作目录' : dir.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || dir
      groups.push({ key: `workdir-${dir}`, label, title: dir === '__none__' ? '未设置工作目录' : dir, count: sessions.length, sessions })
    }
    groups.sort((a, b) => Math.max(...b.sessions.map((s) => s.lastMessageAt)) - Math.max(...a.sessions.map((s) => s.lastMessageAt)))
    return groups
  }
  const map = new Map<string, { info: { key: string; label: string; order: number }; sessions: Session[] }>()
  for (const s of sorted) {
    const info = dateGroupInfo(s.lastMessageAt, now)
    const g = map.get(info.key)
    if (g) g.sessions.push(s)
    else map.set(info.key, { info, sessions: [s] })
  }
  return [...map.values()]
    .sort((a, b) => b.info.order - a.info.order)
    .map((g) => ({ key: g.info.key, label: g.info.label, count: g.sessions.length, sessions: g.sessions }))
}

/** 统计使用频率最高的 Agent（按会话数降序，其次最近活跃时间降序） */
export function topAgentsByUsage(sessions: Session[], limit = 2): AgentKey[] {
  const stats = new Map<AgentKey, { count: number; last: number }>()
  for (const s of sessions) {
    const st = stats.get(s.agentKey)
    if (st) {
      st.count += 1
      st.last = Math.max(st.last, s.lastMessageAt)
    } else {
      stats.set(s.agentKey, { count: 1, last: s.lastMessageAt })
    }
  }
  const keys = AGENT_KEYS
  return keys
    .map((k, idx) => ({ k, idx, ...(stats.get(k) || { count: 0, last: 0 }) }))
    .sort((a, b) => b.count - a.count || b.last - a.last || a.idx - b.idx)
    .slice(0, limit)
    .map((x) => x.k)
}
