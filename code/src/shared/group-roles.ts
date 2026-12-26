import type { AgentKey } from './types'

export interface GroupRolePreset {
  role: string
  agentKey: AgentKey
  capability: string
}

/**
 * 产品研发岗位预置：按引擎能力为每个岗位推荐默认引擎。
 * 新建群聊时默认把这些岗位全部拉入群聊，用户可增删岗位或调整岗位对应的引擎。
 */
export const GROUP_ROLE_PRESETS: GroupRolePreset[] = [
  { role: '产品经理', agentKey: 'claude', capability: '长上下文 · 方案规划与需求收束' },
  { role: '产品设计', agentKey: 'gemini', capability: '体验设计 · 交互与视觉评审' },
  { role: '需求分析', agentKey: 'deepseek', capability: '深度推理 · 需求拆解与验收标准' },
  { role: '项目经理', agentKey: 'workbuddy', capability: '办公协作 · 计划、进度与纪要' },
  { role: '架构师', agentKey: 'codex', capability: '工程架构 · 技术选型与代码评审' },
  { role: '前端开发', agentKey: 'opencode', capability: '开源编程 · 多模型前端实现' },
  { role: '后端开发', agentKey: 'deveco', capability: '全栈开发 · 接口、服务与数据' },
  { role: '测试工程师', agentKey: 'kimi', capability: '长上下文 · 用例设计与回归验证' },
  { role: '数据分析', agentKey: 'qwen', capability: '数据理解 · 指标分析与 SQL' },
  { role: '技术文档', agentKey: 'glm', capability: '文档结构化 · 说明与知识沉淀' },
  { role: 'UI/UX设计', agentKey: 'minimax', capability: '创意表达 · 界面文案与视觉细化' },
  { role: '运维发布', agentKey: 'copilot', capability: '工程脚本 · 构建、发布与运维检查' }
]

export const DEFAULT_GROUP_NAME = '产品研发协作群'
export const MAX_GROUP_MEMBERS = GROUP_ROLE_PRESETS.length

export function defaultGroupMembers(): { role: string; agentKey: AgentKey }[] {
  return GROUP_ROLE_PRESETS.map((p) => ({ role: p.role, agentKey: p.agentKey }))
}

export function groupRolePreset(role: string): GroupRolePreset | undefined {
  return GROUP_ROLE_PRESETS.find((p) => p.role === role)
}
