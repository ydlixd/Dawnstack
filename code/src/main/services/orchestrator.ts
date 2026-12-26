import { logger } from '../utils/logger'
import type { AttachmentRef, Message, ProcessStep, SendInput } from '@shared/types'
import type { AgentEvent } from '@shared/events'
import { AppError } from '@shared/errors'
import { IPC } from '@shared/ipc'
import { previewOf } from '@shared/format'
import { extractSessionTitle } from '@shared/session-title'
import { estimateUsage, type TokenUsage } from '@shared/tokens'
import { resolveAgentManifest } from '@shared/agents'
import { IMPLEMENTATION_MAX_TOOL_ROUNDS, instructionRequiresCodeChange } from '@shared/agent-playbook'
import { localizeThinking } from '@shared/thinking-language'
import type { AdapterRegistry } from '../adapters/registry'
import type { AgentRun } from '../adapters/types'
import type { MessageRepo } from '../storage/repositories'
import type { Broadcaster } from './broadcaster'
import type { NotificationService } from './notification.service'
import type { SessionService } from './session.service'
import { newId } from './notification.service'

interface RunContext {
  sessionId: string
  messageId: string
  prompt: string
  model: string
  startedAt: number
  steps: ProcessStep[]
  stepSeq: number
  thinkCount: number
  callCount: number
  textBuffer: string
  aborted: boolean
  agentRun?: AgentRun
  toolSteps: Map<string, ProcessStep>
}

export class MessageOrchestrator {
  private readonly runs = new Map<string, RunContext>()

  constructor(
    private readonly registry: AdapterRegistry,
    private readonly sessions: SessionService,
    private readonly messages: MessageRepo,
    private readonly notifications: NotificationService,
    private readonly bus: Broadcaster
  ) {}

  isRunning(sessionId: string): boolean {
    return this.runs.has(sessionId)
  }

  async send(input: SendInput): Promise<{ userMessageId: string; assistantMessageId: string }> {
    const text = (input.text || '').trim()
    if (!text && !input.attachments?.length) throw new AppError('INVALID_INPUT', '消息内容不能为空')
    const session = this.sessions.get(input.sessionId)
    if (this.runs.has(session.id)) throw new AppError('SESSION_BUSY')
    const manifest = resolveAgentManifest(session.agentKey)
    if (manifest.legacy) {
      throw new AppError('AGENT_OFFLINE', `该会话使用的预置引擎「${manifest.name}」已移除，历史记录只读；请新建会话选择其他引擎。`)
    }
    const adapter = this.registry.get(session.agentKey)
    const status = this.registry.getStatus(session.agentKey)
    if (!status.online) throw new AppError('AGENT_OFFLINE', status.hint || undefined)
    void adapter

    const now = Date.now()
    const userMsg = this.messages.append({
      id: newId('m'),
      sessionId: session.id,
      role: 'user',
      content: text,
      attachments: input.attachments?.length
        ? input.attachments.map((a) => ({ ...a, ...(input.persistAttachments === false ? { dataUrl: undefined } : {}) }))
        : undefined,
      status: 'success',
      thinkCount: 0,
      callCount: 0,
      durationMs: 0,
      createdAt: now
    })
    const model = input.model || session.model || adapter.manifest.defaultModel
    const assistant = this.messages.append({
      id: newId('m'),
      sessionId: session.id,
      role: 'assistant',
      content: '',
      model,
      status: 'running',
      thinkCount: 0,
      callCount: 0,
      durationMs: 0,
      createdAt: now,
      steps: []
    })
    // 首条消息自动提炼会话标题：仅当标题仍为 Agent 默认名称时更新，保留用户手动设置的标题
    const defaultTitle = !session.title.trim() || session.title === adapter.manifest.name
    if (defaultTitle) {
      const source = text || (input.attachments?.length ? `附件 ${input.attachments.map((a) => a.name).join(' ')}` : '')
      const autoTitle = extractSessionTitle(source)
      if (autoTitle && autoTitle !== session.title) {
        try {
          this.sessions.rename(session.id, autoTitle)
        } catch {
          // 标题更新失败不阻塞发送
        }
      }
    }
    const previewSource = text || (input.attachments?.length ? `[图片/附件] ${input.attachments.map((a) => a.name).join('、')}` : '')
    this.sessions.touch(session.id, previewOf({ content: previewSource }), now)
    const requiresEdit = input.requiresEdit ?? instructionRequiresCodeChange(text)
    await this.startRun({
      sessionId: session.id,
      messageId: assistant.id,
      prompt: text,
      model,
      mode: input.mode || session.mode,
      attachments: input.attachments,
      requiresEdit,
      maxToolRounds: input.maxToolRounds ?? (requiresEdit ? IMPLEMENTATION_MAX_TOOL_ROUNDS : undefined)
    })
    return { userMessageId: userMsg.id, assistantMessageId: assistant.id }
  }

