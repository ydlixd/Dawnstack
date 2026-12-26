import { AGENTS } from './agents'
import type { AgentKey } from './types'

export interface EnginePresetInfo {
  /** 模型所属厂商 / 引擎的模型路由 */
  provider: string
  /** 该引擎预置模型的使用方式与免费额度说明 */
  quotaNote: string
}

export interface PresetModelInfo extends EnginePresetInfo {
  /** Agent 清单中的完整模型标识（界面与历史记录使用的稳定 ID） */
  id: string
  /** 去掉引擎前缀后的模型名，用于界面展示 */
  label: string
  /** 实际传给引擎 CLI 的模型名（不同 CLI 对模型别名/前缀要求不同） */
  cliModel: string
  /** 是否为该引擎的推荐默认模型 */
  recommended: boolean
}

/** 部分模型的展示名与 CLI 实际接受的名称并不相同，集中维护展示名。 */
const PRESET_LABELS: Record<string, string> = {
  'claude/claude-opus-5-5': 'Claude Opus 5.5',
  'claude/claude-sonnet-5-5': 'Claude Sonnet 5.5',
  'claude/claude-haiku-5-5': 'Claude Haiku 5.5',
  'codex/gpt-6.3-astra': 'GPT-6.3 Astra',
  'codex/gpt-6.2-astra': 'GPT-6.2 Astra',
  'codex/gpt-6.2-sol': 'GPT-6.2 Sol',
  'gemini/gemini-4-carbon': 'Gemini 4 Carbon',
  'gemini/gemini-4-argon': 'Gemini 4 Argon',
  'gemini/gemini-3.6-flash': 'Gemini 3.6 Flash',
  'deepseek/deepseek-flash': 'DeepSeek-V4.1-Flash-1214',
  'deepseek/deepseek-v4-pro': 'DeepSeek-V4-Pro',
  'deepseek/deepseek-v4-flash': 'DeepSeek-V4-Flash',
  'kimi/kimi-for-coding': 'Kimi For Coding',
  'kimi/k3.1-pro': 'Kimi K3.1 Pro',
  'kimi/k3': 'Kimi K3',
  'grok/grok-4-latest': 'Grok 4.7（latest）',
  'grok/grok-4.7': 'Grok 4.7',
  'grok/grok-code-fast-1': 'Grok Code Fast 1',
  'minimax/MiniMax-M4': 'MiniMax-M4',
  'minimax/MiniMax-M3.1-Flash': 'MiniMax-M3.1-Flash',
  'minimax/MiniMax-M2.7': 'MiniMax-M2.7',
  'doubao/seed-2-2-preview': '豆包 2.2 Turbo',
  'doubao/seed-lite-7b': '豆包 2.1 Lite',
  'doubao/person-deepseek-v4-1-flash-261017': 'DeepSeek V4.1 Flash',
  'comate/ERNIE 5.5 Flash Preview': 'ERNIE 5.5 Flash Preview',
  'comate/GLM-5.4': 'GLM-5.4',
  'comate/Deepseek V4.1 Flash': 'Deepseek V4.1 Flash'
}

/**
 * 每个预置引擎对应的主流模型提供方。
 * 模型列表以 AGENTS[key].models 为准，界面上的「预置模型」说明由本表生成。
 */
