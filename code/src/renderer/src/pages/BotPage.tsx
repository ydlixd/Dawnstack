import { useEffect, useMemo, useRef, useState } from 'react'
import { AGENTS } from '@shared/agents'
import { formatSessionTime } from '@shared/format'
import { IPC } from '@shared/ipc'
import { getRunMode, RUN_MODES } from '@shared/modes'
import type { RunModeDef, RunModeKey } from '@shared/modes'
import type { AttachmentRef, BotAttemptKind, BotConfig, BotTask, BotTaskGroup, BotTaskStatus, BotTaskStep, WorkflowStepRole, WorkflowStepStatus } from '@shared/types'
import { call, on } from '../api'
import { AssistantContentView } from '../components/AssistantContentView'
import { AgentAvatar, Icon } from '../components/icons'
import { Markdown } from '../components/Markdown'
import { MessageAttachments } from '../components/MessageAttachments'
import { useImagePicker } from '../components/ImagePicker'
import { PermissionIcon } from '../components/PermissionIcon'
import { useAuthStore } from '../stores/auth.store'
import { useSettingsStore } from '../stores/settings.store'
import { useUiStore } from '../stores/ui.store'

const TASK_STATUS: Record<BotTaskStatus, string> = {
  running: '执行中',
  success: '已完成',
  error: '执行失败',
  stopped: '已停止'
}

const STEP_ROLE: Record<WorkflowStepRole, string> = {
  supervisor: '任务拆解',
  worker: '执行',
  reviewer: '交叉验收',
  summary: '汇总结果',
  approval: '等待确认',
  release: '发布'
}

const ATTEMPT_KIND_LABEL: Record<BotAttemptKind, string> = {
  initial: '首次执行',
  'infrastructure-retry': '故障重试',
  'quality-rework': '源码落地返工',
  'acceptance-rework': '验收返工'
}

const STEP_STATUS: Record<WorkflowStepStatus, string> = {
  pending: '等待中',
  running: '执行中',
  waiting_approval: '等待确认',
  success: '已完成',
  error: '失败',
  stopped: '已停止',
  skipped: '已跳过'
}

const SUGGESTIONS = [
  '分析当前项目，找出最需要优先解决的问题并修复',
  '审查这段代码的风险，安排合适的智能体验证并汇总',
  '拆解这个需求，分别完成方案、实现和测试验收',
  '调研问题根因，给出修复方案并验证结果'
]

const TASK_FILTERS: { key: 'all' | BotTaskStatus; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'running', label: '执行中' },
  { key: 'success', label: '已完成' },
  { key: 'error', label: '失败' }
]

async function copyText(text: string, toast: (s: string) => void): Promise<void> {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text)
      toast('已复制到剪贴板')
      return
    }
  } catch {
    // fall through
  }
  const ta = document.createElement('textarea')
  ta.value = text
  ta.style.position = 'fixed'
  ta.style.opacity = '0'
  document.body.appendChild(ta)
  ta.select()
  try {
    document.execCommand('copy')
    toast('已复制到剪贴板')
  } catch {
    toast('复制失败，请手动选择文本')
  }
  ta.remove()
}

function firstLine(text: string, max = 56): string {
  const line = String(text || '').split(/\r?\n/).find((l) => l.trim()) || '未命名任务'
  return line.trim().length > max ? line.trim().slice(0, max) + '…' : line.trim()
}

