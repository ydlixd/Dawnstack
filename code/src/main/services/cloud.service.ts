import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { safeStorage } from 'electron'
import WebSocket from 'ws'
import { IPC } from '@shared/ipc'
import type {
  CloudAuditLog,
  CloudComment,
  CloudKbDoc,
  CloudKbSearchResult,
  CloudKbVersion,
  CloudKbVersionDetail,
  CloudMember,
  CloudShareLink,
  CloudSharedSession,
  CloudStatus,
  CloudSyncResult,
  CloudSyncState,
  CloudTeam,
  CloudUser,
  Message,
  Session
} from '@shared/types'
import { AGENTS } from '@shared/agents'
import { AppError } from '@shared/errors'
import { DEFAULT_RUN_MODE } from '@shared/modes'
import type { MessageRepo, SessionRepo } from '../storage/repositories'
import { newId } from './notification.service'
import type { SettingsService } from './settings.service'
import type { Broadcaster } from './broadcaster'
import { logger } from '../utils/logger'
// add by ydlixd 2026-12-22: 安全修复 M-04，safeStorage 不可用时改走本机随机密钥加密
import { aesGcmDecrypt, aesGcmEncrypt, loadLocalSecretKey } from '../utils/local-key'

interface StompConn {
  ws: WebSocket
  sharedId: number
  connected: boolean
  pingTimer: NodeJS.Timeout | null
  buffer: string
}

interface CloudAuth {
  baseUrl: string
  accessToken: string
  refreshToken: string
  user: CloudUser
}

class CloudHttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
  }
}

/** 云端协作服务客户端：与 Java Spring Boot 后端（../server）通信，仅在主进程发起请求。 */
export class CloudService {
  private auth: CloudAuth | null = null
  private cursor = 0
  private readonly authFile: string
  private readonly deviceId: string
  private readonly cursorFile: string
  private readonly subs = new Map<number, StompConn>()
  private autoTimer: NodeJS.Timeout | null = null
  private lastSyncAt = 0
  private lastError = ''
  private pending = false
  private syncing = false

  constructor(
    private readonly settings: SettingsService,
    private readonly dataDir: string,
    private readonly sessionRepo: SessionRepo,
    private readonly messageRepo: MessageRepo,
    private readonly bus: Broadcaster,
    /** 当前本地登录账号；云同步拉入的会话也归属到正在使用本机的账号。 */
    private readonly currentOwner?: () => string | undefined
  ) {
    this.authFile = path.join(dataDir, 'cloud-auth.json')
    this.cursorFile = path.join(dataDir, 'cloud-cursor.json')
    this.loadAuth()
    this.deviceId = this.loadDeviceId()
    this.cursor = this.loadCursor()
  }

  // ---------------- 认证与状态 ----------------

  status(): CloudStatus {
    const cfg = this.settings.get().cloud
    const sameBase = this.auth && this.auth.baseUrl === cfg.baseUrl
    return {
      enabled: cfg.enabled,
      baseUrl: cfg.baseUrl,
      loggedIn: !!sameBase,
      user: sameBase ? this.auth?.user : undefined
    }
  }

  async login(baseUrl: string, username: string, password: string): Promise<CloudStatus> {
    const base = this.normalizeBase(baseUrl)
    this.settings.update({ cloud: { ...this.settings.get().cloud, enabled: true, baseUrl: base } })
    const data = await this.rawRequest<{ accessToken: string; refreshToken: string; user: CloudUser }>(
      base,
      'POST',
      '/api/v1/auth/login',
      { username, password }
    )
    this.auth = { baseUrl: base, accessToken: data.accessToken, refreshToken: data.refreshToken, user: data.user }
    this.saveAuth()
    this.emitSyncState()
    return this.status()
  }

  async register(baseUrl: string, username: string, password: string, displayName?: string): Promise<CloudStatus> {
    const base = this.normalizeBase(baseUrl)
    this.settings.update({ cloud: { ...this.settings.get().cloud, enabled: true, baseUrl: base } })
    const data = await this.rawRequest<{ accessToken: string; refreshToken: string; user: CloudUser }>(
      base,
      'POST',
      '/api/v1/auth/register',
      { username, password, displayName: displayName || username }
    )
    this.auth = { baseUrl: base, accessToken: data.accessToken, refreshToken: data.refreshToken, user: data.user }
    this.saveAuth()
    this.emitSyncState()
    return this.status()
  }

