import type { AgentManifest, Message, Session } from '@shared/types'
import { IPC } from '@shared/ipc'
import { call } from '../api'
import { useAuthStore } from '../stores/auth.store'
import { useChatStore } from '../stores/chat.store'
import { useSessionStore } from '../stores/session.store'
import { useUiStore } from '../stores/ui.store'
import { AgentAvatar, Icon } from './icons'
import { ExecutionProcess, localizedPhase, displayRunDuration } from './ExecutionProcess'
import { AssistantContentView } from './AssistantContentView'
import { MessageAttachments } from './MessageAttachments'

interface MessageItemProps {
  msg: Message
  session: Session
  agent: AgentManifest
  /** 上一轮对应的模型（用户消息无模型） */
  fallbackModel: string
}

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

function fmtTime(ts: number): string {
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export function MessageItem({ msg, session, agent, fallbackModel }: MessageItemProps): React.JSX.Element {
  const phase = useChatStore((s) => s.phases[msg.id] || '正在思考')
  const open = useChatStore((s) => !!s.openProc[msg.id])
  const toggleProc = useChatStore((s) => s.toggleProc)
  const applyChanged = useSessionStore((s) => s.applyChanged)
  const setActive = useSessionStore((s) => s.setActive)
  const openModal = useUiStore((s) => s.openModal)
  const toast = useUiStore((s) => s.toast)
  const user = useAuthStore((s) => s.user)
  const userInitial = user ? user.displayName.trim().slice(0, 1) || user.username.slice(0, 1).toUpperCase() : '我'

  if (msg.role === 'user') {
    return (
      <div className="msg-user" data-mid={msg.id}>
        <div className="msg-user-main">
          {msg.content ? <div className="bubble">{msg.content}</div> : null}
          <MessageAttachments attachments={msg.attachments} />
          <div className="msg-user-actions">
            <button
              type="button"
              className="act-btn msg-copy-btn"
              title="复制我发送的内容"
              aria-label="复制我发送的内容"
              onClick={() => void copyText(msg.content, toast)}
            >
              <Icon name="copy" size={11} />
              复制
            </button>
          </div>
        </div>
        <div className="user-avatar">{userInitial}</div>
      </div>
    )
  }

  const running = msg.status === 'running'
  const steps = msg.steps || []
  const model = msg.model || fallbackModel
  const success = msg.status === 'success'
  const expanded = open
  const runLabel = running
    ? localizedPhase(phase)
    : success
      ? `已完成，用时 ${displayRunDuration(msg.durationMs)}`
      : msg.status === 'stopped'
        ? '已停止'
        : '处理失败'

  const onRegenerate = async (): Promise<void> => {
    try {
      await call(IPC.chatRegenerate, { sessionId: session.id, messageId: msg.id })
      await useChatStore.getState().load(session.id)
      useChatStore.getState().setRunningLocal(session.id, true, '正在思考')
    } catch (e) {
      toast(e instanceof Error ? e.message : '重新生成失败')
    }
  }
  const onBranch = async (): Promise<void> => {
    try {
      const ns = await call<Session>(IPC.sessionBranch, { sessionId: session.id, messageId: msg.id })
      applyChanged(ns)
      setActive(ns.id)
      toast('已基于该消息创建分支会话')
    } catch (e) {
      toast(e instanceof Error ? e.message : '分支失败')
    }
  }

  return (
    <div className="msg-assistant" data-mid={msg.id}>
      <div className="msg-head">
        <AgentAvatar short={agent.short} gradient={agent.gradient} size={27} radius={8} />
        <span className="msg-name">{agent.name}</span>
        <span className="msg-model" title={model}>
          {model}
        </span>
        <span className="msg-time">{fmtTime(msg.createdAt)}</span>
      </div>
      {steps.length > 0 ? (
        <div className={`run-strip agent-proc ${expanded ? 'open' : ''} ${running ? 'is-running' : ''}`}>
          <button
            type="button"
            className="run-summary"
            data-toggle={msg.id}
            aria-expanded={expanded}
            aria-label={expanded ? '收起执行过程' : '展开执行过程'}
            title={expanded ? '收起执行过程' : running ? '查看正在执行的步骤' : '查看执行过程'}
            onClick={() => toggleProc(msg.id)}
          >
            <span className={`run-state ${running ? 'is-running' : success ? 'is-success' : 'is-stopped'}`}>{runLabel}</span>
            <span className="run-chevron" aria-hidden="true">
              <Icon name="chevronDown" size={14} />
            </span>
          </button>
          {expanded ? <ExecutionProcess steps={steps} running={running} /> : null}
        </div>
      ) : null}
      {running && !msg.content && steps.length === 0 ? (
        <div className="thinking">
          <span className="dots">
            <i />
            <i />
            <i />
          </span>
          <span>{phase}</span>
        </div>
      ) : null}
      {msg.content ? <AssistantContentView content={msg.content} running={running} /> : null}
      {!running && msg.status === 'error' && msg.errorMsg ? (
        <div className="msg-body">
          <div className="run-note">执行失败：{msg.errorMsg}</div>
        </div>
      ) : null}
      {!running && (
        <div className="msg-actions">
          <button className="act-btn" onClick={() => void copyText(msg.content, toast)}>
            <Icon name="copy" size={11} />
            复制
          </button>
          <button className="act-btn" onClick={() => void onRegenerate()}>
            <Icon name="refresh" size={11} />
            重新生成
          </button>
          <button className="act-btn" onClick={() => openModal({ kind: 'share', content: msg.content, title: session.title })}>
            <Icon name="external" size={11} />
            分享
          </button>
          <button className="act-btn" onClick={() => void onBranch()}>
            <Icon name="split" size={11} />
            分支
          </button>
        </div>
      )}
    </div>
  )
}
