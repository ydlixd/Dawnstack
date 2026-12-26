import { useEffect, useMemo, useState } from 'react'
import { resolveAgentManifest } from '@shared/agents'
import { formatDuration } from '@shared/format'
import { IPC } from '@shared/ipc'
import type { Message, Session } from '@shared/types'
import { useChatStore } from '../stores/chat.store'
import { useSessionStore } from '../stores/session.store'
import { useUiStore } from '../stores/ui.store'
import { buildContext, kTokens } from '../lib/context'
import { AgentAvatar, Icon } from '../components/icons'
import { ModuleHead } from '../components/ModuleHead'

function fmtTime(ts: number): string {
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function plainPreview(text: string, max = 76): string {
  const t = String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#*`>_\[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return t.length > max ? t.slice(0, max) + '…' : t
}

export function RecordsPage({ onNavigate }: { onNavigate: (nav: 'chat') => void }): React.JSX.Element {
  const sessions = useSessionStore((s) => s.sessions)
  const activeId = useSessionStore((s) => s.activeId)
  const messagesBySession = useChatStore((s) => s.messagesBySession)
  const load = useChatStore((s) => s.load)
  const toast = useUiStore((s) => s.toast)
  const [tab, setTab] = useState<'run' | 'context'>('run')
  const [selectedId, setSelectedId] = useState<string | null>(activeId || sessions[0]?.id || null)
  const [stepOpen, setStepOpen] = useState<number | null>(null)

  const list = useMemo(() => {
    if (tab === 'context') return sessions
    return sessions.filter((s) => (messagesBySession[s.id] || []).some((m) => m.role === 'assistant') || s.id === selectedId)
  }, [messagesBySession, selectedId, sessions, tab])

  useEffect(() => {
    for (const s of sessions) {
      if (!messagesBySession[s.id]) void load(s.id)
    }
  }, [load, messagesBySession, sessions])

  useEffect(() => {
    if (!selectedId || !sessions.some((s) => s.id === selectedId)) setSelectedId(list[0]?.id || null)
  }, [list, selectedId, sessions])

  const selected = sessions.find((s) => s.id === selectedId)
  const messages = selected ? messagesBySession[selected.id] || [] : []
  const assistant = [...messages].reverse().find((m) => m.role === 'assistant')
  const activity = (s: (typeof sessions)[number]): string => {
    const d = new Date(s.lastMessageAt)
    const now = new Date()
    if (d.toDateString() === now.toDateString()) return '今天'
    return `${d.getMonth() + 1} 月 ${d.getDate()} 日`
  }

  return (
    <main className="module">
      <ModuleHead
        kicker="工作台 / 会话栈"
        title="记录"
        sub={
          tab === 'run'
            ? '每次执行都留在对应的会话里。选择一条记录，回看它怎么发生、用到了什么。'
            : '每个会话拥有独立的上下文边界。回看快照，确认哪些信息被带进了这一轮任务。'
        }
        actions={
          <>
            <div className="segmented">
              <button className={tab === 'run' ? 'on' : ''} onClick={() => setTab('run')}>
                <Icon name="activity" size={12} />
                执行记录
              </button>
              <button className={tab === 'context' ? 'on' : ''} onClick={() => setTab('context')}>
                <Icon name="layers" size={12} />
                上下文快照
              </button>
            </div>
            <span className="count-badge">
              <i />
              {list.length} 条记录
            </span>
          </>
        }
      />
      <div className="module-body">
        <div className="records-layout">
          <div className="record-list">
            <div className="record-list-head">
              <strong>{tab === 'run' ? '执行记录' : '上下文快照'}</strong>
              <span>{list.length} 条</span>
            </div>
            <div className="record-list-body">
              {list.length === 0 && (
                <div className="sess-empty">
                  这里还没有记录
                  <br />
                  先在会话里完成一次执行
                </div>
              )}
              {list.map((s) => {
                const a = resolveAgentManifest(s.agentKey)
                const m = [...(messagesBySession[s.id] || [])].reverse().find((x) => x.role === 'assistant')
                const ctx = buildContext(messagesBySession[s.id] || [], s.workDir)
                return (
                  <button
                    key={s.id}
                    className={`record-card ${s.id === selectedId ? 'on' : ''}`}
                    onClick={() => setSelectedId(s.id)}
                  >
                    <div className="record-main">
                      <div className="record-title-row">
                        <span className="record-title">{s.title}</span>
                        <span className="record-day">{activity(s)}</span>
                      </div>
                      <div className="record-meta">
                        <span>{a.name}</span>
                        <i />
                        {tab === 'run' ? (
                          <>
                            <span>{m ? formatDuration(m.durationMs) : '—'}</span>
                            <i />
                            <span>{(m?.steps || []).length} 步</span>
                          </>
                        ) : (
                          <>
                            <span>
                              {kTokens(ctx.used)} / {kTokens(ctx.total)}
                            </span>
                            <i />
                            <span>独立上下文</span>
                          </>
                        )}
                      </div>
                      <div className="record-meta">
                        <span className={`record-state ${tab === 'context' ? 'running' : ''}`}>
                          <i />
                          {tab === 'run' ? (m?.status === 'error' ? '执行失败' : m?.status === 'running' ? '执行中' : '已完成') : '独立'}
                        </span>
                        <span>{fmtTime((m?.createdAt as number) || s.lastMessageAt)}</span>
                      </div>
                    </div>
                    <span className="record-arrow">
                      <Icon name="chevronRight" size={13} />
                    </span>
                  </button>
                )
              })}
            </div>
          </div>
          {selected ? (
            tab === 'run' ? (
              <div className="record-detail-card">
                {!assistant ? (
                  <div className="inspector-empty">这个会话还没有可回看的执行记录。</div>
                ) : (
                  <>
                    <div className="rd-top">
                      <div>
                        <div className="rd-title">{selected.title}</div>
                        <div className="rd-sub">
                          <span>{resolveAgentManifest(selected.agentKey).name}</span>
                          <i />
                          <span>{assistant.model || selected.model}</span>
                          <i />
                          <span>{fmtTime(assistant.createdAt)}</span>
                        </div>
                      </div>
                      <span className="rd-state">
                        <i />
                        {assistant.status === 'running'
                          ? '执行中'
                          : assistant.status === 'stopped'
                            ? '已停止'
                            : assistant.status === 'error'
                              ? '执行失败'
                              : '执行完成'}
                      </span>
                    </div>
                    <div className="rd-status-line">
                      <AgentAvatar
                        short={resolveAgentManifest(selected.agentKey).short}
                        gradient={resolveAgentManifest(selected.agentKey).gradient}
                        size={28}
                        radius={8}
                      />
                      <div>
                        <div className="rd-status-name">
                          {assistant.status === 'stopped' ? '本次执行已停止' : '结果已写入当前会话'}
                        </div>
                        <div className="rd-status-desc">{plainPreview(assistant.content)}</div>
                      </div>
                    </div>
                    <div className="rd-metrics">
                      <div className="rd-metric">
                        <b>{formatDuration(assistant.durationMs)}</b>
                        <span>耗时</span>
                      </div>
                      <div className="rd-metric">
                        <b>{(assistant.steps || []).length}</b>
                        <span>步骤</span>
                      </div>
                      <div className="rd-metric">
                        <b>{(assistant.steps || []).filter((s) => s.type === 'tool').length}</b>
                        <span>工具调用</span>
                      </div>
                      <div className="rd-metric">
                        <b>{kTokens(buildContext(messages, selected.workDir).used)}</b>
                        <span>上下文占用</span>
                      </div>
                    </div>
                    <div className="section-row">
                      <strong>执行路径</strong>
                      <span>{(assistant.steps || []).length} 步 · 点击查看细节</span>
                    </div>
                    <div className="rd-timeline">
                      {(assistant.steps || []).map((st, i) => (
                        <div
                          key={st.id}
                          className={`rd-step ${stepOpen === i ? 'selected' : ''}`}
                          onClick={() => setStepOpen(stepOpen === i ? null : i)}
                        >
                          <div className={`rd-step-icon ${st.type === 'tool' ? 'tool' : 'think'}`}>
                            <Icon name={st.type === 'tool' ? 'terminal' : 'sparkles'} size={12} />
                          </div>
                          <div className="rd-step-main">
                            <div className="rd-step-head">
                              <span className="rd-step-title">{st.title}</span>
                              <span className="rd-step-time">{st.durationMs ? formatDuration(st.durationMs) : ''}</span>
                            </div>
                            <div className="rd-step-desc">{st.detail}</div>
                            {stepOpen === i && st.detail ? <div className="rd-step-extra">{st.detail}</div> : null}
                          </div>
                        </div>
                      ))}
                    </div>
                    <div className="rd-actions">
                      <button
                        className="btn"
                        onClick={() => {
                          void navigator.clipboard?.writeText(assistant.content).then(
                            () => toast('已复制执行摘要'),
                            () => toast('复制失败')
                          )
                        }}
                      >
                        <Icon name="copy" size={12} />
                        复制摘要
                      </button>
                      <button
                        className="btn primary"
                        onClick={() => {
                          useSessionStore.getState().setActive(selected.id)
                          onNavigate('chat')
                        }}
                      >
                        <Icon name="chat" size={12} />
                        打开此会话
                      </button>
                    </div>
                  </>
                )}
              </div>
            ) : (
              <ContextDetail session={selected} messages={messages} onOpen={() => {
                useSessionStore.getState().setActive(selected.id)
                onNavigate('chat')
              }} />
            )
          ) : null}
        </div>
      </div>
    </main>
  )
}

function ContextDetail({
  session,
  messages,
  onOpen
}: {
  session: Session
  messages: Message[]
  onOpen: () => void
}): React.JSX.Element {
  const toast = useUiStore((s) => s.toast)
  const ctx = buildContext(messages, session.workDir)
  const snaps = [...messages]
    .reverse()
    .filter((m) => m.role === 'assistant')
    .slice(0, 4)
    .map((m) => ({
      id: m.id,
      title: m.status === 'success' ? '执行完成' : m.status === 'running' ? '执行中' : '执行记录',
      desc: plainPreview(m.content, 48),
      time: fmtTime(m.createdAt)
    }))
  return (
    <div className="ctx-detail">
      <div className="ctx-detail-card">
        <div className="ctx-detail-title">独立上下文</div>
        <div className="ctx-detail-sub">
          仅属于「{session.title}」· {resolveAgentManifest(session.agentKey).name} · 最后更新 {fmtTime(session.lastMessageAt)}
        </div>
        <div className="ctx-big-total">
          <strong>{kTokens(ctx.used)}</strong>
          <span>
            / {kTokens(ctx.total)} tokens · 占窗口 {Math.round((ctx.used / ctx.total) * 100)}%
          </span>
        </div>
        <div className="ctx-big-bar">
          {ctx.layers.map((l) => (
            <div
              key={l.name}
              className="stack-segment"
              style={{ width: `${((l.tokens / ctx.total) * 100).toFixed(2)}%`, background: l.color }}
            />
          ))}
        </div>
        <div className="ctx-big-legend">
          {ctx.layers.map((l) => (
            <span key={l.name}>
              <i style={{ background: l.color }} />
              {l.name}
              <b>{kTokens(l.tokens)}</b>
            </span>
          ))}
        </div>
        <div className="ctx-layers">
          {ctx.layers.map((l, i) => (
            <div className="ctx-layer-row" key={l.name}>
              <span className="ctx-layer-bar" style={{ background: l.color }} />
              <span className="layer-num">0{i + 1}</span>
              <div style={{ minWidth: 0 }}>
                <div className="ctx-layer-name">{l.name}</div>
                <div className="ctx-layer-desc">{l.desc}</div>
              </div>
              <div className="ctx-layer-size">
                <b>{kTokens(l.tokens)}</b>
                <span>{((l.tokens / ctx.total) * 100).toFixed(1)}% 窗口</span>
              </div>
            </div>
          ))}
        </div>
      </div>
      <aside className="ctx-side-card">
        <div className="ctx-side-title">上下文快照</div>
        <div className="ctx-side-sub">读写、压缩与手动保存都会留下边界，方便回看这一轮任务到底用了什么。</div>
        <div className="ctx-snap-list">
          {snaps.length === 0 && <div className="insp-empty-note">暂无快照</div>}
          {snaps.map((sn, i) => (
            <div className={`snap-row ${i === 0 ? 'now' : ''}`} key={sn.id}>
              <span className="snap-dot" />
              <div className="snap-main">
                <div className="snap-title">{sn.title}</div>
                <div className="snap-desc">{sn.desc}</div>
              </div>
              <span className="snap-time">{sn.time}</span>
            </div>
          ))}
        </div>
        <div className="ctx-side-policy">
          <Icon name="shield" size={13} />
          <span>
            <b>隔离状态：独立</b>
            <br />
            不读取其他会话的消息，也不会跨会话写入。
          </span>
        </div>
        <div className="ctx-side-actions">
          <button className="btn" onClick={() => toast('已保留当前会话的决策与待办，压缩将在下次请求时生效')}>
            <Icon name="layers" size={12} />
            压缩上下文
          </button>
          <button className="btn primary" onClick={onOpen}>
            <Icon name="chat" size={12} />
            打开此会话
          </button>
        </div>
      </aside>
    </div>
  )
}
