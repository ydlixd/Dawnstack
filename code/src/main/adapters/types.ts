import type { AgentEvent } from '@shared/events'
import type { RunModeKey } from '@shared/modes'
import type { AgentManifest, AgentKey, AttachmentRef, CustomModelConfig } from '@shared/types'

export interface DetectResult {
  online: boolean
  path?: string
  version?: string
  reason?: string
  hint?: string
  simulated?: boolean
  checkedAt?: number
}

export interface StartRequest {
  runId: string
  prompt: string
  model: string
  mode: string
  cwd?: string
  attachments?: AttachmentRef[]
  history?: { role: 'user' | 'assistant'; content: string }[]
  engineSessionId?: string
  /** 是否是必须真正修改源码的实现任务（启用充足的轮次预算与早期施工提醒）。 */
  requiresEdit?: boolean
  /** 覆盖本次运行的最大工具轮次；缺省为普通任务 48 轮、实现任务 240 轮。 */
  maxToolRounds?: number
}

export interface BuiltCommand {
  cmd: string
  args: string[]
  /** 某些 CLI 只接受把提示词放在参数里（如 -p <prompt> / --query <prompt>），此时不再写 stdin。 */
  promptInArgs?: boolean
}

export interface AgentRun {
  runId: string
  events: AsyncIterable<AgentEvent>
  stop: () => Promise<void>
}

/** 一次工具调用的权限提升申请：仅在本次调用生效，不改变会话的权限模式。 */
export interface ToolApprovalRequest {
  tool: string
  subject: 'operation'
  currentMode: RunModeKey
  requestedMode: RunModeKey
  justification: string
}

export type ToolApprovalHandler = (request: ToolApprovalRequest) => Promise<boolean>

export interface AgentAdapter {
  readonly manifest: AgentManifest
  detect(): Promise<DetectResult>
  start(req: StartRequest): Promise<AgentRun>
  stop(runId: string): Promise<void>
}

export interface AdapterEnv {
  /** 是否允许在未检测到 CLI 时使用模拟引擎（开发演示） */
  demoMode: boolean
  /** 测试用：强制全部 Agent 以模拟引擎在线 */
  forceSimulate?: boolean
  customPath?: string
  /** 模拟模式下的时间缩放（1 = 正常速度；0.2 = 5 倍速） */
  simulateSpeed?: number
  /** 解析请求模型是否命中用户配置的自定义大模型 */
  resolveCustomModel?: (agentKey: AgentKey, model: string) => CustomModelConfig | undefined
  /** 本地工具申请更高权限时向用户确认；未提供或拒绝时操作不执行。 */
  requestApproval?: ToolApprovalHandler
}

export type AdapterFactory = (key: AgentKey) => AgentAdapter
