import { useCallback, useEffect, useState } from 'react'
import { AGENT_KEYS, AGENTS, resolveAgentManifest } from '@shared/agents'
import { DEFAULT_RUN_MODE, RUN_MODES, getRunMode } from '@shared/modes'
import { customModelsForAgent, resolveNewSessionModel } from '@shared/models'
import type { AgentKey, ReleaseNodeConfig, ReleasePlatform, SupervisorConfig, Workflow, WorkflowRun, WorkflowSchedule, WorkflowStep } from '@shared/types'
import {
  DEFAULT_RELEASE_PLATFORMS,
  RELEASE_PLATFORM_KEYS,
  RELEASE_PLATFORM_LABELS,
  RELEASE_PRODUCT_CATALOG,
  releasePlatformsText,
  releaseProductsText
} from '@shared/release-stages'
import { IPC } from '@shared/ipc'
import { call, on } from '../api'
import { useUiStore } from '../stores/ui.store'
import { useSettingsStore } from '../stores/settings.store'
import { AgentAvatar, Icon } from './icons'
import { Markdown } from './Markdown'

const ROLE_LABEL: Record<string, string> = {
  supervisor: '主管规划',
  reviewer: '评审',
  summary: '汇总',
  approval: '审批',
  worker: ''
}
if (__DAWNSTACK_LOCAL_RELEASE__) ROLE_LABEL.release = '发布版本'

const ARTIFACT_KIND_LABEL: Record<string, string> = {
  patch: '补丁',
  diff: 'Diff',
  report: '文档',
  summary: '运行报告',
  conflict: '冲突报告',
  file: '文件'
}