  async regenerate(sessionId: string, messageId: string): Promise<{ assistantMessageId: string }> {
    const session = this.sessions.get(sessionId)
    if (this.runs.has(sessionId)) throw new AppError('SESSION_BUSY')
    const manifest = resolveAgentManifest(session.agentKey)
    if (manifest.legacy) {
      throw new AppError('AGENT_OFFLINE', `该会话使用的预置引擎「${manifest.name}」已移除，历史记录只读；请新建会话选择其他引擎。`)
    }
    const status = this.registry.getStatus(session.agentKey)
    if (!status.online) throw new AppError('AGENT_OFFLINE', status.hint || undefined)
    const all = this.messages.listAllBySession(sessionId)
    const idx = all.findIndex((m) => m.id === messageId)
    if (idx < 0) throw new AppError('MESSAGE_NOT_FOUND')
    let userMsg: Message | undefined
    for (let i = idx; i >= 0; i--) {
      if (all[i].role === 'user') {
        userMsg = all[i]
        break
      }
    }
    if (!userMsg) throw new AppError('INVALID_INPUT', '未找到对应的用户消息')
    const now = Date.now()
    const model = session.model
    const assistant = this.messages.append({
      id: newId('m'),
      sessionId,
      role: 'assistant',
      content: '',
      model,
      status: 'running',
      thinkCount: 0,
      callCount: 0,
      durationMs: 0,
      createdAt: now,
      steps: []
    })
    this.sessions.touch(sessionId, previewOf(userMsg), now)
    const requiresEdit = instructionRequiresCodeChange(userMsg.content)
    await this.startRun({
      sessionId,
      messageId: assistant.id,
      prompt: userMsg.content,
      model,
      mode: session.mode,
      requiresEdit,
      maxToolRounds: requiresEdit ? IMPLEMENTATION_MAX_TOOL_ROUNDS : undefined
    })
    return { assistantMessageId: assistant.id }
  }

  async stop(sessionId: string): Promise<void> {
    const run = this.runs.get(sessionId)
    if (!run) return
    run.aborted = true
    try {
      await run.agentRun?.stop()
    } catch (e) {
      logger.warn('[orchestrator] stop error', e)
    }
    this.runs.delete(sessionId)
    const durationMs = Date.now() - run.startedAt
    const content = run.textBuffer || '_任务已停止，未生成回复内容。_'
    this.messages.update(run.messageId, {
      content,
      status: 'stopped',
      thinkCount: run.thinkCount,
      callCount: run.callCount,
      durationMs
    })
    this.messages.replaceSteps(run.messageId, run.steps)
    this.sessions.touch(run.sessionId, previewOf({ content }), Date.now())
    const payload = {
      sessionId: run.sessionId,
      messageId: run.messageId,
      thinkCount: run.thinkCount,
      callCount: run.callCount,
      durationMs,
      content,
      steps: run.steps
    }
    this.bus.emit(IPC.evtChatAborted, payload)
  }

  /** 应用退出时终止全部任务 */
  async stopAll(): Promise<void> {
    await Promise.all(Array.from(this.runs.keys()).map((id) => this.stop(id)))
  }