  async logout(): Promise<CloudStatus> {
    if (this.auth) {
      try {
        await this.rawRequest(this.auth.baseUrl, 'POST', '/api/v1/auth/logout', { refreshToken: this.auth.refreshToken }, this.auth.accessToken)
      } catch {
        // 即使服务端不可达也清除本地登录态
      }
    }
    this.closeAllSubscriptions()
    this.auth = null
    this.lastError = ''
    this.pending = false
    this.saveAuth()
    this.emitSyncState()
    return this.status()
  }

  /**
   * 设置中的云端地址发生变化时调用：旧地址的登录态与实时评论订阅立即作废。
   * 防止通过 settings:set 改写 baseUrl 后，把原服务签发的 accessToken 发往新地址。
   */
  onBaseUrlChanged(baseUrl: string): void {
    const normalized = String(baseUrl || '').trim().replace(/\/+$/, '')
    if (!this.auth || this.auth.baseUrl === normalized) return
    this.closeAllSubscriptions()
    this.auth = null
    this.lastError = ''
    this.pending = false
    this.saveAuth()
    this.emitSyncState()
  }

  syncState(): CloudSyncState {
    const cfg = this.settings.get().cloud
    return {
      autoSync: cfg.autoSync,
      loggedIn: this.status().loggedIn,
      lastSyncAt: this.lastSyncAt,
      lastError: this.lastError,
      pending: this.pending,
      cursor: this.cursor,
      syncing: this.syncing
    }
  }

  private emitSyncState(): void {
    this.bus.emit(IPC.evtCloudSyncState, this.syncState())
  }

  /** 启动后台自动同步（每 30 秒检查一次；失败时保持 pending 并在下个周期重试） */
  startAutoSync(intervalMs = 30000): void {
    if (this.autoTimer) return
    this.autoTimer = setInterval(() => {
      void this.autoTick()
    }, intervalMs)
    this.autoTimer.unref?.()
  }

  stopAutoSync(): void {
    if (this.autoTimer) clearInterval(this.autoTimer)
    this.autoTimer = null
  }

  private async autoTick(): Promise<void> {
    if (this.syncing) return
    const cfg = this.settings.get().cloud
    if (!cfg.enabled || !cfg.autoSync || !this.status().loggedIn) return
    try {
      await this.syncNow()
    } catch (e) {
      logger.warn('[cloud] auto sync failed, will retry next tick:', e instanceof Error ? e.message : e)
    }
  }

  private async authedRequest<T>(method: string, apiPath: string, body?: unknown): Promise<T> {
    if (!this.auth || this.auth.baseUrl !== this.settings.get().cloud.baseUrl) {
      throw new AppError('INVALID_INPUT', '尚未登录云端服务，请先在“协作”页登录')
    }
    try {
      return await this.rawRequest<T>(this.auth.baseUrl, method, apiPath, body, this.auth.accessToken)
    } catch (e) {
      if (e instanceof CloudHttpError && e.status === 401) {
        await this.refreshToken()
        return await this.rawRequest<T>(this.auth.baseUrl, method, apiPath, body, this.auth.accessToken)
      }
      throw e
    }
  }

  private async refreshToken(): Promise<void> {
    if (!this.auth) throw new Error('未登录')
    try {
      const data = await this.rawRequest<{ accessToken: string; refreshToken: string; user: CloudUser }>(
        this.auth.baseUrl,
        'POST',
        '/api/v1/auth/refresh',
        { refreshToken: this.auth.refreshToken }
      )
      this.auth = { ...this.auth, accessToken: data.accessToken, refreshToken: data.refreshToken, user: data.user || this.auth.user }
      this.saveAuth()
    } catch {
      this.auth = null
      this.saveAuth()
      throw new Error('登录已过期，请重新登录')
    }
  }

