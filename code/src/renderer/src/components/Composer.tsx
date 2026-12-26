import { useEffect, useRef } from 'react'
import type { AgentManifest, AttachmentRef, Session } from '@shared/types'
import { getRunMode } from '@shared/modes'
import { estimateTokens } from '@shared/tokens'
import { useChatStore } from '../stores/chat.store'
import { useSettingsStore } from '../stores/settings.store'
import { useUiStore } from '../stores/ui.store'
import { Icon } from './icons'
import { PermissionIcon } from './PermissionIcon'

interface ComposerProps {
  session: Session
  agent: AgentManifest
  text: string
  onTextChange: (t: string) => void
  attachments: AttachmentRef[]
  onPickAttachments: () => void
  onPickImages: () => void
  onRemoveAttachment: (idx: number) => void
  onSend: () => void
  onStop: () => void
  running: boolean
  phase: string
  onOpenModel: () => void
  onOpenMode: () => void
}

function shortModel(model: string): string {
  const m = model || ''
  return m.length > 24 ? m.slice(0, 22) + '…' : m
}

function kTokens(n: number): string {
  const value = Number(n) || 0
  if (value >= 1000000) return `${(value / 1000000).toFixed(1)}M`
  if (value >= 1000) return `${(value / 1000).toFixed(1).replace(/\.0$/, '')}k`
  return String(Math.round(value))
}

export function Composer(props: ComposerProps): React.JSX.Element {
  const { session, text, onTextChange, attachments, onPickAttachments, onRemoveAttachment, onSend, onStop, running, phase } = props
  const taRef = useRef<HTMLTextAreaElement>(null)
  const customModels = useSettingsStore((st) => st.settings?.customModels || [])
  const customModel = customModels.find((c) => c.modelId === session.model)
  const messages = useChatStore((s) => s.messagesBySession[session.id]) || []
  const used = messages.reduce(
    (sum, m) => sum + (m.totalTokens && m.totalTokens > 0 ? m.totalTokens : estimateTokens(m.content || '')),
    2100 + (session.workDir ? 3400 : 1200)
  )
  const total = 64000

  useEffect(() => {
    const ta = taRef.current
    if (!ta) return
    ta.style.height = 'auto'
    ta.style.height = Math.min(170, Math.max(46, ta.scrollHeight)) + 'px'
  }, [text])

  const canSend = text.trim().length > 0 || attachments.length > 0
  const mode = getRunMode(session.mode)
  const modeOpen = useUiStore((s) => s.popover === 'mode')

  return (
    <div className="composer-zone">
      <div className="composer">
        {attachments.length > 0 && (
          <div className="attach-row">
            {attachments.map((a, i) => (
              a.kind === 'image' && a.dataUrl ? (
                <div className="attach-image" key={`${a.name}-${i}`} title={`${a.name}${a.size ? ` · ${Math.max(1, Math.round(a.size / 1024))} KB` : ''}`}>
                  <img src={a.dataUrl} alt={a.name} />
                  <button type="button" onClick={() => onRemoveAttachment(i)} aria-label={`移除图片 ${a.name}`} title="移除图片">
                    <Icon name="x" size={10} />
                  </button>
                </div>
              ) : (
                <span className="attach-chip" key={`${a.name}-${i}`} title={a.path || a.name}>
                  <Icon name="paperclip" size={10} />
                  {a.name}
                  <button type="button" onClick={() => onRemoveAttachment(i)} aria-label={`移除附件 ${a.name}`}>
                    <Icon name="x" size={10} />
                  </button>
                </span>
              )
            ))}
          </div>
        )}
        <textarea
          ref={taRef}
          id="composer-input"
          rows={1}
          placeholder={running ? `${phase || '执行中'}…可继续输入，任务结束后发送` : '输入消息…'}
          value={text}
          onChange={(e) => onTextChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              if (!running) onSend()
            }
          }}
        />
        <div className="composer-bar">
          <button className="icon-btn" title="添加附件" onClick={onPickAttachments}>
            <Icon name="paperclip" size={16} />
          </button>
          <button className="icon-btn" id="btnPickImages" title="发送图片" aria-label="发送图片" onClick={props.onPickImages}>
            <Icon name="image" size={16} />
          </button>
          <button
            className="pill"
            id="btnModel"
            title={customModel ? `${customModel.name}（${customModel.modelId}）` : session.model}
            onClick={props.onOpenModel}
          >
            <Icon name="models" size={12} />
            <span className="ptext">{shortModel(customModel ? customModel.name : session.model)}</span>
            <Icon name="chevronDown" size={10} />
          </button>
          <button
            className={`pill mode-trigger ${modeOpen ? 'open' : ''}`}
            id="btnMode"
            title={mode.desc}
            aria-label={`权限模式：${mode.name}`}
            aria-haspopup="menu"
            aria-expanded={modeOpen}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={props.onOpenMode}
          >
            <PermissionIcon mode={mode.key} size={16} strokeWidth={1.3} className="mode-trigger-icon" />
            <span className="ptext">{mode.name}</span>
            <Icon name="chevronDown" size={10} className="mode-chevron" />
          </button>
          <span className="composer-spacer" />
          <span className="ctx-mini">
            <i />
            {kTokens(used)} / {kTokens(total)}
          </span>
          {running ? (
            <button className="send-btn stop" title="停止" onClick={onStop}>
              <Icon name="square" size={13} />
            </button>
          ) : (
            <button className="send-btn" title="发送" disabled={!canSend} onClick={onSend}>
              <Icon name="arrowUp" size={16} />
            </button>
          )}
        </div>
      </div>
      <div className="composer-hint">Enter 发送 · Shift + Enter 换行 · 上下文只属于当前会话</div>
    </div>
  )
}
