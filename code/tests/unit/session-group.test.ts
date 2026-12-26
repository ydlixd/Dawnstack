import { describe, expect, it } from 'vitest'
import { groupSessions, sortSessionsByDate, topAgentsByUsage, workflowNameOfSession } from '@shared/session-group'
import type { Session } from '@shared/types'

function mk(id: string, agentKey: Session['agentKey'], ts: number, pinned = false, workDir = ''): Session {
  return {
    id,
    agentKey,
    title: id,
    model: 'm',
    mode: 'default',
    pinned,
    unread: 0,
    createdAt: ts,
    updatedAt: ts,
    lastMessageAt: ts,
    lastPreview: 'p',
    workDir
  }
}

const now = new Date(2026, 11, 17, 15, 0, 0).getTime()
const today10 = new Date(2026, 11, 17, 10, 0, 0).getTime()
const today12 = new Date(2026, 11, 17, 12, 0, 0).getTime()
const yesterday = new Date(2026, 11, 16, 9, 0, 0).getTime()
const dec14 = new Date(2026, 11, 14, 9, 0, 0).getTime()
const dec13 = new Date(2026, 11, 13, 9, 0, 0).getTime()

describe('会话分组与按日期排序', () => {
  it('按日期排序：默认降序，切换升序，置顶优先', () => {
    const list = [mk('a', 'deveco', today10), mk('b', 'deveco', today12), mk('c', 'opencode', yesterday, true)]
    expect(sortSessionsByDate(list, 'desc').map((s) => s.id)).toEqual(['c', 'b', 'a'])
    expect(sortSessionsByDate(list, 'asc').map((s) => s.id)).toEqual(['c', 'a', 'b'])
  })

  it('按引擎分组：组间按最近活跃降序，组内按日期降序', () => {
    const list = [mk('d1', 'deveco', today10), mk('o1', 'opencode', yesterday), mk('d2', 'deveco', today12), mk('k1', 'kimi', dec13)]
    const groups = groupSessions(list, 'agent', now)
    expect(groups.map((g) => g.label)).toEqual(['DevEco Code', 'OpenCode', 'Kimi Code CLI'])
    expect(groups[0].count).toBe(2)
    expect(groups[0].sessions.map((s) => s.id)).toEqual(['d2', 'd1'])
  })

  it('按日期分组：今天/昨天/月日，组间与组内均降序', () => {
    const list = [
      mk('old', 'deveco', dec14),
      mk('y', 'kimi', yesterday),
      mk('t10', 'opencode', today10),
      mk('t12', 'deveco', today12)
    ]
    const groups = groupSessions(list, 'date', now)
    expect(groups.map((g) => g.label)).toEqual(['今天', '昨天', '12月14日'])
    expect(groups[0].sessions.map((s) => s.id)).toEqual(['t12', 't10'])
    expect(groups[0].count).toBe(2)
  })

  it('按工作目录分组：同目录归组，未设置目录单独成组，组内降序', () => {
    const list = [
  mk('a', 'deveco', today10, false, 'C:/work/project-a'),
  mk('b', 'opencode', today12, false, 'C:/work/project-a'),
  mk('c', 'cursor', yesterday, false, 'C:/work/project-b'),
      mk('d', 'kimi', dec14, false, '')
    ]
    const groups = groupSessions(list, 'workdir', now)
    expect(groups.map((g) => g.label)).toEqual(['project-a', 'project-b', '未设置工作目录'])
    expect(groups[0].sessions.map((s) => s.id)).toEqual(['b', 'a'])
  expect(groups[0].title).toBe('C:/work/project-a')
  })

  it('使用频率最高的 2 个 Agent 按会话数降序，其次最近活跃时间', () => {
    const today13 = new Date(2026, 11, 17, 13, 0, 0).getTime()
    const list = [
      mk('d1', 'deveco', yesterday),
      mk('d2', 'deveco', today12),
      mk('o1', 'opencode', today10),
      mk('o2', 'opencode', dec14),
      mk('k1', 'kimi', today10)
    ]
    expect(topAgentsByUsage(list, 2)).toEqual(['deveco', 'opencode'])
    expect(topAgentsByUsage([...list, mk('k2', 'kimi', today13)], 2)).toEqual(['kimi', 'deveco'])
  })

  it('已移除引擎的历史会话仍可分组，并显示原引擎名称', () => {
    const list = [
      mk('idp1', 'idp' as Session['agentKey'], today10),
      mk('yw1', 'yonwork' as Session['agentKey'], today12)
    ]
    const groups = groupSessions(list, 'agent', now)
    expect(groups.map((g) => g.label)).toEqual(['历史工作台引擎', '智能开发平台'])
    expect(groups[0].sessions.map((s) => s.id)).toEqual(['yw1'])
    expect(groups[1].sessions.map((s) => s.id)).toEqual(['idp1'])
  })

  it('已移除引擎不参与新建会话的高频引擎排序', () => {
    const list = [
      mk('idp1', 'idp' as Session['agentKey'], today12),
      mk('d1', 'deveco', today10)
    ]
    expect(topAgentsByUsage(list, 2)).not.toContain('idp')
  })

  it('按工作流分组：解析工作流名称，同一工作流会话归组，普通会话单独成组', () => {
    const wfA1 = { ...mk('a1', 'deveco', today10), title: '工作流·方案评审（双 Agent）·产出方案' }
    const wfA2 = { ...mk('a2', 'opencode', today12), title: '工作流·方案评审（双 Agent）·评审方案' }
    const wfB = { ...mk('b1', 'workbuddy', yesterday), title: '工作流·主管调度·最终汇总定稿' }
    const normal = mk('n1', 'deveco', dec14)
    expect(workflowNameOfSession(wfA1)).toBe('方案评审（双 Agent）')
    expect(workflowNameOfSession(wfB)).toBe('主管调度')
    expect(workflowNameOfSession(normal)).toBe('')
    const groups = groupSessions([wfA1, wfA2, wfB, normal], 'workflow', now)
    expect(groups.map((g) => g.label)).toEqual(['方案评审（双 Agent）', '主管调度', '普通会话'])
    expect(groups[0].count).toBe(2)
    expect(groups[0].sessions.map((s) => s.id)).toEqual(['a2', 'a1'])
    expect(groups[2].sessions.map((s) => s.id)).toEqual(['n1'])
  })
})