  private normalizeBase(baseUrl: string): string {
    const b = (baseUrl || '').trim().replace(/\/+$/, '')
    if (!/^https?:\/\//i.test(b)) throw new Error('服务端地址需以 http:// 或 https:// 开头')
    // add by ydlixd 2026-12-23: 安全修复（云端地址明文传输凭据），
    // 非本机回环地址必须使用 https（对应 WebSocket 为 wss），避免访问令牌/刷新令牌/登录密码明文传输。
    let parsed: URL
    try {
      parsed = new URL(b)
    } catch {
      throw new Error('服务端地址格式不正确')
    }
    if (parsed.username || parsed.password) throw new Error('服务端地址不能包含用户名或密码')
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1'
    if (parsed.protocol !== 'https:' && !isLoopback) {
      throw new Error('云端服务地址必须使用 https://（仅本机 localhost / 127.0.0.1 允许 http://）')
    }
    return b
  }

  private async rawRequest<T>(base: string, method: string, apiPath: string, body?: unknown, token?: string): Promise<T> {
    let res: Response
    try {
      res = await fetch(base + apiPath, {
        method,
        headers: {
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {})
        },
        body: body !== undefined ? JSON.stringify(body) : undefined
      })
    } catch (e) {
      throw new Error(`无法连接云端服务（${base}）：${e instanceof Error ? e.message : String(e)}`)
    }
    let payload: { code?: number; message?: string; data?: T } | null = null
    try {
      payload = (await res.json()) as { code?: number; message?: string; data?: T }
    } catch {
      payload = null
    }
    if (!res.ok || (payload && payload.code !== 0)) {
      const msg = payload?.message || `请求失败（HTTP ${res.status}）`
      throw new CloudHttpError(res.status, msg)
    }
    return (payload?.data ?? null) as T
  }

  // ---------------- 团队 ----------------

  async teams(): Promise<CloudTeam[]> {
    return this.authedRequest<CloudTeam[]>('GET', '/api/v1/teams')
  }

  async createTeam(name: string): Promise<CloudTeam> {
    return this.authedRequest<CloudTeam>('POST', '/api/v1/teams', { name })
  }

  async members(teamId: number): Promise<CloudMember[]> {
    return this.authedRequest<CloudMember[]>('GET', `/api/v1/teams/${teamId}/members`)
  }

  async addMember(teamId: number, username: string, role = 'MEMBER'): Promise<CloudMember> {
    return this.authedRequest<CloudMember>('POST', `/api/v1/teams/${teamId}/members`, { username, role })
  }

  async createInvite(teamId: number, role = 'MEMBER'): Promise<{ id: number; code: string; teamId: number; role: string; expiresAt: string }> {
    return this.authedRequest('POST', `/api/v1/teams/${teamId}/invites?ttlHours=24`, { role })
  }

  async acceptInvite(code: string): Promise<CloudTeam> {
    return this.authedRequest<CloudTeam>('POST', `/api/v1/invites/${encodeURIComponent(code)}/accept`)
  }

  async audit(teamId: number, limit = 50, action?: string): Promise<CloudAuditLog[]> {
    const params = new URLSearchParams({ limit: String(limit) })
    if (action) params.set('action', action)
    return this.authedRequest<CloudAuditLog[]>('GET', `/api/v1/teams/${teamId}/audit?${params.toString()}`)
  }

  // ---------------- 团队知识库 ----------------

  async teamKbList(teamId: number): Promise<CloudKbDoc[]> {
    return this.authedRequest<CloudKbDoc[]>('GET', `/api/v1/teams/${teamId}/kb`)
  }

  async teamKbSave(teamId: number, req: { id?: number; title: string; content: string; tags?: string[]; note?: string }): Promise<CloudKbDoc> {
    return this.authedRequest<CloudKbDoc>('POST', `/api/v1/teams/${teamId}/kb`, req)
  }

  async teamKbDelete(teamId: number, docId: number): Promise<void> {
    await this.authedRequest<void>('DELETE', `/api/v1/teams/${teamId}/kb/${docId}`)
  }

  async teamKbSearch(teamId: number, query: string, limit = 20): Promise<CloudKbSearchResult[]> {
    const params = new URLSearchParams({ q: query, limit: String(limit) })
    return this.authedRequest<CloudKbSearchResult[]>('GET', `/api/v1/teams/${teamId}/kb/search?${params.toString()}`)
  }

