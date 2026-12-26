import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import type { Message, Session } from '@shared/types'
import { IPC } from '@shared/ipc'
import { AdapterRegistry } from '@main/adapters/registry'
import { Db } from '@main/storage/db'
import { MessageRepo, NotificationRepo, SessionRepo } from '@main/storage/repositories'
import type { Broadcaster } from '@main/services/broadcaster'
import { NotificationService } from '@main/services/notification.service'
import { SessionService } from '@main/services/session.service'
import { MessageOrchestrator } from '@main/services/orchestrator'
import { ExportService } from '@main/services/export.service'
import { StatsService } from '@main/services/stats.service'

interface Ctx {
  db: Db
  sessions: SessionService
  sessionRepo: SessionRepo
  messages: MessageRepo
  orchestrator: MessageOrchestrator
  notifications: NotificationService
  events: { channel: string; payload: unknown }[]
  exportService: ExportService
  dataDir: string
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

async function waitFor(pred: () => boolean, timeout = 5000): Promise<void> {
  const start = Date.now()
  while (!pred()) {
    if (Date.now() - start > timeout) throw new Error('waitFor timeout')
    await sleep(10)
  }
}

async function setup(simulateSpeed = 0.0005, dataDir?: string): Promise<Ctx> {
  const dir = dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'dawnstack-test-'))
  const db = new Db(path.join(dir, 'test.db'))
  await db.open()
  const sessionRepo = new SessionRepo(db)
  const messages = new MessageRepo(db)
  const notificationRepo = new NotificationRepo(db)
  const events: Ctx['events'] = []
  const bus: Broadcaster = {
    emit(channel, payload) {
      events.push({ channel, payload })
    }
  }
  const notifications = new NotificationService(notificationRepo, bus)
  const sessions = new SessionService(sessionRepo, messages, bus)
  const registry = new AdapterRegistry({ demoMode: true, simulateSpeed, forceSimulate: true })
  await registry.healthCheck()
  const orchestrator = new MessageOrchestrator(registry, sessions, messages, notifications, bus)
  const exportService = new ExportService(dir, (id) => sessions.get(id), (id) => messages.listAllBySession(id))
  return { db, sessions, sessionRepo, messages, orchestrator, notifications, events, exportService, dataDir: dir }
}

