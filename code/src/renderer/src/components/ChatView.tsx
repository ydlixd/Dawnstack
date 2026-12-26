import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { resolveAgentManifest } from '@shared/agents'
import type { AttachmentRef } from '@shared/types'
import { getRunMode } from '@shared/modes'
import { IPC } from '@shared/ipc'
import { call } from '../api'
import { useAgentStore } from '../stores/agent.store'
import { useChatStore } from '../stores/chat.store'
import { useSessionStore } from '../stores/session.store'
import { useUiStore } from '../stores/ui.store'
import { Composer } from './Composer'
import { MessageItem } from './MessageItem'
import { useImagePicker } from './ImagePicker'
import { AgentAvatar, Icon } from './icons'

const SUGGESTIONS = ['梳理当前项目的页面结构', '给默认模型设计一个配置入口', '把当前会话导出为 Markdown']

function shortModel(model: string): string {
  const m = model || ''
  const idx = m.indexOf('/')
  return idx >= 0 ? m.slice(idx + 1) : m
}

function dateLabel(ts?: number): string {
  const d = ts ? new Date(ts) : new Date()
  const now = new Date()
  const same = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
  const md = `${d.getMonth() + 1} 月 ${d.getDate()} 日`
  return same ? `今天 · ${md}` : md
}

