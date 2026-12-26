import { describe, expect, it } from 'vitest'
import { AGENTS } from '@shared/agents'
import { defaultGroupMembers } from '@shared/group-roles'
import { groupMemberMentionNames, selectGroupResponders } from '@shared/group-mentions'

const members = defaultGroupMembers()
const designer = members.find((m) => m.role === '产品设计')!
const architect = members.find((m) => m.role === '架构师')!

describe('引擎群聊 · @ 指定下一轮回答者', () => {
  it('未 @ 时由全体成员按群内顺序回答', () => {
    expect(selectGroupResponders(members, '请评审这版登录页')).toEqual(members)
    expect(selectGroupResponders(members, '')).toEqual(members)
  })

  it('@ 岗位名称时只保留指定成员，并支持多个 @ 与 @ 后空格', () => {
    expect(selectGroupResponders(members, '@产品设计 请只评审文案')).toEqual([designer])
    expect(selectGroupResponders(members, '请 @架构师 和 @ 产品设计 一起看')).toEqual([designer, architect])
    expect(selectGroupResponders(members, '请 @架构师 看看')).toEqual([architect])
  })

  it('@ 引擎名称（大小写不敏感、全角 ＠）同样可以指定回答者', () => {
    const engineName = AGENTS[designer.agentKey].name
    expect(groupMemberMentionNames(designer)).toContain(engineName)
    expect(selectGroupResponders(members, `＠${engineName} 先回答`)).toEqual([designer])
    expect(selectGroupResponders(members, `@${engineName.toUpperCase()} 先回答`)).toEqual([designer])
  })

  it('@ 不存在的成员时回退为全员回答，名称前缀不会误命中', () => {
    expect(selectGroupResponders(members, '@不存在的岗位 请回答')).toEqual(members)
    expect(selectGroupResponders(members, '@产品设计师 请回答')).toEqual(members)
  })
})
