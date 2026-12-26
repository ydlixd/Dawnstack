import { useEffect, useMemo, useRef, useState } from 'react'
import { AGENTS, AGENT_KEYS } from '@shared/agents'
import { MAX_CUSTOM_MODELS } from '@shared/models'
import { MODEL_PROTOCOLS, protocolLabel, protocolPlaceholder, protocolShortLabel } from '@shared/model-protocols'
import { parseImportEntries, type ImportEntry } from '@shared/custom-model-import'
import { validateApiKey } from '@shared/api-key'
import type { AgentKey, CustomModelConfig, CustomModelProtocol, Settings } from '@shared/types'
import { IPC } from '@shared/ipc'
import { call } from '../api'
import { useSettingsStore } from '../stores/settings.store'
import { useUiStore } from '../stores/ui.store'
import { Icon } from './icons'
import { ModelsTabs, type ModelsTabKey } from './ModelsTabs'
import { ModelBrandIcon } from './ModelBrandIcon'

type StatusFilter = 'all' | 'enabled' | 'disabled'
type TestResult = { ok: boolean; text: string; latencyMs?: number }

function normalizeBase(url: string): string {
  return String(url || '').trim().replace(/\/+$/, '')
}

function formatTime(ts: number): string {
  const d = new Date(ts || Date.now())
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

interface EditorState {
  draft: CustomModelConfig
  isNew: boolean
  testing?: boolean
  testResult?: TestResult
}

interface EnginePickState {
  target: 'detail' | 'editor'
  modelName: string
  all: boolean
  selected: AgentKey[]
  query: string
}

export function CustomModelsTab({
  tab,
  customCount,
  onTabChange
}: {
  tab: ModelsTabKey
  customCount: number
  onTabChange: (tab: ModelsTabKey) => void
}): React.JSX.Element {
  const settings = useSettingsStore((s) => s.settings)
  const setSettings = useSettingsStore((s) => s.setSettings)
  const toast = useUiStore((s) => s.toast)
  const openModal = useUiStore((s) => s.openModal)
  const models = useMemo(() => settings?.customModels || [], [settings?.customModels])

  const [selectedId, setSelectedId] = useState('')
  const [query, setQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [busy, setBusy] = useState(false)
  const [testingKey, setTestingKey] = useState<string | null>(null)
  const [testResults, setTestResults] = useState<Record<string, TestResult>>({})
  const searchRef = useRef<HTMLInputElement>(null)

  const [editor, setEditor] = useState<EditorState | null>(null)
  const [enginePicker, setEnginePicker] = useState<EnginePickState | null>(null)

  const [importOpen, setImportOpen] = useState(false)
  const [importStep, setImportStep] = useState<'source' | 'preview'>('source')
  const [importTabChoice, setImportTabChoice] = useState<'file' | 'paste'>('file')
  const [pasteText, setPasteText] = useState('')
  const [importName, setImportName] = useState('')
  const [importEntries, setImportEntries] = useState<ImportEntry[]>([])
  const [importSelected, setImportSelected] = useState<Set<number>>(new Set())
  const [importError, setImportError] = useState('')
  const [dupMode, setDupMode] = useState<'skip' | 'overwrite'>('skip')
  const [importBusy, setImportBusy] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const enabledCount = models.filter((m) => m.enabled !== false).length
  const disabledCount = models.length - enabledCount

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return models.filter((m) => {
      if (statusFilter === 'enabled' && m.enabled === false) return false
      if (statusFilter === 'disabled' && m.enabled !== false) return false
      if (!q) return true
      const agentNames = m.agentKeys.map((k) => AGENTS[k]?.name || k).join(' ')
      return [m.name, m.modelId, m.baseUrl, protocolLabel(m.protocol), protocolShortLabel(m.protocol), agentNames]
        .join(' ')
        .toLowerCase()
        .includes(q)
    })
  }, [models, query, statusFilter])

  const selected = filtered.find((m) => m.id === selectedId) || filtered[0] || null

  useEffect(() => {
    if (!selected && filtered.length === 0) return
    if (selected && selected.id !== selectedId) setSelectedId(selected.id)
  }, [selected, selectedId, filtered.length])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        const target = e.target as HTMLElement | null
        if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
          if (target === searchRef.current) return
        }
        e.preventDefault()
        searchRef.current?.focus()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const refresh = (saved: Settings): void => setSettings(saved)

  async function persist(next: CustomModelConfig[], successMessage?: string): Promise<boolean> {
    if (busy) return false
    setBusy(true)
    try {
      const saved = await call<Settings>(IPC.settingsSet, { customModels: next })
      refresh(saved)
      if (successMessage) toast(successMessage)
      return true
    } catch (e) {
      toast(e instanceof Error ? e.message : '保存自定义模型失败')
      return false
    } finally {
      setBusy(false)
    }
  }

  const toggleEnabled = (m: CustomModelConfig): void => {
    if (busy) return
    const enabling = m.enabled === false
    const next = models.map((c) => (c.id === m.id ? { ...c, enabled: enabling } : c))
    void persist(next, enabling ? `已启用「${m.name}」` : `已停用「${m.name}」`)
  }

  async function probeConnection(cfg: Pick<CustomModelConfig, 'id' | 'name' | 'protocol' | 'modelId' | 'baseUrl' | 'apiKey' | 'apiKeyState'>): Promise<TestResult> {
    if (!cfg.modelId || !cfg.modelId.trim() || !cfg.baseUrl || !cfg.baseUrl.trim()) {
      return { ok: false, text: '请先填写模型 ID 与 API Base URL' }
    }
    if (cfg.apiKeyState === 'undecryptable' && !String(cfg.apiKey || '').trim()) {
      return { ok: false, text: 'API Key 无法在本机解密（配置可能来自其他电脑），请点击「编辑」重新输入原始 API Key' }
    }
    const keyError = validateApiKey(cfg.apiKey || '', cfg.protocol || 'openai')
    if (keyError) return { ok: false, text: keyError }
    try {
      const res = await call<{ ok: boolean; protocol: string; latencyMs: number; model?: string; preview?: string; error?: string }>(IPC.customModelTest, {
        // 明文 Key 不再回显到渲染层；已保存模型未输入新 Key 时由主进程按 id 取用已保存密钥
        id: cfg.id || undefined,
        name: cfg.name || '',
        protocol: cfg.protocol || 'openai',
        modelId: cfg.modelId.trim(),
        baseUrl: cfg.baseUrl.trim(),
        apiKey: cfg.apiKey || '',
        apiKeyState: cfg.apiKeyState
      })
      const text = res.ok
        ? `连接成功 · ${res.latencyMs}ms${res.model ? ` · 返回模型 ${res.model}` : ''}${res.preview ? ` · ${res.preview}` : ''}`
        : `连接失败：${res.error || '未知错误'}`
      return { ok: res.ok, text, latencyMs: res.latencyMs }
    } catch (e) {
      return { ok: false, text: `连接失败：${e instanceof Error ? e.message : '测试失败'}` }
    }
  }

  const testRow = async (m: CustomModelConfig): Promise<void> => {
    if (testingKey || busy) return
    setTestingKey(m.id)
    setTestResults((prev) => {
      const next = { ...prev }
      delete next[m.id]
      return next
    })
    const res = await probeConnection(m)
    setTestResults((prev) => ({ ...prev, [m.id]: res }))
    setTestingKey(null)
    toast(res.ok ? `连通性测试通过（${res.latencyMs ?? 0}ms）` : `连通性测试失败：${res.text}`)
  }

  const openEditor = (model?: CustomModelConfig): void => {
    if (model) {
      setEditor({
        isNew: false,
        draft: { ...model, agentKeys: [...model.agentKeys], protocol: model.protocol || 'openai', enabled: model.enabled !== false }
      })
    } else {
      setEditor({
        isNew: true,
        draft: {
          id: '',
          name: '',
          modelId: '',
          baseUrl: '',
          apiKey: '',
          apiKeyState: 'missing',
          agentKeys: [],
          createdAt: 0,
          enabled: true,
          inputPricePerM: 0,
          outputPricePerM: 0,
          protocol: 'openai'
        }
      })
    }
  }

  const saveEditor = async (): Promise<void> => {
    if (!editor) return
    const d = editor.draft
    const name = d.name.trim()
    const modelId = d.modelId.trim()
    const baseUrl = normalizeBase(d.baseUrl)
    if (!name || !modelId || !baseUrl) {
      toast('请填写显示名称、模型 ID 与 API Base URL')
      return
    }
    if (!/^https?:\/\//i.test(baseUrl)) {
      toast('API Base URL 需以 http:// 或 https:// 开头')
      return
    }
    const keyError = validateApiKey(d.apiKey, d.protocol || 'openai')
    if (keyError) {
      toast(keyError)
      return
    }
    const item: CustomModelConfig = {
      id: d.id || `cm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      name,
      modelId,
      baseUrl,
      apiKey: d.apiKey.trim(),
      agentKeys: Array.from(new Set(d.agentKeys)),
      createdAt: d.createdAt || Date.now(),
      enabled: d.enabled !== false,
      inputPricePerM: Math.max(0, Number(d.inputPricePerM) || 0),
      outputPricePerM: Math.max(0, Number(d.outputPricePerM) || 0),
      protocol: d.protocol || 'openai',
      apiKeyState: d.apiKey.trim() ? 'ok' : d.apiKeyState || 'missing'
    }
    const next = editor.isNew ? [...models, item] : models.map((x) => (x.id === item.id ? item : x))
    if (next.length > MAX_CUSTOM_MODELS) {
      toast(`最多保存 ${MAX_CUSTOM_MODELS} 个自定义模型，无法继续添加`)
      return
    }
    const ok = await persist(next, editor.isNew ? `已新增自定义模型「${name}」` : `已保存「${name}」的修改`)
    if (ok) {
      setTestResults((prev) => {
        const map = { ...prev }
        delete map[item.id]
        delete map[d.id]
        return map
      })
      setSelectedId(item.id)
      setEditor(null)
    }
  }

  const removeModel = (m: CustomModelConfig): void => {
    if (busy) return
    openModal({
      kind: 'confirm',
      title: '删除自定义模型',
      text: `确定删除「${m.name}」吗？删除后配置与本地加密保存的 API Key 都会移除，已有会话不受影响。`,
      confirmText: '删除',
      danger: true,
      onConfirm: async () => {
        const next = models.filter((c) => c.id !== m.id)
        const ok = await persist(next, `已删除「${m.name}」`)
        if (ok) {
          setSelectedId(next.find((c) => c.enabled !== false)?.id || next[0]?.id || '')
          setTestResults((prev) => {
            const map = { ...prev }
            delete map[m.id]
            return map
          })
        }
      }
    })
  }

  const openEnginePicker = (target: 'detail' | 'editor', model: CustomModelConfig, modelName: string): void => {
    const all = model.agentKeys.length === 0
    setEnginePicker({ target, modelName, all, selected: all ? [...AGENT_KEYS] : [...model.agentKeys], query: '' })
  }

  const confirmEnginePicker = async (): Promise<void> => {
    if (!enginePicker) return
    const all = enginePicker.all
    const selectedKeys = AGENT_KEYS.filter((k) => enginePicker.selected.includes(k))
    if (!all && selectedKeys.length === 0) {
      toast('请至少选择一个所属引擎；如需不限引擎请开启「全部引擎可用」')
      return
    }
    const agentKeys = all ? [] : selectedKeys
    if (enginePicker.target === 'editor' && editor) {
      setEditor({ ...editor, draft: { ...editor.draft, agentKeys } })
      setEnginePicker(null)
      return
    }
    if (!selected) return
    const next = models.map((c) => (c.id === selected.id ? { ...c, agentKeys } : c))
    const ok = await persist(next, agentKeys.length === 0 ? '已设置为全部引擎可用' : `已更新所属引擎（${agentKeys.length} 个）`)
    if (ok) setEnginePicker(null)
  }

  const removeAgentFromDetail = (m: CustomModelConfig, key: AgentKey): void => {
    if (busy || m.agentKeys.length <= 1) {
      toast('至少保留一个所属引擎；如需不限引擎请在「选择所属引擎」中开启「全部引擎可用」')
      return
    }
    const next = models.map((c) => (c.id === m.id ? { ...c, agentKeys: c.agentKeys.filter((k) => k !== key) } : c))
    void persist(next, `已从所属引擎中移除 ${AGENTS[key]?.name || key}`)
  }

  const resetImport = (): void => {
    setImportStep('source')
    setImportTabChoice('file')
    setPasteText('')
    setImportName('')
    setImportEntries([])
    setImportSelected(new Set())
    setImportError('')
    setDupMode('skip')
  }

  const openImport = (): void => {
    resetImport()
    setImportOpen(true)
  }

  const canImportEntry = (entry: ImportEntry, index: number): boolean => {
    return !entry.error && Boolean(entry.data) && (dupMode === 'overwrite' || !entry.duplicateOf) && importSelected.has(index)
  }

  const importableIndices = (entries: ImportEntry[], mode: 'skip' | 'overwrite'): number[] =>
    entries.map((entry, index) => ({ entry, index })).filter(({ entry }) => !entry.error && Boolean(entry.data) && (mode === 'overwrite' || !entry.duplicateOf)).map(({ index }) => index)

  const previewImport = (text: string, name: string): void => {
    const parsed = parseImportEntries(text, models)
    if (parsed.error) {
      setImportError(parsed.error)
      setImportStep('source')
      return
    }
    setImportEntries(parsed.entries)
    setImportSelected(new Set(importableIndices(parsed.entries, 'skip')))
    setDupMode('skip')
    setImportName(name)
    setImportError('')
    setImportStep('preview')
  }

  const handleFile = async (file: File | undefined): Promise<void> => {
    if (!file) return
    if (file.size > 2 * 1024 * 1024) {
      setImportError('文件过大：请选择 2MB 以内的 JSON 文件')
      return
    }
    try {
      const text = await file.text()
      previewImport(text, file.name)
    } catch (e) {
      setImportError(`读取文件失败：${e instanceof Error ? e.message : '未知错误'}`)
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  const changeDupMode = (mode: 'skip' | 'overwrite'): void => {
    setDupMode(mode)
    setImportSelected(new Set(importableIndices(importEntries, mode)))
  }

  const toggleImportEntry = (index: number): void => {
    setImportSelected((prev) => {
      const next = new Set(prev)
      if (next.has(index)) next.delete(index)
      else next.add(index)
      return next
    })
  }

  const applyImport = async (): Promise<void> => {
    if (importBusy) return
    const picked = importEntries.filter((entry, index) => canImportEntry(entry, index))
    if (picked.length === 0) {
      toast('请至少勾选一个可导入的模型')
      return
    }
    setImportBusy(true)
    try {
      const now = Date.now()
      let next = [...models]
      let added = 0
      let updated = 0
      let newId = ''
      let updatedId = ''
      for (const entry of picked) {
        const d = entry.data!
        const existing = models.find((m) => m.modelId === d.modelId && normalizeBase(m.baseUrl) === normalizeBase(d.baseUrl))
        if (existing) {
          if (dupMode !== 'overwrite') continue
          const merged: CustomModelConfig = {
            ...existing,
            name: d.name,
            modelId: d.modelId,
            baseUrl: d.baseUrl,
            apiKey: d.apiKey ? d.apiKey : existing.apiKey,
            apiKeyState: d.apiKey ? 'ok' : existing.apiKeyState,
            agentKeys: [...d.agentKeys],
            enabled: d.enabled !== false,
            inputPricePerM: d.inputPricePerM || 0,
            outputPricePerM: d.outputPricePerM || 0,
            protocol: d.protocol || 'openai'
          }
          next = next.map((m) => (m.id === existing.id ? merged : m))
          updated += 1
          updatedId = existing.id
        } else {
          const id = `cm_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`
          next.push({ ...d, id, createdAt: now + added, apiKeyState: d.apiKey ? 'ok' : 'missing' })
          if (!newId) newId = id
          added += 1
        }
      }
      if (next.length > MAX_CUSTOM_MODELS) {
        toast(`导入后将超过 ${MAX_CUSTOM_MODELS} 个自定义模型上限，请减少勾选后再试`)
        return
      }
      const message = `已导入 ${added + updated} 个模型${added ? `（新增 ${added}` : '（'}${updated ? `${added ? '，' : ''}覆盖 ${updated}` : ''}）`
      const ok = await persist(next, message)
      if (ok) {
        setImportOpen(false)
        resetImport()
        if (newId || updatedId) setSelectedId(newId || updatedId)
      }
    } catch (e) {
      toast(e instanceof Error ? e.message : '导入失败')
    } finally {
      setImportBusy(false)
    }
  }

  const importableCount = importEntries.filter((e, i) => canImportEntry(e, i)).length
  const dupCount = importEntries.filter((e) => !e.error && e.duplicateOf).length
  const invalidCount = importEntries.filter((e) => e.error).length
  const importableNow = importEntries.filter((e) => !e.error && (dupMode === 'overwrite' || !e.duplicateOf)).length

  const agentChips = (m: CustomModelConfig): React.JSX.Element => {
    if (m.agentKeys.length === 0) return <span className="mh-assign-all">全部引擎可用</span>
    return (
      <div className="mh-assign-chips">
        {m.agentKeys.map((k) => {
          const a = AGENTS[k]
          if (!a) return null
          return (
            <span className="mh-assign-chip" key={k}>
              <i className="mh-mini-av" style={{ background: a.gradient }}>
                {a.short}
              </i>
              {a.name}
              {m.agentKeys.length > 1 ? (
                <button
                  type="button"
                  className="mh-chipx"
                  title={`移除 ${a.name}`}
                  onClick={(e) => {
                    e.stopPropagation()
                    removeAgentFromDetail(m, k)
                  }}
                >
                  ×
                </button>
              ) : null}
            </span>
          )
        })}
      </div>
    )
  }

  const editorAgentSummary = (): React.JSX.Element => {
    if (!editor) return <span />
    if (editor.draft.agentKeys.length === 0) return <span className="mh-assign-all">全部引擎可用（{AGENT_KEYS.length} 个引擎）</span>
    return (
      <div className="mh-assign-chips">
        {editor.draft.agentKeys.map((k) => {
          const a = AGENTS[k]
          if (!a) return null
          return (
            <span className="mh-assign-chip" key={k}>
              <i className="mh-mini-av" style={{ background: a.gradient }}>
                {a.short}
              </i>
              {a.name}
            </span>
          )
        })}
      </div>
    )
  }

  const engineOptionList = (): React.JSX.Element[] => {
    if (!enginePicker) return []
    const q = enginePicker.query.trim().toLowerCase()
    return AGENT_KEYS.filter((k) => {
      if (!q) return true
      const a = AGENTS[k]
      return [a.name, a.key, a.defaultModel].some((v) => String(v).toLowerCase().includes(q))
    }).map((k) => {
      const a = AGENTS[k]
      const checked = enginePicker.all || enginePicker.selected.includes(k)
      return (
        <button
          type="button"
          key={k}
          className={`mh-eng-option ${checked ? 'on' : ''}`}
          onClick={() => {
            if (enginePicker.all) {
              setEnginePicker({ ...enginePicker, all: false, selected: AGENT_KEYS.filter((x) => x !== k) })
            } else {
              setEnginePicker({
                ...enginePicker,
                selected: checked ? enginePicker.selected.filter((x) => x !== k) : [...enginePicker.selected, k]
              })
            }
          }}
        >
          <span className="mh-eo-cb">{checked ? <Icon name="check" size={10} /> : null}</span>
          <i className="mh-eo-av" style={{ background: a.gradient }}>
            {a.short}
          </i>
          <span className="mh-eo-main">
            <span className="mh-eo-name">{a.name}</span>
            <span className="mh-eo-model">{a.defaultModel.split('/').slice(1).join('/') || a.defaultModel}</span>
          </span>
        </button>
      )
    })
  }

  if (!settings) return <div className="mh-loading">正在读取模型配置…</div>

  return (
    <>
      <div className="module-head">
        <div className="module-head-main">
          <div className="module-kicker">
            <i />
            工作台 / 模型
          </div>
          <h1 className="module-title">模型</h1>
          <p className="module-sub">统一维护各引擎的默认模型，以及通过 API 接入的自定义大模型。</p>
        </div>
        <div className="module-actions">
          <button className="btn" onClick={openImport}>
            <Icon name="download" size={12} />
            批量导入
          </button>
          <button className="btn primary" onClick={() => openEditor()}>
            <Icon name="plus" size={12} />
            新增模型
          </button>
        </div>
      </div>
      <div className="models-body mh-body">
        <ModelsTabs tab={tab} customCount={customCount} onChange={onTabChange} />
        <div className="mh-banner">
          <div className="mh-banner-ico">
            <Icon name="sparkles" size={17} />
          </div>
          <div>
            <div className="mh-b-title">接入你自己的大模型 API</div>
            <div className="mh-b-sub">支持 OpenAI 兼容、Anthropic、Gemini、Ollama。API Key 使用系统安全存储加密，列表与详情均不显示明文。</div>
          </div>
          <span className="mh-b-code">CUSTOM / API</span>
        </div>

        <div className="mh-workspace">
          <section className="mh-panel mh-list-panel">
            <div className="mh-toolbar">
              <div className="mh-chips">
                {(
                  [
                    ['all', '全部', models.length],
                    ['enabled', '已启用', enabledCount],
                    ['disabled', '已停用', disabledCount]
                  ] as [StatusFilter, string, number][]
                ).map(([key, label, n]) => (
                  <button
                    key={key}
                    className={`mh-chip ${statusFilter === key ? 'on' : ''}`}
                    onClick={() => setStatusFilter(key)}
                  >
                    {label} <span className="n">{n}</span>
                  </button>
                ))}
              </div>
              <div className="mh-search">
                <Icon name="search" size={13} />
                <input
                  ref={searchRef}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="搜索名称 / 模型 ID / 地址"
                  aria-label="搜索自定义模型"
                />
                <kbd>Ctrl K</kbd>
              </div>
            </div>
            <div className="mh-tablehead">
              <span>名称 / 模型 ID</span>
              <span>协议</span>
              <span>所属引擎</span>
              <span>状态</span>
            </div>
            <div className="mh-rows">
              {filtered.length === 0 ? (
                <div className="mh-empty-list">
                  {models.length === 0 ? '还没有自定义模型。点击右上角「新增模型」或「批量导入」开始。' : '没有匹配的模型，试试清空搜索或切换筛选。'}
                </div>
              ) : (
                filtered.map((m) => {
                  const enabled = m.enabled !== false
                  const agentTitle = m.agentKeys.length === 0 ? '全部引擎可用' : m.agentKeys.map((k) => AGENTS[k]?.name || k).join('、')
                  const agentText =
                    m.agentKeys.length === 0
                      ? '全部引擎'
                      : m.agentKeys
                          .slice(0, 2)
                          .map((k) => {
                            const name = AGENTS[k]?.name || k
                            return name.length > 9 ? name.slice(0, 8) + '…' : name
                          })
                          .join('、') + (m.agentKeys.length > 2 ? ` +${m.agentKeys.length - 2}` : '')
                  return (
                    <div
                      key={m.id}
                      className={`mh-row ${selected?.id === m.id ? 'on' : ''} ${enabled ? '' : 'off'}`}
                      onClick={() => setSelectedId(m.id)}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') setSelectedId(m.id)
                      }}
                    >
                      <div className="mh-cell-name">
                        <ModelBrandIcon model={m} />
                        <div className="mh-name-lines">
                          <div className="mh-name">{m.name}</div>
                          <div className="mh-sub">
                            <span>{m.modelId}</span>
                            <span className="dot">·</span>
                            <span className="host">{(() => { try { return new URL(m.baseUrl).host } catch { return m.baseUrl } })()}</span>
                          </div>
                        </div>
                      </div>
                      <span className="mh-proto-pill">{protocolShortLabel(m.protocol)}</span>
                      <span className={`mh-scope ${m.agentKeys.length === 0 ? 'all' : ''}`} title={agentTitle}>
                        {agentText}
                      </span>
                      <div className="mh-state-cell">
                        <label className="switch" onClick={(e) => e.stopPropagation()}>
                          <input type="checkbox" checked={enabled} disabled={busy} onChange={() => toggleEnabled(m)} aria-label={`${enabled ? '停用' : '启用'} ${m.name}`} />
                          <span />
                        </label>
                        <span className="mh-state-label">{enabled ? '已启用' : '已停用'}</span>
                      </div>
                    </div>
                  )
                })
              )}
            </div>
            <div className="mh-list-foot">
              <span>
                共 <b>{models.length}</b> 个自定义模型 · 当前筛选显示 <b>{filtered.length}</b> 个
              </span>
              <span className="mh-foot-hint">
                <Icon name="info" size={12} />
                停用只隐藏，不删除配置与密钥
              </span>
            </div>
          </section>

          <section className={`mh-panel mh-detail ${selected ? '' : 'mh-detail-empty'}`}>
            {!selected ? (
              <div className="mh-empty-detail">
                <div className="mh-empty-ico">
                  <Icon name="models" size={25} />
                </div>
                <div className="mh-empty-title">选择一个自定义模型</div>
                <div className="mh-empty-sub">点击左侧列表中的模型查看完整详情、测试连接或编辑所属引擎。</div>
              </div>
            ) : (
              <>
                <div className="mh-dhead">
                  <ModelBrandIcon model={selected} className="mh-dav" />
                  <div className="mh-dtitle-wrap">
                    <div className="mh-dtitle">
                      <span className="mh-dname">{selected.name}</span>
                      <span className={`mh-status-pill ${selected.enabled === false ? 'disable' : 'enable'}`}>
                        <i />
                        {selected.enabled === false ? '已停用' : '已启用'}
                      </span>
                    </div>
                    <div className="mh-dmeta">
                      <span>{protocolShortLabel(selected.protocol)}</span>
                      <span className="dot" />
                      <span>{(() => { try { return new URL(selected.baseUrl).host } catch { return '自定义接口' } })()}</span>
                    </div>
                  </div>
                  <label className="switch mh-dhead-switch" title="启用 / 停用">
                    <input type="checkbox" checked={selected.enabled !== false} disabled={busy} onChange={() => toggleEnabled(selected)} aria-label="启用或停用模型" />
                    <span />
                  </label>
                </div>
                <div className="mh-dbody">
                  <div className="mh-sec-title">模型信息</div>
                  <div className="mh-kv">
                    <div className="mh-kv-row">
                      <span className="mh-k">显示名称</span>
                      <span className="mh-v">
                        <span>{selected.name}</span>
                        <button className="mh-copybtn" title="复制显示名称" onClick={() => void navigator.clipboard?.writeText(selected.name)}>
                          <Icon name="copy" size={12} />
                        </button>
                      </span>
                    </div>
                    <div className="mh-kv-row">
                      <span className="mh-k">模型 ID</span>
                      <span className="mh-v mh-mono">
                        <span>{selected.modelId}</span>
                        <button className="mh-copybtn" title="复制模型 ID" onClick={() => void navigator.clipboard?.writeText(selected.modelId)}>
                          <Icon name="copy" size={12} />
                        </button>
                      </span>
                    </div>
                    <div className="mh-kv-row">
                      <span className="mh-k">协议类型</span>
                      <span className="mh-v">{protocolLabel(selected.protocol)}</span>
                    </div>
                    <div className="mh-kv-row">
                      <span className="mh-k">Base URL</span>
                      <span className="mh-v mh-mono mh-url-v">
                        <span>{selected.baseUrl}</span>
                        <button className="mh-copybtn" title="复制 Base URL" onClick={() => void navigator.clipboard?.writeText(selected.baseUrl)}>
                          <Icon name="copy" size={12} />
                        </button>
                      </span>
                    </div>
                    <div className="mh-kv-row">
                      <span className="mh-k">API Key</span>
                      <span className="mh-v mh-inline-actions">
                        {selected.apiKeyState === 'undecryptable' ? (
                          <span className="mh-key-warn">本机无法解密，请编辑重新输入</span>
                        ) : selected.apiKeyState === 'ok' || selected.apiKey ? (
                          <span className="mh-key-ok">
                            <Icon name="lock" size={12} /> 已配置 · 本机加密存储
                          </span>
                        ) : (
                          <span className="mh-key-missing">未配置（本地服务可留空）</span>
                        )}
                        <button className="mh-linkbtn" onClick={() => openEditor(selected)}>
                          更换
                        </button>
                      </span>
                    </div>
                  </div>

                  <div className="mh-sec-title">
                    所属引擎 <span className="mh-sec-tip">可多选</span>
                  </div>
                  <div className="mh-assign-box">
                    <div className={`mh-assign-row ${selected.agentKeys.length === 0 ? 'is-all' : ''}`}>
                      {agentChips(selected)}
                      <button className="mh-add-engine" onClick={() => openEnginePicker('detail', selected, selected.name)}>
                        <Icon name="plus" size={11} />
                        {selected.agentKeys.length === 0 ? '改为指定引擎' : '添加引擎'}
                      </button>
                    </div>
                    <div className="mh-assign-note">
                      {selected.agentKeys.length === 0
                        ? `当前不限引擎，${AGENT_KEYS.length} 个引擎的模型选择器都可以使用它。`
                        : `仅以上 ${selected.agentKeys.length} 个引擎的模型选择器会显示此模型；支持多选，可随时增减。`}
                    </div>
                  </div>

                  <div className="mh-meta-strip">
                    <div className="mh-meta-cell">
                      <span>输入单价 / 百万 tokens</span>
                      <b>{Number(selected.inputPricePerM) > 0 ? `¥${Number(selected.inputPricePerM)}` : '未设置'}</b>
                    </div>
                    <div className="mh-meta-cell">
                      <span>输出单价 / 百万 tokens</span>
                      <b>{Number(selected.outputPricePerM) > 0 ? `¥${Number(selected.outputPricePerM)}` : '未设置'}</b>
                    </div>
                    <div className="mh-meta-cell">
                      <span>创建时间</span>
                      <b>{formatTime(selected.createdAt)}</b>
                    </div>
                  </div>

                  <div className="mh-sec-title">连接状态</div>
                  {testResults[selected.id] ? (
                    <div className={`mh-conn-card ${testResults[selected.id].ok ? 'ok' : 'err'}`}>
                      <div className="mh-conn-ico">
                        <Icon name={testResults[selected.id].ok ? 'check' : 'x'} size={13} />
                      </div>
                      <div className="mh-conn-main">
                        <div className="mh-conn-title">{testResults[selected.id].ok ? '测试通过' : '测试失败'}</div>
                        <div className="mh-conn-sub">{testResults[selected.id].text}</div>
                      </div>
                    </div>
                  ) : (
                    <div className="mh-conn-card idle">
                      <div className="mh-conn-ico">
                        <Icon name="activity" size={13} />
                      </div>
                      <div className="mh-conn-main">
                        <div className="mh-conn-title">尚未测试连接</div>
                        <div className="mh-conn-sub">点击「测试连接」验证协议、地址与 API Key 是否可用。</div>
                      </div>
                    </div>
                  )}
                </div>
                <div className="mh-dfoot">
                  <button className="btn small mh-btn-outline" disabled={Boolean(testingKey) || busy} onClick={() => void testRow(selected)}>
                    <Icon name="activity" size={12} />
                    {testingKey === selected.id ? '测试中…' : '测试连接'}
                  </button>
                  <button className="btn small" onClick={() => openEditor(selected)}>
                    编辑
                  </button>
                  <span style={{ flex: 1 }} />
                  <button className="btn small mh-btn-danger" disabled={busy} onClick={() => removeModel(selected)}>
                    <Icon name="trash" size={12} />
                    删除
                  </button>
                </div>
              </>
            )}
          </section>
        </div>
      </div>

      {editor ? (
        <div className="modal-layer mh-layer" onMouseDown={(e) => e.target === e.currentTarget && setEditor(null)}>
          <div className="modal-card mh-editor-modal">
            <div className="modal-head">
              <span className="modal-kicker">{editor.isNew ? <Icon name="plus" size={16} /> : <Icon name="sliders" size={16} />}</span>
              <div>
                <div className="modal-title">{editor.isNew ? '新增自定义模型' : '编辑自定义模型'}</div>
                <div className="modal-sub">支持 OpenAI 兼容、Anthropic、Gemini、Ollama 协议；API Key 仅保存在本机系统安全存储中。</div>
              </div>
              <button className="icon-btn" onClick={() => setEditor(null)} aria-label="关闭">
                <Icon name="x" size={16} />
              </button>
            </div>
            <div className="mh-editor-body">
              <div className="mh-editor-grid">
                <label className="mh-field">
                  <span>
                    显示名称 <b>*</b>
                  </span>
                  <input
                    className="input"
                    value={editor.draft.name}
                    placeholder="例如：我的 DeepSeek"
                    onChange={(e) => setEditor({ ...editor, draft: { ...editor.draft, name: e.target.value } })}
                  />
                </label>
                <label className="mh-field">
                  <span>
                    模型 ID <b>*</b>
                  </span>
                  <input
                    className="input"
                    value={editor.draft.modelId}
                    placeholder="例如：deepseek-chat"
                    onChange={(e) => setEditor({ ...editor, draft: { ...editor.draft, modelId: e.target.value } })}
                  />
                </label>
                <label className="mh-field">
                  <span>
                    协议类型 <b>*</b>
                  </span>
                  <select
                    className="input"
                    value={editor.draft.protocol || 'openai'}
                    onChange={(e) => setEditor({ ...editor, draft: { ...editor.draft, protocol: e.target.value as CustomModelProtocol } })}
                  >
                    {MODEL_PROTOCOLS.map((p) => (
                      <option key={p.key} value={p.key}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="mh-field">
                  <span>
                    API Base URL <b>*</b>
                  </span>
                  <input
                    className="input"
                    value={editor.draft.baseUrl}
                    placeholder={protocolPlaceholder(editor.draft.protocol)}
                    onChange={(e) => setEditor({ ...editor, draft: { ...editor.draft, baseUrl: e.target.value } })}
                  />
                </label>
                <label className="mh-field mh-field-wide">
                  <span>API Key</span>
                  {editor.draft.apiKeyState === 'undecryptable' && !editor.draft.apiKey ? (
                    <div className="mh-key-warn">
                      此 API Key 由其他电脑 / 系统用户加密保存，本机无法解密。请重新输入原始 API Key；留空保存不会清除已保存的密文。
                    </div>
                  ) : null}
                  <input
                    className="input"
                    type="password"
                    value={editor.draft.apiKey}
                    placeholder="sk-...（本地 Ollama 等无需鉴权的服务可留空；请填写原始 API Key）"
                    onChange={(e) =>
                      setEditor({
                        ...editor,
                        draft: { ...editor.draft, apiKey: e.target.value, apiKeyState: e.target.value.trim() ? 'ok' : editor.draft.apiKeyState }
                      })
                    }
                  />
                  <span className="mh-field-hint">
                    {editor.draft.apiKeyState === 'ok' && !editor.draft.apiKey
                      ? '已保存的 API Key 不在界面回显；留空保存将保持原密钥不变，输入新值则替换。'
                      : '请填写原始 API Key；使用系统安全存储加密，并带一份可移植加密备份，复制配置到其他电脑后自动恢复。'}
                  </span>
                </label>
                <label className="mh-field">
                  <span>输入单价（元 / 百万 tokens，可选）</span>
                  <input
                    className="input"
                    type="number"
                    min={0}
                    step={0.01}
                    value={editor.draft.inputPricePerM ?? 0}
                    onChange={(e) => setEditor({ ...editor, draft: { ...editor.draft, inputPricePerM: Number(e.target.value) } })}
                  />
                </label>
                <label className="mh-field">
                  <span>输出单价（元 / 百万 tokens，可选）</span>
                  <input
                    className="input"
                    type="number"
                    min={0}
                    step={0.01}
                    value={editor.draft.outputPricePerM ?? 0}
                    onChange={(e) => setEditor({ ...editor, draft: { ...editor.draft, outputPricePerM: Number(e.target.value) } })}
                  />
                </label>
                <div className="mh-field mh-field-wide">
                  <span>
                    所属引擎 <em>可多选</em>
                  </span>
                  <div className="mh-editor-agents">
                    <div className="mh-editor-agents-summary">{editorAgentSummary()}</div>
                    <button
                      type="button"
                      className="btn small"
                      onClick={() => openEnginePicker('editor', editor.draft, editor.draft.name || '新模型')}
                    >
                      <Icon name="engines" size={12} />
                      选择所属引擎
                    </button>
                  </div>
                  <span className="mh-field-hint">只有选中的引擎，才会在新建会话与编排的模型选择器中使用此模型；选择「全部引擎可用」则不限制引擎。</span>
                </div>
                <div className="mh-field mh-field-wide mh-editor-enabled">
                  <div>
                    <span>启用该模型</span>
                    <span className="mh-field-hint">停用后保留配置与密钥，不出现在模型选择器中；可随时重新启用。</span>
                  </div>
                  <label className="switch">
                    <input
                      type="checkbox"
                      checked={editor.draft.enabled !== false}
                      onChange={(e) => setEditor({ ...editor, draft: { ...editor.draft, enabled: e.target.checked } })}
                    />
                    <span />
                  </label>
                </div>
              </div>
              {editor.testResult ? (
                <div className={`mh-test-result ${editor.testResult.ok ? 'ok' : 'err'}`}>{editor.testResult.text}</div>
              ) : null}
            </div>
            <div className="mh-editor-foot">
              <button
                className="btn"
                disabled={Boolean(editor.testing) || busy}
                onClick={async () => {
                  if (!editor || editor.testing) return
                  setEditor({ ...editor, testing: true, testResult: undefined })
                  const res = await probeConnection(editor.draft)
                  setEditor((prev) => (prev ? { ...prev, testing: false, testResult: res } : prev))
                  toast(res.ok ? `连通性测试通过（${res.latencyMs ?? 0}ms）` : `连通性测试失败：${res.text}`)
                }}
              >
                <Icon name="activity" size={12} />
                {editor.testing ? '测试中…' : '测试连接'}
              </button>
              <span style={{ flex: 1 }} />
              <button className="btn ghost" onClick={() => setEditor(null)}>
                取消
              </button>
              <button className="btn primary" disabled={busy} onClick={() => void saveEditor()}>
                {busy ? '保存中…' : '保存模型'}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {enginePicker ? (
        <div className="modal-layer mh-layer mh-layer-top" onMouseDown={(e) => e.target === e.currentTarget && setEnginePicker(null)}>
          <div className="modal-card mh-engine-modal">
            <div className="modal-head">
              <span className="modal-kicker">
                <Icon name="engines" size={16} />
              </span>
              <div>
                <div className="modal-title">选择所属引擎</div>
                <div className="modal-sub">
                  为「{enginePicker.modelName}」选择所属引擎。支持多选：只有选中的引擎，才会在新建会话、编排和默认模型设置中显示并使用这个自定义模型。
                </div>
              </div>
              <button className="icon-btn" onClick={() => setEnginePicker(null)} aria-label="关闭">
                <Icon name="x" size={16} />
              </button>
            </div>
            <div className="mh-engine-body">
              <div className="mh-alleng-card">
                <div className="mh-alleng-icon">
                  <Icon name="models" size={16} />
                </div>
                <div className="mh-alleng-main">
                  <div className="mh-alleng-title">全部引擎可用</div>
                  <div className="mh-alleng-desc">开启后不限制引擎，当前全部 {AGENT_KEYS.length} 个引擎（及以后新增的）都可以选用；关闭后在下方勾选可用引擎。</div>
                </div>
                <label className="switch">
                  <input
                    type="checkbox"
                    checked={enginePicker.all}
                    onChange={(e) => setEnginePicker({ ...enginePicker, all: e.target.checked, selected: [...AGENT_KEYS] })}
                  />
                  <span />
                </label>
              </div>
              <div className="mh-eng-toolbar">
                <div className="mh-search mh-eng-search">
                  <Icon name="search" size={13} />
                  <input
                    autoFocus
                    value={enginePicker.query}
                    onChange={(e) => setEnginePicker({ ...enginePicker, query: e.target.value })}
                    placeholder="搜索引擎名称或默认模型"
                    aria-label="搜索引擎"
                  />
                </div>
                <button
                  className="mh-textbtn"
                  onClick={() => setEnginePicker({ ...enginePicker, all: false, selected: [...AGENT_KEYS] })}
                >
                  全选
                </button>
                <button className="mh-textbtn" onClick={() => setEnginePicker({ ...enginePicker, all: false, selected: [] })}>
                  清空
                </button>
                <span className="mh-eng-count">
                  {enginePicker.all ? `全部 ${AGENT_KEYS.length} 个` : `已选 ${enginePicker.selected.length} 个`}
                </span>
              </div>
              <div className="mh-eng-grid">{engineOptionList()}</div>
              <div className="mh-eng-selected">
                {enginePicker.all ? (
                  <>
                    已选：<b>全部引擎可用</b>
                  </>
                ) : enginePicker.selected.length > 0 ? (
                  <>
                    已选：<b>{AGENT_KEYS.filter((k) => enginePicker.selected.includes(k)).map((k) => AGENTS[k]?.name || k).join('、')}</b>
                  </>
                ) : (
                  '尚未选择任何引擎'
                )}
              </div>
            </div>
            <div className="modal-foot mh-engine-foot">
              <span className="mh-engine-count-foot">
                {enginePicker.all ? `全部 ${AGENT_KEYS.length} 个引擎可用` : `已选 ${enginePicker.selected.length} / ${AGENT_KEYS.length} 个引擎`}
              </span>
              <span style={{ flex: 1 }} />
              <button className="btn" onClick={() => setEnginePicker(null)}>
                取消
              </button>
              <button className="btn primary" disabled={busy} onClick={() => void confirmEnginePicker()}>
                确定选择
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {importOpen ? (
        <div className="modal-layer mh-layer" onMouseDown={(e) => e.target === e.currentTarget && !importBusy && setImportOpen(false)}>
          <div className="modal-card mh-import-modal">
            <div className="modal-head">
              <span className="modal-kicker">
                <Icon name="download" size={16} />
              </span>
              <div>
                <div className="modal-title">批量导入自定义模型</div>
                <div className="modal-sub">从 JSON 文件或剪贴板一次添加多个模型。文件只在本机解析，不会上传到任何服务器。</div>
              </div>
              <button className="icon-btn" onClick={() => !importBusy && setImportOpen(false)} aria-label="关闭">
                <Icon name="x" size={16} />
              </button>
            </div>
            <div className="mh-steps">
              <div className={`mh-step ${importStep === 'preview' ? 'done' : 'on'}`}>
                <span className="n">{importStep === 'preview' ? <Icon name="check" size={11} /> : '1'}</span>
                选择来源
              </div>
              <span className="mh-step-line" />
              <div className={`mh-step ${importStep === 'preview' ? 'on' : ''}`}>
                <span className="n">2</span>校验预览
              </div>
              <span className="mh-step-line" />
              <div className="mh-step">
                <span className="n">3</span>完成导入
              </div>
            </div>
            <div className="mh-import-body">
              {importStep === 'source' ? (
                <>
                  <div className="mh-seg">
                    <button className={`mh-segbtn ${importTabChoice === 'file' ? 'on' : ''}`} onClick={() => setImportTabChoice('file')}>
                      <Icon name="file" size={12} />
                      上传 JSON 文件
                    </button>
                    <button className={`mh-segbtn ${importTabChoice === 'paste' ? 'on' : ''}`} onClick={() => setImportTabChoice('paste')}>
                      <Icon name="copy" size={12} />
                      粘贴 JSON
                    </button>
                  </div>
                  {importError ? <div className="mh-import-error">{importError}</div> : null}
                  {importTabChoice === 'file' ? (
                    <>
                      <input
                        ref={fileInputRef}
                        type="file"
                        accept=".json,application/json"
                        style={{ display: 'none' }}
                        onChange={(e) => void handleFile(e.target.files?.[0])}
                      />
                      <button type="button" className="mh-dropzone" onClick={() => fileInputRef.current?.click()}>
                        <span className="mh-drop-ico">
                          <Icon name="file" size={20} />
                        </span>
                        <span className="mh-drop-title">点击选择 JSON 文件</span>
                        <span className="mh-drop-sub">支持 UTF-8 编码的 .json 文件，单个文件 ≤ 2 MB，不会上传到服务器</span>
                      </button>
                    </>
                  ) : (
                    <>
                      <textarea
                        className="mh-paste"
                        value={pasteText}
                        onChange={(e) => setPasteText(e.target.value)}
                        placeholder={'粘贴 JSON 数组或包含 customModels 数组的 JSON，例如：\n[{"name":"示例模型","modelId":"gpt-6.3-astra","baseUrl":"https://api.example.com/v1","protocol":"openai","apiKey":"sk-...","agentKeys":["codex","claude"]}]'}
                        spellCheck={false}
                      />
                      <div className="mh-import-actions">
                        <button
                          className="btn primary"
                          disabled={!pasteText.trim()}
                          onClick={() => previewImport(pasteText, '粘贴的 JSON')}
                        >
                          解析并预览
                        </button>
                      </div>
                    </>
                  )}
                  <div className="mh-import-note">
                    <Icon name="info" size={12} />
                    <span>
                      支持 JSON 数组或包含 customModels / models 数组的对象。字段：name、modelId、baseUrl（必填），protocol、apiKey、agentKeys（所属引擎，可多选）、enabled、inputPricePerM、outputPricePerM。也支持 <a onClick={() => setPasteText(JSON.stringify({ customModels: [] }, null, 2))}>粘贴 JSON</a>。
                    </span>
                  </div>
                </>
              ) : (
                <>
                  <div className="mh-filecard">
                    <div className="mh-fileico">
                      <Icon name="file" size={16} />
                    </div>
                    <div className="mh-file-lines">
                      <div className="mh-fname">{importName || '导入数据'}</div>
                      <div className="mh-fmeta">{importEntries.length} 个条目 · 已读取</div>
                    </div>
                    <span className="mh-ok-dot">
                      <i />
                      解析成功
                    </span>
                    <button
                      className="btn small ghost"
                      onClick={() => {
                        setImportStep('source')
                        setImportEntries([])
                        setImportSelected(new Set())
                        setImportError('')
                      }}
                    >
                      更换来源
                    </button>
                  </div>
                  {importError ? <div className="mh-import-error">{importError}</div> : null}
                  <div className="mh-summary">
                    <span className="mh-sum-pill green">
                      <i />
                      可导入 {importableNow} 个
                    </span>
                    <span className="mh-sum-pill gray">
                      <i />
                      已存在 {dupCount} 个 · {dupMode === 'skip' ? '默认跳过' : '将覆盖'}
                    </span>
                    {invalidCount > 0 ? (
                      <span className="mh-sum-pill red">
                        <i />
                        格式有误 {invalidCount} 个 · 不会导入
                      </span>
                    ) : null}
                  </div>
                  <div className="mh-import-table">
                    <div className="mh-it-head">
                      <span className="mh-cb on">
                        <Icon name="check" size={10} />
                      </span>
                      <span>模型 ID / Base URL</span>
                      <span>协议</span>
                      <span>校验结果</span>
                    </div>
                    {importEntries.map((entry, index) => {
                      const d = entry.data
                      const isDup = Boolean(entry.duplicateOf)
                      const canPick = !entry.error && Boolean(d) && (dupMode === 'overwrite' || !isDup)
                      const checked = canPick && importSelected.has(index)
                      return (
                        <div key={index} className={`mh-it-row ${entry.error ? 'err' : isDup ? 'skip' : ''}`}>
                          <button
                            type="button"
                            className={`mh-cb ${checked ? 'on' : ''} ${canPick ? '' : 'dash'}`}
                            disabled={!canPick}
                            onClick={() => toggleImportEntry(index)}
                            aria-label={`选择第 ${index + 1} 条`}
                          >
                            {checked ? <Icon name="check" size={10} /> : canPick ? null : <span>–</span>}
                          </button>
                          <div className="mh-it-main">
                            <div className="mh-it-name">{d ? d.modelId : `第 ${index + 1} 条`}</div>
                            <div className="mh-it-url">{d ? d.baseUrl : entry.error || '无效条目'}</div>
                          </div>
                          <div className="mh-it-proto">{d ? protocolShortLabel(d.protocol) : '—'}</div>
                          <div className={`mh-it-state ${entry.error ? 'err' : isDup && dupMode === 'skip' ? 'skip' : ''}`}>
                            {entry.error ? (
                              <>
                                <Icon name="x" size={12} />
                                {entry.error}
                              </>
                            ) : isDup ? (
                              dupMode === 'overwrite' ? (
                                `已存在 · ${entry.duplicateOf || '同名'} · 将覆盖`
                              ) : (
                                `已存在 · ${entry.duplicateOf || '同名'} · 跳过`
                              )
                            ) : (
                              <>
                                <Icon name="check" size={12} />
                                待导入 · 新模型
                              </>
                            )}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                  <div className="mh-import-opts">
                    <span>重复项处理：</span>
                    <span className="mh-select-mini">
                      <select value={dupMode} onChange={(e) => changeDupMode(e.target.value as 'skip' | 'overwrite')}>
                        <option value="skip">跳过已存在的模型</option>
                        <option value="overwrite">覆盖已存在的模型</option>
                      </select>
                    </span>
                    <span style={{ flex: 1 }} />
                    <span className="mh-import-help">按「模型 ID + Base URL」判断重复</span>
                  </div>
                  <div className="mh-import-note">
                    <Icon name="info" size={12} />
                    <span>
                      覆盖已有模型时保留原 API Key（除非导入 JSON 显式提供新的 apiKey）；名称、所属引擎、价格与启用状态按导入内容更新。导入的 apiKey 保存时使用系统安全存储加密，不写入日志或列表。
                    </span>
                  </div>
                </>
              )}
            </div>
            <div className="mh-import-foot">
              {importStep === 'preview' ? (
                <span className="mh-selection-note">
                  已选 <b>{importableCount}</b> 个待导入模型
                </span>
              ) : (
                <span className="mh-selection-note">文件只在本机处理</span>
              )}
              <span style={{ flex: 1 }} />
              <button className="btn" disabled={importBusy} onClick={() => setImportOpen(false)}>
                取消
              </button>
              {importStep === 'preview' ? (
                <button className="btn primary" disabled={importBusy || importableCount === 0} onClick={() => void applyImport()}>
                  {importBusy ? '导入中…' : `导入 ${importableCount} 个模型`}
                </button>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </>
  )
}