  async teamKbVersions(teamId: number, docId: number): Promise<CloudKbVersion[]> {
    return this.authedRequest<CloudKbVersion[]>('GET', `/api/v1/teams/${teamId}/kb/${docId}/versions`)
  }

  async teamKbVersion(teamId: number, docId: number, versionId: number): Promise<CloudKbVersionDetail> {
    return this.authedRequest<CloudKbVersionDetail>('GET', `/api/v1/teams/${teamId}/kb/${docId}/versions/${versionId}`)
  }

  async teamKbRestore(teamId: number, docId: number, versionId: number): Promise<CloudKbDoc> {
    return this.authedRequest<CloudKbDoc>('POST', `/api/v1/teams/${teamId}/kb/${docId}/versions/${versionId}/restore`)
  }

  async teamKbPolicy(teamId: number, policy: 'ALL' | 'ADMIN_CREATOR'): Promise<{ kbEditPolicy: string }> {
    return this.authedRequest<{ kbEditPolicy: string }>('PUT', `/api/v1/teams/${teamId}/kb-policy`, { policy })
  }

  // ---------------- 共享会话、分享链接、评论 ----------------

  async teamSessions(teamId: number): Promise<CloudSharedSession[]> {
    return this.authedRequest<CloudSharedSession[]>('GET', `/api/v1/teams/${teamId}/sessions`)
  }

  async teamSession(teamId: number, sharedId: number): Promise<CloudSharedSession> {
    return this.authedRequest<CloudSharedSession>('GET', `/api/v1/teams/${teamId}/sessions/${sharedId}`)
  }

  async shareSession(teamId: number, sessionId: string): Promise<CloudSharedSession> {
    const session = this.sessionRepo.get(sessionId)
    if (!session) throw new Error('本地会话不存在')
    const messages = this.messageRepo.listAllBySession(sessionId)
    const snapshot = {
      exportedAt: Date.now(),
      model: session.model,
      messages: messages.map((m) => ({
        id: m.id,
        seq: m.seq,
        role: m.role,
        content: m.content,
        model: m.model,
        status: m.status,
        thinkCount: m.thinkCount,
        callCount: m.callCount,
        durationMs: m.durationMs,
        createdAt: m.createdAt,
        steps: m.steps || []
      }))
    }
    return this.authedRequest<CloudSharedSession>('POST', `/api/v1/teams/${teamId}/sessions`, {
      sessionId: session.id,
      title: session.title,
      agentKey: session.agentKey,
      snapshot
    })
  }

  async createShare(sharedSessionId: number, password?: string, expiresInHours?: number): Promise<CloudShareLink> {
    const body: Record<string, unknown> = { sharedSessionId }
    if (password && password.trim()) body.password = password.trim()
    if (expiresInHours && expiresInHours > 0) body.expiresAt = new Date(Date.now() + expiresInHours * 3600_000).toISOString()
    return this.authedRequest<CloudShareLink>('POST', '/api/v1/shares', body)
  }

  async revokeShare(id: number): Promise<void> {
    await this.authedRequest<void>('DELETE', `/api/v1/shares/${id}`)
  }

  async comments(sharedId: number): Promise<CloudComment[]> {
    return this.authedRequest<CloudComment[]>('GET', `/api/v1/sessions/${sharedId}/comments`)
  }

  async addComment(sharedId: number, content: string, messageId?: string): Promise<CloudComment> {
    return this.authedRequest<CloudComment>('POST', `/api/v1/sessions/${sharedId}/comments`, { messageId, content })
  }

  // ---------------- 同步（离线优先：本地为主副本，push→pull） ----------------

