import { useEffect, useMemo, useState } from 'react'
import { AGENTS, AGENT_KEYS } from '@shared/agents'
import { ENGINE_PRESET_INFO, presetModelsFor } from '@shared/model-presets'
import { customModelsForAgent, resolveNewSessionModel } from '@shared/models'
import type { AgentKey, Settings } from '@shared/types'
import { IPC } from '@shared/ipc'
import { call } from '../api'
import { useSettingsStore } from '../stores/settings.store'
import { useUiStore } from '../stores/ui.store'
import { AgentAvatar, Icon } from '../components/icons'
import { ModuleHead } from '../components/ModuleHead'
import { CustomModelsTab } from '../components/CustomModelsTab'
import { ModelsTabs, type ModelsTabKey } from '../components/ModelsTabs'

function shortModel(model: string): string {
  const idx = model.indexOf('/')
  return idx >= 0 ? model.slice(idx + 1) : model
}

interface Draft {
  model: string
  inherit: boolean
  fallback: string
}

interface ModelsEntry {
  tab: ModelsTabKey
  focusedEngine: AgentKey | null
}

/** 读取进入「模型」页时的一次性上下文：来自设置的自定义页签，或来自引擎页的「配置默认模型」目标引擎。 */
function readModelsEntry(): ModelsEntry {
  let tab: ModelsTabKey = 'default'
  let focusedEngine: AgentKey | null = null
  try {
    if (sessionStorage.getItem('dawnstack.modelsTab') === 'custom') tab = 'custom'
    const focus = sessionStorage.getItem('dawnstack.modelsFocusEngine') || ''
    if ((AGENT_KEYS as string[]).includes(focus)) {
      focusedEngine = focus as AgentKey
      tab = 'default'
    }
  } catch {
    // ignore
  }
  return { tab, focusedEngine }
}

