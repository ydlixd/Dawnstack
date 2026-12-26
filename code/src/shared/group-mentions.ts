import type { GroupChatMember } from './types'
import { AGENTS } from './agents'

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 该成员可被 @ 的名称：岗位名称与引擎名称（大小写不敏感，@ 后允许有空格）。 */
export function groupMemberMentionNames(member: GroupChatMember): string[] {
  const names = [member.role, AGENTS[member.agentKey]?.name || '']
    .map((name) => String(name || '').trim())
    .filter(Boolean)
  return Array.from(new Set(names))
}

/**
 * 根据消息中的 @ 提及筛选下一轮回答者：
 * - 命中任意成员的岗位 / 引擎名称时，仅按群内顺序由这些成员回答；
 * - 没有命中时回退为全体成员（与未 @ 时一致）；
 * - 输入中「@产品设计」「@ 产品设计」以及全角「＠」都能识别。
 */
export function selectGroupResponders<T extends GroupChatMember>(members: T[], text: string): T[] {
  const message = String(text || '')
  if (!/[＠@]/.test(message)) return members
  const matched = members.filter((member) =>
    groupMemberMentionNames(member).some((name) =>
      // 提及名称后不能紧跟中英文、数字或下划线，避免 @产品设计 误命中「产品设计师」。
      new RegExp(`[＠@]\\s*${escapeRegExp(name)}(?![A-Za-z0-9_\\u3400-\\u9fff])`, 'i').test(message)
    )
  )
  return matched.length > 0 ? matched : members
}