export function ChatView({
  sessionId: forcedSessionId,
  isSplit = false,
  onCloseSplit
}: {
  sessionId?: string
  isSplit?: boolean
  onCloseSplit?: () => void
} = {}): React.JSX.Element | null {
  const session = useSessionStore((s) => s.sessions.find((x) => x.id === (forcedSessionId ?? s.activeId)))
  const applyChanged = useSessionStore((s) => s.applyChanged)
  const statuses = useAgentStore((s) => s.statuses)
  const messages = useChatStore((s) => (session ? s.messagesBySession[session.id] : undefined)) || []
  const loaded = useChatStore((s) => (session ? s.loaded[session.id] : false))
  const running = useChatStore((s) => (session ? !!s.runningBySession[session.id] : false))
  const phase = useChatStore((s) => (session ? s.phases[session.id] || '' : ''))
  const load = useChatStore((s) => s.load)
  const setRunningLocal = useChatStore((s) => s.setRunningLocal)
  const openModal = useUiStore((s) => s.openModal)
  const toast = useUiStore((s) => s.toast)
  const composerInsert = useUiStore((s) => s.composerInsert)
  const inspectorOpen = useUiStore((s) => s.inspectorOpen)

  const [text, setText] = useState('')
  const [attachments, setAttachments] = useState<AttachmentRef[]>([])
  const imagePicker = useImagePicker(
    (images) => {
      setAttachments((prev) => [...prev.filter((a) => a.kind !== 'image'), ...images].slice(-12))
      toast(`已添加 ${images.length} 张图片，可随消息一起发送`)
    },
    (message) => toast(message)
  )
  const [showToLatest, setShowToLatest] = useState(false)
  const chatRef = useRef<HTMLDivElement>(null)
  const nearBottomRef = useRef(true)

  const sessionId = session?.id

  useEffect(() => {
    setText('')
    setAttachments([])
    if (sessionId && !loaded) void load(sessionId)
    nearBottomRef.current = true
    const el = chatRef.current
    if (el) el.scrollTop = el.scrollHeight
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId])

  // 知识库“引用到对话”：把引用内容追加到输入框
  useEffect(() => {
    if (!composerInsert) return
    setText((prev) => (prev ? prev + '\n\n' : '') + composerInsert.text)
    useUiStore.getState().setComposerInsert(null)
  }, [composerInsert])

  const lastContentLen = messages.length ? messages[messages.length - 1].content.length : 0
  const lastStepsLen = messages.length ? messages[messages.length - 1].steps?.length || 0 : 0
  useEffect(() => {
    const el = chatRef.current
    if (!el) return
    if (nearBottomRef.current) el.scrollTop = el.scrollHeight
  }, [messages.length, lastContentLen, lastStepsLen, running])

  const onScroll = useCallback(() => {
    const el = chatRef.current
    if (!el) return
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight
    nearBottomRef.current = dist < 120
    setShowToLatest(dist > 160)
  }, [])

  const scrollToLatest = (): void => {
    const el = chatRef.current
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
  }

  const agent = session ? resolveAgentManifest(session.agentKey) : undefined
  const status = session ? statuses[session.agentKey] : undefined

  const send = async (overrideText?: string): Promise<void> => {
    if (!session) return
    if (resolveAgentManifest(session.agentKey).legacy) {
      toast('该会话使用的预置引擎已移除，历史记录只读；请新建会话选择其他引擎')
      return
    }
    const value = (overrideText ?? text).trim()
    if (!value && attachments.length === 0) return
    try {
      await call(IPC.chatSend, {
        sessionId: session.id,
        text: value,
        attachments,
        model: session.model,
        mode: session.mode
      })
      setText('')
      setAttachments([])
      await load(session.id)
      setRunningLocal(session.id, true, '正在思考')
      nearBottomRef.current = true
      requestAnimationFrame(scrollToLatest)
    } catch (e) {
      toast(e instanceof Error ? e.message : '发送失败')
    }
  }

  const stop = async (): Promise<void> => {
    if (!session) return
    try {
      await call(IPC.chatStop, { sessionId: session.id })
    } catch (e) {
      toast(e instanceof Error ? e.message : '停止失败')
    }
  }

  const pickAttachments = async (): Promise<void> => {
    try {
      const files = await call<AttachmentRef[]>(IPC.dialogPickFiles)
      if (files.length) setAttachments((prev) => [...prev, ...files])
    } catch (e) {
      toast(e instanceof Error ? e.message : '选择附件失败')
    }
  }

  const pickImages = (): void => imagePicker.open()

  const filteredMessages = useMemo(() => messages, [messages])

  if (!session || !agent) {
    return (
      <main className="chat-main">
        <div className="empty-chat">
        <div className="big-brand">Dawnstack</div>
          <h3>还没有会话</h3>
          <p>点击左侧“新建”，选一个 Agent 引擎开始第一条工作栈。</p>
          <div className="empty-sugs">
            <button className="empty-sug" onClick={() => openModal({ kind: 'newSession' })}>
              <Icon name="plus" size={12} />
              新建会话
            </button>
          </div>
        </div>
      </main>
    )
  }

  const online = status?.online ?? false
  const titleState = agent.legacy ? '已移除' : running ? '执行中' : online ? '在线' : '离线'
  const hasRunningMessage = filteredMessages.some((m) => m.status === 'running')

  const onHeadAction = async (kind: string): Promise<void> => {
    if (kind === 'folder') {
      try {
        const dir = await call<string | null>(IPC.dialogPickDirectory, {
          title: session.workDir ? '更改工作目录' : '选择工作目录',
          defaultPath: session.workDir || undefined
        })
        if (!dir) return
        const next = await call<typeof session>(IPC.sessionSetWorkDir, { id: session.id, workDir: dir })
        applyChanged(next)
        toast(`工作目录已设置：${dir}`)
      } catch (e) {
        toast(e instanceof Error ? e.message : '选择工作目录失败')
      }
    } else if (kind === 'pin') {
      try {
        const next = await call<typeof session>(IPC.sessionPin, { id: session.id, pinned: !session.pinned })
        applyChanged(next)
        toast(next.pinned ? '会话已置顶' : '已取消置顶')
      } catch (e) {
        toast(e instanceof Error ? e.message : '操作失败')
      }
    } else if (kind === 'split') {
      openModal({ kind: 'splitPicker', sessionId: session.id })
    } else if (kind === 'more') {
      openModal({ kind: 'sessionMore', sessionId: session.id })
    }
  }

  return (
    <main className={`chat-main ${isSplit ? 'split-pane' : ''}`}>
      {imagePicker.input}
      <div className="main-head">
        <div className="chat-title-wrap">
          <div className="chat-title-line">
            <span className="chat-title">{session.title}</span>
            <span className={`online-pill ${online ? '' : 'offline'}`}>
              <i />
              {titleState}
            </span>
          </div>
          <div className="chat-sub">
            <span>{agent.name}</span>
            <i />
            <span title={session.model}>{shortModel(session.model)}</span>
            <i />
            <span>{getRunMode(session.mode).name}</span>
            <i />
            <span>独立上下文</span>
          </div>
        </div>
        <div className="chat-head-tools">
          {onCloseSplit && (
            <button className="icon-btn" id="btnCloseSplit" title="关闭分栏" onClick={onCloseSplit}>
              <Icon name="close" size={16} />
            </button>
          )}
          <button className="icon-btn" title={session.pinned ? '取消置顶' : '置顶会话'} onClick={() => void onHeadAction('pin')}>
            <Icon name="pin" size={16} />
          </button>
          <button
            className="icon-btn"
            title={session.workDir ? `工作目录：${session.workDir}（点击更改）` : '选择工作目录'}
            onClick={() => void onHeadAction('folder')}
          >
            <Icon name="folder" size={16} />
          </button>
          <button className="icon-btn" id="btnSplitView" title="分栏视图（选择右侧会话）" onClick={() => void onHeadAction('split')}>
            <Icon name="split" size={16} />
          </button>
          <span className="head-divider" />
          <button
            className={`icon-btn ${inspectorOpen ? 'active' : ''}`}
            title={inspectorOpen ? '收起会话栈' : '展开会话栈'}
            onClick={() => useUiStore.getState().setInspectorOpen(!inspectorOpen)}
          >
            <Icon name="panel" size={16} />
          </button>
          <button className="icon-btn" title="更多操作" onClick={() => void onHeadAction('more')}>
            <Icon name="more" size={16} />
          </button>
        </div>
      </div>
      <div className="chat-scroll" id="chatScroll" ref={chatRef} onScroll={onScroll}>
        <div className="chat-inner">
          {filteredMessages.length > 0 && <div className="date-line">{dateLabel(filteredMessages[0]?.createdAt)}</div>}
          {filteredMessages.length === 0 && !running ? (
            <div className="empty-chat">
              <AgentAvatar short={agent.short} gradient={agent.gradient} size={58} radius={17} />
              <h3>{agent.legacy ? `${agent.name} 已移除` : `与 ${agent.name} 开始新的工作栈`}</h3>
              <p>
                {agent.legacy
                  ? '该会话的历史记录仍可查看，但无法继续发送消息。请新建会话选择其他引擎。'
                  : `${agent.description} 在下方输入任务，Agent 会展示思考过程、工具调用与执行结果。`}
              </p>
              {!agent.legacy && (
                <div className="empty-sugs">
                  {SUGGESTIONS.map((s) => (
                    <button key={s} className="empty-sug" onClick={() => setText(s)}>
                      <Icon name="sparkles" size={12} />
                      {s}
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <>
              {filteredMessages.map((m, i) => (
                <MessageItem
                  key={m.id}
                  msg={m}
                  session={session}
                  agent={agent}
                  fallbackModel={i > 0 && filteredMessages[i - 1].role === 'user' ? filteredMessages[i - 1].model || session.model : session.model}
                />
              ))}
              {running && !hasRunningMessage && (
                <div className="thinking">
                  <span className="dots">
                    <i />
                    <i />
                    <i />
                  </span>
                  <span>{phase || '正在执行'}</span>
                </div>
              )}
            </>
          )}
        </div>
      </div>
      <button className={`to-latest ${showToLatest ? 'show' : ''}`} onClick={scrollToLatest}>
        <Icon name="down" size={12} /> 回到最新
      </button>

      {agent.legacy ? (
        <div className="composer-zone">
          <div className="removed-agent-notice">
            <Icon name="info" size={14} />
            <span>该会话使用的预置引擎「{agent.name}」已移除，历史记录只读；请新建会话选择其他引擎。</span>
            <button className="btn small" onClick={() => openModal({ kind: 'newSession' })}>
              <Icon name="plus" size={12} />
              新建会话
            </button>
          </div>
        </div>
      ) : (
        <Composer
          session={session}
          agent={agent}
          text={text}
          onTextChange={setText}
          attachments={attachments}
          onPickAttachments={() => void pickAttachments()}
          onPickImages={() => void pickImages()}
          onRemoveAttachment={(idx) => setAttachments((prev) => prev.filter((_, i) => i !== idx))}
          onSend={() => void send()}
          onStop={() => void stop()}
          running={running}
          phase={phase}
          onOpenModel={() => {
            const ui = useUiStore.getState()
            ui.setPopover(ui.popover === 'model' ? null : 'model')
          }}
          onOpenMode={() => {
            const ui = useUiStore.getState()
            ui.setPopover(ui.popover === 'mode' ? null : 'mode')
          }}
        />
      )}
    </main>
  )
}
