import { AGENTS, AGENT_KEYS } from '@shared/agents'
import type { AgentKey, Message, Session, StatsAgentRow, StatsDailyPoint, StatsModelRow, StatsOverview, StatsSessionRow } from '@shared/types'
import { estimateUsage, type TokenUsage } from '@shared/tokens'
import type { MessageRepo } from '../storage/repositories'
import type { SessionService } from './session.service'

function dayKey(ts: number): string {
  const d = new Date(ts)
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${d.getFullYear()}-${m}-${day}`
}

function dayLabel(ts: number): string {
  const d = new Date(ts)
  return `${d.getMonth() + 1}/${d.getDate()}`
}

function messageUsage(m: Message, prevUserText: string): TokenUsage {
  if (m.totalTokens && m.totalTokens > 0) {
    const promptTokens = m.promptTokens || 0
    const completionTokens = m.completionTokens || 0
    return { promptTokens, completionTokens, totalTokens: m.totalTokens || promptTokens + completionTokens }
  }
  const reasoning = (m.steps || [])
    .filter((s) => s.type === 'think')
    .map((s) => s.detail)
    .join('\n')
  return estimateUsage(prevUserText, m.content || '', reasoning)
}

export class StatsService {
  constructor(
    private readonly sessions: SessionService,
    private readonly messages: MessageRepo
  ) {}

  /**
   * @param scope 传入 { owner } 时只统计该本地登录账号的会话与消息（生产 IPC 必须传入）；
   *              不传 scope 仅保留给旧单元测试的全量聚合，不能用于界面数据接口。
   */
  overview(now = Date.now(), spanDays = 7, scope?: { owner?: string }): StatsOverview {
    const allSessions = this.sessions.list()
    const owner = String(scope?.owner || '').trim()
    const sessions = scope ? (owner ? allSessions.filter((s) => s.owner === owner) : []) : allSessions
    const today = new Date(now)
    today.setHours(0, 0, 0, 0)
    const dayStart = today.getTime()
    const dailyMap = new Map<string, StatsDailyPoint>()
    const days: StatsDailyPoint[] = []
    const span = Math.max(7, Math.min(30, Math.round(Number(spanDays) || 7)))
    for (let i = span - 1; i >= 0; i--) {
      const ts = dayStart - i * 86400000
      const key = dayKey(ts)
      const point: StatsDailyPoint = { date: key, label: dayLabel(ts), sessions: 0, messages: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 }
      dailyMap.set(key, point)
      days.push(point)
    }

    const agentSessions = new Map<AgentKey, number>()
    const agentMessages = new Map<AgentKey, number>()
    const agentPrompt = new Map<AgentKey, number>()
    const agentCompletion = new Map<AgentKey, number>()
    const agentTotal = new Map<AgentKey, number>()
    const modelMap = new Map<string, StatsModelRow>()
    const sessionRows: StatsSessionRow[] = []

    let userMessages = 0
    let assistantMessages = 0
    let promptTokens = 0
    let completionTokens = 0
    let totalTokens = 0
    let thinkCount = 0
    let callCount = 0
    let totalDurationMs = 0
    let activeSessions = 0

    const bump = (map: Map<AgentKey, number>, k: AgentKey, n: number): void => {
      map.set(k, (map.get(k) || 0) + n)
    }

    for (const s of sessions) {
      agentSessions.set(s.agentKey, (agentSessions.get(s.agentKey) || 0) + 1)
      const day = dailyMap.get(dayKey(s.lastMessageAt))
      if (day) day.sessions += 1
      const msgs = this.messages.listAllBySession(s.id)
      if (msgs.length > 0) activeSessions += 1
      let sessionTokens = 0
      let prevUserText = ''
      for (const m of msgs) {
        const mDay = dailyMap.get(dayKey(m.createdAt))
        if (mDay) mDay.messages += 1
        const a = s.agentKey
        bump(agentMessages, a, 1)
        if (m.role === 'user') {
          userMessages += 1
          prevUserText = m.content
          continue
        }
        assistantMessages += 1
        thinkCount += m.thinkCount || 0
        callCount += m.callCount || 0
        totalDurationMs += m.durationMs || 0
        const usage = messageUsage(m, prevUserText)
        promptTokens += usage.promptTokens
        completionTokens += usage.completionTokens
        totalTokens += usage.totalTokens
        sessionTokens += usage.totalTokens
        bump(agentPrompt, a, usage.promptTokens)
        bump(agentCompletion, a, usage.completionTokens)
        bump(agentTotal, a, usage.totalTokens)
        if (mDay) {
          mDay.promptTokens += usage.promptTokens
          mDay.completionTokens += usage.completionTokens
          mDay.totalTokens += usage.totalTokens
        }
        const model = (m.model || s.model || '未知模型').trim()
        const row = modelMap.get(model) || { model, messages: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 }
        row.messages += 1
        row.promptTokens += usage.promptTokens
        row.completionTokens += usage.completionTokens
        row.totalTokens += usage.totalTokens
        modelMap.set(model, row)
      }
      if (msgs.length > 0) {
        sessionRows.push({
          id: s.id,
          title: s.title,
          agentKey: s.agentKey,
          model: s.model,
          messageCount: msgs.length,
          totalTokens: sessionTokens,
          updatedAt: s.lastMessageAt
        })
      }
    }

    const byAgent: StatsAgentRow[] = AGENT_KEYS.filter((k) => (agentSessions.get(k) || 0) > 0 || (agentMessages.get(k) || 0) > 0)
      .map((agentKey) => ({
        agentKey,
        sessions: agentSessions.get(agentKey) || 0,
        messages: agentMessages.get(agentKey) || 0,
        promptTokens: agentPrompt.get(agentKey) || 0,
        completionTokens: agentCompletion.get(agentKey) || 0,
        totalTokens: agentTotal.get(agentKey) || 0
      }))
      .sort((a, b) => b.totalTokens - a.totalTokens || b.sessions - a.sessions || b.messages - a.messages)

    const byModel = [...modelMap.values()].sort((a, b) => b.totalTokens - a.totalTokens || b.messages - a.messages)
    sessionRows.sort((a, b) => b.totalTokens - a.totalTokens || b.updatedAt - a.updatedAt)

    return {
      generatedAt: Date.now(),
      sessions: sessions.length,
      activeSessions,
      agentsUsed: byAgent.length,
      userMessages,
      assistantMessages,
      totalMessages: userMessages + assistantMessages,
      promptTokens,
      completionTokens,
      totalTokens,
      thinkCount,
      callCount,
      totalDurationMs,
      daily: days,
      byAgent,
      byModel,
      recentSessions: sessionRows.slice(0, 8)
    }
  }
}

export function statsAgentName(key: AgentKey): string {
  return AGENTS[key]?.name || key
}