export function ModelsPage(): React.JSX.Element {
  const settings = useSettingsStore((s) => s.settings)
  const setSettings = useSettingsStore((s) => s.setSettings)
  const toast = useUiStore((s) => s.toast)
  const [entry] = useState<ModelsEntry>(readModelsEntry)
  const [tab, setTab] = useState<ModelsTabKey>(entry.tab)
  const [engine, setEngine] = useState<AgentKey>(() => entry.focusedEngine || settings?.preferredNewSessionEngine || 'deveco')
  const [focusedEngine, setFocusedEngine] = useState<AgentKey | null>(entry.focusedEngine)
  const [draft, setDraft] = useState<Draft>({ model: '', inherit: true, fallback: '' })
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    try {
      sessionStorage.removeItem('dawnstack.modelsFocusEngine')
    } catch {
      // ignore
    }
  }, [])

  useEffect(() => {
    const onTabRequest = (e: Event): void => {
      const requested = (e as CustomEvent<string>).detail
      if (requested === 'default' || requested === 'custom') changeTab(requested)
    }
    window.addEventListener('dawnstack:models-tab', onTabRequest)
    return () => window.removeEventListener('dawnstack:models-tab', onTabRequest)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const changeTab = (next: ModelsTabKey): void => {
    setTab(next)
    try {
      sessionStorage.setItem('dawnstack.modelsTab', next)
    } catch {
      // ignore
    }
  }

  const agent = AGENTS[engine]
  const enginePreset = ENGINE_PRESET_INFO[engine]
  const presetList = useMemo(() => presetModelsFor(engine), [engine])
  const customModels = settings?.customModels || []
  const availableCustom = useMemo(() => customModelsForAgent(customModels, engine), [customModels, engine])
  const base = useMemo<Draft>(() => {
    if (!settings) return { model: agent.defaultModel, inherit: true, fallback: '' }
    return {
      model: resolveNewSessionModel(settings, engine) || agent.defaultModel,
      inherit: settings.engineModelInherit?.[engine] !== false,
      fallback: settings.engineFallbackModels?.[engine] || ''
    }
  }, [agent, engine, settings])

  useEffect(() => {
    setDraft(base)
  }, [base])

  const dirty = draft.model !== base.model || draft.inherit !== base.inherit || draft.fallback !== base.fallback
  const explicitDefault = String(settings?.engineDefaultModels?.[engine] || '').trim()
  // 旧配置里可能存在不属于该引擎 / 已不存在 / 未启用的无效默认值：resolveNewSessionModel 会忽略它并回退到引擎推荐。
  // 只有实际生效的保存值才显示为「自定义默认」，避免界面把回退后的推荐模型误标成自定义。
  const hasExplicitDefault = Boolean(explicitDefault) && explicitDefault === base.model

  const save = async (): Promise<void> => {
    if (!settings || saving) return
    setSaving(true)
    try {
      const saved = await call<Settings>(IPC.settingsSet, {
        engineDefaultModels: { ...(settings.engineDefaultModels || {}), [engine]: draft.model },
        engineModelInherit: { ...(settings.engineModelInherit || {}), [engine]: draft.inherit },
        engineFallbackModels: { ...(settings.engineFallbackModels || {}), [engine]: draft.fallback }
      })
      setSettings(saved)
      toast(`已保存 ${agent.name} 的默认模型：${draft.model}`)
    } catch (e) {
      toast(e instanceof Error ? e.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  const cancelDefault = async (): Promise<void> => {
    if (!settings || saving || !hasExplicitDefault) return
    setSaving(true)
    try {
      const nextDefaults = { ...(settings.engineDefaultModels || {}) }
      delete nextDefaults[engine]
      const saved = await call<Settings>(IPC.settingsSet, { engineDefaultModels: nextDefaults })
      setSettings(saved)
      toast(`已取消 ${agent.name} 的自定义默认模型，恢复使用引擎推荐模型`)
    } catch (e) {
      toast(e instanceof Error ? e.message : '取消默认失败')
    } finally {
      setSaving(false)
    }
  }

  if (tab === 'custom') {
    return (
      <main className="module">
        <CustomModelsTab tab={tab} customCount={customModels.length} onTabChange={changeTab} />
      </main>
    )
  }

  return (
    <main className="module">
      <ModuleHead
        kicker="工作台 / 模型"
        title="模型"
        sub={
          focusedEngine
            ? `配置「${agent.name}」的默认模型：仅显示该引擎可用的已启用模型，每个引擎只能设置一个默认。`
            : '默认模型按引擎分别记忆：它只影响之后新建的会话，不会改写已有会话的模型。'
        }
        actions={
          <span className="count-badge">
            <i />
            {AGENT_KEYS.length} 个引擎 · 配置独立
          </span>
        }
      />
      <div className="models-body mh-body">
        <ModelsTabs tab={tab} customCount={customModels.length} onChange={changeTab} />
        <div className="model-banner">
          <span className="banner-icon">
            <Icon name="models" size={17} />
          </span>
          <div>
            <strong>每个引擎都已预置自己对应的主流大模型。</strong>
            <span>
              未单独配置时直接使用该引擎的推荐模型；预置模型由本机模型网关统一提供，无需先登录各引擎 CLI。网关不可用时会回退到对应 CLI 的登录或 API Key 配置；额度用尽或触发限流时会明确报错，不会用模拟回复冒充结果。
            </span>
          </div>
          <span className="banner-coral">DEFAULT / ENGINE</span>
        </div>
        {focusedEngine ? (
          <div className="mh-focus-bar">
            <div className="mh-focus-main">
              <AgentAvatar short={agent.short} gradient={agent.gradient} size={30} radius={9} />
              <div>
                <div className="mh-focus-title">{agent.name} · 配置默认模型</div>
                <div className="mh-focus-sub">
                  仅显示所属范围包含该引擎的模型（{agent.models.length} 个预置 + {availableCustom.length} 个自定义）
                </div>
              </div>
            </div>
            <button className="btn small" onClick={() => setFocusedEngine(null)}>
              <Icon name="layers" size={12} />
              查看全部引擎
            </button>
          </div>
        ) : null}
        <div className={`model-layout ${focusedEngine ? 'mh-focused-layout' : ''}`}>
          {!focusedEngine ? <div className="engine-picker">
            <div className="picker-head">
              <strong>选择引擎</strong>
              <span>{AGENT_KEYS.length} 个</span>
            </div>
            <div className="picker-list">
              {AGENT_KEYS.map((key) => {
                const a = AGENTS[key]
                const current = settings ? resolveNewSessionModel(settings, key) : a.defaultModel
                return (
                  <button
                    key={key}
                    className={`picker-row ${key === engine ? 'on' : ''}`}
                    onClick={() => setEngine(key)}
                  >
                    <AgentAvatar short={a.short} gradient={a.gradient} size={29} radius={9} />
                    <span style={{ minWidth: 0, flex: 1 }}>
                      <span className="picker-name">{a.name}</span>
                      <span className="picker-model">{shortModel(current)}</span>
                    </span>
                    <span className="picker-status">{current ? <Icon name="check" size={12} /> : null}</span>
                  </button>
                )
              })}
            </div>
          </div> : null}
          <div className="model-panel">
            <div className="mp-head">
              <AgentAvatar short={agent.short} gradient={agent.gradient} size={44} radius={13} />
              <div>
                <div className="mp-name">{agent.name}</div>
                <div className="mp-meta">
                  <span>{enginePreset.provider}</span>
                  <i />
                  <span>{agent.models.length} 个模型</span>
                </div>
              </div>
              <span className="mp-status">
                <i />
                本地预置
              </span>
            </div>
            <div className="mp-body">
              <div className="mp-section-title">
                <strong>新建会话默认模型</strong>
                <span>仅显示所属范围包含 {agent.name} 的已启用模型 · 点选后保存为默认</span>
              </div>
              <div>
                {[...new Set([...agent.models, ...availableCustom.map((c) => c.modelId)])].map((m) => {
                  const custom = availableCustom.find((c) => c.modelId === m)
                  const preset = presetList.find((p) => p.id === m)
                  const isCurrentDefault = m === base.model
                  const isRecommended = m === agent.defaultModel
                  return (
                    <button
                      key={m}
                      className={`model-choice ${draft.model === m ? 'on' : ''}`}
                      onClick={() => setDraft({ ...draft, model: m })}
                    >
                      <span className="model-radio" />
                      <span style={{ minWidth: 0, flex: 1 }}>
                        <span className="model-name">{custom ? custom.name : preset?.label || m}</span>
                        <span className="model-desc">
                          {custom
                            ? `${custom.modelId} · 自定义大模型`
                            : `${preset?.provider || enginePreset.provider} · ${preset?.recommended ? '推荐默认' : '预置模型'}`}
                        </span>
                      </span>
                      {isCurrentDefault ? (
                        <span className="model-badge recommend">当前默认</span>
                      ) : isRecommended ? (
                        <span className="model-badge">引擎推荐</span>
                      ) : null}
                    </button>
                  )
                })}
              </div>
              <div className="mp-divider" />
              <div className="mp-info" style={{ marginBottom: 12 }}>
                <b>套餐与额度说明</b>
                {enginePreset.quotaNote}。预置模型优先走本机模型网关，无需登录各引擎 CLI；网关不可用时回退到对应 CLI 账号或 API Key。额度用尽或触发限流时会明确提示，并保留厂商返回的原始错误信息。
              </div>
              <div className="mp-section-title">
                <strong>会话创建行为</strong>
                <span>只作用于新会话</span>
              </div>
              <div className="switch-row" style={{ marginBottom: 12 }}>
                <div className="switch-main">
                  <div className="switch-title">新建会话时自动继承默认模型</div>
                  <div className="switch-desc">关闭后，新建会话会在创建前要求先选择一个模型。</div>
                </div>
                <label className="switch">
                  <input type="checkbox" checked={draft.inherit} onChange={(e) => setDraft({ ...draft, inherit: e.target.checked })} />
                  <span />
                </label>
              </div>
              <div className="field" style={{ marginBottom: 0 }}>
                <div className="field-label">
                  回退模型
                  <small>临时切换时使用</small>
                </div>
                <select className="input" value={draft.fallback} onChange={(e) => setDraft({ ...draft, fallback: e.target.value })}>
                  <option value="">不启用</option>
                  {agent.models
                    .filter((m) => m !== draft.model)
                    .map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                </select>
              </div>
              <div className="mp-two" style={{ marginTop: 14 }}>
                <div className="mp-info">
                  <b>作用范围</b>
                  仅影响之后新建的会话；已有会话保持创建时的模型。
                </div>
                <div className="mp-info">
                  <b>当前默认{hasExplicitDefault ? ' · 自定义' : ' · 引擎推荐'}</b>
                  <span style={{ fontFamily: 'var(--mono)', color: 'var(--text-2)' }}>{base.model || '尚未选择'}</span>
                </div>
              </div>
            </div>
            <div className="mp-foot">
              <span className={`save-state ${dirty ? 'dirty' : ''}`}>
                <i />
                {dirty ? '有未保存的修改' : '已保存'}
              </span>
              <button
                className="btn"
                disabled={!hasExplicitDefault || saving}
                title={hasExplicitDefault ? '取消后恢复使用该引擎的推荐默认模型' : '当前未设置自定义默认模型'}
                onClick={() => void cancelDefault()}
              >
                <Icon name="undo" size={12} />
                取消默认
              </button>
              <button className="btn primary" disabled={!dirty || saving} onClick={() => void save()}>
                <Icon name="check" size={12} />
                {saving ? '保存中…' : '保存为默认'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </main>
  )
}
