import { describe, expect, it } from 'vitest'
import { Db } from '@main/storage/db'
import { MessageRepo, SessionRepo } from '@main/storage/repositories'
import { SessionService } from '@main/services/session.service'
import { StatsService } from '@main/services/stats.service'
import type { Broadcaster } from '@main/services/broadcaster'
import type { Session } from '@shared/types'

describe('统计节点按本地登录账号隔离', () => {
  it('不同账号的新会话各自计数；历史无归属会话只由首次登录账号认领一次；未登录返回空统计', async () => {
    const db = new Db()
    await db.open()
    const bus: Broadcaster = { emit: () => undefined }
    const sessionRepo = new SessionRepo(db)
    const messages = new MessageRepo(db)
    let currentOwner = 'alice'
    const sessions = new SessionService(sessionRepo, messages, bus, () => currentOwner)
    try {
      const aliceSession = sessions.create('deepseek', 'Alice 的会话')
      messages.append({
        id: 'msg_alice_u', sessionId: aliceSession.id, role: 'user', content: '你好', status: 'success',
        thinkCount: 0, callCount: 0, durationMs: 0, createdAt: Date.now()
      })
      messages.append({
        id: 'msg_alice_a', sessionId: aliceSession.id, role: 'assistant', content: '你好', model: 'model-a', status: 'success',
        thinkCount: 1, callCount: 2, durationMs: 1000, createdAt: Date.now(), promptTokens: 10, completionTokens: 5, totalTokens: 15
      })
      currentOwner = 'bob'
      const bobSession = sessions.create('claude', 'Bob 的会话')
      messages.append({
        id: 'msg_bob_u', sessionId: bobSession.id, role: 'user', content: '你好', status: 'success',
        thinkCount: 0, callCount: 0, durationMs: 0, createdAt: Date.now()
      })
      // 模拟旧版本留下的没有 owner 的历史会话。
      const legacy: Session = {
        id: 'legacy_session', agentKey: 'deepseek', title: '旧版本地会话', model: 'model-legacy', mode: 'default', pinned: false,
        unread: 0, createdAt: Date.now() - 5000, updatedAt: Date.now() - 5000, lastMessageAt: Date.now() - 5000, lastPreview: '旧统计'
      }
      sessionRepo.create(legacy)
      currentOwner = 'alice'
      expect(sessions.claimLegacySessions('alice')).toBe(1)
      expect(sessionRepo.get('legacy_session')?.owner).toBe('alice')
      expect(sessions.claimLegacySessions('carol')).toBe(0)
      expect(sessionRepo.get('legacy_session')?.owner).toBe('alice')
      expect(sessionRepo.get(aliceSession.id)?.owner).toBe('alice')
      expect(sessionRepo.get(bobSession.id)?.owner).toBe('bob')

      const stats = new StatsService(sessions, messages)
      const alice = stats.overview(Date.now(), 7, { owner: 'alice' })
      expect(alice.sessions).toBe(2)
      expect(alice.totalMessages).toBe(2)
      expect(alice.totalTokens).toBe(15)
      expect(alice.recentSessions.map((s) => s.id)).toEqual([aliceSession.id])
      const bob = stats.overview(Date.now(), 7, { owner: 'bob' })
      expect(bob.sessions).toBe(1)
      expect(bob.totalMessages).toBe(1)
      expect(bob.totalTokens).toBe(0)
      expect(bob.recentSessions.map((s) => s.id)).toEqual([bobSession.id])
      const carol = stats.overview(Date.now(), 7, { owner: 'carol' })
      expect(carol.sessions).toBe(0)
      expect(carol.totalMessages).toBe(0)
      expect(carol.totalTokens).toBe(0)
      expect(carol.recentSessions).toEqual([])
      const anonymous = stats.overview(Date.now(), 7, { owner: '' })
      expect(anonymous.sessions).toBe(0)
      expect(anonymous.totalMessages).toBe(0)
      // 只有显式省略 scope 的旧单测接口才返回全量；生产 IPC 始终传当前用户 owner。
      expect(stats.overview(Date.now(), 7).sessions).toBe(3)
    } finally {
      db.close()
    }
  })
})
