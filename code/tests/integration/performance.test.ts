import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { Db } from '@main/storage/db'
import { MessageRepo, NotificationRepo, SessionRepo } from '@main/storage/repositories'
import { SessionService } from '@main/services/session.service'
import { StatsService } from '@main/services/stats.service'
import type { Broadcaster } from '@main/services/broadcaster'

describe('性能基线（1000 会话 / 500 消息）', () => {
  it('会话列表、消息加载与统计聚合满足性能基线', async () => {
    const db = new Db()
    await db.open()
    const sRepo = new SessionRepo(db)
    const mRepo = new MessageRepo(db)
    const nRepo = new NotificationRepo(db)
    const bus: Broadcaster = { emit: () => undefined }
    const sessions = new SessionService(sRepo, mRepo, bus)
    const base = Date.now() - 1000 * 60 * 60 * 24 * 30
    const tInsert = Date.now()
    for (let i = 0; i < 1000; i++) {
      const s = sessions.create(i % 2 === 0 ? 'deveco' : 'opencode', `性能会话 ${i}`)
      sRepo.update(s.id, { lastMessageAt: base + i * 1000 })
    }
    const insertMs = Date.now() - tInsert
    const tList = Date.now()
    const list = sRepo.list()
    const listMs = Date.now() - tList
    expect(list).toHaveLength(1000)
    const target = list[0]
    const tMsg = Date.now()
    for (let i = 0; i < 500; i++) {
      mRepo.append({
        id: `pm_${i}`,
        sessionId: target.id,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `性能测试消息 ${i}：`.repeat(25),
        model: 'perf-model',
        status: 'success',
        thinkCount: 1,
        callCount: 0,
        durationMs: 100,
        createdAt: base + i * 10
      })
    }
    const appendMs = Date.now() - tMsg
    const tLoad = Date.now()
    const msgs = mRepo.listBySession(target.id, 500)
    const loadMs = Date.now() - tLoad
    expect(msgs).toHaveLength(500)
    const tStats = Date.now()
    const stats = new StatsService(sessions, mRepo).overview()
    const statsMs = Date.now() - tStats
    expect(stats.sessions).toBe(1000)
    expect(stats.totalMessages).toBe(500)
    console.log('[perf]', JSON.stringify({ insertMs, listMs, appendMs, loadMs, statsMs }))
    expect(listMs).toBeLessThan(1000)
    expect(loadMs).toBeLessThan(1000)
    expect(statsMs).toBeLessThan(5000)
    // 避免临时文件残留
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-perf-'))
    expect(fs.existsSync(tmp)).toBe(true)
    fs.rmSync(tmp, { recursive: true, force: true })
    void nRepo
  }, 60000)
})
