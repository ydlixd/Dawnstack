import { useMemo, useState } from 'react'
import { AGENTS } from '@shared/agents'
import { formatDuration } from '@shared/format'
import { IPC } from '@shared/ipc'
import { useChatStore } from '../stores/chat.store'
import { useSessionStore } from '../stores/session.store'
import { useUiStore } from '../stores/ui.store'
import { buildContext, kTokens } from '../lib/context'
import { AgentAvatar, Icon } from './icons'

function fmtTime(ts: number): string {
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export function Inspector(): React.JSX.Element | null {
  const session = useSessionStore((s) => s.sessions.find((x) => x.id === s.activeId))
  const messages = useChatStore((s) => (session ? s.messagesBySession[session.id] : undefined)) || []
  const running = useChatStore((s) => (session ? !!s.runningBySession[session.id] : false))
  const [tab, setTab] = useState<'context' | 'run'>('context')
  const [stepOpen, setStepOpen] = useState<number | null>(null)
  const [ctxModal, setCtxModal] = useState(false)
  const setNav = useUiStore((s) => s.setNav)
  const toast = useUiStore((s) => s.toast)
  const assistant = useMemo(() => [...messages].reverse().find((m) => m.role === 'assistant'), [messages])
  const ctx = useMemo(() => buildContext(messages, session?.workDir), [messages, session?.workDir])
  if (!session) return null
  const agent = AGENTS[session.agentKey]
  const steps = assistant?.steps || []
  const snapshots = [...messages]
    .reverse()
    .filter((m) => m.role === 'assistant')
    .slice(0, 3)
    .map((m) => ({
      id: m.id,
      title: m.status === 'success' ? '执行完成' : m.status === 'running' ? '执行中' : '执行记录',
      desc: m.content.replace(/[#*`>_]/g, '').replace(/\s+/g, ' ').slice(0, 48) || '等待进一步执行',
      time: fmtTime(m.createdAt)
    }))

  const compact = (): void => {
    setCtxModal(false)
    toast('已保留当前会话的决策与待办，上下文压缩将在下次请求时生效')
  }

  const renderContext = (): React.JSX.Element => (
    <>
      <section className="stack-card">
        <div className="stack-top">
          <Icon name="layers" size={12} />
          会话上下文
          <span className="stack-lock">隔离</span>
        </div>
        <div className="stack-number">
          <strong>{kTokens(ctx.used)}</strong>
          <span>/ {kTokens(ctx.total)} tokens</span>
        </div>
        <div className="stack-window">
          {ctx.layers.map((l) => (
            <div
              key={l.name}
              className="stack-segment"
              style={{ width: `${Math.min(100, (l.tokens / ctx.total) * 100).toFixed(2)}%`, background: l.color }}
            />
          ))}
        </div>
        <div className="stack-legend">
          {ctx.layers.slice(0, 4).map((l) => (
            <span key={l.name}>
              <i style={{ background: l.color }} />
              {l.name}
              <b>{kTokens(l.tokens)}</b>
            </span>
          ))}
        </div>
      </section>
      <div className="insp-card">
        <div className="insp-card-title">
          上下文来源<small>{ctx.layers.length} 层</small>
        </div>
        {ctx.layers.map((l) => (
          <div className="source-row" key={l.name}>
            <span className="source-ico">
              <Icon name={l.icon} size={12} />
            </span>
            <div className="source-main">
              <div className="source-name">{l.name}</div>
              <div className="source-desc">{l.desc}</div>
            </div>
            <span className="source-token">{kTokens(l.tokens)}</span>
          </div>
        ))}
      </div>
      <div className="insp-card">
        <div className="insp-card-title">
          最近快照<small>用于回溯</small>
        </div>
        {snapshots.length === 0 && (
          <div className="insp-empty-note">尚未产生快照。发送第一条消息后，系统会记录当前上下文。</div>
        )}
        {snapshots.map((sn, i) => (
          <div className={`snap-row ${i === 0 ? 'now' : ''}`} key={sn.id}>
            <span className="snap-dot" />
            <div className="snap-main">
              <div className="snap-title">{sn.title}</div>
              <div className="snap-desc">{sn.desc}</div>
            </div>
            <span className="snap-time">{sn.time}</span>
          </div>
        ))}
        <div className="insp-actions">
          <button className="btn small grow" onClick={compact}>
            <Icon name="layers" size={12} />
            压缩上下文
          </button>
          <button className="btn small grow" onClick={() => setCtxModal(true)}>
            <Icon name="external" size={12} />
            查看全部
          </button>
        </div>
      </div>
      <div className="isolation-box">
        <Icon name="shield" size={14} />
        <div>
          <b>只属于当前会话</b>
          不读取其他会话的消息，也不会把本轮上下文写入其他工作栈。
        </div>
      </div>
      {ctxModal && (
        <div className="modal-layer" onMouseDown={(e) => e.target === e.currentTarget && setCtxModal(false)}>
          <div className="modal-card context-modal" role="dialog" aria-modal="true">
            <div className="modal-head">
              <span className="modal-kicker">
                <Icon name="layers" size={16} />
              </span>
              <div>
                <div className="modal-title">完整上下文</div>
                <div className="modal-sub">
                  {session.title} · 独立隔离 · 最近更新 {fmtTime(session.lastMessageAt)}
                </div>
              </div>
              <button className="icon-btn" onClick={() => setCtxModal(false)}>
                <Icon name="close" size={16} />
              </button>
            </div>
            <div className="ctx-modal-body">
              <div>
                <div className="ctx-total-line">
                  <strong>
                    {kTokens(ctx.used)}{' '}
                    <span style={{ fontSize: 12.5, color: 'var(--muted)', fontWeight: 400 }}>
                      / {kTokens(ctx.total)} tokens
                    </span>
                  </strong>
                  <span>占窗口 {Math.round((ctx.used / ctx.total) * 100)}%</span>
                </div>
                <div className="ctx-modal-bar">
                  {ctx.layers.map((l) => (
                    <div
                      key={l.name}
                      className="stack-segment"
                      style={{ width: `${Math.min(100, (l.tokens / ctx.total) * 100).toFixed(2)}%`, background: l.color }}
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
                <div className="layer-accordion">
                  {ctx.layers.map((l, i) => (
                    <div className="layer-item" key={l.name}>
                      <div className="layer-head">
                        <span className="layer-num">0{i + 1}</span>
                        <span className="layer-color" style={{ background: l.color }} />
                        <span className="layer-main">
                          <span className="layer-title">{l.name}</span>
                          <span className="layer-desc">{l.desc}</span>
                        </span>
                        <span className="layer-token">{kTokens(l.tokens)}</span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
              <div className="snapshot-panel">
                <div className="snapshot-title">会话栈快照</div>
                <div className="snapshot-box">
                  {snapshots.length === 0 && <div className="insp-empty-note">暂无快照</div>}
                  {snapshots.map((sn, i) => (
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
                    隔离状态：独立
                    <br />
                    只读取当前会话的消息与附件。
                  </span>
                </div>
                <div className="snap-actions">
                  <button className="btn full" onClick={compact}>
                    <Icon name="layers" size={12} />
                    压缩上下文
                  </button>
                  <button
                    className="btn full"
                    onClick={() => {
                      setCtxModal(false)
                      toast('已为当前会话创建上下文快照')
                    }}
                  >
                    <Icon name="file" size={12} />
                    新建快照
                  </button>
                  <button className="btn full" onClick={() => setCtxModal(false)}>
                    关闭
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  )

  const renderRun = (): React.JSX.Element => {
    if (!assistant && !running) {
      return (
        <div className="inspector-empty">
          <Icon name="activity" size={28} />
          <br />
          这个会话还没有执行记录。
          <br />
          发送第一条消息后，步骤与产物会留在这里。
        </div>
      )
    }
    const status = running ? 'running' : assistant?.status || 'success'
    const statusLabel = running ? '正在执行' : status === 'stopped' ? '已停止' : status === 'error' ? '执行失败' : '执行完成'
    return (
      <>
        <div className="run-summary-card">
          <div className="run-summary-top">
            <div>
              <div className={`run-status ${running ? 'running' : status !== 'success' ? 'failed' : ''}`}>
                <i />
                {statusLabel}
              </div>
              <div style={{ marginTop: 8, fontSize: 12.5, fontWeight: 650 }}>{running ? '正在执行' : '最近一次执行'}</div>
            </div>
            <span className="run-date">{running ? 'NOW' : assistant ? fmtTime(assistant.createdAt) : ''}</span>
          </div>
          <div className="run-metrics">
            <div className="run-metric">
              <b>{steps.length}</b>
              <span>步骤</span>
            </div>
            <div className="run-metric">
              <b>{steps.filter((s) => s.type === 'tool').length}</b>
              <span>工具调用</span>
            </div>
            <div className="run-metric">
              <b>{assistant ? Math.round((assistant.durationMs || 0) / 1000) : 0}</b>
              <span>秒</span>
            </div>
          </div>
        </div>
        <div className="insp-card">
          <div className="insp-card-title">
            执行路径<small>{running ? '持续写入' : '点击步骤查看详情'}</small>
          </div>
          <div className="run-timeline">
            {steps.length === 0 && (
              <div className="run-step">
                <div className="run-step-icon think">
                  <Icon name="clock" size={11} />
                </div>
                <div className="run-step-main">
                  <div className="run-step-title">准备执行</div>
                  <div className="run-step-meta">读取会话配置中</div>
                </div>
              </div>
            )}
            {steps.map((st, i) => (
              <div className="run-step" key={st.id} onClick={() => setStepOpen(stepOpen === i ? null : i)}>
                <div className={`run-step-icon ${st.type === 'tool' ? 'tool' : 'think'}`}>
                  <Icon name={st.type === 'tool' ? 'terminal' : 'clock'} size={11} />
                </div>
                <div className="run-step-main">
                  <div className="run-step-title">{st.title}</div>
                  <div className="run-step-meta">
                    {st.type === 'tool' ? '工具调用' : '思考'}
                    {st.durationMs ? ` · ${formatDuration(st.durationMs)}` : ''}
                  </div>
                  {stepOpen === i && <div className="run-step-detail">{st.detail}</div>}
                </div>
              </div>
            ))}
          </div>
        </div>
        <div className="insp-actions">
          <button
            className="btn small grow"
            onClick={() => {
              setNav('records')
            }}
          >
            <Icon name="records" size={12} />
            完整记录
          </button>
          <button
            className="btn small grow"
            onClick={() => {
              const text = assistant?.content || ''
              void navigator.clipboard?.writeText(text).then(
                () => toast('已复制执行摘要'),
                () => toast('复制失败')
              )
            }}
          >
            <Icon name="copy" size={12} />
            复制摘要
          </button>
        </div>
      </>
    )
  }

  return (
    <aside className="inspector">
      <div className="insp-head">
        <span className="insp-title">会话栈</span>
        <span className="insp-badge">
          <Icon name="lock" size={10} />
          独立
        </span>
        <button className="icon-btn" title="收起会话栈" onClick={() => useUiStore.getState().setInspectorOpen(false)}>
          <Icon name="close" size={15} />
        </button>
      </div>
      <div className="insp-tabs">
        <button className={tab === 'context' ? 'on' : ''} onClick={() => setTab('context')}>
          <Icon name="layers" size={12} />
          上下文
        </button>
        <button className={tab === 'run' ? 'on' : ''} onClick={() => setTab('run')}>
          <Icon name="activity" size={12} />
          执行记录{steps.length ? ` · ${steps.length}` : ''}
        </button>
      </div>
      <div className="insp-body">{tab === 'context' ? renderContext() : renderRun()}</div>
    </aside>
  )
}