  async syncPush(): Promise<{ cursor: number; accepted: number; conflicts: number }> {
    const sessions = this.sessionRepo.list()
    const items: { entityType: string; entityId: string; payload: unknown; updatedAt: number; deleted?: boolean }[] = []
    for (const s of sessions) {
      items.push({
        entityType: 'session',
        entityId: s.id,
        updatedAt: s.updatedAt,
        payload: {
          agentKey: s.agentKey,
          title: s.title,
          model: s.model,
          mode: s.mode,
          pinned: s.pinned,
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
          lastMessageAt: s.lastMessageAt,
          lastPreview: s.lastPreview
        }
      })
      const msgs = this.messageRepo.listAllBySession(s.id)
      for (const m of msgs) {
        items.push({
          entityType: 'message',
          entityId: m.id,
          updatedAt: m.createdAt,
          payload: {
            sessionId: m.sessionId,
            seq: m.seq,
            role: m.role,
            content: m.content,
            model: m.model,
            status: m.status,
            thinkCount: m.thinkCount,
            callCount: m.callCount,
            durationMs: m.durationMs,
            errorMsg: m.errorMsg,
            createdAt: m.createdAt,
            steps: (m.steps || []).map((st) => ({ seq: st.seq, type: st.type, title: st.title, detail: st.detail, durationMs: st.durationMs, ok: st.ok }))
          }
        })
      }
    }
    if (items.length === 0) return { cursor: this.cursor, accepted: 0, conflicts: 0 }
    const res = await this.authedRequest<{ cursor: number; accepted: number; conflicts: unknown[] }>('POST', '/api/v1/sync/push', {
      deviceId: this.deviceId,
      items
    })
    return { cursor: res.cursor, accepted: res.accepted, conflicts: res.conflicts?.length ?? 0 }
  }

  async syncPull(): Promise<{ cursor: number; pulled: number; applied: number; skipped: number }> {
    const res = await this.authedRequest<{
      cursor: number
      hasMore: boolean
      changes: {
        cursor: number
        deviceId: string
        entityType: string
        entityId: string
        payload: Record<string, unknown>
        updatedAt: number
        deleted: boolean
      }[]
    }>('GET', `/api/v1/sync/pull?since=${this.cursor}&deviceId=${encodeURIComponent(this.deviceId)}`)
    let applied = 0
    let skipped = 0
    for (const ch of res.changes) {
      if (ch.deleted) {
        skipped += 1
        continue
      }
      try {
        const ok = ch.entityType === 'session' ? this.applyRemoteSession(ch.entityId, ch.payload) : ch.entityType === 'message' ? this.applyRemoteMessage(ch.entityId, ch.payload) : false
        if (ok) applied += 1
        else skipped += 1
      } catch (e) {
        logger.warn('[cloud] apply change failed', ch.entityType, ch.entityId, e)
        skipped += 1
      }
    }
    this.cursor = res.cursor
    this.saveCursor()
    return { cursor: this.cursor, pulled: res.changes.length, applied, skipped }
  }

  async syncNow(): Promise<CloudSyncResult> {
    if (this.syncing) throw new Error('同步进行中，请稍候')
    this.syncing = true
    this.emitSyncState()
    try {
      const push = await this.syncPush()
      const pull = await this.syncPull()
      this.lastSyncAt = Date.now()
      this.lastError = ''
      this.pending = false
      return {
        cursor: pull.cursor,
        pushed: push.accepted,
        conflicts: push.conflicts,
        pulled: pull.pulled,
        applied: pull.applied,
        skipped: pull.skipped
      }
    } catch (e) {
      this.lastError = e instanceof Error ? e.message : String(e)
      this.pending = true
      throw e
    } finally {
      this.syncing = false
      this.emitSyncState()
    }
  }

