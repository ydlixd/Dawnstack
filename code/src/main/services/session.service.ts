import { AGENTS } from '@shared/agents'
import type { AgentKey, Message, Session } from '@shared/types'
import { previewOf } from '@shared/format'
import { IPC } from '@shared/ipc'
import { AppError } from '@shared/errors'
import { DEFAULT_RUN_MODE, parseRunModeKey } from '@shared/modes'
import type { MessageRepo, SessionRepo } from '../storage/repositories'
import type { Broadcaster } from './broadcaster'
import { newId } from './notification.service'

export class SessionService {
  constructor(
    private readonly sessions: SessionRepo,
    private readonly messages: MessageRepo,
    private readonly bus: Broadcaster,
    /** 当前本地登录账号的 username；会话创建时写入归属，用于统计隔离。 */
    private readonly currentOwner?: () => string | undefined
  ) {}

  private ownerKey(): string | undefined {
    const key = String(this.currentOwner?.() || '').trim()
    return key || undefined
  }

  /** 将旧版没有 owner 的历史会话归给首次登录本版本的账号。 */
  claimLegacySessions(owner: string): number {
    return this.sessions.claimUnowned(owner)
  }

  list(keyword?: string): Session[] {
    return this.sessions.list(keyword)
  }

  get(id: string): Session {
    const s = this.sessions.get(id)
    if (!s) throw new AppError('SESSION_NOT_FOUND')
    return s
  }

  create(agentKey: AgentKey, title?: string, model?: string, workDir?: string): Session {
    const manifest = AGENTS[agentKey]
    if (!manifest) throw new AppError('INVALID_INPUT', `未知 Agent: ${agentKey}`)
    const now = Date.now()
    const s: Session = {
      id: newId('s'),
      ...(this.ownerKey() ? { owner: this.ownerKey() } : {}),
      agentKey,
      title: title?.trim() || manifest.name,
      model: model || manifest.defaultModel,
      mode: DEFAULT_RUN_MODE,
      pinned: false,
      unread: 0,
      createdAt: now,
      updatedAt: now,
      lastMessageAt: now,
      lastPreview: '还没有消息',
      workDir: (workDir || '').trim()
    }
    this.sessions.create(s)
    this.bus.emit(IPC.evtSessionChanged, this.listWithRuntime(s))
    return s
  }

  listWithRuntime(s: Session): Session {
    return { ...s, running: false }
  }

  rename(id: string, title: string): Session {
    const s = this.get(id)
    const t = title.trim()
    if (!t) throw new AppError('INVALID_INPUT', '标题不能为空')
    this.sessions.update(id, { title: t, updatedAt: Date.now() })
    const next = this.get(id)
    this.bus.emit(IPC.evtSessionChanged, next)
    return next
  }

  setPinned(id: string, pinned: boolean): Session {
    this.get(id)
    this.sessions.update(id, { pinned, updatedAt: Date.now() })
    const next = this.get(id)
    this.bus.emit(IPC.evtSessionChanged, next)
    return next
  }

  setModel(id: string, model: string): Session {
    this.get(id)
    this.sessions.update(id, { model, updatedAt: Date.now() })
    const next = this.get(id)
    this.bus.emit(IPC.evtSessionChanged, next)
    return next
  }

  setWorkDir(id: string, workDir: string): Session {
    this.get(id)
    this.sessions.update(id, { workDir: workDir.trim(), updatedAt: Date.now() })
    const next = this.get(id)
    this.bus.emit(IPC.evtSessionChanged, next)
    return next
  }

  setMode(id: string, mode: string): Session {
    this.get(id)
    const key = parseRunModeKey(mode)
    if (!key) throw new AppError('INVALID_INPUT', `未知的会话权限模式：${mode}`)
    this.sessions.update(id, { mode: key, updatedAt: Date.now() })
    const next = this.get(id)
    this.bus.emit(IPC.evtSessionChanged, next)
    return next
  }

  delete(id: string): void {
    this.get(id)
    this.sessions.delete(id)
    this.bus.emit(IPC.evtSessionRemoved, { id })
  }

  /** 清空会话消息（保留会话本身），重置摘要与活动时间 */
  clearMessages(id: string): Session {
    this.get(id)
    this.messages.deleteBySession(id)
    const now = Date.now()
    this.sessions.update(id, { lastPreview: '还没有消息', lastMessageAt: now, updatedAt: now })
    const next = this.get(id)
    this.bus.emit(IPC.evtSessionChanged, next)
    return next
  }

  touch(id: string, preview: string, at: number): Session {
    this.sessions.update(id, { lastPreview: preview, updatedAt: at, lastMessageAt: at })
    const next = this.get(id)
    this.bus.emit(IPC.evtSessionChanged, next)
    return next
  }

  /** 基于某条消息创建分支会话：复制截至该消息（含）的全部消息与步骤 */
  branch(sessionId: string, messageId: string): Session {
    const src = this.get(sessionId)
    const all = this.messages.listAllBySession(sessionId)
    const target = all.find((m) => m.id === messageId)
    if (!target) throw new AppError('MESSAGE_NOT_FOUND')
    const now = Date.now()
    const ns: Session = {
      ...src,
      id: newId('s'),
      ...(this.ownerKey() || src.owner ? { owner: this.ownerKey() || src.owner } : {}),
      pinned: false,
      createdAt: now,
      updatedAt: now,
      lastMessageAt: now,
      lastPreview: previewOf(all[all.length - 1]) || src.lastPreview
    }
    this.sessions.create(ns)
    const copied = all.filter((m) => m.seq <= target.seq)
    for (const m of copied) {
      const { seq: _seq, ...rest } = m
      void _seq
      this.messages.append({ ...rest, id: newId('m'), sessionId: ns.id, steps: m.steps?.map((s) => ({ ...s, id: newId('st') })) })
    }
    const fresh = this.get(ns.id)
    this.bus.emit(IPC.evtSessionChanged, fresh)
    return fresh
  }
}

export function lastMessagePreview(msgs: Message[]): string {
  return previewOf(msgs[msgs.length - 1])
}