  private async startRun(args: {
    sessionId: string
    messageId: string
    prompt: string
    model: string
    mode: string
    attachments?: AttachmentRef[]
    requiresEdit?: boolean
    maxToolRounds?: number
  }): Promise<void> {
    const session = this.sessions.get(args.sessionId)
    const adapter = this.registry.get(session.agentKey)
    const run: RunContext = {
      sessionId: args.sessionId,
      messageId: args.messageId,
      prompt: args.prompt,
      model: args.model,
      startedAt: Date.now(),
      steps: [],
      stepSeq: 0,
      thinkCount: 0,
      callCount: 0,
      textBuffer: '',
      aborted: false,
      toolSteps: new Map()
    }
    this.runs.set(args.sessionId, run)
    this.bus.emit(IPC.evtChatStatus, { sessionId: args.sessionId, messageId: args.messageId, status: 'running', phase: '正在思考' })
    try {
      const history = this.messages
        .listAllBySession(args.sessionId)
        .filter((m) => m.id !== args.messageId && m.content)
        .slice(-20)
        .map((m) => ({ role: m.role, content: m.content }))
      const agentRun = await adapter.start({
        runId: args.messageId,
        prompt: args.prompt,
        model: args.model,
        mode: args.mode,
        attachments: args.attachments,
        history,
        engineSessionId: session.id,
        cwd: session.workDir || undefined,
        requiresEdit: args.requiresEdit,
        maxToolRounds: args.maxToolRounds
      })
      run.agentRun = agentRun
      void this.consume(run, agentRun, session.title)
    } catch (e) {
      await this.fail(run, 'ADAPTER_START_FAILED', e instanceof Error ? e.message : String(e))
      // 注意：fail 已清理 run，不向外抛出以保持调用方状态一致
    }
  }

  private async consume(run: RunContext, agentRun: AgentRun, sessionTitle: string): Promise<void> {
    try {
      for await (const ev of agentRun.events) {
        if (run.aborted) return
        this.handleEvent(run, ev, sessionTitle)
        if (ev.type === 'completed' || ev.type === 'failed') return
      }
    } catch (e) {
      if (!run.aborted) await this.fail(run, 'EVENT_STREAM_ERROR', e instanceof Error ? e.message : String(e))
    }
  }

  private handleEvent(run: RunContext, ev: AgentEvent, sessionTitle: string): void {
    switch (ev.type) {
      case 'session_started':
        this.bus.emit(IPC.evtChatStatus, { sessionId: run.sessionId, messageId: run.messageId, status: 'running', phase: '正在思考' })
        break
      case 'thinking': {
        run.thinkCount += 1
        const thinking = localizeThinking(ev.text, ev.title)
        const step: ProcessStep = {
          id: newId('st'),
          seq: ++run.stepSeq,
          type: 'think',
          title: thinking.title,
          detail: thinking.text,
          durationMs: ev.durationMs ?? 0,
          ok: true
        }
        run.steps.push(step)
        this.bus.emit(IPC.evtChatStep, { sessionId: run.sessionId, messageId: run.messageId, step })
        this.bus.emit(IPC.evtChatStatus, { sessionId: run.sessionId, messageId: run.messageId, status: 'running', phase: '深度思考中' })
        break
      }
      case 'tool_started': {
        const step: ProcessStep = {
          id: newId('st'),
          seq: ++run.stepSeq,
          type: 'tool',
          title: `工具调用 · ${ev.tool}`,
          detail: `参数：${ev.args}`,
          durationMs: 0,
          ok: true
        }
        run.steps.push(step)
        run.toolSteps.set(ev.callId, step)
        // 调用次数按「已受理的工具调用」计数；即使后续缺少配对的结束事件，界面与统计也不应显示为 0。
        run.callCount += 1
        this.bus.emit(IPC.evtChatStep, { sessionId: run.sessionId, messageId: run.messageId, step })
        this.bus.emit(IPC.evtChatStatus, { sessionId: run.sessionId, messageId: run.messageId, status: 'running', phase: `调用工具 ${ev.tool}` })
        break
      }
      case 'tool_finished': {
        const step = run.toolSteps.get(ev.callId)
        if (step) {
          step.detail = `${step.detail}\n结果：${ev.result}`
          step.durationMs = ev.durationMs
          step.ok = ev.ok
          this.bus.emit(IPC.evtChatStep, { sessionId: run.sessionId, messageId: run.messageId, step: { ...step } })
        } else {
          // 兼容仅上报结束事件、没有开始事件的引擎：没有步骤可更新时仍记录一次调用。
          run.callCount += 1
        }
        break
      }
      case 'text_delta': {
        run.textBuffer += ev.delta
        this.bus.emit(IPC.evtChatDelta, { sessionId: run.sessionId, messageId: run.messageId, delta: ev.delta, seq: run.textBuffer.length })
        if (run.steps.length && run.callCount > 0) {
          this.bus.emit(IPC.evtChatStatus, { sessionId: run.sessionId, messageId: run.messageId, status: 'running', phase: '正在生成回复' })
        }
        break
      }
      case 'completed':
        void this.complete(run, ev.durationMs ?? Date.now() - run.startedAt, sessionTitle, ev.usage)
        break
      case 'failed':
        void this.fail(run, ev.code, ev.message)
        break
      case 'raw_log':
        logger.debug(`[adapter:${run.sessionId}] ${ev.stream}: ${ev.line.slice(0, 300)}`)
        break
    }
  }