  private applyRemoteSession(entityId: string, p: Record<string, unknown>): boolean {
    const existing = this.sessionRepo.get(entityId)
    const updatedAt = Number(p.updatedAt) || Date.now()
    if (existing) {
      if (updatedAt > existing.updatedAt) {
        // 安全约束：同步只合并内容字段，权限模式、模型、工作目录始终由本机决定，远程数据不得提权。
        this.sessionRepo.update(entityId, {
          title: String(p.title ?? existing.title),
          pinned: Boolean(p.pinned),
          lastPreview: String(p.lastPreview ?? existing.lastPreview),
          updatedAt,
          lastMessageAt: Number(p.lastMessageAt) || existing.lastMessageAt
        })
        return true
      }
      return false
    }
    const agentKey = String(p.agentKey || '')
    if (!(agentKey in AGENTS)) return false
    const owner = String(this.currentOwner?.() || '').trim()
    const s: Session = {
      id: entityId,
      ...(owner ? { owner } : {}),
      agentKey: agentKey as Session['agentKey'],
      title: String(p.title || AGENTS[agentKey as Session['agentKey']].name),
      // 远程数据不能决定本机运行权限：统一使用默认安全档位（工作区内修改 + 审批），忽略 payload.mode。
      model: AGENTS[agentKey as Session['agentKey']].defaultModel,
      mode: DEFAULT_RUN_MODE,
      pinned: Boolean(p.pinned),
      unread: 0,
      createdAt: Number(p.createdAt) || Date.now(),
      updatedAt,
      lastMessageAt: Number(p.lastMessageAt) || updatedAt,
      lastPreview: String(p.lastPreview || '还没有消息')
    }
    this.sessionRepo.create(s)
    return true
  }

  private applyRemoteMessage(entityId: string, p: Record<string, unknown>): boolean {
    if (this.messageRepo.get(entityId)) return false
    const sessionId = String(p.sessionId || '')
    if (!sessionId || !this.sessionRepo.get(sessionId)) return false
    const rawSteps = Array.isArray(p.steps) ? (p.steps as Record<string, unknown>[]) : []
    const createdAt = Number(p.createdAt) || Date.now()
    const nextSeq = this.messageRepo.nextSeq(sessionId)
    this.messageRepo.append({
      id: entityId,
      sessionId,
      seq: nextSeq,
      role: (p.role === 'user' ? 'user' : 'assistant') as Message['role'],
      content: String(p.content || ''),
      model: p.model ? String(p.model) : undefined,
      status: (String(p.status || 'success') === 'running' ? 'interrupted' : (p.status as Message['status']) || 'success'),
      thinkCount: Number(p.thinkCount) || 0,
      callCount: Number(p.callCount) || 0,
      durationMs: Number(p.durationMs) || 0,
      errorMsg: p.errorMsg ? String(p.errorMsg) : undefined,
      createdAt,
      steps: rawSteps.map((st, i) => ({
        id: newId('st'),
        seq: Number(st.seq) || i + 1,
        type: (st.type === 'tool' ? 'tool' : 'think') as 'think' | 'tool',
        title: String(st.title || ''),
        detail: String(st.detail || ''),
        durationMs: Number(st.durationMs) || 0,
        ok: st.ok !== false
      }))
    })
    // 更新会话最近活动与摘要
    const last = this.messageRepo.listBySession(sessionId, 1)[0]
    if (last) {
      this.sessionRepo.update(sessionId, {
        lastPreview: String(p.role === 'user' ? String(p.content || '').slice(0, 40) : (this.sessionRepo.get(sessionId)?.lastPreview || '')),
        lastMessageAt: Math.max(createdAt, this.sessionRepo.get(sessionId)?.lastMessageAt || 0),
        updatedAt: Math.max(createdAt, this.sessionRepo.get(sessionId)?.updatedAt || 0)
      })
    }
    return true
  }

  // ---------------- 实时评论（STOMP over WebSocket） ----------------