function formatBytes(n?: number): string {
  if (!n || n <= 0) return ''
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

const STATUS_TEXT: Record<string, string> = {
  pending: '等待中',
  running: '执行中',
  waiting_approval: '等待审批',
  success: '成功',
  error: '失败',
  stopped: '已停止',
  skipped: '已跳过'
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function newStep(index: number, kind: 'agent' | 'release' = 'agent'): WorkflowStep {
  if (__DAWNSTACK_LOCAL_RELEASE__ && kind === 'release') {
    return {
      id: `step_${Date.now().toString(36)}_${index}`,
      name: `发布版本节点 ${index + 1}`,
      agentKey: 'deveco',
      mode: DEFAULT_RUN_MODE,
      promptTemplate: '发布新版本',
      kind: 'release',
      // 产品默认留空，要求显式选择（绝不默认全选）；平台默认全选，等价历史 Windows + macOS 行为。
      release: { scope: 'both', products: [], platforms: [...DEFAULT_RELEASE_PLATFORMS] }
    }
  }
  return {
    id: `step_${Date.now().toString(36)}_${index}`,
    name: `节点 ${index + 1}`,
    agentKey: 'deveco',
    mode: DEFAULT_RUN_MODE,
    promptTemplate: index === 0 ? '{{input}}' : '请基于以下内容继续处理：\n\n{{prev}}'
  }
}

export function FlowPage(): React.JSX.Element {
  const toast = useUiStore((s) => s.toast)
  const settings = useSettingsStore((s) => s.settings)
  const [workflows, setWorkflows] = useState<Workflow[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [draft, setDraft] = useState<Workflow | null>(null)
  const [newName, setNewName] = useState('')
  const [input, setInput] = useState('')
  const [running, setRunning] = useState(false)
  const [activeRun, setActiveRun] = useState<WorkflowRun | null>(null)
  const [runHistory, setRunHistory] = useState<WorkflowRun[]>([])
  const [approvalComments, setApprovalComments] = useState<Record<number, string>>({})
  const [saving, setSaving] = useState(false)
  const [tab, setTab] = useState<'design' | 'run' | 'analytics'>('design')
  const [expandedSteps, setExpandedSteps] = useState<Record<string, boolean>>({})
  const [processOpen, setProcessOpen] = useState(false)
  const [expandedRunSteps, setExpandedRunSteps] = useState<Record<string, boolean>>({})
  const [autoRefresh, setAutoRefresh] = useState<boolean>(() => {
    try {
      return localStorage.getItem('qs.wfAnalyticsAutoRefresh') === '1'
    } catch {
      return false
    }
  })
  const [refreshSec, setRefreshSec] = useState<number>(() => {
    try {
      const v = Number(localStorage.getItem('qs.wfAnalyticsRefreshSec'))
      return Number.isFinite(v) && v >= 5 ? Math.min(3600, Math.round(v)) : 30
    } catch {
      return 30
    }
  })
  const [lastRefreshedAt, setLastRefreshedAt] = useState<number>(0)

  useEffect(() => {
    setProcessOpen(false)
    setExpandedRunSteps({})
  }, [activeRun?.id])

  const selectWorkflow = useCallback((wf: Workflow | null) => {
    setDraft(wf ? { ...wf, steps: wf.steps.map((s) => ({ ...s })) } : null)
    setSelectedId(wf?.id ?? null)
  }, [])

  const loadList = useCallback(
    async (preferId?: string) => {
      try {
        const list = await call<Workflow[]>(IPC.workflowList)
        setWorkflows(list)
        const next = (preferId && list.find((w) => w.id === preferId)) || list[0]
        return { list, next }
      } catch (e) {
        toast(errText(e))
        return { list: [], next: undefined }
      }
    },
    [toast]
  )

  useEffect(() => {
    void (async () => {
      const { next } = await loadList()
      if (next) selectWorkflow(next)
      try {
        const runs = await call<WorkflowRun[]>(IPC.workflowRuns)
        setRunHistory(runs)
        if (runs[0]) setActiveRun(runs[0])
      } catch {
        // ignore
      }
    })()
    const offP = on<WorkflowRun>(IPC.evtWorkflowProgress, (run) => setActiveRun(run))
    const offD = on<WorkflowRun>(IPC.evtWorkflowDone, (run) => {
      setActiveRun(run)
      setRunHistory((prev) => [run, ...prev.filter((x) => x.id !== run.id)].slice(0, 50))
      setApprovalComments({})
      setRunning(false)
      toast(
        run.status === 'success'
          ? `工作流完成：${run.workflowName}`
          : run.status === 'stopped'
            ? `工作流已停止：${run.workflowName}`
            : `工作流执行失败：${run.workflowName}`
      )
    })
    return () => {
      offP()
      offD()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const createWorkflow = async (): Promise<void> => {
    const name = newName.trim()
    if (!name) {
      toast('请输入工作流名称')
      return
    }
    try {
      const wf = await call<Workflow>(IPC.workflowSave, {
        name,
        description: '',
        mode: 'steps',
        variables: {},
        workDir: '',
        isolation: 'none',
        mergeReview: false,
        steps: [newStep(0)]
      })
      setNewName('')
      await loadList(wf.id)
      selectWorkflow(wf)
      toast(`已创建工作流：${wf.name}`)
    } catch (e) {
      toast(errText(e))
    }
  }

  const saveWorkflow = async (): Promise<void> => {
    if (!draft || saving) return
    if (!draft.name.trim()) {
      toast('工作流名称不能为空')
      return
    }
    if (draft.steps.some((s) => !s.promptTemplate.trim())) {
      toast('存在空的提示词模板')
      return
    }
    setSaving(true)
    try {
      const mode = draft.mode === 'supervisor' ? 'supervisor' : 'steps'
      const saved = await call<Workflow>(IPC.workflowSave, {
        id: draft.builtin ? undefined : draft.id,
        name: draft.name.trim(),
        description: draft.description,
        mode,
        supervisor: mode === 'supervisor' ? draft.supervisor : undefined,
        variables: draft.variables || {},
        workDir: (draft.workDir || '').trim(),
        isolation: draft.isolation || 'none',
        mergeReview: !!draft.mergeReview,
        schedule: draft.schedule,
        steps: draft.steps
      })
      // 内置模板保存时作为自定义副本新增（避免直接改写内置模板）
      if (draft.builtin) {
        toast(`已另存为自定义工作流：${saved.name}`)
      } else {
        toast('工作流已保存')
      }
      await loadList(saved.id)
      selectWorkflow(saved)
    } catch (e) {
      toast(errText(e))
    } finally {
      setSaving(false)
    }
  }

  const deleteWorkflow = async (wf: Workflow): Promise<void> => {
    if (wf.builtin) {
      toast(`内置模板不可删除，可复制后修改`)
      return
    }
    try {
      await call(IPC.workflowDelete, { id: wf.id })
      const { list, next } = await loadList()
      selectWorkflow(next || null)
      toast(`已删除工作流：${wf.name}`)
      void list
    } catch (e) {
      toast(errText(e))
    }
  }

  const duplicateBuiltin = async (wf: Workflow): Promise<void> => {
    try {
      const idMap = new Map<string, string>()
      const copiedSteps = wf.steps.map((s) => {
        const id = `step_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`
        idMap.set(s.id, id)
        return { ...s, id }
      })
      for (const st of copiedSteps) {
        if (st.dependsOn) st.dependsOn = st.dependsOn.map((d) => idMap.get(d)).filter((x): x is string => !!x)
      }
      const copy = await call<Workflow>(IPC.workflowSave, {
        name: `${wf.name}（副本）`,
        description: wf.description,
        mode: wf.mode || 'steps',
        supervisor: wf.supervisor,
        variables: wf.variables || {},
        workDir: wf.workDir || '',
        isolation: wf.isolation || 'none',
        mergeReview: !!wf.mergeReview,
        schedule: wf.schedule,
        steps: copiedSteps
      })
      await loadList(copy.id)
      selectWorkflow(copy)
      toast('已创建自定义副本')
    } catch (e) {
      toast(errText(e))
    }
  }

  const updateStep = (idx: number, patch: Partial<WorkflowStep>): void => {
    setDraft((d) => (d ? { ...d, steps: d.steps.map((s, i) => (i === idx ? { ...s, ...patch } : s)) } : d))
  }

  /** 发布节点产品多选：至少保留一项，取消最后一项时 toast 拦截并保持原选择。 */
  const toggleReleaseProduct = (idx: number, productId: string): void => {
    if (!draft) return
    const cur = draft.steps[idx]?.release?.products || []
    let next: string[]
    if (cur.includes(productId)) {
      if (cur.length <= 1) {
        toast('至少需要选择一个要发布的产品')
        return
      }
      next = cur.filter((id) => id !== productId)
    } else {
      next = RELEASE_PRODUCT_CATALOG.filter((item) => item.id === productId || cur.includes(item.id)).map((item) => item.id)
    }
    const rel = draft.steps[idx]?.release || {}
    const merged = { ...rel, products: next }
    const normalized = normalizeReleaseRepoFields(merged, next)
    updateStep(idx, {
      release: { ...merged, productRepos: normalized.productRepos, repoDirs: normalized.repoDirs }
    })
  }

  /** 发布节点平台多选：至少保留一项，取消最后一项时 toast 拦截并保持原选择。 */
  const toggleReleasePlatform = (idx: number, platform: ReleasePlatform): void => {
    if (!draft) return
    const cur = draft.steps[idx]?.release?.platforms || DEFAULT_RELEASE_PLATFORMS
    let next: ReleasePlatform[]
    if (cur.includes(platform)) {
      if (cur.length <= 1) {
        toast('至少需要选择一个要发布的平台')
        return
      }
      next = cur.filter((key) => key !== platform)
    } else {
      next = RELEASE_PLATFORM_KEYS.filter((key) => key === platform || cur.includes(key))
    }
    updateStep(idx, { release: { ...(draft.steps[idx]?.release || {}), platforms: next } })
  }

  const pickWorkDir = async (): Promise<void> => {
    if (!draft) return
    try {
      const dir = await call<string | null>(IPC.dialogPickDirectory, {
        title: '选择工作流协作工作目录',
        defaultPath: draft.workDir || undefined
      })
      if (dir) setDraft((d) => (d ? { ...d, workDir: dir } : d))
    } catch (e) {
      toast(errText(e))
    }
  }

  const pickStepWorkDir = async (idx: number): Promise<void> => {
    if (!draft) return
    try {
      const dir = await call<string | null>(IPC.dialogPickDirectory, {
        title: '选择节点工作目录',
        defaultPath: draft.steps[idx]?.workDir || draft.workDir || undefined
      })
      if (dir) updateStep(idx, { workDir: dir })
    } catch (e) {
      toast(errText(e))
    }
  }

  const pickReleaseRepo = __DAWNSTACK_LOCAL_RELEASE__
    ? async (idx: number): Promise<void> => {
        if (!draft) return
        try {
          const dir = await call<string | null>(IPC.dialogPickDirectory, {
            title: '选择发布版本节点的 Git 仓库目录',
            defaultPath: draft.steps[idx]?.release?.repoDir || draft.workDir || undefined
          })
          if (dir) updateStep(idx, { release: { ...(draft.steps[idx]?.release || {}), repoDir: dir } })
        } catch (e) {
          toast(errText(e))
        }
      }
    : null

  /**
   * 多产品发布：按当前已选产品顺序，把「产品 → 源码目录」映射归一化成
   * `productRepos`（显式映射）与 `repoDirs`（去重后的目录顺序列表）。
   * 产品减到 1 个或没有映射时返回空对象，保证节点配置回落到旧的单目录行为。
   */
  const normalizeReleaseRepoFields = (
    rel: ReleaseNodeConfig,
    products: string[]
  ): Pick<ReleaseNodeConfig, 'productRepos' | 'repoDirs'> => {
    if (products.length <= 1) return { productRepos: undefined, repoDirs: undefined }
    const raw = Array.isArray(rel.productRepos) ? rel.productRepos : []
    const productRepos = products
      .map((id) => {
        const hit = raw.find((item) => (item.productId || '') === id)
        const dir = (hit?.repoDir || '').trim()
        return dir ? { productId: id, repoDir: dir } : null
      })
      .filter((item): item is { productId: string; repoDir: string } => !!item)
    if (productRepos.length === 0) return { productRepos: undefined, repoDirs: undefined }
    const repoDirs = Array.from(new Set(productRepos.map((item) => item.repoDir)))
    return { productRepos, repoDirs }
  }

  /** 写入/清除某个已选产品的工程源码目录（仅多产品选择时可用）。 */
  const setReleaseProductRepo = (idx: number, productId: string, repoDir: string): void => {
    if (!draft) return
    const rel = draft.steps[idx]?.release || {}
    const products = Array.isArray(rel.products) ? rel.products : []
    const raw = Array.isArray(rel.productRepos) ? rel.productRepos : []
    const dir = repoDir.trim()
    const nextRaw = raw.filter((item) => (item.productId || '') !== productId)
    if (dir) nextRaw.push({ productId, repoDir: dir })
    const merged = { ...rel, productRepos: nextRaw }
    const normalized = normalizeReleaseRepoFields(merged, products)
    updateStep(idx, {
      release: { ...merged, productRepos: normalized.productRepos, repoDirs: normalized.repoDirs }
    })
  }

  const pickReleaseProductRepo = __DAWNSTACK_LOCAL_RELEASE__
    ? async (idx: number, productId: string): Promise<void> => {
        if (!draft) return
        const rel = draft.steps[idx]?.release
        const cur = (rel?.productRepos || []).find((item) => (item.productId || '') === productId)?.repoDir
        try {
          const dir = await call<string | null>(IPC.dialogPickDirectory, {
            title: '选择该产品的工程源码目录',
            defaultPath: cur || rel?.repoDir || draft.workDir || undefined
          })
          if (dir) setReleaseProductRepo(idx, productId, dir)
        } catch (e) {
          toast(errText(e))
        }
      }
    : null


  const updateSupervisor = (patch: Partial<SupervisorConfig>): void => {
    setDraft((d) => {
      if (!d) return d
      const cur: SupervisorConfig = d.supervisor || {
        agentKey: 'deveco',
        reviewerAgentKey: 'opencode',
        aggregatorAgentKey: 'workbuddy',
        maxNodes: 6,
        timeoutSec: 180
      }
      return { ...d, supervisor: { ...cur, ...patch } }
    })
  }

  const addVariable = (): void => {
    setDraft((d) => {
      if (!d) return d
      const vars = { ...(d.variables || {}) }
      let i = Object.keys(vars).length + 1
      while (`变量${i}` in vars) i++
      vars[`变量${i}`] = ''
      return { ...d, variables: vars }
    })
  }

  const renameVariable = (idx: number, nextKey: string): void => {
    setDraft((d) => {
      if (!d) return d
      const entries = Object.entries(d.variables || {})
      if (!entries[idx]) return d
      entries[idx] = [nextKey, entries[idx][1]]
      const vars: Record<string, string> = {}
      for (const [k, v] of entries) if (k.trim()) vars[k] = v
      return { ...d, variables: vars }
    })
  }

  const updateVariableValue = (key: string, value: string): void => {
    setDraft((d) => (d ? { ...d, variables: { ...(d.variables || {}), [key]: value } } : d))
  }

  const removeVariable = (key: string): void => {
    setDraft((d) => {
      if (!d) return d
      const vars = { ...(d.variables || {}) }
      delete vars[key]
      return { ...d, variables: vars }
    })
  }

  const openArtifact = async (filePath: string): Promise<void> => {
    try {
      await call(IPC.appOpenPath, filePath)
    } catch (e) {
      toast(errText(e))
    }
  }

  const refreshRuns = async (silent = false): Promise<void> => {
    try {
      const runs = await call<WorkflowRun[]>(IPC.workflowRuns)
      setRunHistory(runs)
      setLastRefreshedAt(Date.now())
      setActiveRun((prev) => {
        if (!prev) return prev
        return runs.find((r) => r.id === prev.id) || prev
      })
      if (!silent) toast('运行记录已刷新')
    } catch (e) {
      if (!silent) toast(errText(e))
    }
  }

  useEffect(() => {
    try {
      localStorage.setItem('qs.wfAnalyticsAutoRefresh', autoRefresh ? '1' : '0')
      localStorage.setItem('qs.wfAnalyticsRefreshSec', String(refreshSec))
    } catch {
      // ignore
    }
  }, [autoRefresh, refreshSec])

  useEffect(() => {
    if (tab !== 'analytics' || !autoRefresh) return undefined
    const ms = Math.max(5, refreshSec) * 1000
    const timer = window.setInterval(() => {
      void refreshRuns(true)
    }, ms)
    return () => window.clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, autoRefresh, refreshSec])

  const updateSchedule = (patch: Partial<WorkflowSchedule>): void => {
    setDraft((d) => {
      if (!d) return d
      const cur: WorkflowSchedule = d.schedule || { enabled: false, mode: 'interval', intervalMinutes: 60, input: '' }
      return { ...d, schedule: { ...cur, ...patch } }
    })
  }

  const stepDepsText = (step: WorkflowStep): string => {
    if (!draft || !step.dependsOn?.length) return ''
    return step.dependsOn
      .map((id) => draft.steps.findIndex((x) => x.id === id) + 1)
      .filter((n) => n > 0)
      .join(',')
  }

  const setStepDeps = (idx: number, text: string): void => {
    if (!draft) return
    const ids = text
      .split(/[,，\s]+/)
      .map((x) => Number(x.trim()))
      .filter((n) => Number.isInteger(n) && n >= 1 && n <= draft.steps.length && n - 1 !== idx)
      .map((n) => draft.steps[n - 1]?.id)
      .filter((x): x is string => !!x)
    updateStep(idx, { dependsOn: Array.from(new Set(ids)) })
  }

  const setStepFileScope = (idx: number, text: string): void => {
    const list = text
      .split(/[,，\n]+/)
      .map((x) => x.trim())
      .filter(Boolean)
    updateStep(idx, { fileScope: list })
  }

  const decideApproval = async (runId: string, stepIndex: number, approved: boolean): Promise<void> => {
    try {
      await call(IPC.workflowApprove, { runId, stepIndex, approved, comment: approvalComments[stepIndex] || undefined })
      toast(approved ? '已通过审批' : '已驳回审批')
    } catch (e) {
      toast(errText(e))
    }
  }

  const rollbackRun = async (runId: string): Promise<void> => {
    try {
      const res = await call<{ ok: boolean; restored: number; removed: number }>(IPC.workflowRollback, { runId })
      toast(`已回滚本次合并：恢复 ${res.restored} 个文件，移除 ${res.removed} 个新增文件`)
      const runs = await call<WorkflowRun[]>(IPC.workflowRuns)
      setRunHistory(runs)
      const updated = runs.find((r) => r.id === runId)
      if (updated) setActiveRun(updated)
    } catch (e) {
      toast(errText(e))
    }
  }

  const exportRun = async (runId: string, format: 'md' | 'doc' | 'docx' | 'xlsx' | 'pdf'): Promise<void> => {
    try {
      const res = await call<{ canceled: boolean; path?: string }>(IPC.workflowExportReport, { runId, format })
      if (!res.canceled && res.path) toast(`已导出运行报告：${res.path}`)
    } catch (e) {
      toast(errText(e))
    }
  }

  const rerunRun = async (run: WorkflowRun): Promise<void> => {
    if (running) {
      toast('当前有工作流正在执行，请等待完成后再重新执行')
      return
    }
    setTab('run')
    setProcessOpen(false)
    setExpandedRunSteps({})
    setInput(run.input || '')
    setRunning(true)
    setActiveRun(null)
    try {
      const res = await call<WorkflowRun>(IPC.workflowRun, { workflowId: run.workflowId, input: run.input || '' })
      setActiveRun(res)
      setRunHistory((prev) => [res, ...prev.filter((x) => x.id !== res.id)].slice(0, 50))
      toast(`已重新执行：${res.workflowName} · ${STATUS_TEXT[res.status] || res.status}`)
    } catch (e) {
      toast(errText(e))
    } finally {
      setRunning(false)
    }
  }

  const downloadStep = async (runId: string, stepIndex: number, format: 'docx' | 'xlsx' | 'md' | 'doc' | 'pdf' = 'docx'): Promise<void> => {
    try {
      const res = await call<{ canceled: boolean; path?: string; paths?: string[] }>(IPC.workflowExportStep, { runId, stepIndex, format })
      const label = format === 'xlsx' ? 'Excel' : 'Word'
      if (!res.canceled && res.path) {
        if (res.paths && res.paths.length > 1) toast(`已分别生成 ${res.paths.length} 个 ${label} 文档并保存到：${res.path}`)
        else toast(`已下载 ${label} 文档：${res.path}`)
      }
    } catch (e) {
      toast(errText(e))
    }
  }

  const downloadRunDocs = async (runId: string, format: 'docx' | 'xlsx' = 'docx'): Promise<void> => {
    try {
      const res = await call<{ canceled: boolean; dir?: string; files?: string[] }>(IPC.workflowExportDocs, { runId, format })
      const label = format === 'xlsx' ? 'Excel' : 'Word'
      if (!res.canceled && res.dir) toast(`已分别生成 ${res.files?.length || 0} 个 ${label} 文档并保存到：${res.dir}`)
    } catch (e) {
      toast(errText(e))
    }
  }

  const downloadArtifact = async (runId: string, artifactId: string, name: string): Promise<void> => {
    try {
      const res = await call<{ canceled: boolean; path?: string }>(IPC.workflowDownloadArtifact, { runId, artifactId })
      if (!res.canceled && res.path) toast(`已下载附件：${res.path}`)
      void name
    } catch (e) {
      toast(errText(e))
    }
  }

  const exportTemplate = async (): Promise<void> => {
    if (!draft) return
    try {
      const res = await call<{ canceled: boolean; path?: string }>(IPC.workflowExportTemplate, { id: draft.id })
      if (!res.canceled && res.path) toast(`已导出模板：${res.path}`)
    } catch (e) {
      toast(errText(e))
    }
  }

  const importTemplate = async (): Promise<void> => {
    try {
      const imported = await call<Workflow | null>(IPC.workflowImportTemplate)
      if (!imported) return
      await loadList(imported.id)
      selectWorkflow(imported)
      toast(`已导入模板：${imported.name}`)
    } catch (e) {
      toast(errText(e))
    }
  }

  const runWorkflow = async (): Promise<void> => {
    if (!draft || running) return
    // 发布节点前置校验：未选产品或未选平台时不发起运行，并给出提示。
    if (__DAWNSTACK_LOCAL_RELEASE__) {
      for (const step of draft.steps) {
        if (step.kind !== 'release') continue
        if ((step.release?.products || []).length === 0) {
          toast('发布版本节点至少需要选择一个要发布的产品')
          return
        }
        if ((step.release?.platforms || DEFAULT_RELEASE_PLATFORMS).length === 0) {
          toast('发布版本节点至少需要选择一个要发布的平台')
          return
        }
      }
    }
    setRunning(true)
    setActiveRun(null)
    try {
      const res = await call<WorkflowRun>(IPC.workflowRun, { workflowId: draft.id, input })
      setActiveRun(res)
    } catch (e) {
      toast(errText(e))
    } finally {
      setRunning(false)
    }
  }

  const cancelRun = async (): Promise<void> => {
    if (!activeRun) return
    try {
      await call(IPC.workflowCancel, { runId: activeRun.id })
      toast('正在停止工作流…')
    } catch (e) {
      toast(errText(e))
    }
  }

  const stepAgent = (key: AgentKey) => resolveAgentManifest(key)

  const stepModelOptions = (agentKey: AgentKey) => {
    const manifest = resolveAgentManifest(agentKey)
    const custom = customModelsForAgent(settings?.customModels, agentKey)
    const auto = settings ? resolveNewSessionModel(settings, agentKey) || manifest.defaultModel : manifest.defaultModel
    return { auto, custom, presets: manifest.models }
  }

  const templateAnalytics = (() => {
    const runs = draft ? runHistory.filter((r) => r.workflowId === draft.id) : runHistory
    const successRuns = runs.filter((r) => r.status === 'success').length
    const totalTokens = runs.reduce((a, r) => a + r.steps.reduce((b, st) => b + (st.totalTokens || 0), 0), 0)
    const totalDuration = runs.reduce((a, r) => a + Math.max(0, (r.finishedAt || r.startedAt) - r.startedAt), 0)
    const priceMap = new Map((settings?.customModels || []).map((c) => [c.modelId, c]))
    let totalCost = 0
    for (const r of runs) {
      for (const st of r.steps) {
        const cfg = st.model ? priceMap.get(st.model) : undefined
        if (cfg && ((cfg.inputPricePerM || 0) > 0 || (cfg.outputPricePerM || 0) > 0)) {
          totalCost += ((st.promptTokens || 0) / 1_000_000) * (cfg.inputPricePerM || 0) + ((st.completionTokens || 0) / 1_000_000) * (cfg.outputPricePerM || 0)
        }
      }
    }
    const latestRun = runs.find((r) => r.steps.length > 0)
    type StepDef = {
      key: string
      name: string
      agentKey: string
      mode: string
      kind: 'agent' | 'approval' | 'release'
      role: string
      parallelGroup?: string
      timeoutSec?: number
    }
    const orderedDefs: StepDef[] =
      draft && draft.mode !== 'supervisor' && draft.steps.length > 0
        ? draft.steps.map((s) => ({
            key: s.id,
            name: s.name,
            agentKey: s.agentKey,
            mode: s.mode || DEFAULT_RUN_MODE,
            kind: s.kind === 'approval' ? 'approval' : s.kind === 'release' ? 'release' : 'agent',
            role: s.kind === 'approval' ? 'approval' : s.kind === 'release' ? 'release' : 'worker',
            parallelGroup: s.parallelGroup,
            timeoutSec: s.timeoutSec
          }))
        : (latestRun?.steps || []).map((st) => ({
            key: st.stepId,
            name: st.name,
            agentKey: st.agentKey,
            mode: st.mode || DEFAULT_RUN_MODE,
            kind: st.kind === 'approval' ? 'approval' : st.kind === 'release' ? 'release' : 'agent',
            role: st.role || 'worker',
            parallelGroup: st.parallelGroup
          }))
    const rows = orderedDefs.map((def, index) => {
      let count = 0
      let success = 0
      let error = 0
      let skipped = 0
      let tokens = 0
      let duration = 0
      let lastStatus = ''
      let lastRunAt = -1
      let latestRunId: string | undefined
      let latestStepIndex: number | undefined
      for (const r of runs) {
        const st =
          r.steps.find((x) => x.stepId === def.key) ||
          r.steps.find((x) => x.name === def.name && x.agentKey === def.agentKey)
        if (!st) continue
        count++
        if (st.status === 'success') success++
        else if (st.status === 'error') error++
        else if (st.status === 'skipped') skipped++
        tokens += st.totalTokens || 0
        duration += st.durationMs || 0
        if (r.startedAt > lastRunAt) {
          lastRunAt = r.startedAt
          lastStatus = st.status
          latestRunId = r.id
          latestStepIndex = st.index
        }
      }
      return {
        ...def,
        order: index + 1,
        count,
        success,
        error,
        skipped,
        tokens,
        avgDuration: count > 0 ? duration / count : 0,
        lastStatus,
        latestRunId,
        latestStepIndex
      }
    })
    return {
      total: runs.length,
      successRuns,
      successRate: runs.length ? Math.round((successRuns / runs.length) * 100) : 0,
      totalTokens,
      totalCost,
      avgDuration: runs.length ? totalDuration / runs.length : 0,
      rows,
      runs
    }
  })()

  const isSupervisor = (draft?.mode || 'steps') === 'supervisor'
  const supCfg: SupervisorConfig = draft?.supervisor || {
    agentKey: 'deveco',
    reviewerAgentKey: 'opencode',
    aggregatorAgentKey: 'workbuddy',
    maxNodes: 6,
    timeoutSec: 180
  }
  const varEntries = Object.entries(draft?.variables || {})
  const builtinList = workflows.filter((w) => w.builtin)
  const customList = workflows.filter((w) => !w.builtin)

  const renderSideItem = (wf: Workflow): React.JSX.Element => (
    <div
      key={wf.id}
      className={`wf-side-item ${wf.id === selectedId ? 'active' : ''}`}
      onClick={() => selectWorkflow(wf)}
      title={wf.description || wf.name}
    >
      <div className="wf-side-ico">
        <Icon name="flow" size={14} />
      </div>
      <div className="wf-side-info">
        <div className="wf-side-name">
          <span>{wf.name}</span>
          {wf.builtin ? <span className="badge-soft">内置</span> : null}
        </div>
        <div className="wf-side-meta">
          {wf.mode === 'supervisor'
            ? `主管调度 · 最多 ${wf.supervisor?.maxNodes || 6} 个任务`
            : `${wf.steps.length} 个节点`}
          {(wf.isolation || 'none') !== 'none' ? ' · 隔离' : ''}
        </div>
      </div>
      {!wf.builtin ? (
        <button
          className="wf-side-del"
          title="删除工作流"
          onClick={(e) => {
            e.stopPropagation()
            void deleteWorkflow(wf)
          }}
        >
          <Icon name="close" size={11} />
        </button>
      ) : null}
    </div>
  )

  return (
    <div className="wf-studio">
      <aside className="card wf-side">
        <div className="wf-side-head">
          <span className="wf-side-title">工作流模板</span>
          <span className="more">{workflows.length} 个</span>
        </div>
        <div className="wf-side-list">
          <div className="wf-side-group-label">内置模板 · {builtinList.length}</div>
          {builtinList.map(renderSideItem)}
          <div className="wf-side-group-label">我的工作流 · {customList.length}</div>
          {customList.length === 0 ? (
            <div className="wf-side-empty">暂无自定义工作流，可从内置模板创建副本或新建</div>
          ) : (
            customList.map(renderSideItem)
          )}
        </div>
        <div className="wf-side-footer">
          <div className="wf-side-create">
            <input
              className="mini-input"
              type="text"
              placeholder="新工作流名称"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void createWorkflow()
              }}
            />
            <button className="btn primary" style={{ height: 30, fontSize: 12.5, flex: 'none' }} onClick={() => void createWorkflow()}>
              新建
            </button>
          </div>
          <div className="wf-side-actions">
            <button className="btn ghost" style={{ height: 28, fontSize: 12.5, flex: 1 }} onClick={() => void importTemplate()}>
              导入模板 JSON
            </button>
            <button className="btn ghost" style={{ height: 28, fontSize: 12.5, flex: 1 }} disabled={!draft} onClick={() => void exportTemplate()}>
              导出当前模板
            </button>
          </div>
        </div>
      </aside>

      <section className="wf-main">
        {draft ? (
          <>
            <div className="card wf-topbar">
              <div className="wf-topbar-info">
                <div className="wf-topbar-title">
                  <span className="wf-topbar-name">{draft.name || '未命名工作流'}</span>
                  {draft.builtin ? <span className="badge-soft">内置模板</span> : <span className="tag">自定义</span>}
                  <span className="wf-mode-pill">{isSupervisor ? '主管自动调度' : '固定流程'}</span>
                  {(draft.isolation || 'none') !== 'none' ? <span className="wf-mode-pill">工程隔离</span> : null}
                </div>
                <div className="wf-topbar-desc">{draft.description || '暂无描述'}</div>
              </div>
              <div className="wf-topbar-actions">
                <div className="wf-tabs">
                  <button className={`wf-tab ${tab === 'design' ? 'active' : ''}`} onClick={() => setTab('design')}>
                    编排设计
                  </button>
                  <button className={`wf-tab ${tab === 'run' ? 'active' : ''}`} onClick={() => setTab('run')}>
                    运行与产物{running ? <i className="wf-tab-dot" /> : null}
                  </button>
                  <button className={`wf-tab ${tab === 'analytics' ? 'active' : ''}`} onClick={() => setTab('analytics')}>
                    运行分析
                  </button>
                </div>
                <button className="btn primary wf-save-btn" disabled={saving} onClick={() => void saveWorkflow()}>
                  {saving ? '保存中…' : draft.builtin ? '另存为副本' : '保存'}
                </button>
              </div>
            </div>

            {tab === 'design' ? (
              <div className="wf-design">
                <section className="card wf-section">
                  <div className="wf-section-head">
                    <h3>基本信息</h3>
                    <span className="more">名称、编排模式、协作目录与工程安全</span>
                  </div>
                  <div className="wf-form-grid cols-2">
                    <div className="wf-field">
                      <label>工作流名称</label>
                      <input
                        className="mini-input wf-input"
                        type="text"
                        value={draft.name}
                        onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                      />
                    </div>
                    <div className="wf-field">
                      <label>编排模式</label>
                      <div className="wf-segmented">
                        <button
                          type="button"
                          className={!isSupervisor ? 'active' : ''}
                          onClick={() => setDraft({ ...draft, mode: 'steps' })}
                        >
                          固定流程
                        </button>
                        <button
                          type="button"
                          className={isSupervisor ? 'active' : ''}
                          onClick={() =>
                            setDraft({
                              ...draft,
                              mode: 'supervisor',
                              supervisor: draft.supervisor || {
                                agentKey: 'deveco',
                                reviewerAgentKey: 'opencode',
                                aggregatorAgentKey: 'workbuddy',
                                maxNodes: 6,
                                timeoutSec: 180
                              }
                            })
                          }
                        >
                          主管自动调度
                        </button>
                      </div>
                    </div>
                    <div className="wf-field span-2">
                      <label>描述</label>
                      <input
                        className="mini-input wf-input"
                        type="text"
                        placeholder="一句话说明该工作流用途"
                        value={draft.description}
                        onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                      />
                    </div>
                    <div className="wf-field span-2">
                      <label>协作工作目录（可选，所有节点默认共享）</label>
                      <div className="wf-input-row">
                        <input
                          className="mini-input"
                          type="text"
                          placeholder="未设置：点击右侧选择工程目录，或直接输入绝对路径"
                          value={draft.workDir || ''}
                          onChange={(e) => setDraft({ ...draft, workDir: e.target.value })}
                        />
                        <button className="btn ghost wf-btn" onClick={() => void pickWorkDir()}>
                          选择目录
                        </button>
                        {draft.workDir ? (
                          <button className="btn ghost wf-btn" onClick={() => setDraft({ ...draft, workDir: '' })}>
                            清除
                          </button>
                        ) : null}
                      </div>
                    </div>
                    <div className="wf-field">
                      <label>工程协同隔离</label>
                      <select
                        className="mini-input wf-input"
                        value={draft.isolation || 'none'}
                        onChange={(e) => setDraft({ ...draft, isolation: e.target.value as Workflow['isolation'] })}
                      >
                        <option value="none">关闭（直接写入工作目录）</option>
                        <option value="worktree">Git Worktree（非 Git 自动目录副本）</option>
                        <option value="copy">目录副本隔离</option>
                      </select>
                      <div className="wf-hint">「工作区内修改」/「完全权限」写入节点使用独立变更区，互不覆盖；完成后自动合并并检测冲突</div>
                    </div>
                    <div className="wf-field">
                      <label>合并审核</label>
                      <label className="wf-check">
                        <input
                          type="checkbox"
                          checked={!!draft.mergeReview}
                          onChange={(e) => setDraft({ ...draft, mergeReview: e.target.checked })}
                        />
                        合并前人工审核 Diff
                      </label>
                      <div className="wf-hint">开启后隔离变更合并前暂停，展示变更文件并等待人工通过/驳回</div>
                    </div>
                  </div>
                </section>

                <section className="card wf-section">
                  <div className="wf-section-head">
                    <h3>共享变量</h3>
                    <span className="more">提示词中通过 {'{{vars.名称}}'} 引用</span>
                    <button className="btn ghost wf-head-btn" onClick={addVariable}>
                      ＋ 添加变量
                    </button>
                  </div>
                  {varEntries.length === 0 ? (
                    <div className="wf-empty-line">暂无共享变量，可添加如 version / env / style 等键值对，供所有节点共享使用</div>
                  ) : (
                    <div className="wf-var-list">
                      {varEntries.map(([k, v], vidx) => (
                        <div className="wf-var-row" key={vidx}>
                          <input
                            className="mini-input wf-var-key"
                            type="text"
                            placeholder="变量名"
                            value={k}
                            onChange={(e) => renameVariable(vidx, e.target.value)}
                          />
                          <input
                            className="mini-input wf-var-val"
                            type="text"
                            placeholder="变量值"
                            value={v}
                            onChange={(e) => updateVariableValue(k, e.target.value)}
                          />
                          <button className="btn ghost wf-btn" onClick={() => removeVariable(k)}>
                            删除
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </section>

                {isSupervisor ? (
                  <section className="card wf-section">
                    <div className="wf-section-head">
                      <h3>主管调度配置</h3>
                      <span className="more">主管拆解 → 并行执行 → 自动评审 → 最终汇总</span>
                    </div>
                    <div className="wf-form-grid cols-3">
                      <div className="wf-field">
                        <label>主管 Agent</label>
                        <select
                          className="mini-input wf-input"
                          value={supCfg.agentKey}
                          onChange={(e) => updateSupervisor({ agentKey: e.target.value as AgentKey })}
                        >
                          {AGENT_KEYS.map((k) => (
                            <option key={k} value={k}>
                              {AGENTS[k].name}
                            </option>
                          ))}
                        </select>
                        <div className="wf-hint">负责任务拆解与 JSON 计划输出</div>
                      </div>
                      <div className="wf-field">
                        <label>评审 Agent</label>
                        <select
                          className="mini-input wf-input"
                          value={supCfg.reviewerAgentKey}
                          onChange={(e) => updateSupervisor({ reviewerAgentKey: e.target.value as AgentKey })}
                        >
                          {AGENT_KEYS.map((k) => (
                            <option key={k} value={k}>
                              {AGENTS[k].name}
                            </option>
                          ))}
                        </select>
                        <div className="wf-hint">对全部子任务结果交叉验证</div>
                      </div>
                      <div className="wf-field">
                        <label>汇总 Agent</label>
                        <select
                          className="mini-input wf-input"
                          value={supCfg.aggregatorAgentKey}
                          onChange={(e) => updateSupervisor({ aggregatorAgentKey: e.target.value as AgentKey })}
                        >
                          {AGENT_KEYS.map((k) => (
                            <option key={k} value={k}>
                              {AGENTS[k].name}
                            </option>
                          ))}
                        </select>
                        <div className="wf-hint">综合任务结果与评审意见定稿</div>
                      </div>
                      <div className="wf-field">
                        <label>最多任务数（1～10）</label>
                        <input
                          className="mini-input wf-input"
                          type="number"
                          min={1}
                          max={10}
                          value={supCfg.maxNodes ?? 6}
                          onChange={(e) => updateSupervisor({ maxNodes: Math.max(1, Math.min(10, Number(e.target.value) || 6)) })}
                        />
                      </div>
                      <div className="wf-field">
                        <label>节点超时（秒）</label>
                        <input
                          className="mini-input wf-input"
                          type="number"
                          min={5}
                          max={3600}
                          value={supCfg.timeoutSec ?? 180}
                          onChange={(e) => updateSupervisor({ timeoutSec: Math.max(5, Math.min(3600, Number(e.target.value) || 180)) })}
                        />
                      </div>
                    </div>
                    <div className="wf-note-box">
                      运行流程：主管 Agent 输出 JSON 拆解计划 → 动态生成子任务节点（相邻同名 parallelGroup 并行执行）→ 全部完成后自动追加「跨智能体评审 / 交叉验证」与「最终汇总定稿」。节点模型默认自动使用新建会话默认模型/自定义大模型；共享工作目录与共享变量同样生效。
                    </div>
                  </section>
                ) : (
                  <section className="card wf-section">
                    <div className="wf-section-head">
                      <h3>
                        节点编排 <span className="more">{draft.steps.length} 个节点 · 支持并行、DAG、条件、循环、重试与审批</span>
                      </h3>
                      <div style={{ display: 'flex', gap: 6 }}>
                        {__DAWNSTACK_LOCAL_RELEASE__ ? (
                          <button
                            className="btn wf-head-btn"
                            disabled={draft.steps.length >= 10}
                            onClick={() => setDraft({ ...draft, steps: [...draft.steps, newStep(draft.steps.length, 'release')] })}
                          >
                            ＋ 发布版本节点
                          </button>
                        ) : null}
                        <button
                          className="btn primary wf-head-btn"
                          disabled={draft.steps.length >= 10}
                          onClick={() => setDraft({ ...draft, steps: [...draft.steps, newStep(draft.steps.length)] })}
                        >
                          ＋ 添加节点
                        </button>
                      </div>
                    </div>
                    <div className="wf-node-list">
                      {draft.steps.map((step, idx) => {
                        const key = step.id || String(idx)
                        const expanded = !!expandedSteps[key]
                        const mo = stepModelOptions(step.agentKey)
                        const autoLabel = mo.auto.length > 22 ? mo.auto.slice(0, 20) + '…' : mo.auto
                        const advTags = [
                          step.kind === 'approval' ? '人工审批' : '',
                          __DAWNSTACK_LOCAL_RELEASE__ && step.kind === 'release'
                            ? `发布 ${step.release?.scope === 'full' ? '全量' : step.release?.scope === 'incremental' ? '增量' : '全量 + 增量'}`
                            : '',
                          __DAWNSTACK_LOCAL_RELEASE__ && step.kind === 'release'
                            ? `产品 ${releaseProductsText(step.release?.products) || '当前仓库产品'}`
                            : '',
                          __DAWNSTACK_LOCAL_RELEASE__ &&
                          step.kind === 'release' &&
                          (step.release?.products?.length || 0) > 1 &&
                          (step.release?.repoDirs?.length || 0) > 0
                            ? `${step.release?.repoDirs?.length} 个目录`
                            : '',
                          __DAWNSTACK_LOCAL_RELEASE__ && step.kind === 'release'
                            ? `平台 ${releasePlatformsText(step.release?.platforms)}`
                            : '',
                          step.dependsOn?.length ? `依赖 ${stepDepsText(step)}` : '',
                          step.condition?.trim() ? `条件 ${step.condition.trim().slice(0, 16)}` : '',
                          step.fileScope?.length ? `范围 ${step.fileScope.join(',')}` : '',
                          (step.loopCount ?? 1) > 1 ? `循环 ×${step.loopCount}` : '',
                          (step.retryCount ?? 0) > 0 ? `重试 ×${step.retryCount}` : '',
                          step.onError === 'continue' ? '失败继续' : ''
                        ].filter(Boolean)
                        return (
                          <div key={key} className={`wf-node-card ${step.kind === 'approval' ? 'is-approval' : __DAWNSTACK_LOCAL_RELEASE__ && step.kind === 'release' ? 'is-release' : ''}`}>
                            <div className="wf-node-head">
                              <span className="wf-step-no">{idx + 1}</span>
                              <input
                                className="mini-input wf-node-name"
                                type="text"
                                placeholder="节点名称"
                                value={step.name}
                                onChange={(e) => updateStep(idx, { name: e.target.value })}
                              />
                              {step.parallelGroup?.trim() ? <span className="tag">并行 · {step.parallelGroup.trim()}</span> : null}
                              {step.kind === 'approval' ? <span className="tag">人工审批</span> : null}
                              {__DAWNSTACK_LOCAL_RELEASE__ && step.kind === 'release' ? <span className="tag">发布版本</span> : null}
                              <button
                                className="btn ghost wf-node-adv-toggle"
                                onClick={() => setExpandedSteps((prev) => ({ ...prev, [key]: !prev[key] }))}
                              >
                                高级策略{advTags.length ? ` (${advTags.length})` : ''} {expanded ? '▴' : '▾'}
                              </button>
                              <button
                                className="icon-btn wf-node-del"
                                title="删除节点"
                                disabled={draft.steps.length <= 1}
                                onClick={() => setDraft({ ...draft, steps: draft.steps.filter((_, i) => i !== idx) })}
                              >
                                <Icon name="close" size={13} />
                              </button>
                            </div>

                            {step.kind === 'approval' ? (
                              <div className="wf-note-box" style={{ marginTop: 8 }}>
                                审批节点：运行到该节点会暂停并发送通知，需在「运行与产物」中点击「通过」或「驳回」后继续；审批意见会进入后续节点的 {'{{prev}}'} 与共享上下文。
                              </div>
                            ) : __DAWNSTACK_LOCAL_RELEASE__ && step.kind === 'release' ? (
                              <div className="wf-release-box">
                                <div className="wf-note-box">
                                  发布版本节点：读取指定 Git 仓库，自动更新版本号与发布说明、提交推送 main 和 v* 标签并触发发布流水线；下方可指定从仓库当前版本发布全部、仅全量安装包或仅增量更新包。不填写仓库时沿用「发布版本」页面保存的仓库。
                                </div>
                                <div className="wf-release-grid" style={{ marginTop: 9 }}>
                                  <div className="wf-field">
                                    <label>Git 仓库目录（可选）</label>
                                    <div className="wf-input-row">
                                      <input
                                        className="mini-input"
                                        type="text"
                                        placeholder="默认使用发布页仓库"
                                        value={step.release?.repoDir || ''}
                                        onChange={(e) =>
                                          updateStep(idx, { release: { ...(step.release || {}), repoDir: e.target.value } })
                                        }
                                      />
                                      <button className="btn ghost wf-btn" onClick={() => void pickReleaseRepo?.(idx)}>
                                        选择
                                      </button>
                                    </div>
                                  </div>
                                  <div className="wf-field">
                                    <label>发布版本（可选）</label>
                                    <input
                                      className="mini-input wf-input"
                                      type="text"
                                      placeholder="自动推荐下一版本"
                                      value={step.release?.version || ''}
                                      onChange={(e) =>
                                        updateStep(idx, { release: { ...(step.release || {}), version: e.target.value } })
                                      }
                                    />
                                  </div>
                                  <div className="wf-field">
                                    <label>发布范围</label>
                                    <select
                                      className="mini-input wf-input"
                                      value={step.release?.scope || 'both'}
                                      onChange={(e) =>
                                        updateStep(idx, {
                                          release: { ...(step.release || {}), scope: e.target.value as 'full' | 'incremental' | 'both' }
                                        })
                                      }
                                    >
                                      <option value="both">全量 + 增量（都发）</option>
                                      <option value="full">仅全量安装包</option>
                                      <option value="incremental">仅增量更新包</option>
                                    </select>
                                  </div>
                                </div>
                                <div className="wf-field" style={{ marginTop: 9 }}>
                                  <label>发布产品（可多选，一起发布；默认不预选，至少选择一项）</label>
                                  <div className="wf-chip-row" role="group" aria-label="发布产品" style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                                    {RELEASE_PRODUCT_CATALOG.map((item) => {
                                      const picked = (step.release?.products || []).includes(item.id)
                                      return (
                                        <button
                                          key={item.id}
                                          type="button"
                                          className={`btn ghost wf-btn wf-chip ${picked ? 'is-on' : ''}`}
                                          style={picked ? { borderColor: 'var(--accent, #4f7cff)', color: 'var(--accent, #4f7cff)' } : undefined}
                                          aria-pressed={picked}
                                          title={item.repoDir || item.id}
                                          onClick={() => toggleReleaseProduct(idx, item.id)}
                                        >
                                          {picked ? '✓ ' : ''}
                                          {item.name}
                                        </button>
                                      )
                                    })}
                                  </div>
                                  <div className="wf-note-box" style={{ marginTop: 6 }}>
                                    选项来自公开版内置产品登记表。未选择产品时节点会使用当前仓库对应的单一产品。
                                  </div>
                                </div>
                                <div className="wf-field" style={{ marginTop: 9 }}>
                                  <label>发布平台（可多选，作用于全量安装包；默认全选，至少选择一项）</label>
                                  <div className="wf-chip-row" role="group" aria-label="发布平台" style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                                    {RELEASE_PLATFORM_KEYS.map((key) => {
                                      const picked = (step.release?.platforms || DEFAULT_RELEASE_PLATFORMS).includes(key)
                                      return (
                                        <button
                                          key={key}
                                          type="button"
                                          className={`btn ghost wf-btn wf-chip ${picked ? 'is-on' : ''}`}
                                          style={picked ? { borderColor: 'var(--accent, #4f7cff)', color: 'var(--accent, #4f7cff)' } : undefined}
                                          aria-pressed={picked}
                                          onClick={() => toggleReleasePlatform(idx, key)}
                                        >
                                          {picked ? '✓ ' : ''}
                                          {RELEASE_PLATFORM_LABELS[key]}
                                        </button>
                                      )
                                    })}
                                  </div>
                                  <div className="wf-note-box" style={{ marginTop: 6 }}>
                                    平台选择作用于全量安装包；选择「仅增量」时仍保留所选平台，不会丢弃平台选择。
                                  </div>
                                </div>
                                {(step.release?.products?.length || 0) > 1 ? (
                                  <div className="wf-field" style={{ marginTop: 9 }}>
                                    <label>工程源码目录（多产品，可分别为每个产品指定目录；未指定时沿用上方仓库/发布页仓库）</label>
                                    <div className="wf-multirepo-list" role="group" aria-label="多产品工程源码目录">
                                      {(step.release?.products || []).map((pid) => {
                                        const item = RELEASE_PRODUCT_CATALOG.find((p) => p.id === pid)
                                        const cur =
                                          (step.release?.productRepos || []).find((r) => (r.productId || '') === pid)
                                            ?.repoDir || ''
                                        const fallback = item?.repoDir || ''
                                        return (
                                          <div className="wf-multirepo-row" key={pid}>
                                            <span className="wf-multirepo-name" title={pid}>
                                              {item?.name || pid}
                                            </span>
                                            <input
                                              className="mini-input wf-multirepo-input"
                                              type="text"
                                              aria-label={`${item?.name || pid} 的工程源码目录`}
                                              placeholder={fallback || '默认使用上方 Git 仓库目录'}
                                              value={cur}
                                              onChange={(e) => setReleaseProductRepo(idx, pid, e.target.value)}
                                            />
                                            <button
                                              type="button"
                                              className="btn ghost wf-btn"
                                              title="选择该产品的工程源码目录"
                                              onClick={() => void pickReleaseProductRepo?.(idx, pid)}
                                            >
                                              选择
                                            </button>
                                            <button
                                              type="button"
                                              className="btn ghost wf-btn"
                                              title="清除该产品的工程源码目录"
                                              disabled={!cur}
                                              onClick={() => setReleaseProductRepo(idx, pid, '')}
                                            >
                                              清除
                                            </button>
                                          </div>
                                        )
                                      })}
                                    </div>
                                    <div className="wf-hint">
                                      已配置 {(step.release?.repoDirs?.length || 0)} 个目录；运行时会按产品映射分别检出并发布。
                                    </div>
                                  </div>
                                ) : null}
                                <div className="wf-field" style={{ marginTop: 8 }}>
                                  <label>发布说明（可选，留空使用已有说明或自动生成）</label>
                                  <textarea
                                    className="wf-prompt"
                                    rows={3}
                                    placeholder="例如：修复…；支持变量 {{vars.version}}、{{input}}"
                                    value={step.release?.notes || ''}
                                    onChange={(e) =>
                                      updateStep(idx, { release: { ...(step.release || {}), notes: e.target.value } })
                                    }
                                  />
                                </div>
                              </div>
                            ) : (
                              <div className="wf-form-grid cols-4 wf-node-grid">
                                <div className="wf-field">
                                  <label>执行 Agent</label>
                                  <select
                                    className="mini-input wf-input"
                                    value={step.agentKey}
                                    onChange={(e) => updateStep(idx, { agentKey: e.target.value as AgentKey, model: undefined })}
                                  >
                                    {AGENT_KEYS.map((k) => (
                                      <option key={k} value={k}>
                                        {AGENTS[k].name}
                                      </option>
                                    ))}
                                  </select>
                                </div>
                                <div className="wf-field">
                                  <label>节点模型</label>
                                  <select
                                    className="mini-input wf-input"
                                    value={step.model || ''}
                                    onChange={(e) => updateStep(idx, { model: e.target.value || undefined })}
                                  >
                                    <option value="">自动 · {autoLabel}</option>
                                    {mo.custom.length > 0 ? (
                                      <optgroup label="自定义大模型">
                                        {mo.custom.map((c) => (
                                          <option key={c.id} value={c.modelId}>
                                            {c.name}（{c.modelId}）
                                          </option>
                                        ))}
                                      </optgroup>
                                    ) : null}
                                    <optgroup label="Agent 预置模型">
                                      {mo.presets.map((m) => (
                                        <option key={m} value={m}>
                                          {m}
                                        </option>
                                      ))}
                                    </optgroup>
                                  </select>
                                </div>
                                <div className="wf-field">
                                  <label>运行模式</label>
                                  <select
                                    className="mini-input wf-input"
                                    value={step.mode ? getRunMode(step.mode).key : DEFAULT_RUN_MODE}
                                    onChange={(e) => updateStep(idx, { mode: e.target.value })}
                                  >
                                    {RUN_MODES.map((m) => (
                                      <option key={m.key} value={m.key}>
                                        {m.name}
                                      </option>
                                    ))}
                                  </select>
                                </div>
                                <div className="wf-field">
                                  <label>并行分组</label>
                                  <input
                                    className="mini-input wf-input"
                                    type="text"
                                    placeholder="同组并行"
                                    title="相邻且同名节点并行执行；留空表示顺序执行"
                                    value={step.parallelGroup || ''}
                                    onChange={(e) => updateStep(idx, { parallelGroup: e.target.value })}
                                  />
                                </div>
                                <div className="wf-field span-2">
                                  <label>节点工作目录（留空继承工作流协作目录）</label>
                                  <div className="wf-input-row">
                                    <input
                                      className="mini-input"
                                      type="text"
                                      placeholder="可选：覆盖工作流协作目录"
                                      value={step.workDir || ''}
                                      onChange={(e) => updateStep(idx, { workDir: e.target.value })}
                                    />
                                    <button className="btn ghost wf-btn" onClick={() => void pickStepWorkDir(idx)}>
                                      选择目录
                                    </button>
                                    {step.workDir ? (
                                      <button className="btn ghost wf-btn" onClick={() => updateStep(idx, { workDir: '' })}>
                                        清除
                                      </button>
                                    ) : null}
                                  </div>
                                </div>
                                <div className="wf-field">
                                  <label>超时（秒）</label>
                                  <input
                                    className="mini-input wf-input"
                                    type="number"
                                    min={5}
                                    max={3600}
                                    placeholder="180"
                                    value={step.timeoutSec ?? ''}
                                    onChange={(e) => updateStep(idx, { timeoutSec: e.target.value === '' ? undefined : Number(e.target.value) })}
                                  />
                                </div>
                              </div>
                            )}

                            {expanded ? (
                              <div className="wf-node-adv">
                                <div className="wf-form-grid cols-3">
                                  <div className="wf-field">
                                    <label>前置节点（DAG，逗号分隔序号）</label>
                                    <input
                                      className="mini-input wf-input"
                                      type="text"
                                      placeholder="如 1,2；留空按顺序/并行分组执行"
                                      value={stepDepsText(step)}
                                      onChange={(e) => setStepDeps(idx, e.target.value)}
                                    />
                                  </div>
                                  <div className="wf-field">
                                    <label>条件表达式（基于上一步输出）</label>
                                    <input
                                      className="mini-input wf-input"
                                      type="text"
                                      placeholder="contains:通过 / nonempty / equals:ok / true"
                                      value={step.condition || ''}
                                      onChange={(e) => updateStep(idx, { condition: e.target.value })}
                                    />
                                  </div>
                                  <div className="wf-field">
                                    <label>文件范围（路径锁）</label>
                                    <input
                                      className="mini-input wf-input"
                                      type="text"
                                      placeholder="src/a/**, tests"
                                      value={(step.fileScope || []).join(',')}
                                      onChange={(e) => setStepFileScope(idx, e.target.value)}
                                    />
                                  </div>
                                  <div className="wf-field">
                                    <label>循环次数（1～10）</label>
                                    <input
                                      className="mini-input wf-input"
                                      type="number"
                                      min={1}
                                      max={10}
                                      value={step.loopCount ?? 1}
                                      onChange={(e) => updateStep(idx, { loopCount: Math.max(1, Math.min(10, Number(e.target.value) || 1)) })}
                                    />
                                  </div>
                                  <div className="wf-field">
                                    <label>循环终止包含</label>
                                    <input
                                      className="mini-input wf-input"
                                      type="text"
                                      placeholder="输出包含该文本时提前结束"
                                      value={step.loopUntil || ''}
                                      onChange={(e) => updateStep(idx, { loopUntil: e.target.value })}
                                    />
                                  </div>
                                  <div className="wf-field">
                                    <label>失败重试次数（0～5）</label>
                                    <input
                                      className="mini-input wf-input"
                                      type="number"
                                      min={0}
                                      max={5}
                                      value={step.retryCount ?? 0}
                                      onChange={(e) => updateStep(idx, { retryCount: Math.max(0, Math.min(5, Number(e.target.value) || 0)) })}
                                    />
                                  </div>
                                  <div className="wf-field">
                                    <label>失败策略</label>
                                    <select
                                      className="mini-input wf-input"
                                      value={step.onError || 'abort'}
                                      onChange={(e) => updateStep(idx, { onError: e.target.value as WorkflowStep['onError'] })}
                                    >
                                      <option value="abort">失败中止流程</option>
                                      <option value="continue">失败继续后续节点</option>
                                    </select>
                                  </div>
                                  <div className="wf-field">
                                    <label>节点类型</label>
                                    <select
                                      className="mini-input wf-input"
                                      value={step.kind || 'agent'}
                                      onChange={(e) => {
                                        const kind = e.target.value as WorkflowStep['kind']
                                        if (__DAWNSTACK_LOCAL_RELEASE__ && kind === 'release') {
                                          updateStep(idx, {
                                            kind,
                                            promptTemplate: step.promptTemplate || '发布新版本',
                                            release: { scope: 'both', ...(step.release || {}) }
                                          })
                                        } else if (kind === 'approval') {
                                          updateStep(idx, { kind, promptTemplate: step.promptTemplate || '请确认是否继续执行' })
                                        } else {
                                          updateStep(idx, { kind: 'agent' })
                                        }
                                      }}
                                    >
                                      <option value="agent">Agent 节点</option>
                                      <option value="approval">人工审批节点</option>
                                      {__DAWNSTACK_LOCAL_RELEASE__ ? <option value="release">发布版本节点</option> : null}
                                    </select>
                                  </div>
                                </div>
                                {advTags.length > 0 ? (
                                  <div className="wf-node-tags">
                                    {advTags.map((t) => (
                                      <span className="tag" key={t}>
                                        {t}
                                      </span>
                                    ))}
                                  </div>
                                ) : null}
                              </div>
                            ) : null}

                            {__DAWNSTACK_LOCAL_RELEASE__ && step.kind === 'release' ? null : (
                            <div className="wf-field wf-prompt-field">
                              <label>{step.kind === 'approval' ? '审批说明' : '提示词模板'}</label>
                              <textarea
                                className="wf-prompt"
                                rows={step.kind === 'approval' ? 2 : 4}
                                placeholder="提示词模板，可使用 {{input}}、{{prev}}、{{steps.1.output}}、{{all}}、{{vars.名称}}"
                                value={step.promptTemplate}
                                onChange={(e) => updateStep(idx, { promptTemplate: e.target.value })}
                              />
                              {step.kind !== 'approval' ? (
                                <div className="wf-var-hint">
                                  变量：{'{{input}}'} 用户输入 · {'{{prev}}'} 上一步/并行组合并输出 · {'{{steps.N.output}}'} 第 N 步输出 · {'{{all}}'} 全部前序输出 · {'{{vars.名称}}'} 共享变量
                                </div>
                              ) : null}
                            </div>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  </section>
                )}
              </div>
            ) : tab === 'run' ? (
              <div className="wf-run-view">
                <section className="card wf-section">
                  <div className="wf-section-head">
                    <h3>运行工作流</h3>
                    <span className="more">
                      {isSupervisor
                        ? `主管自动调度 · 最多 ${supCfg.maxNodes ?? 6} 个任务`
                        : `${draft.steps.length} 个节点 · ${draft.steps.some((s) => s.parallelGroup?.trim()) ? '含并行分组' : '顺序执行'}`}
                      {(draft.isolation || 'none') !== 'none' ? ' · 工程隔离已开启' : ''}
                    </span>
                  </div>
                  <div className="wf-schedule-row">
                    <label className="wf-check">
                      <input
                        type="checkbox"
                        checked={!!draft.schedule?.enabled}
                        onChange={(e) =>
                          updateSchedule({
                            enabled: e.target.checked,
                            mode: draft.schedule?.mode || 'interval',
                            intervalMinutes: draft.schedule?.intervalMinutes || 60,
                            dailyTime: draft.schedule?.dailyTime || '09:00',
                            input: draft.schedule?.input || ''
                          })
                        }
                      />
                      定时运行
                    </label>
                    {draft.schedule?.enabled ? (
                      <>
                        <select
                          className="mini-input wf-schedule-mode"
                          value={draft.schedule.mode}
                          onChange={(e) => updateSchedule({ mode: e.target.value as WorkflowSchedule['mode'] })}
                        >
                          <option value="interval">间隔触发</option>
                          <option value="daily">每日定时</option>
                        </select>
                        {draft.schedule.mode === 'interval' ? (
                          <span className="wf-inline">
                            每
                            <input
                              className="mini-input wf-num-sm"
                              type="number"
                              min={1}
                              max={1440}
                              value={draft.schedule.intervalMinutes || 60}
                              onChange={(e) => updateSchedule({ intervalMinutes: Math.max(1, Number(e.target.value) || 60) })}
                            />
                            分钟
                          </span>
                        ) : (
                          <input
                            className="mini-input wf-time"
                            type="time"
                            value={draft.schedule.dailyTime || '09:00'}
                            onChange={(e) => updateSchedule({ dailyTime: e.target.value })}
                          />
                        )}
                        <input
                          className="mini-input wf-schedule-input"
                          type="text"
                          placeholder="定时触发输入（可选）"
                          value={draft.schedule.input || ''}
                          onChange={(e) => updateSchedule({ input: e.target.value })}
                        />
                        <button className="btn ghost wf-btn" onClick={() => void saveWorkflow()}>
                          保存定时设置
                        </button>
                      </>
                    ) : null}
                  </div>
                  <textarea
                    className="wf-prompt wf-run-input"
                    rows={3}
                    placeholder="输入任务内容（模板中用 {{input}} 引用）。例如：今天做了什么 / 帮我设计一个缓存方案"
                    value={input}
                    onChange={(e) => setInput(e.target.value)}
                  />
                  <div className="wf-run-actions">
                    <button
                      className="btn primary"
                      disabled={running}
                      onClick={() => {
                        setTab('run')
                        void runWorkflow()
                      }}
                    >
                      {running ? '执行中…' : '▶ 运行工作流'}
                    </button>
                    {running && activeRun ? (
                      <button className="btn ghost" onClick={() => void cancelRun()}>
                        停止
                      </button>
                    ) : null}
                    {activeRun && !running ? (
                      <span className="wf-run-summary">
                        最近运行：{activeRun.workflowName} · {STATUS_TEXT[activeRun.status] || activeRun.status} ·{' '}
                        {new Date(activeRun.startedAt).toLocaleString('zh-CN')}
                      </span>
                    ) : null}
                  </div>
                </section>

                {activeRun ? (
                  <section className="card wf-section">
                    <div className="wf-section-head wf-collapse-head" onClick={() => setProcessOpen((v) => !v)}>
                      <h3>
                        <span className="wf-collapse-arrow">{processOpen ? '▾' : '▸'}</span>
                        执行过程
                        <span className="more">
                          {activeRun.steps.length} 个节点 · {STATUS_TEXT[activeRun.status] || activeRun.status}
                        </span>
                      </h3>
                      <div className="wf-export-group" onClick={(e) => e.stopPropagation()}>
                        <button className="btn ghost wf-btn-sm" onClick={() => void downloadRunDocs(activeRun.id, 'docx')}>
                          下载全部 Word 文档
                        </button>
                        <button className="btn ghost wf-btn-sm" onClick={() => void downloadRunDocs(activeRun.id, 'xlsx')}>
                          下载全部 Excel 文档
                        </button>
                        <span>导出报告</span>
                        <button className="btn ghost wf-btn-sm" onClick={() => void exportRun(activeRun.id, 'md')}>
                          Markdown
                        </button>
                        <button className="btn ghost wf-btn-sm" onClick={() => void exportRun(activeRun.id, 'docx')}>
                          Word
                        </button>
                        <button className="btn ghost wf-btn-sm" onClick={() => void exportRun(activeRun.id, 'xlsx')}>
                          Excel
                        </button>
                        <button className="btn ghost wf-btn-sm" onClick={() => void exportRun(activeRun.id, 'pdf')}>
                          PDF
                        </button>
                      </div>
                      <button
                        className="btn ghost wf-btn-sm wf-collapse-toggle"
                        onClick={(e) => {
                          e.stopPropagation()
                          setProcessOpen((v) => !v)
                        }}
                      >
                        {processOpen ? '收起' : '展开查看'}
                      </button>
                    </div>

                    {activeRun.steps
                      .filter((st) => st.status === 'waiting_approval')
                      .map((st) => (
                        <div className="wf-approval-banner" key={`approval-${activeRun.id}-${st.index}`}>
                          <div className="wf-approval-title">⏳ 等待人工审批 · {st.name}</div>
                          {st.prompt ? <div className="wf-approval-prompt">{st.prompt}</div> : null}
                          <div className="wf-approval-box">
                            <input
                              className="mini-input"
                              type="text"
                              placeholder="审批意见（可选）"
                              value={approvalComments[st.index] || ''}
                              onChange={(e) => setApprovalComments((prev) => ({ ...prev, [st.index]: e.target.value }))}
                            />
                            <button className="btn primary wf-btn-sm" onClick={() => void decideApproval(activeRun.id, st.index, true)}>
                              通过
                            </button>
                            <button
                              className="btn ghost wf-btn-sm"
                              style={{ color: '#e5484d' }}
                              onClick={() => void decideApproval(activeRun.id, st.index, false)}
                            >
                              驳回
                            </button>
                          </div>
                        </div>
                      ))}

                    {!processOpen ? (
                      <div className="wf-collapsed-tip">
                        执行过程默认收起（{activeRun.steps.length} 个节点）。点击上方标题或「展开查看」查看各节点输出与详情。
                      </div>
                    ) : (
                    <div className="wf-run">
                      {activeRun.steps.map((st) => {
                        const agent = resolveAgentManifest(st.agentKey)
                        const stepKey = `${activeRun.id}:${st.index}`
                        const expanded = !!expandedRunSteps[stepKey]
                        return (
                          <div key={stepKey} className={`wf-run-step wf-step-collapsible ${expanded ? 'open' : ''}`}>
                            <div
                              className="wf-run-step-head wf-node-toggle"
                              onClick={() => setExpandedRunSteps((prev) => ({ ...prev, [stepKey]: !prev[stepKey] }))}
                              title={expanded ? '点击收起该环节' : '点击展开该环节详情'}
                            >
                              <span className="wf-collapse-arrow">{expanded ? '▾' : '▸'}</span>
                              <span className="wf-step-no">{st.index + 1}</span>
                              {__DAWNSTACK_LOCAL_RELEASE__ && st.kind === 'release' ? (
                                <span className="wf-approval-ico">发</span>
                              ) : agent && st.kind !== 'approval' ? (
                                <AgentAvatar short={agent.short} gradient={agent.gradient} size={22} radius={6} status="none" />
                              ) : (
                                <span className="wf-approval-ico">批</span>
                              )}
                              <div className="wf-run-step-title">
                                <div className="wf-run-step-name">{st.name}</div>
                                <div className="wf-run-step-sub">
                                  {__DAWNSTACK_LOCAL_RELEASE__ && st.kind === 'release' ? (
                                    <span>
                                      发布版本 {typeof st.progress === 'number' ? `· ${st.progress}%` : ''} {st.message ? `· ${st.message}` : ''}
                                    </span>
                                  ) : st.kind !== 'approval' ? (
                                    <span>
                                      {agent?.name || st.agentKey} · {getRunMode(st.mode).name}
                                    </span>
                                  ) : (
                                    <span>人工审批节点</span>
                                  )}
                                  {st.role && ROLE_LABEL[st.role] ? (
                                    <>
                                      <span className="wf-meta-sep">·</span>
                                      <span>{ROLE_LABEL[st.role]}</span>
                                    </>
                                  ) : null}
                                  {st.parallelGroup ? (
                                    <>
                                      <span className="wf-meta-sep">·</span>
                                      <span>并行组：{st.parallelGroup}</span>
                                    </>
                                  ) : null}
                                  {st.durationMs ? (
                                    <>
                                      <span className="wf-meta-sep">·</span>
                                      <span>{(st.durationMs / 1000).toFixed(1)}s</span>
                                    </>
                                  ) : null}
                                  {st.totalTokens ? (
                                    <>
                                      <span className="wf-meta-sep">·</span>
                                      <span>{st.totalTokens} tok</span>
                                    </>
                                  ) : null}
                                </div>
                              </div>
                              <span className={`tag wf-tag-${st.status}`} style={{ marginLeft: 'auto' }}>
                                {st.status === 'running' ? '● ' : ''}
                                {STATUS_TEXT[st.status] || st.status}
                              </span>
                              <span className="wf-run-step-chevron">{expanded ? '收起' : '展开'}</span>
                            </div>
                            {st.error ? <div className="wf-run-step-error">{st.error}</div> : null}
                            {__DAWNSTACK_LOCAL_RELEASE__ && st.kind === 'release' && typeof st.progress === 'number' ? (
                              <div className="rel-progress-bar" style={{ margin: '8px 14px 10px' }}>
                                <i style={{ width: `${Math.max(2, st.progress)}%` }} />
                              </div>
                            ) : null}
                            {st.status === 'waiting_approval' ? (
                              <div className="wf-run-step-note">等待在页面上方「等待人工审批」区域处理</div>
                            ) : null}
                            {expanded ? (
                              <div className="wf-run-step-body">
                                <div className="wf-step-meta-grid">
                                  <div className="wf-step-meta">
                                    <span className="k">模型</span>
                                    <span className="v" title={st.model || '默认'}>
                                      {st.model || '默认'}
                                    </span>
                                  </div>
                                  <div className="wf-step-meta">
                                    <span className="k">耗时</span>
                                    <span className="v">{st.durationMs ? `${(st.durationMs / 1000).toFixed(1)}s` : '-'}</span>
                                  </div>
                                  <div className="wf-step-meta">
                                    <span className="k">Token</span>
                                    <span className="v">{st.totalTokens ? String(st.totalTokens) : '-'}</span>
                                  </div>
                                  <div className="wf-step-meta">
                                    <span className="k">工作目录</span>
                                    <span className="v" title={st.workDir || ''}>
                                      {st.workDir || '-'}
                                    </span>
                                  </div>
                                </div>
                                {st.output ? (
                                  <div className="wf-step-doc">
                                    <div className="wf-step-doc-head">
                                      <span>输出结果</span>
                                      <div className="wf-step-doc-actions">
                                        <span className="wf-step-doc-sub">{st.kind === 'approval' ? '审批意见' : 'Word / Excel 文档（标准模板）'}</span>
                                        <button className="btn ghost wf-btn-xs" onClick={() => void downloadStep(activeRun.id, st.index, 'docx')}>
                                          下载 Word
                                        </button>
                                        <button className="btn ghost wf-btn-xs" onClick={() => void downloadStep(activeRun.id, st.index, 'xlsx')}>
                                          下载 Excel
                                        </button>
                                      </div>
                                    </div>
                                    <div className="wf-step-doc-body">
                                      <Markdown content={st.output} />
                                    </div>
                                  </div>
                                ) : (
                                  <div className="wf-empty-line">该环节暂无输出内容</div>
                                )}
                                {st.sessionId ? (
                                  <div className="wf-run-step-foot">
                                    会话：{st.sessionId}
                                    {st.model ? ` · 模型：${st.model}` : ''}
                                    {st.workDir ? ` · 目录：${st.workDir}` : ''}
                                  </div>
                                ) : null}
                              </div>
                            ) : null}
                          </div>
                        )
                      })}
                    </div>
                    )}

                    {(() => {
                      const finalStep = activeRun.steps[activeRun.steps.length - 1]
                      if (!finalStep || finalStep.status !== 'success' || !finalStep.output || finalStep.kind === 'approval') return null
                      return (
                        <div className="wf-final">
                          <div className="wf-final-head">
                            <span>最终汇总结果</span>
                            <span className="sub">
                              {finalStep.name} · {AGENTS[finalStep.agentKey]?.name || finalStep.agentKey} · {getRunMode(finalStep.mode).name}
                            </span>
                          </div>
                          <div className="wf-final-body">
                            <Markdown content={finalStep.output} />
                          </div>
                        </div>
                      )
                    })()}

                    {activeRun.integration && activeRun.integration.status !== 'not_applicable' ? (
                      <div className="wf-integration">
                        <div className="wf-integration-head">
                          <span>工程协同合并</span>
                          <span className="more">
                            隔离方式：{activeRun.integration.mode === 'worktree' ? 'Git Worktree' : '目录副本'} · 状态：
                            {activeRun.integration.status === 'merged'
                              ? '已合并'
                              : activeRun.integration.status === 'conflict'
                                ? '存在冲突'
                                : activeRun.integration.status === 'rejected'
                                  ? '审核驳回'
                                  : activeRun.integration.status === 'rolled_back'
                                    ? '已回滚'
                                    : activeRun.integration.status}
                          </span>
                        </div>
                        {activeRun.integration.conflictedFiles?.length ? (
                          <div className="wf-integration-conflict">
                            冲突文件：{activeRun.integration.conflictedFiles.join('、')}（目标文件未被覆盖，请查看冲突报告并人工合并）
                          </div>
                        ) : null}
                        {activeRun.integration.status === 'merged' || activeRun.integration.status === 'conflict' ? (
                          <div className="wf-integration-actions">
                            {(activeRun.integration.mergedSteps || []).some((x) => x.applied) ? (
                              <button
                                className="btn ghost wf-btn-sm"
                                style={{ color: '#e5484d' }}
                                onClick={() => void rollbackRun(activeRun.id)}
                              >
                                回滚本次合并
                              </button>
                            ) : null}
                            <span className="wf-hint">合并前备份保留在运行产物目录，可整体回滚恢复</span>
                          </div>
                        ) : null}
                      </div>
                    ) : null}

                    {activeRun.error ? <div className="wf-run-error">运行失败：{activeRun.error}</div> : null}

                    {activeRun.variables && Object.keys(activeRun.variables).length > 0 ? (
                      <div className="wf-vars">
                        <span className="wf-vars-title">共享变量</span>
                        {Object.entries(activeRun.variables).map(([k, v]) => (
                          <span className="wf-var-chip" key={k} title={`${k} = ${v}`}>
                            {k} = {v.length > 24 ? v.slice(0, 24) + '…' : v}
                          </span>
                        ))}
                      </div>
                    ) : null}

                    {activeRun.artifacts && activeRun.artifacts.length > 0 ? (
                      <div className="wf-artifacts">
                        <div className="wf-artifacts-head">
                          <span>共享产物</span>
                          <span className="more">
                            {activeRun.artifacts.length} 项{activeRun.runDir ? ` · ${activeRun.runDir}` : ''}
                          </span>
                        </div>
                        {activeRun.artifacts.map((a) => (
                          <div className="wf-artifact" key={a.id}>
                            <span className="tag wf-tag-soft">{ARTIFACT_KIND_LABEL[a.kind] || a.kind}</span>
                            <span className="wf-artifact-name" title={a.path}>
                              {a.name}
                            </span>
                            <span className="wf-artifact-meta">
                              {a.stepName ? `步骤 ${(a.stepIndex ?? 0) + 1} · ${a.stepName} · ` : ''}
                              {formatBytes(a.size)}
                            </span>
                            <button className="btn ghost wf-btn-sm" onClick={() => void downloadArtifact(activeRun.id, a.id, a.name)}>
                              下载
                            </button>
                            <button className="btn ghost wf-btn-sm" onClick={() => void openArtifact(a.path)}>
                              打开
                            </button>
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </section>
                ) : (
                  <section className="card wf-section">
                    <div className="wf-empty-line">暂无运行记录，输入任务后点击「▶ 运行工作流」开始执行</div>
                  </section>
                )}
              </div>
            ) : (
              <div className="wf-analytics-view">
                <section className="card wf-section">
                  <div className="wf-section-head">
                    <h3>运行历史分析</h3>
                    <span className="more">
                      当前模板：{draft.name} · 基于该模板 {templateAnalytics.total} 次运行 · 任务步骤按工作流顺序展示
                    </span>
                    <div className="wf-refresh-controls">
                      <label className="wf-check">
                        <input type="checkbox" checked={autoRefresh} onChange={(e) => setAutoRefresh(e.target.checked)} />
                        自动刷新
                      </label>
                      <span className="wf-inline">
                        每
                        <input
                          className="mini-input wf-num-sm"
                          type="number"
                          min={5}
                          max={3600}
                          value={refreshSec}
                          disabled={!autoRefresh}
                          title="自动刷新间隔（秒，5～3600）"
                          onChange={(e) => setRefreshSec(Math.max(5, Math.min(3600, Number(e.target.value) || 30)))}
                        />
                        秒
                      </span>
                      <button className="btn ghost wf-btn-sm" onClick={() => void refreshRuns(false)}>
                        立即刷新
                      </button>
                      {lastRefreshedAt ? <span className="wf-last-refresh">上次刷新：{new Date(lastRefreshedAt).toLocaleTimeString('zh-CN')}</span> : null}
                    </div>
                  </div>
                  <div className="wf-analytics-kpis">
                    <div className="wf-kpi">
                      <div className="label">模板运行次数</div>
                      <div className="val">{templateAnalytics.total}</div>
                      <div className="sub">成功 {templateAnalytics.successRuns} 次</div>
                    </div>
                    <div className="wf-kpi">
                      <div className="label">成功率</div>
                      <div className="val">{templateAnalytics.successRate}%</div>
                      <div className="sub">按当前模板运行历史统计</div>
                    </div>
                    <div className="wf-kpi">
                      <div className="label">Token 总用量</div>
                      <div className="val">{templateAnalytics.totalTokens.toLocaleString()}</div>
                      <div className="sub">
                        {templateAnalytics.totalCost > 0 ? `预估成本 ¥${templateAnalytics.totalCost.toFixed(4)}` : '成本：未配置模型单价'}
                      </div>
                    </div>
                    <div className="wf-kpi">
                      <div className="label">平均耗时</div>
                      <div className="val">{Math.round(templateAnalytics.avgDuration / 1000)}s</div>
                      <div className="sub">当前模板全部节点执行时间</div>
                    </div>
                  </div>

                  <div className="wf-sub-title">任务步骤统计（按工作流顺序）</div>
                  {templateAnalytics.rows.length === 0 ? (
                    <div className="wf-empty-line">该模板暂无运行记录，运行一次后可按工作流顺序查看各步骤的执行次数、成功率、Token 与耗时统计。</div>
                  ) : (
                    <div className="wf-table-wrap">
                      <table className="wf-analytics-table wf-step-stats-table">
                        <thead>
                          <tr>
                            <th style={{ width: 48 }}>顺序</th>
                            <th>步骤名称</th>
                            <th>执行智能体</th>
                            <th>类型 / 模式</th>
                            <th>并行分组</th>
                            <th>执行</th>
                            <th>成功 / 失败 / 跳过</th>
                            <th>平均耗时</th>
                            <th>累计 Token</th>
                            <th>最近状态</th>
                            <th>操作</th>
                          </tr>
                        </thead>
                        <tbody>
                          {templateAnalytics.rows.map((row) => (
                            <tr key={`${row.order}-${row.key}`}>
                              <td>
                                <span className="wf-step-no wf-step-no-sm">{row.order}</span>
                              </td>
                              <td>
                                <span className="wf-step-stat-name">{row.name}</span>
                              </td>
                              <td>
                                {row.kind === 'approval' ? (
                                  <span className="wf-muted">人工审批</span>
                                ) : (
                                  AGENTS[row.agentKey as AgentKey]?.name || row.agentKey
                                )}
                              </td>
                              <td>
                                {row.kind === 'approval' ? (
                                  '审批节点'
                                ) : (
                                  <>
                                    {ROLE_LABEL[row.role] ? `${ROLE_LABEL[row.role]} · ` : ''}
                                    {getRunMode(row.mode).name}
                                  </>
                                )}
                              </td>
                              <td>{row.parallelGroup || <span className="wf-muted">顺序</span>}</td>
                              <td>{row.count}</td>
                              <td>
                                <span className="wf-stat-ok">{row.success}</span>
                                {' / '}
                                <span className="wf-stat-err">{row.error}</span>
                                {' / '}
                                <span className="wf-stat-skip">{row.skipped}</span>
                              </td>
                              <td>{row.count > 0 ? `${(row.avgDuration / 1000).toFixed(1)}s` : '-'}</td>
                              <td>{row.tokens || '-'}</td>
                              <td>
                                {row.lastStatus ? (
                                  <span className={`tag wf-tag-${row.lastStatus}`}>{STATUS_TEXT[row.lastStatus] || row.lastStatus}</span>
                                ) : (
                                  <span className="wf-muted">未执行</span>
                                )}
                              </td>
                              <td>
                                {row.latestRunId !== undefined && row.latestStepIndex !== undefined ? (
                                  <div className="wf-row-actions">
                                    <button
                                      className="btn ghost wf-btn-xs"
                                      title="下载该环节最近一次执行的 Word 文档（多文档时会分别生成多个 .docx）"
                                      onClick={() => void downloadStep(row.latestRunId!, row.latestStepIndex!, 'docx')}
                                    >
                                      下载 Word
                                    </button>
                                    <button
                                      className="btn ghost wf-btn-xs"
                                      title="下载该环节最近一次执行的 Excel 工作簿（.xlsx）"
                                      onClick={() => void downloadStep(row.latestRunId!, row.latestStepIndex!, 'xlsx')}
                                    >
                                      下载 Excel
                                    </button>
                                  </div>
                                ) : (
                                  <span className="wf-muted">-</span>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}

                  <div className="wf-sub-title" style={{ marginTop: 16 }}>
                    该模板最近运行记录
                  </div>
                  {templateAnalytics.runs.length === 0 ? (
                    <div className="wf-empty-line">暂无该模板的运行记录</div>
                  ) : (
                    templateAnalytics.runs.slice(0, 8).map((r) => {
                      const tokens = r.steps.reduce((a, st) => a + (st.totalTokens || 0), 0)
                      const dur = Math.round(Math.max(0, (r.finishedAt || r.startedAt) - r.startedAt) / 1000)
                      return (
                        <div
                          className="wf-history-row"
                          key={r.id}
                          onClick={() => {
                            setActiveRun(r)
                            setTab('run')
                          }}
                          title={`运行 ID：${r.id}`}
                        >
                          <span className={`tag wf-tag-${r.status}`}>{STATUS_TEXT[r.status] || r.status}</span>
                          <span className="wf-history-name">{r.workflowName}</span>
                          <span className="wf-history-meta">
                            {new Date(r.startedAt).toLocaleString('zh-CN')} · {r.steps.length} 节点 · {dur}s · {tokens} tok
                          </span>
                          <button
                            className="btn ghost wf-btn-xs wf-rerun-btn"
                            title="使用相同输入重新执行该模板"
                            disabled={running}
                            onClick={(e) => {
                              e.stopPropagation()
                              void rerunRun(r)
                            }}
                          >
                            重新执行
                          </button>
                          <button
                            className="btn ghost wf-btn-xs"
                            onClick={(e) => {
                              e.stopPropagation()
                              void exportRun(r.id, 'md')
                            }}
                          >
                            MD
                          </button>
                          <button
                            className="btn ghost wf-btn-xs"
                            onClick={(e) => {
                              e.stopPropagation()
                              void exportRun(r.id, 'docx')
                            }}
                          >
                            Word
                          </button>
                          <button
                            className="btn ghost wf-btn-xs"
                            onClick={(e) => {
                              e.stopPropagation()
                              void exportRun(r.id, 'xlsx')
                            }}
                          >
                            Excel
                          </button>
                          <button
                            className="btn ghost wf-btn-xs"
                            onClick={(e) => {
                              e.stopPropagation()
                              void exportRun(r.id, 'pdf')
                            }}
                          >
                            PDF
                          </button>
                        </div>
                      )
                    })
                  )}
                </section>
              </div>
            )}
          </>
        ) : (
          <div className="card wf-section">
            <div className="placeholder-note">请从左侧选择一个工作流模板，或新建工作流</div>
          </div>
        )}
      </section>
    </div>
  )
}