describe('核心服务集成测试（内存/临时 SQLite + 模拟适配器）', () => {
  let ctx: Ctx
  beforeEach(async () => {
    ctx = await setup()
  })

  it('发送“今天做了什么”完成一次完整任务并落库', async () => {
    const s = ctx.sessions.create('deveco', '日报')
    const { userMessageId, assistantMessageId } = await ctx.orchestrator.send({ sessionId: s.id, text: '今天做了什么' })
    expect(userMessageId).toBeTruthy()
    await waitFor(() => ctx.messages.get(assistantMessageId)?.status === 'success')
    const msg = ctx.messages.get(assistantMessageId) as Message
    expect(msg.thinkCount).toBe(5)
    expect(msg.callCount).toBe(4)
    expect(msg.durationMs).toBe(48000)
    expect(msg.steps).toHaveLength(9)
    expect(msg.steps!.filter((x) => x.type === 'think')).toHaveLength(5)
    expect(msg.steps!.filter((x) => x.type === 'tool')).toHaveLength(4)
    expect(msg.content).toContain('共 8 个提交')
    // 事件
    expect(ctx.events.some((e) => e.channel === IPC.evtChatStep)).toBe(true)
    expect(ctx.events.some((e) => e.channel === IPC.evtChatDelta)).toBe(true)
    const done = ctx.events.find((e) => e.channel === IPC.evtChatDone)
    expect(done).toBeTruthy()
    expect(ctx.events.some((e) => e.channel === IPC.evtNotifyNew)).toBe(true)
    // 会话摘要更新
    const updated = ctx.sessions.get(s.id)
    expect(updated.lastPreview).not.toBe('还没有消息')
    expect(ctx.orchestrator.isRunning(s.id)).toBe(false)
  })

  it('同一会话执行中再次发送返回 SESSION_BUSY', async () => {
    ctx = await setup(0.02)
    const s = ctx.sessions.create('deveco')
    await ctx.orchestrator.send({ sessionId: s.id, text: '帮我设计一个方案' })
    await expect(ctx.orchestrator.send({ sessionId: s.id, text: '再来一次' })).rejects.toMatchObject({ code: 'SESSION_BUSY' })
    await ctx.orchestrator.stop(s.id)
  })

  it('停止任务保留已生成内容并标记 stopped', async () => {
    ctx = await setup(0.02)
    const s = ctx.sessions.create('deveco')
    const { assistantMessageId } = await ctx.orchestrator.send({ sessionId: s.id, text: '今天做了什么' })
    await sleep(120)
    await ctx.orchestrator.stop(s.id)
    const msg = ctx.messages.get(assistantMessageId) as Message
    expect(msg.status).toBe('stopped')
    expect(msg.thinkCount + msg.callCount).toBeGreaterThanOrEqual(0)
    expect(ctx.events.some((e) => e.channel === IPC.evtChatAborted)).toBe(true)
    expect(ctx.orchestrator.isRunning(s.id)).toBe(false)
  })

  it('离线 Agent 不可发送', async () => {
    const db = new Db()
    await db.open()
    const sRepo = new SessionRepo(db)
    const mRepo = new MessageRepo(db)
    const nRepo = new NotificationRepo(db)
    const bus: Broadcaster = { emit: () => undefined }
    const sessions = new SessionService(sRepo, mRepo, bus)
    const notifications = new NotificationService(nRepo, bus)
    const offlineRegistry = {
      get: () => ({ manifest: { defaultModel: 'deveco/DeepSeek V4.1 Flash 1017' } }),
      getStatus: () => ({ online: false, reason: 'NOT_INSTALLED', hint: '未安装' })
    } as unknown as AdapterRegistry
    const orchestrator = new MessageOrchestrator(offlineRegistry, sessions, mRepo, notifications, bus)
    const s = sessions.create('deveco')
    await expect(orchestrator.send({ sessionId: s.id, text: '你好' })).rejects.toMatchObject({ code: 'AGENT_OFFLINE' })
  })

  it('首条消息自动提炼会话标题，手动设置的标题保持不变', async () => {
    const s = ctx.sessions.create('deveco')
    await ctx.orchestrator.send({ sessionId: s.id, text: '请帮我分析一下当前工作区的代码结构' })
    expect(ctx.sessions.get(s.id).title).toBe('分析一下当前工作区的代码结构')
    await ctx.orchestrator.stop(s.id)
    const manual = ctx.sessions.create('deveco', '我的自定义标题')
    await ctx.orchestrator.send({ sessionId: manual.id, text: '帮我写一个登录页面' })
    expect(ctx.sessions.get(manual.id).title).toBe('我的自定义标题')
    await ctx.orchestrator.stop(manual.id)
  })

  it('统计服务汇总会话、消息与 Token 用量（含旧消息估算兜底）', async () => {
    const s = ctx.sessions.create('deveco')
    const sent = await ctx.orchestrator.send({ sessionId: s.id, text: '今天做了什么' })
    await waitFor(() => ctx.messages.get(sent.assistantMessageId)?.status === 'success')
    const msg = ctx.messages.get(sent.assistantMessageId)!
    expect(msg.totalTokens || 0).toBeGreaterThan(0)
    expect(msg.promptTokens || 0).toBeGreaterThan(0)
    const stats = new StatsService(ctx.sessions, ctx.messages).overview()
    expect(stats.sessions).toBeGreaterThanOrEqual(1)
    expect(stats.totalMessages).toBeGreaterThanOrEqual(2)
    expect(stats.assistantMessages).toBeGreaterThanOrEqual(1)
    expect(stats.totalTokens).toBeGreaterThan(0)
    expect(stats.promptTokens + stats.completionTokens).toBe(stats.totalTokens)
    expect(stats.daily).toHaveLength(7)
    expect(stats.byAgent.some((a) => a.agentKey === 'deveco' && a.totalTokens > 0)).toBe(true)
    expect(stats.byModel.some((m) => m.messages >= 1 && m.totalTokens > 0)).toBe(true)
    expect(stats.recentSessions.some((r) => r.id === s.id && r.totalTokens > 0)).toBe(true)
  })

  it('重新生成追加新回复且保留原回复', async () => {
    const s = ctx.sessions.create('opencode')
    const { assistantMessageId } = await ctx.orchestrator.send({ sessionId: s.id, text: '帮我设计一个缓存方案' })
    await waitFor(() => ctx.messages.get(assistantMessageId)?.status === 'success')
    const before = ctx.messages.listAllBySession(s.id)
    expect(before).toHaveLength(2)
    const { assistantMessageId: newId } = await ctx.orchestrator.regenerate(s.id, assistantMessageId)
    expect(newId).not.toBe(assistantMessageId)
    await waitFor(() => ctx.messages.get(newId)?.status === 'success')
    const after = ctx.messages.listAllBySession(s.id)
    expect(after).toHaveLength(3)
    expect(after.filter((m) => m.role === 'assistant')).toHaveLength(2)
    expect(after[1].id).toBe(assistantMessageId)
    expect(after[1].status).toBe('success')
  })

  it('分支复制截至目标消息的上下文与原会话隔离', async () => {
    const s = ctx.sessions.create('deveco')
    const { assistantMessageId } = await ctx.orchestrator.send({ sessionId: s.id, text: '今天做了什么' })
    await waitFor(() => ctx.messages.get(assistantMessageId)?.status === 'success')
    const branch = ctx.sessions.branch(s.id, assistantMessageId)
    expect(branch.id).not.toBe(s.id)
    const copied = ctx.messages.listAllBySession(branch.id)
    expect(copied).toHaveLength(2)
    expect(copied[1].steps).toHaveLength(9)
    expect(copied[1].content).toContain('共 8 个提交')
    // 分支内追加不影响原会话
    await ctx.orchestrator.send({ sessionId: branch.id, text: '继续' })
    await waitFor(() => ctx.messages.listAllBySession(branch.id).length === 4 && ctx.messages.listAllBySession(branch.id)[3].status === 'success')
    expect(ctx.messages.listAllBySession(s.id)).toHaveLength(2)
  })

  it('删除会话级联清理消息与步骤', async () => {
    const s = ctx.sessions.create('deveco')
    const { assistantMessageId } = await ctx.orchestrator.send({ sessionId: s.id, text: '你好' })
    await waitFor(() => ctx.messages.get(assistantMessageId)?.status === 'success')
    expect(ctx.messages.listAllBySession(s.id).length).toBe(2)
    ctx.sessions.delete(s.id)
    expect(ctx.sessions.list().find((x) => x.id === s.id)).toBeUndefined()
    expect(ctx.messages.listAllBySession(s.id)).toHaveLength(0)
    expect(ctx.messages.listSteps(assistantMessageId)).toHaveLength(0)
  })

  it('清空会话消息：删除全部消息与步骤并重置摘要，保留会话', async () => {
    const s = ctx.sessions.create('deveco', '待清空')
    const { assistantMessageId } = await ctx.orchestrator.send({ sessionId: s.id, text: '你好' })
    await waitFor(() => ctx.messages.get(assistantMessageId)?.status === 'success')
    expect(ctx.messages.listAllBySession(s.id)).toHaveLength(2)
    const cleared = ctx.sessions.clearMessages(s.id)
    expect(cleared.lastPreview).toBe('还没有消息')
    expect(ctx.messages.listAllBySession(s.id)).toHaveLength(0)
    expect(ctx.sessions.get(s.id)).toBeTruthy()
  })

  it('会话搜索、重命名、置顶与排序', async () => {
    const a = ctx.sessions.create('deveco', '日报汇总')
    await sleep(5)
    const b = ctx.sessions.create('kimi', 'Kimi 测试')
    expect(ctx.sessions.list('日报').map((x) => x.id)).toEqual([a.id])
    expect(ctx.sessions.list('kimi').map((x) => x.id)).toEqual([b.id])
    ctx.sessions.rename(a.id, '新的标题')
    expect(ctx.sessions.get(a.id).title).toBe('新的标题')
    ctx.sessions.setPinned(a.id, true)
    expect(ctx.sessions.list()[0].id).toBe(a.id)
  })

  it('通知未读数与已读操作', () => {
    expect(ctx.notifications.unread()).toBe(0)
    const n = ctx.notifications.push('ok', '任务完成', '详情：执行成功')
    expect(ctx.notifications.unread()).toBe(1)
    expect(ctx.notifications.list()[0].id).toBe(n.id)
    expect(ctx.notifications.list()[0].detail).toBe('详情：执行成功')
    ctx.notifications.markRead(n.id)
    expect(ctx.notifications.unread()).toBe(0)
  })

  it('导出会话 Markdown 包含执行摘要', async () => {
    const s = ctx.sessions.create('deveco', '导出测试')
    const { assistantMessageId } = await ctx.orchestrator.send({ sessionId: s.id, text: '今天做了什么' })
    await waitFor(() => ctx.messages.get(assistantMessageId)?.status === 'success')
    const res = ctx.exportService.exportMarkdown(s.id)
    expect(fs.existsSync(res.path)).toBe(true)
    const md = fs.readFileSync(res.path, 'utf8')
    expect(md).toContain('# 导出测试')
    expect(md).toContain('✓ 成功 · 深度思考 5 次 · 调用 4 次 · 48 秒')
    expect(md).toContain('今天做了什么')
  })

  it('数据持久化：关闭后重新打开仍保留会话与消息', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dawnstack-persist-'))
    const c1 = await setup(0.0005, dir)
    const s = c1.sessions.create('deveco', '持久化')
    const { assistantMessageId } = await c1.orchestrator.send({ sessionId: s.id, text: '你好' })
    await waitFor(() => c1.messages.get(assistantMessageId)?.status === 'success')
    c1.db.flush()
    c1.db.close()

    const db2 = new Db(path.join(dir, 'test.db'))
    await db2.open()
    const sessions2 = new SessionRepo(db2)
    const messages2 = new MessageRepo(db2)
    const restored = sessions2.get(s.id) as Session
    expect(restored.title).toBe('持久化')
    const msgs = messages2.listAllBySession(s.id)
    expect(msgs).toHaveLength(2)
    expect(msgs[1].steps!.length).toBeGreaterThan(0)
    db2.close()
  })
})