  subscribeComments(sharedId: number): { ok: boolean } {
    if (this.subs.has(sharedId)) return { ok: true }
    // 订阅地址必须取自当前登录态绑定的服务；设置了不同地址时要求重新登录，不能把旧 token 发出去。
    if (!this.auth || this.auth.baseUrl !== this.settings.get().cloud.baseUrl) return { ok: false }
    const base = this.auth.baseUrl.replace(/^http/i, 'ws')
    const ws = new WebSocket(base + '/ws')
    const conn: StompConn = { ws, sharedId, connected: false, pingTimer: null, buffer: '' }
    this.subs.set(sharedId, conn)

    const sendSubscribe = (): void => {
      conn.connected = true
      ws.send('SUBSCRIBE\nid:sub-0\ndestination:/topic/session.' + sharedId + '\nack:auto\n\n\u0000')
      conn.pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.send('\n')
      }, 20000)
    }

    ws.on('open', () => {
      ws.send('CONNECT\naccept-version:1.2\nhost:dawnstack\nAuthorization:Bearer ' + (this.auth?.accessToken || '') + '\nheart-beat:0,0\n\n\u0000')
    })
    ws.on('message', (data) => {
      conn.buffer += data.toString('utf8')
      let idx: number
      while ((idx = conn.buffer.indexOf('\u0000')) >= 0) {
        const frame = conn.buffer.slice(0, idx)
        conn.buffer = conn.buffer.slice(idx + 1)
        const trimmed = frame.replace(/^\n+/, '')
        const split = trimmed.indexOf('\n\n')
        const head = split >= 0 ? trimmed.slice(0, split) : trimmed
        const body = split >= 0 ? trimmed.slice(split + 2) : ''
        const command = head.split('\n')[0]?.trim()
        if (command === 'CONNECTED' && !conn.connected) {
          sendSubscribe()
        } else if (command === 'MESSAGE') {
          try {
            const ev = JSON.parse(body) as { type?: string; payload?: Record<string, unknown> }
            if (ev.type === 'COMMENT_ADDED' && ev.payload) {
              const p = ev.payload
              const comment: CloudComment = {
                id: Number(p.id),
                sharedSessionId: Number(p.sharedSessionId),
                messageId: p.messageId == null ? undefined : String(p.messageId),
                authorId: Number(p.authorId),
                authorName: String(p.authorName || '未知用户'),
                content: String(p.content || ''),
                createdAt: String(p.createdAt || new Date().toISOString())
              }
              this.bus.emit(IPC.evtCloudComment, comment)
            }
          } catch (e) {
            logger.warn('[cloud] bad realtime frame', e)
          }
        }
      }
    })
    ws.on('error', (e) => {
      logger.warn('[cloud] realtime ws error', e)
    })
    ws.on('close', () => {
      if (conn.pingTimer) clearInterval(conn.pingTimer)
      if (this.subs.get(sharedId) === conn) this.subs.delete(sharedId)
    })
    return { ok: true }
  }

  unsubscribeComments(sharedId: number): { ok: boolean } {
    const conn = this.subs.get(sharedId)
    if (!conn) return { ok: true }
    this.subs.delete(sharedId)
    if (conn.pingTimer) clearInterval(conn.pingTimer)
    try {
      if (conn.ws.readyState === WebSocket.OPEN) conn.ws.send('DISCONNECT\n\n\u0000')
      conn.ws.close()
    } catch {
      // ignore
    }
    return { ok: true }
  }

  private closeAllSubscriptions(): void {
    for (const id of Array.from(this.subs.keys())) this.unsubscribeComments(id)
  }

  // ---------------- 云端文件（presign → PUT） ----------------

  async uploadFile(filePath: string): Promise<{ fileId: string; filename: string; size: number; downloadUrl: string }> {
    if (!this.auth) throw new AppError('INVALID_INPUT', '尚未登录云端服务')
    let stat: fs.Stats
    try {
      stat = fs.statSync(filePath)
    } catch {
      throw new Error('文件不存在：' + filePath)
    }
    if (stat.size > 50 * 1024 * 1024) throw new Error('文件大小超过 50MB 限制')
    const filename = path.basename(filePath)
    const contentType = this.guessContentType(filename)
    const pre = await this.authedRequest<{ fileId: string; uploadUrl: string }>('POST', '/api/v1/files/presign', {
      filename,
      contentType,
      size: stat.size
    })
    const data = fs.readFileSync(filePath)
    const base = this.auth.baseUrl
    const absoluteUpload = /^https?:\/\//i.test(pre.uploadUrl)
    const uploadTarget = absoluteUpload ? pre.uploadUrl : base + pre.uploadUrl
    let res: Response
    try {
      res = await fetch(uploadTarget, {
        method: 'PUT',
        headers: absoluteUpload
          ? { 'Content-Type': 'application/octet-stream' }
          : { Authorization: `Bearer ${this.auth.accessToken}`, 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(data)
      })
    } catch (e) {
      throw new Error(`上传失败：${e instanceof Error ? e.message : String(e)}`)
    }
    let payload: { code?: number; message?: string } | null = null
    try {
      payload = (await res.json()) as { code?: number; message?: string }
    } catch {
      payload = null
    }
    if (!res.ok || (payload && payload.code !== 0)) {
      throw new Error(payload?.message || `上传失败（HTTP ${res.status}）`)
    }
    return { fileId: pre.fileId, filename, size: stat.size, downloadUrl: `${base}/api/v1/files/${pre.fileId}` }
  }

  private guessContentType(filename: string): string {
    const ext = path.extname(filename).toLowerCase()
    const map: Record<string, string> = {
      '.txt': 'text/plain', '.md': 'text/markdown', '.json': 'application/json', '.png': 'image/png',
      '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.pdf': 'application/pdf',
      '.zip': 'application/zip', '.csv': 'text/csv', '.log': 'text/plain'
    }
    return map[ext] || 'application/octet-stream'
  }

  // ---------------- 本地持久化 ----------------

  private loadAuth(): void {
    try {
      if (!fs.existsSync(this.authFile)) return
      const text = fs.readFileSync(this.authFile, 'utf8')
      const json = this.decode(text)
      if (json) this.auth = JSON.parse(json) as CloudAuth
    } catch {
      this.auth = null
    }
  }

  private saveAuth(): void {
    try {
      fs.mkdirSync(path.dirname(this.authFile), { recursive: true })
      if (!this.auth) {
        if (fs.existsSync(this.authFile)) fs.unlinkSync(this.authFile)
        return
      }
      fs.writeFileSync(this.authFile, this.encode(JSON.stringify(this.auth)), 'utf8')
    } catch (e) {
      logger.warn('[cloud] saveAuth failed', e)
    }
  }

  private encode(text: string): string {
    try {
      if (safeStorage.isEncryptionAvailable()) {
        return 'enc:' + safeStorage.encryptString(text).toString('base64')
      }
    } catch {
      // add by ydlixd 2026-12-22: 安全修复 M-04，safeStorage 不可用时不回退到明文 base64，
      // 改走本机随机密钥 AES-256-GCM（见 utils/local-key.ts）
    }
    // add by ydlixd 2026-12-22: 安全修复 M-04，以 loc: 本机密钥密文替代 b64: 明文等价落盘
    return 'loc:' + aesGcmEncrypt(loadLocalSecretKey(this.dataDir), text)
  }

  private decode(text: string): string | null {
    const t = text.trim()
    if (t.startsWith('enc:')) return safeStorage.decryptString(Buffer.from(t.slice(4), 'base64'))
    // add by ydlixd 2026-12-22: 安全修复 M-04，新增 loc: 本机密钥密文解密
    if (t.startsWith('loc:')) return aesGcmDecrypt(loadLocalSecretKey(this.dataDir), t.slice(4))
    // add by ydlixd 2026-12-22: 遗留兼容，历史 b64: 明文等价数据仅读不写，下次保存即改写为 loc:
    if (t.startsWith('b64:')) return Buffer.from(t.slice(4), 'base64').toString('utf8')
    return null
  }

  private loadDeviceId(): string {
    const file = path.join(this.dataDir, 'cloud-device-id.txt')
    try {
      if (fs.existsSync(file)) {
        const id = fs.readFileSync(file, 'utf8').trim()
        if (id) return id
      }
    } catch {
      // regenerate
    }
    const id = 'dev-' + randomBytes(6).toString('hex')
    try {
      fs.mkdirSync(this.dataDir, { recursive: true })
      fs.writeFileSync(file, id, 'utf8')
    } catch {
      // ignore
    }
    return id
  }

  private loadCursor(): number {
    try {
      if (fs.existsSync(this.cursorFile)) {
        const obj = JSON.parse(fs.readFileSync(this.cursorFile, 'utf8')) as { cursor?: number }
        return Number(obj.cursor) || 0
      }
    } catch {
      // ignore
    }
    return 0
  }

  private saveCursor(): void {
    try {
      fs.mkdirSync(path.dirname(this.cursorFile), { recursive: true })
      fs.writeFileSync(this.cursorFile, JSON.stringify({ cursor: this.cursor }), 'utf8')
    } catch {
      // ignore
    }
  }
}
