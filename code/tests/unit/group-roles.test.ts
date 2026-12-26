import { describe, expect, it } from 'vitest'
import { AGENTS } from '@shared/agents'
import { DEFAULT_GROUP_NAME, GROUP_ROLE_PRESETS, defaultGroupMembers } from '@shared/group-roles'

describe('引擎群聊 · 研发岗位预置', () => {
  it('默认提供产品研发各岗位，岗位与默认引擎均不重复', () => {
    const roles = GROUP_ROLE_PRESETS.map((p) => p.role)
    const engines = GROUP_ROLE_PRESETS.map((p) => p.agentKey)
    expect(roles.length).toBeGreaterThanOrEqual(10)
    expect(new Set(roles).size).toBe(roles.length)
    expect(new Set(engines).size).toBe(engines.length)
    expect(roles).toEqual(expect.arrayContaining(['产品经理', '产品设计', '需求分析', '项目经理', '架构师', '前端开发', '后端开发', '测试工程师']))
  })

  it('每个岗位都映射到已存在的引擎能力', () => {
    for (const preset of GROUP_ROLE_PRESETS) {
      expect(AGENTS[preset.agentKey], preset.role).toBeTruthy()
      expect(preset.capability.length).toBeGreaterThan(0)
    }
  })

  it('新建群聊默认使用产品研发协作群并拉入全部岗位', () => {
    expect(DEFAULT_GROUP_NAME).toBe('产品研发协作群')
    expect(defaultGroupMembers()).toHaveLength(GROUP_ROLE_PRESETS.length)
    expect(defaultGroupMembers().map((m) => m.role)).toEqual(GROUP_ROLE_PRESETS.map((p) => p.role))
  })
})
