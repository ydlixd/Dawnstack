import { useMemo, useState } from 'react'
import { AGENTS, AGENT_KEYS } from '@shared/agents'
import { resolveNewSessionModel } from '@shared/models'
import type { AgentKey, AgentStatus, Settings } from '@shared/types'
import { IPC } from '@shared/ipc'
import { call } from '../api'
import { useAgentStore } from '../stores/agent.store'
import { useSettingsStore } from '../stores/settings.store'
import { useUiStore } from '../stores/ui.store'
import { AgentAvatar, Icon } from '../components/icons'
import { ModuleHead } from '../components/ModuleHead'

function kindOf(key: AgentKey): string {
  const a = AGENTS[key]
  return a.bundleBin || a.simulatedOnly ? '本地应用' : 'CLI'
}

export function EnginesPage({ onNavigate }: { onNavigate: (nav: 'models' | 'chat') => void }): React.JSX.Element {
  const statuses = useAgentStore((s) => s.statuses)
  const setStatus = useAgentStore((s) => s.setStatus)
  const settings = useSettingsStore((s) => s.settings)
  const setSettings = useSettingsStore((s) => s.setSettings)
  const toast = useUiStore((s) => s.toast)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<'all' | 'CLI' | '本地应用'>('all')
  const [detecting, setDetecting] = useState(false)
  const [detail, setDetail] = useState<AgentKey | null>(null)

  const keys = useMemo(() => {
    const q = query.trim().toLowerCase()
    return AGENT_KEYS.filter((key) => {
      const a = AGENTS[key]
      if (filter !== 'all' && kindOf(key) !== filter) return false
      if (!q) return true
      return [a.name, a.description, key, ...a.models].some((v) => String(v).toLowerCase().includes(q))
    })
  }, [query, filter])

  const online = AGENT_KEYS.filter((k) => statuses[k]?.online).length
  const modelCount = AGENT_KEYS.reduce((sum, k) => sum + AGENTS[k].models.length, 0)
  const localCount = AGENT_KEYS.filter((k) => kindOf(k) === '本地应用').length
  const preferred = settings?.preferredNewSessionEngine
  const detailDefault = detail ? (settings ? resolveNewSessionModel(settings, detail) : AGENTS[detail].defaultModel) : ''

  const preferredAction = async (key: AgentKey): Promise<void> => {
    try {
      const saved = await call<Settings>(IPC.settingsSet, { preferredNewSessionEngine: key })
      if (saved) setSettings(saved)
      toast(`已将 ${AGENTS[key].name} 设为新建会话首选`)
    } catch (e) {
      toast(e instanceof Error ? e.message : '保存失败')
    }
  }

  const detectAll = async (): Promise<void> => {
    if (detecting) return
    setDetecting(true)
    try {
      const list = await call<AgentStatus[]>(IPC.agentHealthCheck, {})
      list.forEach(setStatus)
      toast('引擎检测完成')
    } catch (e) {
      toast(e instanceof Error ? e.message : '检测失败')
    } finally {
      setDetecting(false)
    }
  }

  return (
    <main className={`module ${detecting ? 'scanning' : ''}`}>
      <ModuleHead
        kicker="工作台 / 引擎库"
        title="引擎库"
        sub="已安装的 Agent 引擎与本地启动器。选一个引擎，为它开一条独立的会话。"
        actions={
          <>
            <span className="count-badge">
              <i />
              预置 {AGENT_KEYS.length} 个引擎
            </span>
            <button className="btn primary" disabled={detecting} onClick={() => void detectAll()}>
              {detecting ? (
                <>
                  <span className="spinner" />
                  检测中…
                </>
              ) : (
                <>
                  <Icon name="scan" size={13} />
                  检测全部
                </>
              )}
            </button>
          </>
        }
      />
      <div className="module-body">
        <div className="engine-stats">
          <div className="engine-stat">
            <b>{online}</b>
            <span>个在线</span>
          </div>
          <span className="engine-stat-div" />
          <div className="engine-stat">
            <b>{AGENT_KEYS.length - online}</b>
            <span>个需登录</span>
          </div>
          <span className="engine-stat-div" />
          <div className="engine-stat">
            <b>{modelCount}</b>
            <span>个可用模型</span>
          </div>
          <span className="engine-stat-div" />
          <div className="engine-stat">
            <b>{localCount}</b>
            <span>个本地应用</span>
          </div>
          <span className="engine-stat-note">状态来自本机环境检测 · 路径为默认安装位置</span>
        </div>
        <div className="engine-toolbar">
          <div className="engine-search">
            <Icon name="search" size={14} />
            <input
              placeholder="搜索引擎名称、描述或模型"
              autoComplete="off"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          {(['all', 'CLI', '本地应用'] as const).map((f) => (
            <button key={f} className={`chip ${filter === f ? 'on' : ''}`} onClick={() => setFilter(f)}>
              {f === 'all' ? '全部' : f}
            </button>
          ))}
        </div>
        {keys.length === 0 ? (
          <div className="empty-grid">没有匹配的引擎，试试更短的关键词。</div>
        ) : (
          <div className="engine-grid">
            {keys.map((key) => {
              const a = AGENTS[key]
              const st = statuses[key]
              const isOnline = !!st?.online
              return (
                <button
                  key={key}
                  className={`engine-card ${preferred === key ? 'preferred' : ''}`}
                  onClick={() => setDetail(key)}
                >
                  {preferred === key ? (
                    <span className="engine-pref" title="新建会话首选">
                      <Icon name="check" size={11} />
                    </span>
                  ) : null}
                  <span className="engine-card-top">
                    <AgentAvatar short={a.short} gradient={a.gradient} size={35} radius={10} />
                    <span>
                      <span className="engine-card-name">{a.name}</span>
                      <span className="engine-card-kind">
                        {kindOf(key)} · NDJSON
                      </span>
                    </span>
                  </span>
                  <span className="engine-card-desc">{a.description}</span>
                  <span className="engine-card-foot">
                    <b>{a.models.length} 个模型</b>
                    <span className={`engine-foot-status ${isOnline ? '' : 'offline'}`}>
                      <i />
                      {isOnline ? '在线' : '需登录'}
                    </span>
                  </span>
                </button>
              )
            })}
          </div>
        )}
      </div>

      {detail ? (
        <div className="modal-layer" onMouseDown={(e) => e.target === e.currentTarget && setDetail(null)}>
          <div className="modal-card engine-modal" role="dialog" aria-modal="true">
            <div className="modal-head">
              <span className="modal-kicker">
                <Icon name="engines" size={16} />
              </span>
              <div>
                <div className="modal-title">{AGENTS[detail].name}</div>
                <div className="modal-sub">
                  引擎详情 · {kindOf(detail)} · NDJSON
                </div>
              </div>
              <button className="icon-btn" onClick={() => setDetail(null)}>
                <Icon name="close" size={16} />
              </button>
            </div>
            <div className="engine-modal-body">
              <div className="engine-modal-top">
                <AgentAvatar short={AGENTS[detail].short} gradient={AGENTS[detail].gradient} size={46} radius={13} />
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="engine-modal-name">{AGENTS[detail].name}</div>
                  <div className="engine-modal-desc">{AGENTS[detail].description}</div>
                </div>
                <span className={`online-pill ${statuses[detail]?.online ? '' : 'offline'}`}>
                  <i />
                  {statuses[detail]?.online ? '在线' : '需登录'}
                </span>
              </div>
              <div className="engine-modal-stats">
                <div>
                  <b>{AGENTS[detail].models.length}</b>
                  <span>个模型</span>
                </div>
                <div>
                  <b>{AGENTS[detail].simulatedOnly || AGENTS[detail].bundleBin ? '本地应用' : 'CLI'}</b>
                  <span>接入类型</span>
                </div>
                <div>
                  <b>{detailDefault}</b>
                  <span>默认模型</span>
                </div>
              </div>
              <div className="engine-model-list">
                {AGENTS[detail].models.map((m) => (
                  <div className="engine-model-row" key={m}>
                    <span className="engine-model-name">{m}</span>
                    {m === detailDefault ? <span className="model-badge recommend">当前默认</span> : null}
                  </div>
                ))}
              </div>
              <div className="engine-modal-path">
                <Icon name="terminal" size={13} />
                <span>{AGENTS[detail].command}</span>
              </div>
              <div className="engine-modal-actions">
                <button className="btn" onClick={() => void preferredAction(detail)}>
                  <Icon name="pin" size={12} />
                  设为新建会话首选
                </button>
                <button
                  className="btn primary"
                  onClick={() => {
                    try {
                      sessionStorage.setItem('dawnstack.modelsTab', 'default')
                      sessionStorage.setItem('dawnstack.modelsFocusEngine', detail)
                    } catch {
                      // ignore
                    }
                    setDetail(null)
                    onNavigate('models')
                  }}
                >
                  <Icon name="models" size={12} />
                  配置默认模型
                </button>
                <button
                  className="btn coral"
                  onClick={() => {
                    setDetail(null)
                    onNavigate('chat')
                    useUiStore.getState().openModal({ kind: 'newSession', agentKey: detail })
                  }}
                >
                  <Icon name="plus" size={12} />
                  用它新建会话
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </main>
  )
}
