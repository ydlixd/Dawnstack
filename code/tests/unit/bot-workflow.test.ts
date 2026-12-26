import { describe, expect, it } from 'vitest'
import { parseSupervisorPlan } from '@main/services/workflow.service'
import { instructionRequiresCodeChange } from '@main/services/bot.service'
import { formatSupervisorPlanMarkdown } from '@shared/supervisor-format'

describe('Bot 任务分派约束', () => {
  it('主管规划只能使用允许的在线智能体，其他 agentKey 回退到可用主管', () => {
    const raw = JSON.stringify({
      summary: '按能力分工',
      tasks: [
        { name: '分析', agentKey: 'opencode', prompt: '分析问题' },
        { name: '实现', agentKey: 'claude', prompt: '修改代码' }
      ]
    })
    const plan = parseSupervisorPlan(raw, 6, 'deepseek', ['deepseek', 'claude'])
    expect(plan.tasks.map((t) => t.agentKey)).toEqual(['deepseek', 'claude'])
  })

  it('解析规划时兼容新的三档权限模式及默认安全模式', () => {
    const raw = JSON.stringify({
      tasks: [
        { name: '只读分析', agentKey: 'deepseek', mode: 'read-only', prompt: '分析', workDir: 'C:\\work\\repo', expectedResult: '输出风险与证据清单' },
        { name: '工作区修改', agentKey: 'claude', mode: 'workspace-write', prompt: '修改' },
        { name: '构建部署', agentKey: 'claude', mode: 'danger-full-access', prompt: '部署' },
        { name: '未声明', agentKey: 'deepseek', prompt: '检查' }
      ]
    })
    const plan = parseSupervisorPlan(raw, 6, 'deepseek', ['deepseek', 'claude'])
    expect(plan.tasks.map((t) => t.mode)).toEqual(['read-only', 'workspace-write', 'danger-full-access', 'workspace-write'])
    expect(plan.tasks[0]).toMatchObject({ workDir: 'C:\\work\\repo', expectedResult: '输出风险与证据清单' })
  })

  it('解析任务依赖 dependsOn：只保留真实存在的其他任务 id，用于区分并行/串行', () => {
    const raw = JSON.stringify({
      tasks: [
        { id: 't1', name: '只读体检', agentKey: 'deepseek', prompt: '体检' },
        { id: 't2', name: '修复实现', agentKey: 'claude', prompt: '修复', dependsOn: ['t1', 'missing', 't2'] },
        { id: 't3', name: '独立文档更新', agentKey: 'claude', prompt: '更新文档' }
      ]
    })
    const plan = parseSupervisorPlan(raw, 6, 'deepseek')
    expect(plan.tasks[1].dependsOn).toEqual(['t1'])
    expect(plan.tasks[0].dependsOn).toBeUndefined()
    expect(plan.tasks[2].dependsOn).toBeUndefined()
    const md = formatSupervisorPlanMarkdown(plan)
    expect(md).toContain('依赖前置任务')
    expect(md).toContain('`t1`')
  })

  it('识别需要落地代码的指令与只需分析/文档的指令', () => {
    for (const text of [
      '实现新的多选发布功能',
      '修复项目里的关键问题',
      '1.code-review-java 将此工程的发布也纳入运营管理系统，发布版本界面增加自动刷新，默认10秒。',
      '请把按钮改为蓝色'
    ]) {
      expect(instructionRequiresCodeChange(text), text).toBe(true)
    }
    for (const text of ['分析一下这段代码', '请只输出一份评审报告', '解释一下什么是闭包', '仅分析该方案的优缺点']) {
      expect(instructionRequiresCodeChange(text), text).toBe(false)
    }
  })

  it('主管计划解析 requiresEdit：显式布尔值优先，缺少时按任务内容推断，评审汇总不继承', () => {
    const raw = JSON.stringify({
      tasks: [
        { id: 't1', name: '后端实现', agentKey: 'deepseek', prompt: '落地实现批量发布', expectedResult: '源码改动并通过测试', requiresEdit: true },
        { id: 't2', name: '现状调研', agentKey: 'claude', prompt: '只读分析当前实现与风险', expectedResult: '输出风险清单', requiresEdit: false },
        { id: 't3', name: '界面修改', agentKey: 'codex', prompt: '在 ReleasePage 增加多选控件并验证' },
        { id: 't4', name: '现状分析', agentKey: 'claude', prompt: '仅分析现有代码，不修改任何文件' }
      ]
    })
    const plan = parseSupervisorPlan(raw, 6, 'deepseek')
    expect(plan.tasks.map((t) => t.requiresEdit)).toEqual([true, false, true, false])
  })
})
