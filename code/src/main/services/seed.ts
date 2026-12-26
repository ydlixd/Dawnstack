import type { AgentKey, Message, ProcessStep, Session } from '@shared/types'
import { AGENTS } from '@shared/agents'
import { DEFAULT_RUN_MODE } from '@shared/modes'
import { buildScript, estimateStats } from '../adapters/simulation'
import type { MessageRepo, SessionRepo } from '../storage/repositories'

/** 首次启动（演示模式）写入与原型的初始会话，便于直接体验 */
export function seedDemoData(sessions: SessionRepo, messages: MessageRepo): void {
  if (sessions.list().length > 0) return
  const now = Date.now()
  const mk = (agentKey: AgentKey, minutesAgo: number, lastPreview: string): Session => {
    const t = now - minutesAgo * 60_000
    return {
      id: `seed_${agentKey}_${minutesAgo}`,
      agentKey,
      title: AGENTS[agentKey].name,
      model: AGENTS[agentKey].defaultModel,
      mode: DEFAULT_RUN_MODE,
      pinned: false,
      unread: 0,
      createdAt: t,
      updatedAt: t,
      lastMessageAt: t,
      lastPreview
    }
  }
  const list: Session[] = [
    mk('deveco', 8, '今天（2026-12-14）在 dawnstack 共 8 个提交…'),
    mk('deveco', 45, '还没有消息'),
    mk('kimi', 60 * 24 * 2, '还没有消息'),
    mk('workbuddy', 60 * 24 * 2, '还没有消息'),
    mk('hermes', 60 * 24 * 2, '还没有消息'),
    mk('deepseek', 60 * 24 * 2, '还没有消息'),
    mk('opencode', 60 * 24 * 2, '还没有消息'),
    mk('opencode', 60 * 24 * 4, '还没有消息'),
    mk('hermes', 60 * 24 * 4, '还没有消息')
  ]
  for (const s of list) sessions.create(s)

  // 第一个会话预置一次“今天做了什么”的完整示例
  const first = list[0]
  const script = buildScript('deveco', '今天做了什么')
  const stats = estimateStats(script)
  const userMsg: Message = {
    id: 'seed_m_user_1',
    sessionId: first.id,
    seq: 1,
    role: 'user',
    content: '今天做了什么',
    status: 'success',
    thinkCount: 0,
    callCount: 0,
    durationMs: 0,
    createdAt: now - 9 * 60_000
  }
  messages.append(userMsg)
  const steps: ProcessStep[] = []
  let stepSeq = 0
  let toolIdx = 0
  for (const st of script.steps) {
    stepSeq += 1
    if (st.type === 'think') {
      steps.push({ id: `seed_st_${stepSeq}`, seq: stepSeq, type: 'think', title: st.title, detail: st.detail, durationMs: st.durationMs, ok: true })
    } else {
      toolIdx += 1
      steps.push({
        id: `seed_st_${stepSeq}`,
        seq: stepSeq,
        type: 'tool',
        title: st.title,
        detail: `${st.detail}\n结果：${st.result || ''}`,
        durationMs: st.durationMs,
        ok: true
      })
    }
  }
  void toolIdx
  const assistant: Omit<Message, 'seq'> = {
    id: 'seed_m_bot_1',
    sessionId: first.id,
    role: 'assistant',
    content: script.content,
    model: AGENTS.deveco.defaultModel,
    status: 'success',
    thinkCount: stats.thinkCount,
    callCount: stats.callCount,
    durationMs: script.reportedDurationMs ?? 48000,
    createdAt: now - 8 * 60_000,
    steps
  }
  messages.append(assistant)
  sessions.update(first.id, { lastPreview: '今天（2026-12-14）在 dawnstack 共 8 个提交…', lastMessageAt: now - 8 * 60_000, updatedAt: now - 8 * 60_000 })
}
