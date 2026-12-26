import { useMemo } from 'react'
import { resolveAgentManifest } from '@shared/agents'
import type { AgentKey, Session } from '@shared/types'
import { formatSessionTime } from '@shared/format'
import { IPC } from '@shared/ipc'
import { call } from '../api'
import { useAgentStore } from '../stores/agent.store'
import { selectFilteredSessions, useSessionStore, type FilterAgent } from '../stores/session.store'
import {
  groupSessions,
  sortSessionsByDate,
  topAgentsByUsage,
  type SessionGroupBy,
  type SessionSortOrder
} from '@shared/session-group'
import { useChatStore } from '../stores/chat.store'
import { useUiStore } from '../stores/ui.store'
import { AgentAvatar, Icon } from './icons'

export function SessionPanel({ onSelect }: { onSelect: (id: string) => void }): React.JSX.Element {
  const sessions = useSessionStore((s) => s.sessions)
  const filterAgent = useSessionStore((s) => s.filterAgent)
  const keyword = useSessionStore((s) => s.keyword)
  const activeId = useSessionStore((s) => s.activeId)
  const setFilterAgent = useSessionStore((s) => s.setFilterAgent)
  const setKeyword = useSessionStore((s) => s.setKeyword)
  const groupBy = useSessionStore((s) => s.groupBy)
  const sortOrder = useSessionStore((s) => s.sortOrder)
  const setGroupBy = useSessionStore((s) => s.setGroupBy)
  const setSortOrder = useSessionStore((s) => s.setSortOrder)
  const collapsedGroups = useSessionStore((s) => s.collapsedGroups)
  const toggleGroupCollapsed = useSessionStore((s) => s.toggleGroupCollapsed)
  const applyRemoved = useSessionStore((s) => s.applyRemoved)
  const statuses = useAgentStore((s) => s.statuses)
  const runningBySession = useChatStore((s) => s.runningBySession)
  const openModal = useUiStore((s) => s.openModal)
  const toast = useUiStore((s) => s.toast)
  const setSessionPanelOpen = useUiStore((s) => s.setSessionPanelOpen)

  const filtered = useMemo(() => selectFilteredSessions({ sessions, filterAgent, keyword }), [sessions, filterAgent, keyword])
  const ordered = useMemo(
    () => sortSessionsByDate(filtered, groupBy === 'none' ? sortOrder : 'desc'),
    [filtered, groupBy, sortOrder]
  )
  const groups = useMemo(() => groupSessions(ordered, groupBy), [ordered, groupBy])

  const confirmDelete = (s: Session): void => {
    openModal({
      kind: 'confirm',
      title: '删除会话',
      text: `确定删除「${resolveAgentManifest(s.agentKey).name}」的这条会话吗？删除后消息记录不可恢复。`,
      confirmText: '删除',
      danger: true,
      onConfirm: async () => {
        try {
          await call(IPC.sessionDelete, { id: s.id })
          applyRemoved(s.id)
          toast('会话已删除')
        } catch (e) {
          toast(e instanceof Error ? e.message : '删除失败')
        }
      }
    })
  }

  const topAgents = useMemo(() => topAgentsByUsage(sessions, 2), [sessions])
  const filterKeys: AgentKey[] = useMemo(() => {
    const list = [...topAgents]
    if (filterAgent !== 'all' && !list.includes(filterAgent)) list.push(filterAgent)
    return list
  }, [topAgents, filterAgent])
  const filters: { key: FilterAgent; label: string }[] = [
    { key: 'all', label: '全部' },
    ...filterKeys.map((k) => ({ key: k as FilterAgent, label: resolveAgentManifest(k).name }))
  ]

  return (
    <aside className="sessions-panel" id="sessionPanel">
      <div className="sp-head">
        <div>
          <div className="sp-title">会话</div>
          <div className="sp-sub">{sessions.length} 个独立工作栈</div>
        </div>
        <div className="sp-head-actions">
          <button className="sp-new" title="新建会话 (Ctrl+N)" onClick={() => openModal({ kind: 'newSession' })}>
            <Icon name="plus" size={13} />
            新建
          </button>
          <button
            type="button"
            className="sp-collapse"
            id="btnSessionPanelCollapse"
            title="收起会话列表"
            aria-label="收起会话列表"
            aria-controls="sessionPanel"
            aria-expanded="true"
            onClick={() => setSessionPanelOpen(false)}
          >
            <Icon name="chevron" size={14} />
          </button>
        </div>
      </div>
      <div className="sp-search">
        <Icon name="search" size={14} />
        <input
          id="searchInput"
          placeholder="搜索会话"
          autoComplete="off"
          value={keyword}
          onChange={(e) => setKeyword(e.target.value)}
        />
      </div>
      <div className="sp-filters">
        {filters.map((f) => (
          <button key={f.key} className={`chip ${filterAgent === f.key ? 'on' : ''}`} onClick={() => setFilterAgent(f.key)}>
            {f.label}
          </button>
        ))}
      </div>
      <div className="sess-tools">
        <select
          id="sessionGroupBy"
          aria-label="会话分组方式"
          value={groupBy}
          onChange={(e) => setGroupBy(e.target.value as SessionGroupBy)}
        >
          <option value="none">不分组</option>
          <option value="agent">按引擎分组</option>
          <option value="date">按日期分组</option>
          <option value="workdir">按工作目录分组</option>
          <option value="workflow">按工作流分组</option>
        </select>
        <button
          id="sessionSort"
          className={`sess-sort ${sortOrder}`}
          disabled={groupBy !== 'none'}
          title={groupBy !== 'none' ? '分组后每组内按日期降序展示' : '按日期排序：点击切换最新在前 / 最早在前'}
          onClick={() => setSortOrder((sortOrder === 'desc' ? 'asc' : 'desc') as SessionSortOrder)}
        >
          {sortOrder === 'desc' ? '日期 ↓' : '日期 ↑'}
        </button>
      </div>
      <div className="sess-list">
        {ordered.length === 0 && (
          <div className="sess-empty">
            没有匹配的会话
            <br />
            试试其他关键词或新建一个会话
          </div>
        )}
        {groups.map((group) => {
          const collapsed = groupBy !== 'none' && !!collapsedGroups[group.key]
          return (
          <div className={`sess-group ${collapsed ? 'collapsed' : ''}`} key={group.key}>
            {groupBy !== 'none' ? (
              <button
                type="button"
                className="sess-group-head"
                data-group={group.key}
                aria-expanded={!collapsed}
                title={`${group.title || group.label}（点击${collapsed ? '展开' : '收起'}）`}
                onClick={() => toggleGroupCollapsed(group.key)}
              >
                <span className={`sess-group-arrow ${collapsed ? 'collapsed' : ''}`}>▾</span>
                <span className="sess-group-name">{group.label}</span>
                <span className="sess-group-count">{group.count}</span>
              </button>
            ) : null}
            {!collapsed &&
            group.sessions.map((s) => {
              const a = resolveAgentManifest(s.agentKey)
              const running = !!runningBySession[s.id] || !!s.running
              const online = statuses[s.agentKey]?.online ?? false
              const dotStatus = running ? 'running' : online ? 'online' : 'offline'
              const preview = running ? '正在思考中…' : s.lastPreview || '还没有消息'
              return (
                <div
                  key={s.id}
                  className={`sess-item ${s.id === activeId ? 'active' : ''}`}
                  data-session-id={s.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => onSelect(s.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') onSelect(s.id)
                  }}
                >
                  <AgentAvatar short={a.short} gradient={a.gradient} size={34} radius={10} status={dotStatus} className="avatar" />
                  <div className="sess-main">
                    <div className="sess-top">
                      {s.pinned ? (
                        <span className="sess-pin">
                          <Icon name="pin" size={11} />
                        </span>
                      ) : null}
                      <span className="sess-name">{s.title}</span>
                      <span className="sess-time">{formatSessionTime(s.lastMessageAt)}</span>
                    </div>
                    <div className="sess-meta">
                      <span>{a.name}</span>
                      <i />
                      <span>{a.legacy ? '已移除' : running ? '执行中' : '独立上下文'}</span>
                    </div>
                    <div className="sess-preview">{preview}</div>
                  </div>
                  <button
                    className="sess-del"
                    title="删除会话"
                    onClick={(e) => {
                      e.stopPropagation()
                      confirmDelete(s)
                    }}
                  >
                    <Icon name="close" size={11} />
                  </button>
                </div>
              )
            })}
          </div>
          )
        })}
      </div>
      <div className="sp-foot">
        <i />
        各自独立，不共享会话上下文
      </div>
    </aside>
  )
}

/**
 * 会话列表收起后的窄栏：保留展开入口与新建会话入口，把主要宽度让给对话区。
 * 折叠状态由 ui.store 记忆在本机 localStorage，重启后保持上次选择。
 */
export function SessionRail(): React.JSX.Element {
  const openModal = useUiStore((s) => s.openModal)
  const setSessionPanelOpen = useUiStore((s) => s.setSessionPanelOpen)
  return (
    <aside className="session-rail" id="sessionRail" aria-label="会话列表已收起">
      <button
        type="button"
        className="session-rail-btn expand"
        id="btnSessionPanelExpand"
        title="展开会话列表"
        aria-label="展开会话列表"
        aria-controls="sessionPanel"
        aria-expanded="false"
        onClick={() => setSessionPanelOpen(true)}
      >
        <Icon name="chevron" size={15} />
      </button>
      <button
        type="button"
        className="session-rail-btn new"
        id="btnSessionRailNew"
        title="新建会话 (Ctrl+N)"
        aria-label="新建会话"
        onClick={() => openModal({ kind: 'newSession' })}
      >
        <Icon name="plus" size={15} />
      </button>
      <span className="session-rail-label" aria-hidden="true">
        会话
      </span>
    </aside>
  )
}