function fmtTime(ts?: number): string {
  if (!ts) return ''
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function fmtDuration(ms?: number): string {
  if (!ms || ms < 0) return ''
  const sec = Math.max(1, Math.round(ms / 1000))
  if (sec < 60) return `${sec} 秒`
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  return rem ? `${min} 分 ${rem} 秒` : `${min} 分钟`
}

function agentName(key?: string): string {
  return key && AGENTS[key as keyof typeof AGENTS] ? AGENTS[key as keyof typeof AGENTS].name : key || '智能体'
}

function plainPreview(text?: string, max = 110): string {
  const plain = String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#>*`_|~-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return plain.length > max ? plain.slice(0, max - 1) + '…' : plain
}

function shortModelLabel(model: string, max = 22): string {
  const m = model || ''
  return m.length > max ? m.slice(0, max - 2) + '…' : m
}

/** 按实际调度关系给节点一个可读的并行/顺序标签。 */
function scheduleLabel(task: BotTask, step: BotTaskStep): string {
  if (step.role !== 'worker') return ''
  if (step.dependsOn && step.dependsOn.length > 0) {
    const names = step.dependsOn.map((id) => task.steps.find((s) => s.stepId === id)?.name || id)
    return `顺序 · 等待 ${names.join('、')}`
  }
  if (step.parallelGroup) return `并行 · ${step.parallelGroup}`
  const workers = task.steps.filter((s) => s.role === 'worker').length
  if (task.steps.some((s) => (s.dependsOn || []).length > 0)) return '可并行'
  return workers > 1 ? '顺序' : ''
}

function StepRow({
  step,
  live,
  task,
  open,
  onToggle
}: {
  step: BotTaskStep
  live: boolean
  task: BotTask
  open: boolean
  onToggle: () => void
}): React.JSX.Element {
  const status = live && step.status === 'running' ? 'running' : step.status
  const stepOutput = step.role === 'summary' ? '' : step.output || step.outputPreview || ''
  const schedule = scheduleLabel(task, step)
  const summaryParts = [
    agentName(step.agentKey),
    STEP_STATUS[status] || status,
    schedule,
    step.durationMs ? fmtDuration(step.durationMs) : ''
  ].filter(Boolean)
  return (
    <div className={`agent-proc-item bot-step is-${status} ${status === 'running' ? 'is-active' : ''}`}>
      <button
        type="button"
        className="agent-proc-row bot-step-row"
        aria-expanded={open}
        title={`${step.name}（点击${open ? '收起' : '展开'}详情）`}
        onClick={onToggle}
      >
        <span className="agent-proc-lead bot-step-lead">
          {status === 'success' ? (
            <Icon name="check" size={13} />
          ) : status === 'error' ? (
            <Icon name="x" size={13} />
          ) : status === 'running' ? (
            <i className="bot-spinner small" />
          ) : (
            <Icon name="clock" size={13} />
          )}
        </span>
        <span className="agent-proc-title bot-step-title">{step.name}</span>
        <span className="agent-proc-sep" aria-hidden="true" />
        <span className="agent-proc-summary bot-step-summary">{summaryParts.join(' · ')}</span>
      </button>
      {open ? (
        <div className="agent-proc-detail bot-step-detail">
          {step.prompt ? (
            <section className="agent-proc-section">
              <div className="agent-proc-section-label">任务说明</div>
              <div className="bot-step-task">{step.prompt}</div>
            </section>
          ) : null}
          {step.workDir || step.expectedResult ? (
            <section className="agent-proc-section">
              <div className="agent-proc-section-label">任务要求</div>
              <div className="bot-step-facts">
                {step.workDir ? (
                  <span className="bot-step-workdir" title={step.workDir}>
                    <Icon name="folder" size={11} />
                    {step.workDir}
                  </span>
                ) : null}
                {step.expectedResult ? (
                  <span className="bot-step-expected">
                    <b>期望结果</b>
                    {step.expectedResult}
                  </span>
                ) : null}
              </div>
            </section>
          ) : null}
          {step.error ? (
            <section className="agent-proc-section is-error">
              <div className="agent-proc-section-label">失败原因</div>
              <div className="bot-step-error">{step.error}</div>
            </section>
          ) : null}
          {stepOutput ? (
            <section className="agent-proc-section bot-step-output-section">
              <div className="agent-proc-section-label">{status === 'running' && !step.output ? '实时输出' : '执行结果'}</div>
              <div className="bot-step-output">
                <AssistantContentView content={stepOutput} running={status === 'running' && !step.output} />
              </div>
            </section>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

/**
 * 任务历史执行记录：每次 run 的节点、错误、验收阻塞项与最终输出都持久化在任务上。
 * 重试/返工会清空当前步骤，但不会清空这里；用户可随时展开旧轮次核对当时到底做了什么。
 */
function AttemptHistory({ task }: { task: BotTask }): React.JSX.Element | null {
  const [openStep, setOpenStep] = useState<string | null>(null)
  const attempts = [...(task.attemptHistory || [])].sort((a, b) => a.sequence - b.sequence)
  if (attempts.length === 0) return null
  return (
    <section className="bot-attempt-history" aria-label="历史执行记录">
      <div className="bot-attempt-history-title">
        <Icon name="clock" size={13} />
        <span>历史执行记录</span>
        <small>{attempts.length} 次调度</small>
      </div>
      {attempts.map((attempt) => {
        const attemptTask: BotTask = { ...task, steps: attempt.steps }
        const elapsed = attempt.finishedAt && attempt.startedAt ? fmtDuration(attempt.finishedAt - attempt.startedAt) : ''
        const failed = attempt.steps.filter((s) => s.status === 'error').length
        const stepKey = (index: number): string => `${attempt.runId}:${index}`
        return (
          <details className={`bot-attempt is-${attempt.status}`} key={attempt.runId} data-attempt-sequence={attempt.sequence}>
            <summary>
              <span className="bot-attempt-no">第 {attempt.sequence} 次</span>
              <span className="bot-attempt-kind">{ATTEMPT_KIND_LABEL[attempt.kind] || attempt.kind}</span>
              <span className={`bot-attempt-status is-${attempt.status}`}>{TASK_STATUS[attempt.status]}</span>
              <span className="bot-attempt-meta">
                {fmtTime(attempt.startedAt)}
                {elapsed ? ` · ${elapsed}` : ''}
                {` · ${attempt.steps.length} 节点${failed ? ` · ${failed} 失败` : ''}`}
                {attempt.acceptancePassed === false ? ' · 验收未通过' : attempt.acceptancePassed === true ? ' · 验收通过' : ''}
              </span>
              <span className="bot-attempt-chevron" aria-hidden="true"><Icon name="chevronDown" size={12} /></span>
            </summary>
            <div className="bot-attempt-body">
              <div className="bot-attempt-note">
                <b>本轮指令：</b>{plainPreview(attempt.instruction || task.instruction, 360)}
              </div>
              {attempt.error ? <div className="bot-attempt-error">{attempt.error}</div> : null}
              {attempt.acceptanceIssues && attempt.acceptanceIssues.length > 0 ? (
                <div className="bot-attempt-acceptance">
                  <b>验收阻塞项：</b>
                  <ul>{attempt.acceptanceIssues.map((issue, idx) => <li key={idx}>{issue}</li>)}</ul>
                </div>
              ) : null}
              {attempt.steps.length > 0 ? (
                <div className="proc-list agent-proc-list bot-steps bot-attempt-steps">
                  {attempt.steps.map((step) => (
                    <StepRow
                      key={stepKey(step.index)}
                      step={step}
                      live={false}
                      task={attemptTask}
                      open={openStep === stepKey(step.index)}
                      onToggle={() => setOpenStep((cur) => (cur === stepKey(step.index) ? null : stepKey(step.index)))}
                    />
                  ))}
                </div>
              ) : <div className="bot-attempt-empty">本次尝试没有产生节点记录。</div>}
            </div>
          </details>
        )
      })}
    </section>
  )
}

function TaskThread({ task }: { task: BotTask }): React.JSX.Element {
  const live = task.status === 'running'
  const customModels = useSettingsStore((s) => s.settings?.customModels || [])
  const toast = useUiStore((s) => s.toast)
  const user = useAuthStore((s) => s.user)
  const userInitial = user ? user.displayName.trim().slice(0, 1) || user.username.slice(0, 1).toUpperCase() : '我'
  const [stepsOpen, setStepsOpen] = useState(live || task.status === 'error')
  const [openStep, setOpenStep] = useState<number | null>(null)
  useEffect(() => {
    // 与会话窗口一致：执行中展开实时过程，结束后收起为一行摘要；失败时保持展开方便定位。
    setStepsOpen(task.status === 'running' || task.status === 'error')
    setOpenStep(null)
  }, [task.id, task.status])
  const doneSteps = task.steps.filter((s) => !['pending', 'running', 'waiting_approval'].includes(s.status)).length
  const totalSteps = task.steps.length
  const showPlan = !!task.planSummary && totalSteps > 1
  const modelLabel = task.model !== undefined ? (task.model ? customModels.find((c) => c.modelId === task.model && c.enabled !== false)?.name || task.model : '跟随默认模型') : '默认模型'
  const changedFiles = task.changedFiles || []
  const elapsed = task.finishedAt && task.createdAt ? fmtDuration(task.finishedAt - task.createdAt) : ''
  const runLabel =
    task.status === 'running'
      ? `正在监督：${task.currentStep || (totalSteps === 0 ? '分析指令并规划任务' : '准备汇总交付')}${totalSteps > 0 ? ` · ${doneSteps}/${totalSteps} 节点 · ${task.progress}%` : ''}`
      : task.status === 'success'
        ? `已完成${elapsed ? `，用时 ${elapsed}` : ''}${totalSteps > 0 ? ` · ${totalSteps} 个节点` : ''}`
        : task.status === 'error'
          ? `执行失败 · ${doneSteps}/${totalSteps} 个节点已完成`
          : `已停止 · ${doneSteps}/${totalSteps} 个节点已完成`
  const latestStep = [...task.steps].reverse().find((s) => s.status === 'running') || [...task.steps].reverse().find((s) => s.output || s.outputPreview)
  const liveOutput = live && latestStep && latestStep.role !== 'summary' ? latestStep.output || latestStep.outputPreview || '' : ''
  return (
    <div className="bot-thread" aria-live="polite">
      <div className="msg-user" data-bot-user={task.id}>
        <div className="msg-user-main">
          <div className="bubble">{task.instruction}</div>
          <MessageAttachments attachments={task.attachments} />
          <div className="msg-user-actions">
            <button
              type="button"
              className="act-btn msg-copy-btn"
              title="复制我发送的内容"
              aria-label="复制我发送的内容"
              onClick={() => void copyText(task.instruction, toast)}
            >
              <Icon name="copy" size={11} />
              复制
            </button>
          </div>
        </div>
        <div className="user-avatar">{userInitial}</div>
      </div>

      <div className={`msg-assistant bot-response is-${task.status}`} data-bot-task={task.id}>
        <div className="msg-head">
          <span className="bot-avatar small">
            <Icon name="bot" size={15} />
          </span>
          <span className="msg-name">Bot</span>
          <span className="msg-model" title={task.model || modelLabel}>
            {modelLabel}
          </span>
          <span className="msg-time">{fmtTime(task.finishedAt || task.updatedAt || task.createdAt)}</span>
        </div>

        {task.recoveredIssues && task.recoveredIssues.length > 0 ? (
          <div className="run-note bot-recovery-note">
            <Icon name="refresh" size={12} />
            <span>已自动切换可用智能体：{task.recoveredIssues.join('；')}。Bot 已避开故障引擎并继续执行。</span>
          </div>
        ) : null}
        {task.qualityRetries ? (
          <div className="run-note bot-recovery-note is-quality">
            <Icon name="refresh" size={12} />
            <span>上一轮只输出分析或方案，没有检测到源码修改；Bot 已自动要求返工，直接编辑工程源码并实际验证。</span>
          </div>
        ) : null}
        {task.acceptanceRetries ? (
          <div className={`run-note bot-recovery-note bot-acceptance-note ${task.status === 'error' ? 'is-blocked' : ''}`}>
            <Icon name="refresh" size={12} />
            <span>
              {task.status === 'error'
                ? `独立验收未通过（已自动返工 ${task.acceptanceRetries} 轮）：${(task.acceptanceIssues || []).slice(0, 2).join('；')}`
                : task.acceptancePassed
                  ? `独立验收曾未通过，Bot 已自动返工 ${task.acceptanceRetries} 轮并重新执行全量测试/界面验收，修复后全部通过。`
                  : `独立验收未通过：Bot 已自动退回实现节点继续修复，并重新执行全量测试和真实界面验收（第 ${task.acceptanceRetries} 轮）…`}
            </span>
          </div>
        ) : null}

        {totalSteps > 0 ? (
          <div className={`run-strip agent-proc bot-run-strip ${stepsOpen ? 'open' : ''} ${live ? 'is-running' : ''} is-${task.status}`}>
            <button
              type="button"
              className="run-summary"
              aria-expanded={stepsOpen}
              aria-label={stepsOpen ? '收起执行过程' : '展开执行过程'}
              title={stepsOpen ? '收起执行过程' : '查看执行过程'}
              onClick={() => setStepsOpen((v) => !v)}
            >
              <span className={`run-state ${live ? 'is-running' : task.status === 'stopped' || task.status === 'error' ? 'is-stopped' : ''}`}>{runLabel}</span>
              <span className="run-chevron" aria-hidden="true">
                <Icon name="chevronDown" size={14} />
              </span>
            </button>
            {stepsOpen ? (
              <div className="bot-run-body">
                {live ? (
                  <div className="bot-run-progress" aria-hidden="true">
                    <i style={{ width: `${Math.max(4, task.progress)}%` }} />
                  </div>
                ) : null}
                {showPlan ? (
                  <details className="bot-plan">
                    <summary>
                      <Icon name="layers" size={13} />
                      查看 Bot 的任务拆解与分工
                    </summary>
                    <div className="bot-plan-body">
                      <Markdown content={task.planSummary || ''} />
                    </div>
                  </details>
                ) : null}
                <div className="proc-list agent-proc-list bot-steps">
                  {task.steps.map((step) => (
                    <StepRow
                      key={`${task.id}-${step.index}`}
                      step={step}
                      live={live}
                      task={task}
                      open={openStep === step.index}
                      onToggle={() => setOpenStep((cur) => (cur === step.index ? null : step.index))}
                    />
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        ) : live ? (
          <div className="thinking">
            <span className="dots">
              <i />
              <i />
              <i />
            </span>
            <span>{task.currentStep ? `正在监督：${task.currentStep}` : '正在分析指令并规划任务…'}</span>
          </div>
        ) : null}

        <AttemptHistory task={task} />

        {live && liveOutput ? <AssistantContentView content={liveOutput} running={true} /> : null}

        {task.status === 'success' && task.summary ? (
          <>
            <AssistantContentView content={task.summary} running={false} />
            {changedFiles.length > 0 ? (
              <div className="bot-changed-files">
                <span className="bot-changed-label">
                  <Icon name="file" size={11} />
                  实际改动 {changedFiles.length} 个文件
                </span>
                <div className="bot-changed-list">
                  {changedFiles.slice(0, 8).map((f) => (
                    <code key={f} title={f}>
                      {f}
                    </code>
                  ))}
                  {changedFiles.length > 8 ? <small>等 {changedFiles.length} 个文件</small> : null}
                </div>
              </div>
            ) : null}
            <div className="msg-actions">
              <button type="button" className="act-btn" title="复制 Bot 的最终结果" onClick={() => void copyText(task.summary, toast)}>
                <Icon name="copy" size={11} />
                复制
              </button>
            </div>
          </>
        ) : null}

        {task.status === 'error' || task.status === 'stopped' ? (
          <div className={`run-note bot-run-note is-${task.status}`}>
            <Icon name={task.status === 'error' ? 'info' : 'square'} size={12} />
            <span>
              {task.status === 'error'
                ? task.error || '执行过程中出现异常，请检查智能体在线状态后重试。'
                : task.error || '任务已停止，你可以修改指令后重新交给 Bot。'}
            </span>
          </div>
        ) : null}
      </div>
    </div>
  )
}

export function BotPage(): React.JSX.Element {
  const [tasks, setTasks] = useState<BotTask[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [creatingNew, setCreatingNew] = useState(false)
  const [loading, setLoading] = useState(true)
  const [input, setInput] = useState('')
  const [draftImages, setDraftImages] = useState<AttachmentRef[]>([])
  const [sending, setSending] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [workDir, setWorkDir] = useState('')
  const [pickingDir, setPickingDir] = useState(false)
  const [groups, setGroups] = useState<BotTaskGroup[]>([])
  const [groupFormOpen, setGroupFormOpen] = useState(false)
  const [groupName, setGroupName] = useState('')
  const [ungroupedCollapsed, setUngroupedCollapsed] = useState(false)
  const [panelOpen, setPanelOpen] = useState(true)
  const [taskQuery, setTaskQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState<'all' | BotTaskStatus>('all')
  const [sortOrder, setSortOrder] = useState<'desc' | 'asc'>('desc')
  const [flatGroups, setFlatGroups] = useState(false)
  const [model, setModel] = useState('')
  const [mode, setMode] = useState<RunModeKey>('workspace-write')
  const [modelOpen, setModelOpen] = useState(false)
  const [modeOpen, setModeOpen] = useState(false)
  const taRef = useRef<HTMLTextAreaElement>(null)
  const toast = useUiStore((s) => s.toast)
  const customModels = useSettingsStore((st) => st.settings?.customModels || [])
  const imagePicker = useImagePicker(
    (images) => {
      setDraftImages(images.slice(0, 6))
      toast(`已添加 ${images.length} 张图片，可随 Bot 指令一起发送给智能体`)
      requestAnimationFrame(() => taRef.current?.focus())
    },
    (message) => toast(message)
  )

  const mergeTask = (incoming: BotTask): void => {
    setTasks((prev) => {
      const idx = prev.findIndex((t) => t.id === incoming.id)
      if (idx < 0) return [incoming, ...prev].slice(0, 30)
      const next = [...prev]
      next[idx] = incoming
      return next
    })
  }

  useEffect(() => {
    let cancelled = false
    call<BotTask[]>(IPC.botList)
      .then((list) => {
        if (cancelled) return
        setTasks(list)
        setSelectedId((current) => current || list[0]?.id || null)
        setLoading(false)
      })
      .catch((e) => {
        if (cancelled) return
        setLoading(false)
        toast(`加载 Bot 任务失败：${e instanceof Error ? e.message : String(e)}`)
      })
    call<BotConfig>(IPC.botGetConfig)
      .then((cfg) => {
        if (cancelled) return
        if (cfg.workDir) setWorkDir(cfg.workDir)
        setModel(cfg.model || '')
        setMode(cfg.mode || 'workspace-write')
      })
      .catch(() => {
        // 旧版本/尚无工作目录时不阻断任务列表
      })
    call<BotTaskGroup[]>(IPC.botGroupsList)
      .then((list) => {
        if (!cancelled) setGroups(list)
      })
      .catch(() => undefined)
    const off = on<BotTask>(IPC.evtBot, (task) => {
      setTasks((prev) => {
        const idx = prev.findIndex((t) => t.id === task.id)
        if (idx < 0) return [task, ...prev].slice(0, 30)
        const next = [...prev]
        next[idx] = task
        return next
      })
      // 不在这里自动切换正在查看的任务：用户可能正在「新建」草稿或查看历史任务。
    })
    return () => {
      cancelled = true
      off()
    }
  }, [])

  useEffect(() => {
    const ta = taRef.current
    if (!ta) return
    ta.style.height = 'auto'
    ta.style.height = Math.min(170, Math.max(46, ta.scrollHeight)) + 'px'
  }, [input])

  useEffect(() => {
    if (!modelOpen && !modeOpen) return
    const close = (e: MouseEvent): void => {
      if (!(e.target as Element | null)?.closest('.bot-pick')) {
        setModelOpen(false)
        setModeOpen(false)
      }
    }
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [modelOpen, modeOpen])

  const active = useMemo(
    () => (creatingNew ? null : tasks.find((t) => t.id === selectedId) || tasks[0] || null),
    [tasks, selectedId, creatingNew]
  )
  const runningTask = tasks.find((t) => t.status === 'running') || null
  const isWorking = !!runningTask || sending

  const modelOptions = useMemo(() => {
    const custom = (customModels || [])
      .filter((c) => c.enabled !== false && c.apiKeyState !== 'undecryptable' && !!String(c.baseUrl || '').trim())
      .map((c) => ({ modelId: c.modelId, name: c.name || c.modelId }))
    const seen = new Set(custom.map((x) => x.modelId))
    const preset: { modelId: string; name: string }[] = []
    for (const key of Object.keys(AGENTS)) {
      const agent = AGENTS[key as keyof typeof AGENTS]
      if (!agent || agent.legacy) continue
      for (const m of agent.models || []) {
        if (seen.has(m)) continue
        seen.add(m)
        preset.push({ modelId: m, name: m })
      }
    }
    return { custom, preset }
  }, [customModels])
  const modelLabel = model ? customModels.find((c) => c.modelId === model && c.enabled !== false)?.name || shortModelLabel(model) : '默认模型'
  const selectedMode = getRunMode(mode)

  const pickModel = async (value: string): Promise<void> => {
    if (isWorking) return
    try {
      const saved = await call<string>(IPC.botSetModel, { model: value })
      setModel(saved)
      setModelOpen(false)
      toast(saved ? `Bot 已切换模型：${customModels.find((c) => c.modelId === saved)?.name || saved}` : 'Bot 模型：跟随各智能体默认')
    } catch (e) {
      toast(e instanceof Error ? e.message : '切换模型失败')
    }
  }

  const applyBotMode = async (m: RunModeDef): Promise<void> => {
    if (isWorking) return
    try {
      const saved = await call<RunModeKey>(IPC.botSetMode, { mode: m.key })
      setMode(saved)
      setModeOpen(false)
      toast(`Bot 权限已切换为${m.name}，子智能体将默认使用该权限`)
    } catch (e) {
      toast(e instanceof Error ? e.message : '切换权限失败')
    }
  }

  const pickMode = (m: RunModeDef): void => {
    if (isWorking) return
    if (selectedMode.key === m.key) {
      setModeOpen(false)
      return
    }
    if (m.key === 'danger-full-access') {
      useUiStore.getState().openModal({
        kind: 'confirm',
        title: '为 Bot 启用完全权限？',
        text: 'Bot 及其安排的所有子智能体将统一拥有完全权限：可读取和修改任意位置的文件并执行编译、测试、部署、重启服务等命令，操作前不再逐次询问。仅在信任当前任务时启用。',
        confirmText: '启用完全权限',
        danger: true,
        onConfirm: () => {
          void applyBotMode(m)
        }
      })
      return
    }
    void applyBotMode(m)
  }

  const submit = async (): Promise<void> => {
    const instruction = input.trim()
    if (!instruction || sending || runningTask) return
    setSending(true)
    try {
      const task = await call<BotTask>(IPC.botSend, { instruction, workDir: workDir || undefined, attachments: draftImages.length ? draftImages : undefined })
      mergeTask(task)
      setCreatingNew(false)
      setSelectedId(task.id)
      setInput('')
      setDraftImages([])
      if (task.workDir) setWorkDir(task.workDir)
      if (task.model !== undefined) setModel(task.model)
      if (task.mode) setMode(getRunMode(task.mode).key)
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Bot 暂时无法接单')
    } finally {
      setSending(false)
      gaFocus()
    }
  }

  const gaFocus = (): void => {
    requestAnimationFrame(() => taRef.current?.focus())
  }

  const stop = async (): Promise<void> => {
    if (stopping) return
    setStopping(true)
    try {
      const task = await call<BotTask | null>(IPC.botStop)
      if (task) mergeTask(task)
    } catch (e) {
      toast(e instanceof Error ? e.message : '停止失败')
    } finally {
      setStopping(false)
    }
  }

  const useSuggestion = (text: string): void => {
    setInput(text)
    gaFocus()
  }

  const startNewTask = (): void => {
    if (runningTask) {
      toast('Bot 正在执行当前任务，请等待完成或停止后再新建任务')
      return
    }
    setCreatingNew(true)
    setSelectedId(null)
    setInput('')
    setDraftImages([])
    setGroupFormOpen(false)
    setModelOpen(false)
    setModeOpen(false)
    gaFocus()
  }

  const selectTask = (id: string): void => {
    setCreatingNew(false)
    setSelectedId(id)
    setDraftImages([])
  }

  const pickDraftImages = (): void => {
    if (!runningTask) imagePicker.open()
  }

  const pickWorkDir = async (): Promise<void> => {
    if (pickingDir || runningTask) return
    setPickingDir(true)
    try {
      const dir = await call<string | null>(IPC.dialogPickDirectory, { title: '选择 Bot 工作目录（所有子任务都将在此目录执行）' })
      if (!dir) return
      const saved = await call<string>(IPC.botSetWorkDir, { workDir: dir })
      setWorkDir(saved)
      toast(`Bot 工作目录已设为 ${saved}`)
    } catch (e) {
      toast(e instanceof Error ? e.message : '选择工作目录失败')
    } finally {
      setPickingDir(false)
    }
  }

  const createGroup = async (): Promise<void> => {
    const name = groupName.trim()
    if (!name) return
    try {
      const next = await call<BotTaskGroup[]>(IPC.botGroupCreate, { name })
      setGroups(next)
      setGroupName('')
      setGroupFormOpen(false)
    } catch (e) {
      toast(e instanceof Error ? e.message : '创建分组失败')
    }
  }

  const toggleGroup = async (group: BotTaskGroup): Promise<void> => {
    try {
      const next = await call<BotTaskGroup[]>(IPC.botGroupSetCollapsed, { id: group.id, collapsed: !group.collapsed })
      setGroups(next)
    } catch (e) {
      toast(e instanceof Error ? e.message : '更新分组失败')
    }
  }

  const removeGroup = (group: BotTaskGroup): void => {
    useUiStore.getState().openModal({
      kind: 'confirm',
      title: '删除分组',
      text: `确定删除分组「${group.name}」吗？组内任务不会被删除，将回到「未分组」。`,
      confirmText: '删除分组',
      danger: true,
      onConfirm: async () => {
        try {
          const next = await call<BotTaskGroup[]>(IPC.botGroupDelete, { id: group.id })
          setGroups(next)
          const list = await call<BotTask[]>(IPC.botList)
          setTasks(list)
        } catch (e) {
          toast(e instanceof Error ? e.message : '删除分组失败')
        }
      }
    })
  }

  const moveTask = async (taskId: string, groupId: string): Promise<void> => {
    try {
      const updated = await call<BotTask>(IPC.botTaskMove, { taskId, groupId: groupId || null })
      mergeTask(updated)
    } catch (e) {
      toast(e instanceof Error ? e.message : '移动任务失败')
    }
  }

  const removeTask = (task: BotTask): void => {
    if (task.status === 'running') {
      toast('正在执行的任务请先停止后再删除')
      return
    }
    useUiStore.getState().openModal({
      kind: 'confirm',
      title: '删除任务',
      text: `确定删除任务「${firstLine(task.instruction, 36)}」吗？删除后任务记录不可恢复（已产生的会话记录仍保留在「会话」中）。`,
      confirmText: '删除任务',
      danger: true,
      onConfirm: async () => {
        try {
          const list = await call<BotTask[]>(IPC.botTaskDelete, { taskId: task.id })
          setTasks(list)
          if (selectedId === task.id) {
            setCreatingNew(false)
            setSelectedId(list[0]?.id || null)
          }
        } catch (e) {
          toast(e instanceof Error ? e.message : '删除任务失败')
        }
      }
    })
  }

  const visibleTasks = useMemo(() => {
    const q = taskQuery.trim().toLowerCase()
    return tasks.filter((t) => {
      if (statusFilter !== 'all' && t.status !== statusFilter) return false
      if (!q) return true
      return [t.instruction, t.currentStep || '', t.summary || '', t.error || ''].join('\n').toLowerCase().includes(q)
    })
  }, [tasks, taskQuery, statusFilter])
  const orderedTasks = useMemo(
    () => [...visibleTasks].sort((a, b) => (sortOrder === 'desc' ? b.updatedAt - a.updatedAt : a.updatedAt - b.updatedAt)),
    [visibleTasks, sortOrder]
  )
  const groupedSections = useMemo(() => {
    const known = new Set(groups.map((g) => g.id))
    return {
      ungrouped: orderedTasks.filter((t) => !t.groupId || !known.has(t.groupId)),
      groups: groups.map((g) => ({ ...g, tasks: orderedTasks.filter((t) => t.groupId === g.id) }))
    }
  }, [orderedTasks, groups])
  const knownGroupIds = useMemo(() => new Set(groups.map((g) => g.id)), [groups])

  const headerModelKey = active && active.model !== undefined ? active.model : model
  const headerModelLabel = headerModelKey
    ? customModels.find((c) => c.modelId === headerModelKey && c.enabled !== false)?.name || shortModelLabel(headerModelKey, 36)
    : '跟随默认模型'
  const headerMode = getRunMode(active?.mode || mode)
  const headerWorkDir = active?.workDir || workDir
  const headerCoordinator = active?.coordinatorAgentKey ? agentName(active.coordinatorAgentKey) : 'DeepSeek Harness'

  const renderTaskItem = (task: BotTask): React.JSX.Element => {
    const running = task.status === 'running'
    const dotStatus: 'online' | 'offline' | 'running' | 'none' = running
      ? 'running'
      : task.status === 'error' || task.status === 'stopped'
        ? 'offline'
        : task.status === 'success'
          ? 'online'
          : 'none'
    const preview = running
      ? task.currentStep
        ? `正在监督：${task.currentStep}`
        : task.steps.length > 0
          ? '正在执行任务…'
          : '正在分析指令并规划任务…'
      : task.status === 'success'
        ? plainPreview(task.summary) || '任务已完成'
        : plainPreview(task.error) || (task.status === 'error' ? '执行失败' : '任务已停止')
    return (
      <div
        key={task.id}
        className={`sess-item bot-history-item ${active?.id === task.id ? 'active on' : ''} is-${task.status}`}
        role="button"
        tabIndex={0}
        onClick={() => selectTask(task.id)}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            selectTask(task.id)
          }
        }}
      >
        <AgentAvatar short="BOT" gradient="linear-gradient(135deg,#6C7BFF,#4A57D6)" size={34} radius={10} status={dotStatus} className="avatar" />
        <div className="sess-main">
          <div className="sess-top">
            <span className="sess-name">{firstLine(task.instruction, 120)}</span>
            <span className="sess-time">{formatSessionTime(task.updatedAt)}</span>
          </div>
          <div className="sess-meta">
            <span>Bot</span>
            <i />
            <span>{running ? '执行中' : TASK_STATUS[task.status]}</span>
          </div>
          <div className="sess-preview">{preview}</div>
        </div>
        <div className="bot-history-actions" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
          {groups.length > 0 ? (
            <select
              className="bot-history-group-select"
              title="移动到分组"
              aria-label="移动到分组"
              value={task.groupId && knownGroupIds.has(task.groupId) ? task.groupId : ''}
              onChange={(e) => void moveTask(task.id, e.target.value)}
            >
              <option value="">未分组</option>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </select>
          ) : null}
          <button
            type="button"
            className="sess-del bot-history-del"
            title={running ? '运行中的任务请先停止再删除' : '删除任务'}
            aria-label="删除任务"
            disabled={running}
            onClick={() => removeTask(task)}
          >
            <Icon name="trash" size={11} />
          </button>
        </div>
        {running ? (
          <div className="bot-history-progress" aria-hidden="true">
            <i style={{ width: `${Math.max(4, task.progress)}%` }} />
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <div className="chat-layout bot-chat-layout">
      {panelOpen ? (
        <aside className="sessions-panel bot-history" id="botTaskPanel" aria-label="Bot 任务记录">
          <div className="sp-head">
            <div>
              <div className="sp-title">任务记录</div>
              <div className="sp-sub">{tasks.length} 个任务</div>
            </div>
            <div className="sp-head-actions">
              <button
                type="button"
                className="sp-new bot-new-task"
                id="bot-new-task"
                title="新建 Bot 任务"
                onClick={startNewTask}
              >
                <Icon name="plus" size={13} />
                <span>新建</span>
              </button>
              <button
                type="button"
                className="bot-group-add"
                id="bot-group-add"
                title="新建分组"
                onClick={() => setGroupFormOpen((v) => !v)}
              >
                <Icon name={groupFormOpen ? 'x' : 'plus'} size={13} />
                <span>{groupFormOpen ? '取消' : '分组'}</span>
              </button>
              <button
                type="button"
                className="sp-collapse"
                id="btnBotPanelCollapse"
                title="收起任务列表"
                aria-label="收起任务列表"
                aria-controls="botTaskPanel"
                aria-expanded="true"
                onClick={() => setPanelOpen(false)}
              >
                <Icon name="chevron" size={14} />
              </button>
            </div>
          </div>
          {groupFormOpen ? (
            <div className="bot-group-form">
              <input
                id="bot-group-name"
                value={groupName}
                maxLength={40}
                placeholder="输入分组名称"
                autoFocus
                onChange={(e) => setGroupName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void createGroup()
                  } else if (e.key === 'Escape') setGroupFormOpen(false)
                }}
              />
              <button type="button" className="btn small" id="bot-group-create" disabled={!groupName.trim()} onClick={() => void createGroup()}>
                创建
              </button>
            </div>
          ) : null}
          <div className="sp-search">
            <Icon name="search" size={14} />
            <input
              id="botSearchInput"
              placeholder="搜索任务"
              autoComplete="off"
              value={taskQuery}
              onChange={(e) => setTaskQuery(e.target.value)}
            />
          </div>
          <div className="sp-filters">
            {TASK_FILTERS.map((f) => (
              <button key={f.key} type="button" className={`chip ${statusFilter === f.key ? 'on' : ''}`} onClick={() => setStatusFilter(f.key)}>
                {f.label}
              </button>
            ))}
          </div>
          <div className="sess-tools">
            <select
              id="botGroupView"
              aria-label="任务分组方式"
              value={flatGroups ? 'flat' : 'grouped'}
              onChange={(e) => setFlatGroups(e.target.value === 'flat')}
            >
              <option value="grouped">按分组</option>
              <option value="flat">不分组</option>
            </select>
            <button
              type="button"
              id="botSort"
              className={`sess-sort ${sortOrder}`}
              title="按更新时间排序：点击切换最新在前 / 最早在前"
              onClick={() => setSortOrder((v) => (v === 'desc' ? 'asc' : 'desc'))}
            >
              {sortOrder === 'desc' ? '日期 ↓' : '日期 ↑'}
            </button>
          </div>
          <div className="sess-list bot-history-list">
            {loading ? (
              <div className="sess-empty">正在读取任务…</div>
            ) : tasks.length === 0 && groups.length === 0 ? (
              <div className="sess-empty bot-history-empty">
                还没有任务
                <br />
                在右侧下达第一条指令，Bot 会开始工作。
              </div>
            ) : visibleTasks.length === 0 ? (
              <div className="sess-empty">
                没有匹配的任务
                <br />
                试试其他关键词或状态
              </div>
            ) : flatGroups ? (
              <div className="bot-group-items">{orderedTasks.map(renderTaskItem)}</div>
            ) : (
              <>
                {groupedSections.ungrouped.length > 0 ? (
                  <section className="sess-group bot-history-group">
                    <div className="bot-group-head">
                      <button
                        type="button"
                        className="sess-group-head bot-group-toggle"
                        aria-expanded={!ungroupedCollapsed}
                        onClick={() => setUngroupedCollapsed((v) => !v)}
                      >
                        <span className={`sess-group-arrow ${ungroupedCollapsed ? 'collapsed' : ''}`}>▾</span>
                        <span className="sess-group-name">未分组</span>
                        <span className="sess-group-count">{groupedSections.ungrouped.length}</span>
                      </button>
                    </div>
                    {!ungroupedCollapsed ? <div className="bot-group-items">{groupedSections.ungrouped.map(renderTaskItem)}</div> : null}
                  </section>
                ) : null}
                {groupedSections.groups.map((g) => (
                  <section key={g.id} className={`sess-group bot-history-group ${g.collapsed ? 'is-collapsed' : ''}`}>
                    <div className="bot-group-head">
                      <button
                        type="button"
                        className="sess-group-head bot-group-toggle"
                        aria-expanded={!g.collapsed}
                        onClick={() => void toggleGroup(g)}
                      >
                        <span className={`sess-group-arrow ${g.collapsed ? 'collapsed' : ''}`}>▾</span>
                        <span className="sess-group-name">{g.name}</span>
                        <span className="sess-group-count">{g.tasks.length}</span>
                      </button>
                      <button type="button" className="bot-group-delete" title="删除分组" aria-label="删除分组" onClick={() => removeGroup(g)}>
                        <Icon name="trash" size={11} />
                      </button>
                    </div>
                    {!g.collapsed ? (
                      <div className="bot-group-items">
                        {g.tasks.length > 0 ? g.tasks.map(renderTaskItem) : <div className="bot-group-empty">暂无任务</div>}
                      </div>
                    ) : null}
                  </section>
                ))}
              </>
            )}
          </div>
          <div className="sp-foot">
            <i />
            每个任务独立执行，不共享上下文
          </div>
        </aside>
      ) : (
        <aside className="session-rail bot-session-rail" id="botTaskRail" aria-label="Bot 任务列表已收起">
          <button
            type="button"
            className="session-rail-btn expand"
            id="btnBotPanelExpand"
            title="展开任务列表"
            aria-label="展开任务列表"
            aria-controls="botTaskPanel"
            aria-expanded="false"
            onClick={() => setPanelOpen(true)}
          >
            <Icon name="chevron" size={15} />
          </button>
          <span className="session-rail-label" aria-hidden="true">
            Bot 任务
          </span>
        </aside>
      )}

      <div className="chat-panes">
      <main className="chat-main bot-workspace" aria-label="Bot 对话">
        <div className="main-head">
          <div className="chat-title-wrap">
            <div className="chat-title-line">
              <span className="chat-title" title={active ? firstLine(active.instruction, 90) : undefined}>
                {active ? firstLine(active.instruction, 90) : 'Bot 任务'}
              </span>
              <span className="online-pill">
                <i />
                {runningTask ? '执行中' : '在线'}
              </span>
            </div>
            <div className="chat-sub">
              <span>{headerCoordinator}</span>
              <i />
              <span title={headerModelKey || '跟随默认模型'}>{headerModelLabel}</span>
              <i />
              <span>{headerMode.name}</span>
              <i />
              <span>独立上下文</span>
              {headerWorkDir ? (
                <>
                  <i />
                  <span className="bot-head-dir" title={headerWorkDir}>
                    工作目录：{headerWorkDir}
                  </span>
                </>
              ) : null}
            </div>
          </div>
          <div className="chat-head-tools">
            <button
              type="button"
              className="icon-btn"
              id="bot-workdir-pick"
              title={pickingDir ? '正在选择目录…' : workDir ? `工作目录：${workDir}（点击更改）` : '选择工作目录'}
              aria-label="选择 Bot 工作目录"
              disabled={!!runningTask || pickingDir}
              onClick={() => void pickWorkDir()}
            >
              <Icon name="folder" size={16} />
            </button>
          </div>
        </div>

        <div className="chat-scroll bot-scroll">
          <div className="chat-inner bot-chat-inner">
            {active ? (
              <TaskThread key={active.id} task={active} />
            ) : (
              <div className="empty-chat bot-empty">
                <span className="bot-empty-avatar">
                  <Icon name="bot" size={28} />
                </span>
                <h3>把目标交给 Bot</h3>
                <p>只需说出要完成什么，Bot 会分析指令、拆解任务、安排最合适的智能体并行或顺序执行，持续监督进度，最后汇总验收后的结果。</p>
                <div className="empty-sugs">
                  {SUGGESTIONS.map((s) => (
                    <button key={s} type="button" className="empty-sug" onClick={() => useSuggestion(s)}>
                      <Icon name="sparkles" size={12} />
                      {s}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>

        <div className="composer-zone bot-composer-wrap">
          {imagePicker.input}
          <div className="composer bot-chat-composer">
            {draftImages.length > 0 ? (
              <div className="attach-row bot-draft-images" aria-label="待发送的图片">
                {draftImages.map((a, i) => (
                  <div className="attach-image" key={`${a.name}-${i}`} title={`${a.name}${a.size ? ` · ${Math.max(1, Math.round(a.size / 1024))} KB` : ''}`}>
                    <img src={a.dataUrl} alt={a.name} />
                    <button
                      type="button"
                      aria-label={`移除图片 ${a.name}`}
                      title="移除图片"
                      disabled={!!runningTask}
                      onClick={() => setDraftImages((prev) => prev.filter((_, idx) => idx !== i))}
                    >
                      <Icon name="x" size={10} />
                    </button>
                  </div>
                ))}
              </div>
            ) : null}
            <textarea
              ref={taRef}
              id="bot-input"
              rows={1}
              value={input}
              placeholder={runningTask ? 'Bot 正在执行当前任务，完成或停止后可继续下达指令…' : '输入消息… 告诉 Bot 要完成什么'}
              disabled={!!runningTask}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  if (!runningTask) void submit()
                }
              }}
            />
            <div className="composer-bar">
              <button
                type="button"
                className="icon-btn bot-attach-btn"
                id="bot-pick-images"
                title="发送图片（可附截图给 Bot 和子智能体）"
                aria-label="发送图片"
                disabled={!!runningTask}
              onClick={() => void pickDraftImages()}
              >
                <Icon name="image" size={16} />
              </button>
              <div className="bot-pick">
                <button
                  type="button"
                  className="pill"
                  id="btnBotModel"
                  title={model ? `${modelOptions.custom.find((c) => c.modelId === model)?.name || model}（${model}）` : '跟随各智能体默认模型'}
                  disabled={isWorking}
                  aria-haspopup="menu"
                  aria-expanded={modelOpen}
                  onClick={() => {
                    setModelOpen((v) => !v)
                    setModeOpen(false)
                  }}
                >
                  <Icon name="models" size={12} />
                  <span className="ptext">{modelLabel}</span>
                  <Icon name="chevronDown" size={10} />
                </button>
                {modelOpen ? (
                  <div
                    className="popover show model-pop bot-pick-pop bot-model-pop"
                    role="menu"
                    aria-label="Bot 模型"
                    onMouseDown={(e) => e.stopPropagation()}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div className="pop-title">Bot 使用的模型 · 全部子智能体默认使用</div>
                    <button type="button" className={`pop-item ${model === '' ? 'active' : ''}`} onClick={() => void pickModel('')}>
                      <span>
                        跟随各智能体默认
                        <span className="sub">不强制统一模型</span>
                      </span>
                      {model === '' ? <span className="tick">✓</span> : null}
                    </button>
                    {modelOptions.custom.length > 0 ? <div className="pop-title">自定义大模型</div> : null}
                    {modelOptions.custom.map((c) => (
                      <button key={`custom-${c.modelId}`} type="button" className={`pop-item ${c.modelId === model ? 'active' : ''}`} onClick={() => void pickModel(c.modelId)}>
                        <span>
                          {c.name}
                          <span className="sub">{c.modelId}</span>
                        </span>
                        {c.modelId === model ? <span className="tick">✓</span> : null}
                      </button>
                    ))}
                    {modelOptions.preset.length > 0 ? <div className="pop-title">预置模型</div> : null}
                    {modelOptions.preset.map((m) => (
                      <button key={`preset-${m.modelId}`} type="button" className={`pop-item ${m.modelId === model ? 'active' : ''}`} onClick={() => void pickModel(m.modelId)}>
                        {m.modelId}
                        {m.modelId === model ? <span className="tick">✓</span> : null}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
              <div className="bot-pick">
                <button
                  type="button"
                  className={`pill mode-trigger ${modeOpen ? 'open' : ''}`}
                  id="btnBotMode"
                  title={`${selectedMode.desc}（Bot 子智能体默认使用该权限）`}
                  aria-label={`Bot 权限模式：${selectedMode.name}`}
                  aria-haspopup="menu"
                  aria-expanded={modeOpen}
                  disabled={isWorking}
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={() => {
                    setModeOpen((v) => !v)
                    setModelOpen(false)
                  }}
                >
                  <PermissionIcon mode={selectedMode.key} size={16} strokeWidth={1.3} className="mode-trigger-icon" />
                  <span className="ptext">{selectedMode.name}</span>
                  <Icon name="chevronDown" size={10} className="mode-chevron" />
                </button>
                {modeOpen ? (
                  <div
                    className="popover show mode-pop bot-pick-pop"
                    role="menu"
                    aria-label="Bot 权限模式"
                    onMouseDown={(e) => e.stopPropagation()}
                    onClick={(e) => e.stopPropagation()}
                  >
                    {RUN_MODES.map((m) => (
                      <button
                        key={m.key}
                        type="button"
                        role="menuitemradio"
                        aria-checked={selectedMode.key === m.key}
                        title={m.desc}
                        className={`pop-item mode-option ${selectedMode.key === m.key ? 'active' : ''}`}
                        onClick={() => pickMode(m)}
                      >
                        <span className="mode-option-icon">
                          <PermissionIcon mode={m.key} size={16} strokeWidth={1} />
                        </span>
                        <span className="mode-option-label">{m.name}</span>
                        {selectedMode.key === m.key ? <span className="tick" aria-hidden>✓</span> : null}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
              <span className="composer-spacer" />
              <span className="ctx-mini" title="Bot 分发的所有子智能体都会默认使用当前选择的模型和权限">
                <i />
                {runningTask ? `${runningTask.steps.length} 节点` : 'Bot'}
              </span>
              {runningTask ? (
                <button type="button" className="send-btn stop bot-stop-btn" title="停止任务" disabled={stopping} onClick={() => void stop()}>
                  <Icon name="square" size={13} />
                </button>
              ) : (
                <button
                  type="button"
                  className="send-btn bot-send-btn"
                  title="发送给 Bot"
                  disabled={!input.trim() || isWorking}
                  onClick={() => void submit()}
                >
                  {sending ? <i className="bot-spinner small" /> : <Icon name="arrowUp" size={16} />}
                </button>
              )}
            </div>
          </div>
          <div className="composer-hint bot-composer-hint">Enter 发送 · Shift + Enter 换行 · 模型与权限统一应用于 Bot 安排的所有智能体</div>
        </div>
      </main>
      </div>
    </div>
  )
}
