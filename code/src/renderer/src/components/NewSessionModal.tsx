import { useEffect, useMemo, useRef, useState } from 'react'
import { AGENTS, AGENT_KEYS } from '@shared/agents'
import { customModelsForAgent, resolveNewSessionModel } from '@shared/models'
import { resolvePresetModel } from '@shared/model-presets'
import type { AgentKey } from '@shared/types'
import { IPC } from '@shared/ipc'
import { call } from '../api'
import { useAgentStore } from '../stores/agent.store'
import { useSessionStore } from '../stores/session.store'
import { useSettingsStore } from '../stores/settings.store'
import { useUiStore } from '../stores/ui.store'
import { AgentAvatar, Icon } from './icons'

function shortModel(model: string): string {
  const idx = model.indexOf('/')
  return idx >= 0 ? model.slice(idx + 1) : model
}

export function NewSessionModal({ initialAgentKey }: { initialAgentKey?: AgentKey }): React.JSX.Element {
  const statuses = useAgentStore((s) => s.statuses)
  const settings = useSettingsStore((s) => s.settings)
  const applyChanged = useSessionStore((s) => s.applyChanged)
  const setActive = useSessionStore((s) => s.setActive)
  const closeModal = useUiStore((s) => s.closeModal)
  const toast = useUiStore((s) => s.toast)

  const firstOnline = AGENT_KEYS.find((k) => statuses[k]?.online)
  const initial =
    (initialAgentKey && statuses[initialAgentKey]?.online ? initialAgentKey : undefined) ||
    (settings?.preferredNewSessionEngine && statuses[settings.preferredNewSessionEngine]?.online
      ? settings.preferredNewSessionEngine
      : undefined) ||
    firstOnline ||
    initialAgentKey ||
    'deveco'

  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<AgentKey>(initial)
  const [title, setTitle] = useState('')
  const [model, setModel] = useState('')
  const [workDir, setWorkDir] = useState('')
  const [independent, setIndependent] = useState(settings?.independentContextDefault !== false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const titleRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    titleRef.current?.focus()
  }, [])

  const agent = AGENTS[selected]
  const inherit = settings?.engineModelInherit?.[selected] !== false
  const customList = customModelsForAgent(settings?.customModels, selected)
  const modelOptions = useMemo(() => {
    const list = [...new Set([...agent.models, ...customList.map((c) => c.modelId)])]
    return list.map((m) => ({
      value: m,
      label: customList.find((c) => c.modelId === m)?.name || resolvePresetModel(selected, m)?.label || m
    }))
  }, [agent.models, customList])
  const defaultModel = settings ? resolveNewSessionModel(settings, selected) : agent.defaultModel

  useEffect(() => {
    setModel(inherit ? defaultModel : '')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, inherit, defaultModel])
  const selectedPreset = resolvePresetModel(selected, model)

  const keys = useMemo(() => {
    const q = query.trim().toLowerCase()
    return AGENT_KEYS.filter((key) => {
      const a = AGENTS[key]
      if (!q) return true
      return [a.name, a.description, key, ...a.models].some((v) => String(v).toLowerCase().includes(q))
    })
  }, [query])

  const create = async (): Promise<void> => {
    if (busy) return
    if (!statuses[selected]?.online) {
      setError('该引擎当前不可用，请先在引擎库完成检测或安装')
      return
    }
    if (!title.trim()) {
      setError('请填写会话标题')
      titleRef.current?.focus()
      return
    }
    if (!model) {
      setError('请选择默认模型')
      return
    }
    setBusy(true)
    setError('')
    try {
      const ns = await call<Parameters<typeof applyChanged>[0]>(IPC.sessionCreate, {
        agentKey: selected,
        title: title.trim(),
        model,
        workDir: workDir.trim() || undefined
      })
      applyChanged(ns)
      setActive(ns.id)
      closeModal()
      toast(`已创建 ${agent.name} 会话`)
    } catch (e) {
      setError(e instanceof Error ? e.message : '创建失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="modal-layer" onMouseDown={(e) => e.target === e.currentTarget && closeModal()}>
      <div className="modal-card new-session-modal" role="dialog" aria-modal="true" aria-labelledby="nsTitleModal">
        <div className="modal-head">
          <span className="modal-kicker">
            <Icon name="plus" size={16} />
          </span>
          <div>
            <div className="modal-title" id="nsTitleModal">
              新建会话
            </div>
            <div className="modal-sub">选一个引擎，为它开一条独立的工作栈。</div>
          </div>
          <button className="icon-btn" onClick={closeModal} aria-label="关闭">
            <Icon name="close" size={16} />
          </button>
        </div>
        <div className="ns-body">
          <div className="ns-main">
            <div className="ns-search">
              <Icon name="search" size={14} />
              <input
                placeholder="搜索引擎，例如 Claude / 本地应用"
                autoComplete="off"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
            <div className="ns-section-line">
              <strong>选择 Agent 引擎</strong>
              <span>{AGENT_KEYS.length} 个已安装</span>
            </div>
            <div className="ns-grid">
              {keys.map((key) => {
                const a = AGENTS[key]
                const online = !!statuses[key]?.online
                return (
                  <button
                    key={key}
                    className={`agent-card ${selected === key ? 'selected' : ''} ${online ? '' : 'offline'}`}
                    data-agent={key}
                    disabled={!online}
                    onClick={() => online && setSelected(key)}
                  >
                    <span className="agent-card-top">
                      <AgentAvatar short={a.short} gradient={a.gradient} size={27} radius={8} />
                      <span>
                        <span className="agent-card-name">{a.name}</span>
                        <span className="agent-card-status">
                          <i />
                          {online ? '在线' : '需登录'}
                        </span>
                      </span>
                      <span className="agent-card-check">
                        <Icon name="check" size={9} />
                      </span>
                    </span>
                    <span className="agent-card-desc">{online ? a.description : '未安装或未通过检测，请先在引擎库中安装'}</span>
                    <span className="agent-card-foot">
                      <span>{a.models.length} 个模型</span>
                      <span>{a.bundleBin || a.simulatedOnly ? '本地应用' : 'CLI'}</span>
                    </span>
                  </button>
                )
              })}
            </div>
          </div>
          <aside className="ns-side">
            <div className="field">
              <div className="field-label">
                会话标题
                <small>{title.length}/60</small>
              </div>
              <input
                ref={titleRef}
                className={`input ${error === '请填写会话标题' ? 'error' : ''}`}
                maxLength={60}
                placeholder="例如：多引擎接入方案评审"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
              {error === '请填写会话标题' ? (
                <div className="field-error">
                  <Icon name="info" size={11} />
                  {error}
                </div>
              ) : null}
            </div>
            <div className="field">
              <div className="selected-agent-box">
                <AgentAvatar short={agent.short} gradient={agent.gradient} size={32} radius={9} />
                <div style={{ minWidth: 0 }}>
                  <div className="selected-agent-name">{agent.name}</div>
                  <div className="selected-agent-desc">{agent.description}</div>
                </div>
              </div>
            </div>
            <div className="field">
              <div className="field-label">
                默认模型
                <small>{inherit ? '自动继承引擎默认' : '创建前需选择'}</small>
              </div>
              <select
                className={`input ${error === '请选择默认模型' ? 'error' : ''}`}
                value={model}
                onChange={(e) => setModel(e.target.value)}
              >
                <option value="">请选择一个模型</option>
                {modelOptions.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                    {o.value === defaultModel ? '（默认）' : ''}
                  </option>
                ))}
              </select>
              {error === '请选择默认模型' ? (
                <div className="field-error">
                  <Icon name="info" size={11} />
                  {error}
                </div>
              ) : null}
              <div className="ns-model-info">
                {selectedPreset
                  ? `${selectedPreset.provider} · ${selectedPreset.quotaNote}；额度用尽时会明确提示，不会切到模拟回复。`
                  : '默认模型来自「模型」页的引擎配置；创建后仍可在本会话内切换。'}
              </div>
            </div>
            <div className="field">
              <div className="switch-row">
                <div className="switch-main">
                  <div className="switch-title">独立上下文</div>
                  <div className="switch-desc">与其他会话隔离保存消息、上下文与执行记录。</div>
                </div>
                <label className="switch">
                  <input type="checkbox" checked={independent} onChange={(e) => setIndependent(e.target.checked)} />
                  <span />
                </label>
              </div>
            </div>
            <div className="field">
              <div className="field-label">
                工作目录
                <small>可选</small>
              </div>
              <input
                className="input"
                placeholder="例如：C:/projects/my-app"
                value={workDir}
                onChange={(e) => setWorkDir(e.target.value)}
              />
            </div>
            <div className="ns-side-foot">
              <button className="btn" onClick={closeModal}>
                取消
              </button>
              <button className="btn coral" disabled={busy} onClick={() => void create()}>
                <Icon name="plus" size={13} />
                {busy ? '创建中…' : '创建会话'}
              </button>
            </div>
            <div className="ns-note">
              <Icon name="lock" size={11} /> 创建后，这个会话只拥有自己的上下文与执行记录；其他会话不会读取它。
            </div>
          </aside>
        </div>
      </div>
    </div>
  )
}
