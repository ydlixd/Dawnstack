import { describe, expect, it } from 'vitest'
import { Db } from '@main/storage/db'
import { MessageRepo, NotificationRepo, SessionRepo } from '@main/storage/repositories'
import { SessionService } from '@main/services/session.service'
import { NotificationService } from '@main/services/notification.service'
import { MessageOrchestrator } from '@main/services/orchestrator'
import type { AdapterRegistry } from '@main/adapters/registry'
import type { AgentRun } from '@main/adapters/types'
import type { Broadcaster } from '@main/services/broadcaster'
import type { AgentEvent } from '@shared/events'

describe('执行过程：工具调用计数与步骤一致', () => {
  it('工具一开始就计数，缺少配对结束事件时不会显示 0 次工具调用', async () => {
    const db = new Db()
    await db.open()
    const bus: Broadcaster = { emit: () => undefined }
    const messages = new MessageRepo(db)
    const sessions = new SessionService(new SessionRepo(db), messages, bus)
    const notifications = new NotificationService(new NotificationRepo(db), bus)
    const adapter = {
      manifest: { name: 'Test Engine', defaultModel: 'test/model' },
      start: async (req: { runId: string }): Promise<AgentRun> => ({
        runId: req.runId,
        stop: async () => undefined,
        events: (async function* (): AsyncGenerator<AgentEvent> {
          yield { type: 'session_started', runId: req.runId }
          yield { type: 'thinking', runId: req.runId, seq: 1, title: '深度思考', text: '先定位相关代码' }
          yield { type: 'thinking', runId: req.runId, seq: 2, title: 'Reasoning', text: 'Let me inspect the login files, then run the tests to verify the change.' }
          yield { type: 'tool_started', runId: req.runId, seq: 2, callId: 'c1', tool: 'search_code', args: '{"query":"login"}' }
          yield { type: 'tool_started', runId: req.runId, seq: 3, callId: 'c2', tool: 'read_file', args: '{"path":"src/login.ts"}' }
          yield { type: 'tool_finished', runId: req.runId, seq: 4, callId: 'c1', tool: 'search_code', ok: true, result: '找到 2 个文件', durationMs: 120 }
          yield { type: 'text_delta', runId: req.runId, delta: '已找到相关文件。' }
          yield { type: 'completed', runId: req.runId, durationMs: 820 }
        })()
      })
    }
    const registry = {
      get: () => adapter,
      getStatus: () => ({ online: true, checkedAt: Date.now() })
    } as unknown as AdapterRegistry
    const orchestrator = new MessageOrchestrator(registry, sessions, messages, notifications, bus)
    try {
      const session = sessions.create('deveco', '执行过程测试')
      const { assistantMessageId } = await orchestrator.send({ sessionId: session.id, text: '请查找登录相关代码' })
      const start = Date.now()
      let msg = messages.get(assistantMessageId)
      while (msg?.status === 'running' && Date.now() - start < 4000) {
        await new Promise((resolve) => setTimeout(resolve, 10))
        msg = messages.get(assistantMessageId)
      }
      expect(msg?.status).toBe('success')
      expect(msg?.thinkCount).toBe(2)
      const thinks = msg?.steps?.filter((x) => x.type === 'think') || []
      expect(thinks[0].detail).toBe('先定位相关代码')
      expect(thinks[0].title).toBe('深度思考')
      expect(thinks[1].title).toBe('深度思考')
      expect(thinks[1].detail).toContain('中文思考摘要')
      expect(thinks[1].detail).toContain('检查相关文件')
      expect(thinks[1].detail).not.toContain('Let me inspect')
      expect(msg?.steps?.filter((x) => x.type === 'tool')).toHaveLength(2)
      expect(msg?.callCount).toBe(2)
      expect(msg?.steps?.find((x) => x.type === 'tool')?.detail).toContain('结果：找到 2 个文件')
    } finally {
      db.close()
    }
  })
})
