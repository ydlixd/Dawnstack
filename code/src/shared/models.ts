import { AGENTS } from './agents'
import type { AgentKey, CustomModelConfig, Settings } from './types'

export const DEFAULT_NOTIFY_WIDTH = 252
export const DEFAULT_NOTIFY_HEIGHT = 190
/** 单个用户可保存的自定义大模型上限（设置保存时由 IPC 层校验）。 */
export const MAX_CUSTOM_MODELS = 100

/** 缺省 enabled 视为启用，兼容旧版本保存的配置（当时没有该字段）。 */
export function isCustomModelEnabled(model: Pick<CustomModelConfig, 'enabled'>): boolean {
  return model.enabled !== false
}

/**
 * 返回某个引擎可用的自定义模型。
 * - 只返回已启用的模型（停用的模型不会出现在会话与编排的模型选择器中）；
 * - 空 agentKeys 表示「全部引擎可用」，否则只有列出的多个引擎可用。
 */
export function customModelsForAgent(
  customModels: readonly CustomModelConfig[] | undefined,
  agentKey: AgentKey
): CustomModelConfig[] {
  return (customModels || []).filter(
    (c) => isCustomModelEnabled(c) && (c.agentKeys.length === 0 || c.agentKeys.includes(agentKey))
  )
}

/**
 * 解析新建会话应使用的模型。
 * 优先使用用户在「模型」页为引擎单独保存的默认模型（可以是预置模型或自定义大模型）；
 * 未单独配置时，每个引擎使用自己的预置主流大模型；仅没有预置模型的兼容引擎才回退全局自定义模型。
 */
export function resolveNewSessionModel(
  settings: Pick<Settings, 'newSessionModel' | 'customModels'> & Partial<Pick<Settings, 'engineDefaultModels'>>,
  agentKey: AgentKey
): string {
  const manifest = AGENTS[agentKey]
  if (!manifest) return ''
  const applicable = customModelsForAgent(settings.customModels, agentKey)
  const allowed = new Set([...manifest.models, ...applicable.map((c) => c.modelId)])
  const engineDefault = String(settings.engineDefaultModels?.[agentKey] || '').trim()
  if (engineDefault && allowed.has(engineDefault)) return engineDefault
  if (manifest.defaultModel && manifest.models.includes(manifest.defaultModel)) return manifest.defaultModel
  const explicit = (settings.newSessionModel || '').trim()
  if (explicit) {
    if (applicable.some((c) => c.modelId === explicit)) return explicit
    if (manifest.models.includes(explicit)) return explicit
  }
  if (applicable.length > 0) return applicable[0].modelId
  return manifest.defaultModel
}
