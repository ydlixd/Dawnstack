import { create } from 'zustand'
import type { AgentKey, Session } from '@shared/types'
import type { SessionGroupBy, SessionSortOrder } from '@shared/session-group'

export type FilterAgent = 'all' | AgentKey

interface SessionState {
  sessions: Session[]
  activeId: string | null
  filterAgent: FilterAgent
  keyword: string
  groupBy: SessionGroupBy
  sortOrder: SessionSortOrder
  collapsedGroups: Record<string, boolean>
  setSessions: (sessions: Session[]) => void
  setActive: (id: string | null) => void
  applyChanged: (s: Session) => void
  applyRemoved: (id: string) => void
  setFilterAgent: (a: FilterAgent) => void
  setKeyword: (k: string) => void
  setGroupBy: (g: SessionGroupBy) => void
  setSortOrder: (o: SessionSortOrder) => void
  toggleGroupCollapsed: (key: string) => void
  removeLocal: (id: string) => void
}

function sortSessions(list: Session[]): Session[] {
  return [...list].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    return b.lastMessageAt - a.lastMessageAt
  })
}

function loadPref<T extends string>(key: string, fallback: T): T {
  try {
    if (typeof localStorage === 'undefined') return fallback
    const v = localStorage.getItem(key)
    return v ? (v as T) : fallback
  } catch {
    return fallback
  }
}

const initialGroupBy = (['none', 'agent', 'date', 'workdir', 'workflow'].includes(loadPref('qs.sessionGroupBy', 'none')) ? loadPref('qs.sessionGroupBy', 'none') : 'none') as SessionGroupBy
const initialSortOrder = (['desc', 'asc'].includes(loadPref('qs.sessionSortOrder', 'desc')) ? loadPref('qs.sessionSortOrder', 'desc') : 'desc') as SessionSortOrder

function loadCollapsed(): Record<string, boolean> {
  try {
    if (typeof localStorage === 'undefined') return {}
    const raw = localStorage.getItem('qs.sessionCollapsedGroups')
    const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
    const out: Record<string, boolean> = {}
    for (const [k, v] of Object.entries(parsed || {})) if (v) out[k] = true
    return out
  } catch {
    return {}
  }
}

export const useSessionStore = create<SessionState>((set) => ({
  sessions: [],
  activeId: null,
  filterAgent: 'all',
  keyword: '',
  groupBy: initialGroupBy,
  sortOrder: initialSortOrder,
  collapsedGroups: loadCollapsed(),
  setSessions: (sessions) =>
    set((s) => {
      const sorted = sortSessions(sessions)
      const activeId = s.activeId && sorted.some((x) => x.id === s.activeId) ? s.activeId : (sorted[0]?.id ?? null)
      return { sessions: sorted, activeId }
    }),
  setActive: (id) => set({ activeId: id }),
  applyChanged: (sess) =>
    set((state) => {
      const exists = state.sessions.some((x) => x.id === sess.id)
      const next = exists ? state.sessions.map((x) => (x.id === sess.id ? { ...x, ...sess } : x)) : [...state.sessions, sess]
      return { sessions: sortSessions(next) }
    }),
  applyRemoved: (id) =>
    set((state) => {
      const sessions = state.sessions.filter((x) => x.id !== id)
      const activeId = state.activeId === id ? (sessions[0]?.id ?? null) : state.activeId
      return { sessions, activeId }
    }),
  removeLocal: (id) =>
    set((state) => {
      const sessions = state.sessions.filter((x) => x.id !== id)
      const activeId = state.activeId === id ? (sessions[0]?.id ?? null) : state.activeId
      return { sessions, activeId }
    }),
  setFilterAgent: (filterAgent) => set({ filterAgent }),
  setKeyword: (keyword) => set({ keyword }),
  setGroupBy: (groupBy) => {
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem('qs.sessionGroupBy', groupBy)
    } catch {
      // ignore
    }
    set({ groupBy })
  },
  setSortOrder: (sortOrder) => {
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem('qs.sessionSortOrder', sortOrder)
    } catch {
      // ignore
    }
    set({ sortOrder })
  },
  toggleGroupCollapsed: (key) =>
    set((s) => {
      const next = { ...s.collapsedGroups }
      if (next[key]) delete next[key]
      else next[key] = true
      try {
        if (typeof localStorage !== 'undefined') localStorage.setItem('qs.sessionCollapsedGroups', JSON.stringify(next))
      } catch {
        // ignore
      }
      return { collapsedGroups: next }
    })
}))

export function selectFilteredSessions(state: Pick<SessionState, 'sessions' | 'filterAgent' | 'keyword'>): Session[] {
  const kw = state.keyword.trim().toLowerCase()
  return state.sessions.filter((s) => {
    if (state.filterAgent !== 'all' && s.agentKey !== state.filterAgent) return false
    if (!kw) return true
    return s.title.toLowerCase().includes(kw) || s.lastPreview.toLowerCase().includes(kw) || s.agentKey.toLowerCase().includes(kw) || (s.workDir || '').toLowerCase().includes(kw)
  })
}