export const ENGINE_PRESET_INFO: Record<AgentKey, EnginePresetInfo> = {
  deveco: { provider: '华为 DevEco Code · DeepSeek / 智谱', quotaNote: '使用本机 DevEco Code 已登录账号的套餐额度，免费额度以厂商当前政策为准' },
  kimi: { provider: '月之暗面 Kimi', quotaNote: '使用本机 Kimi Code 已登录账号的套餐额度，免费额度以厂商当前政策为准' },
  workbuddy: { provider: 'WorkBuddy 办公大模型', quotaNote: '使用 WorkBuddy 账户的套餐额度，免费额度以厂商当前政策为准' },
  hermes: { provider: 'Nous Research Hermes', quotaNote: '使用 Hermes 账户的套餐额度，免费额度以厂商当前政策为准' },
  deepseek: { provider: 'DeepSeek', quotaNote: '使用 DeepSeek 账户的套餐额度，免费额度以厂商当前政策为准' },
  opencode: { provider: 'OpenCode Zen', quotaNote: '使用本机 OpenCode 已配置账号的套餐额度；Zen 免费模型以站点当前列表为准' },
  claude: { provider: 'Anthropic Claude', quotaNote: '使用本机 Claude Code 已登录账号或所配置网关的套餐额度' },
  codex: { provider: 'OpenAI Codex', quotaNote: '使用本机 Codex 已登录账号的套餐额度；第三方网关使用其自身配置的模型' },
  gemini: { provider: 'Google Gemini', quotaNote: '使用本机 Gemini CLI 已登录账号或所配置网关的套餐额度' },
  copilot: { provider: 'GitHub Copilot', quotaNote: '使用 GitHub Copilot 账户的套餐额度，免费额度以厂商当前政策为准' },
  cursor: { provider: 'Cursor', quotaNote: '使用 Cursor 账户的套餐额度，免费额度以厂商当前政策为准' },
  grok: { provider: 'xAI Grok', quotaNote: '使用 xAI API Key 对应账号的套餐额度，免费额度以厂商当前政策为准' },
  aider: { provider: 'Aider · Claude / OpenAI / DeepSeek', quotaNote: '使用所配置模型提供方账号的套餐额度，按所选提供方计费' },
  qwen: { provider: '阿里云 Qwen Code', quotaNote: '使用本机 Qwen Code 已登录账号的套餐额度；OAuth 免费额度是否可用以官方当前政策为准' },
  doubao: { provider: '豆包大模型', quotaNote: '使用本机豆包 CLI 已登录账号的套餐额度，免费额度以厂商当前政策为准' },
  glm: { provider: '智谱 GLM', quotaNote: '使用智谱 GLM Coding Plan 的套餐额度，免费额度以厂商当前政策为准' },
  comate: { provider: '百度文心快码', quotaNote: '使用本机文心快码已登录账号的套餐额度，免费额度以厂商当前政策为准' },
  spark: { provider: '科大讯飞星火', quotaNote: '使用讯飞星火账户的套餐额度，免费额度以厂商当前政策为准' },
  hunyuan: { provider: '腾讯混元', quotaNote: '使用腾讯混元账户的套餐额度，免费额度以厂商当前政策为准' },
  minimax: { provider: 'MiniMax', quotaNote: '使用 MiniMax API Key 对应账号的套餐额度，免费额度以厂商当前政策为准' }
}

/**
 * 把历史会话/旧版本保存的预置模型 ID 归一化为当前清单里的 ID。
 * 旧版本曾把「引擎名/模型名」直接传给 CLI，升级后旧会话仍需能继续使用。
 */
export function canonicalPresetModel(agentKey: AgentKey, modelId: string): string {
  const manifest = (AGENTS as Record<string, (typeof AGENTS)[AgentKey] | undefined>)[agentKey]
  const raw = String(modelId || '').trim()
  if (!manifest || !raw) return raw
  if (manifest.models.includes(raw)) return raw
  if (raw.startsWith(`${agentKey}/`)) return manifest.defaultModel || raw
  return raw
}

/** 各引擎 CLI 实际接受的模型参数：多数要裸模型名，Claude 使用官方别名，OpenCode/DevEco 保留 provider/model。 */
export function cliModelFor(agentKey: AgentKey, modelId: string): string {
  const id = canonicalPresetModel(agentKey, modelId)
  const bare = id.startsWith(`${agentKey}/`) ? id.slice(agentKey.length + 1) : id
  if (agentKey === 'opencode' || agentKey === 'deveco') return id.includes('/') ? id : `${agentKey}/${bare}`
  if (agentKey === 'claude') {
    // Claude Code 在第三方网关/官方账号下都支持 opus / sonnet / haiku 别名；
    // 完整模型名会被原样发送给网关，在配置了自定义映射时会报“model may not exist”。
    const alias = /^claude-(opus|sonnet|haiku)(?:-|$)/.exec(bare)
    if (alias) return alias[1]
  }
  if (agentKey === 'aider' && bare === 'claude-sonnet-5-5') return 'sonnet'
  return bare
}

/** 列出某个引擎的全部预置模型（带厂商与免费额度说明）。 */
export function presetModelsFor(agentKey: AgentKey): PresetModelInfo[] {
  const manifest = (AGENTS as Record<string, (typeof AGENTS)[AgentKey] | undefined>)[agentKey]
  if (!manifest) return []
  const info = ENGINE_PRESET_INFO[agentKey]
  return manifest.models.map((id) => ({
    id,
    label: PRESET_LABELS[id] || (id.includes('/') ? id.slice(id.indexOf('/') + 1) : id),
    cliModel: cliModelFor(agentKey, id),
    recommended: id === manifest.defaultModel,
    provider: info?.provider || manifest.name,
    quotaNote: info?.quotaNote || '使用该引擎账户的可用额度，额度内直接可用'
  }))
}

/** 解析一个模型标识是否属于该引擎的预置模型，并返回展示信息。 */
export function resolvePresetModel(agentKey: AgentKey, modelId: string): PresetModelInfo | null {
  const id = canonicalPresetModel(agentKey, modelId)
  return presetModelsFor(agentKey).find((m) => m.id === id) || null
}