  private async complete(run: RunContext, durationMs: number, sessionTitle: string, usageArg?: TokenUsage): Promise<void> {
    if (run.aborted) return
    this.runs.delete(run.sessionId)
    const content = run.textBuffer
    const reasoningText = run.steps
      .filter((st) => st.type === 'think')
      .map((st) => st.detail)
      .join('\n')
    const usage = usageArg || estimateUsage(run.prompt, content, reasoningText)
    this.messages.update(run.messageId, {
      content,
      status: 'success',
      thinkCount: run.thinkCount,
      callCount: run.callCount,
      durationMs,
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      totalTokens: usage.totalTokens
    })
    this.messages.replaceSteps(run.messageId, run.steps)
    this.sessions.touch(run.sessionId, previewOf({ content }), Date.now())
    this.bus.emit(IPC.evtChatDone, {
      sessionId: run.sessionId,
      messageId: run.messageId,
      status: 'success',
      thinkCount: run.thinkCount,
      callCount: run.callCount,
      durationMs,
      content,
      steps: run.steps
    })
    this.notifications.push(
      'ok',
      `会话「${sessionTitle}」任务执行完成`,
      `会话：${sessionTitle}\n会话 ID：${run.sessionId}\n模型：${run.model || '未指定'}\n耗时：${(durationMs / 1000).toFixed(1)} 秒\n状态：执行成功`
    )
  }

  private async fail(run: RunContext, code: string, message: string): Promise<void> {
    if (run.aborted) return
    this.runs.delete(run.sessionId)
    const durationMs = Date.now() - run.startedAt
    const content = run.textBuffer
    this.messages.update(run.messageId, {
      content,
      status: 'error',
      thinkCount: run.thinkCount,
      callCount: run.callCount,
      durationMs,
      errorMsg: message || code
    })
    this.messages.replaceSteps(run.messageId, run.steps)
    this.sessions.touch(run.sessionId, previewOf({ content }) || `执行失败：${message}`, Date.now())
    this.bus.emit(IPC.evtChatDone, {
      sessionId: run.sessionId,
      messageId: run.messageId,
      status: 'error',
      thinkCount: run.thinkCount,
      callCount: run.callCount,
      durationMs,
      errorMsg: message || code,
      content,
      steps: run.steps
    })
    this.notifications.push(
      'err',
      `会话任务执行失败：${message || code}`,
      `会话 ID：${run.sessionId}\n模型：${run.model || '未指定'}\n耗时：${(durationMs / 1000).toFixed(1)} 秒\n错误：${message || code}`
    )
  }
}
