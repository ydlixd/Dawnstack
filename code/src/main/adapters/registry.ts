import { AGENT_KEYS } from '@shared/agents'
import type { AgentKey, AgentStatus, CustomModelConfig } from '@shared/types'
import { ADAPTER_CLASSES } from './providers'
import type { AgentAdapter, AdapterEnv, ToolApprovalHandler } from './types'

export interface RegistryOptions {
  demoMode: boolean
  forceSimulate?: boolean
  customPaths?: Partial<Record<AgentKey, string>>
  simulateSpeed?: number
  onStatusChange?: (status: AgentStatus) => void
  getCustomModels?: () => CustomModelConfig[]
  requestApproval?: ToolApprovalHandler
}

export class AdapterRegistry {
  private readonly adapters = new Map<AgentKey, AgentAdapter>()
  private statuses = new Map<AgentKey, AgentStatus>()
  private timer: NodeJS.Timeout | null = null

  constructor(private options: RegistryOptions) {
    this.createAdapters()
  }

  private createAdapters(): void {
    for (const key of AGENT_KEYS) {
      const Cls = ADAPTER_CLASSES[key]
      const env: AdapterEnv = {
        demoMode: this.options.demoMode,
        forceSimulate: this.options.forceSimulate,
        customPath: this.options.customPaths?.[key],
        simulateSpeed: this.options.simulateSpeed,
        requestApproval: this.options.requestApproval,
        resolveCustomModel: (agentKey, model) =>
          this.options.getCustomModels?.().find(
            (c) => (c.agentKeys.length === 0 || c.agentKeys.includes(agentKey)) && c.modelId === model
          )
      }
      this.adapters.set(key, new Cls(env))
    }
  }

  get(key: AgentKey): AgentAdapter {
    const a = this.adapters.get(key)
    if (!a) throw new Error(`Unknown agent: ${key}`)
    return a
  }

  list(): AgentAdapter[] {
    return AGENT_KEYS.map((k) => this.get(k))
  }

  getStatus(key: AgentKey): AgentStatus {
    return this.statuses.get(key) ?? { key, online: false, reason: 'NOT_DETECTED', checkedAt: 0 }
  }

  getAllStatuses(): AgentStatus[] {
    return AGENT_KEYS.map((k) => this.getStatus(k))
  }

  /** 检测全部或指定 Agent；状态变化时回调 */
  async healthCheck(keys?: AgentKey[]): Promise<AgentStatus[]> {
    const targets = keys && keys.length ? keys : AGENT_KEYS
    const result: AgentStatus[] = []
    await Promise.all(
      targets.map(async (key) => {
        const adapter = this.get(key)
        const prev = this.statuses.get(key)
        const det = await Promise.race([
          adapter.detect(),
          new Promise<{ online: false; reason: string }>((resolve) => setTimeout(() => resolve({ online: false, reason: 'DETECT_TIMEOUT' }), 3000))
        ])
        const next: AgentStatus = { key, checkedAt: Date.now(), ...det }
        const changed = !prev || prev.online !== next.online || prev.simulated !== next.simulated || prev.path !== next.path || prev.version !== next.version
        this.statuses.set(key, next)
        if (changed) this.options.onStatusChange?.(next)
        result.push(next)
      })
    )
    return result
  }

  startPeriodicCheck(intervalMs = 30000): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      void this.healthCheck()
    }, intervalMs)
    this.timer.unref?.()
  }

  stopPeriodicCheck(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** 设置变更（演示模式/自定义路径）后重建适配器并重新检测 */
  async reconfigure(options: { demoMode?: boolean; customPaths?: Partial<Record<AgentKey, string>> }): Promise<AgentStatus[]> {
    if (options.demoMode !== undefined) this.options.demoMode = options.demoMode
    if (options.customPaths !== undefined) this.options.customPaths = options.customPaths
    this.createAdapters()
    this.statuses.clear()
    return this.healthCheck()
  }
}
