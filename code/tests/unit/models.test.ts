import { describe, expect, it } from 'vitest'
import { AGENT_KEYS, AGENTS } from '@shared/agents'
import { ENGINE_PRESET_INFO, presetModelsFor, resolvePresetModel } from '@shared/model-presets'
import { customModelsForAgent, isCustomModelEnabled, resolveNewSessionModel } from '@shared/models'
import type { CustomModelConfig } from '@shared/types'

const ark: CustomModelConfig = {
  id: 'cm_ark',
  name: '示例模型',
  modelId: 'ep-ark',
  baseUrl: 'https://example.com/v1',
  apiKey: '',
  agentKeys: [],
  createdAt: 1
}

describe('新建会话默认模型', () => {
  it('每个引擎优先使用自己预置的推荐主流模型，不被全局自定义模型覆盖', () => {
    expect(resolveNewSessionModel({ newSessionModel: '', customModels: [ark] }, 'deveco')).toBe(
      AGENTS.deveco.defaultModel
    )
    expect(resolveNewSessionModel({ newSessionModel: 'ep-ark', customModels: [ark] }, 'qwen')).toBe(AGENTS.qwen.defaultModel)
    expect(resolveNewSessionModel({ newSessionModel: '', customModels: [] }, 'deveco')).toBe(AGENTS.deveco.defaultModel)
  })

  it('只对指定 Agent 生效的自定义模型不会替换其他引擎的自带预置模型', () => {
    const scoped = { ...ark, agentKeys: ['opencode' as const] }
    expect(resolveNewSessionModel({ newSessionModel: '', customModels: [scoped] }, 'deveco')).toBe(AGENTS.deveco.defaultModel)
    expect(resolveNewSessionModel({ newSessionModel: '', customModels: [scoped] }, 'opencode')).toBe(AGENTS.opencode.defaultModel)
  })

  it('在「模型」页为某个引擎保存自定义默认模型后，该引擎才使用它', () => {
    expect(
      resolveNewSessionModel({ newSessionModel: '', customModels: [ark], engineDefaultModels: { qwen: 'ep-ark' } }, 'qwen')
    ).toBe('ep-ark')
    expect(
      resolveNewSessionModel({ newSessionModel: '', customModels: [ark], engineDefaultModels: { qwen: 'ep-ark' } }, 'deveco')
    ).toBe(AGENTS.deveco.defaultModel)
  })

  it('无效的引擎默认模型会被忽略并回退到引擎推荐模型', () => {
    expect(
      resolveNewSessionModel({ newSessionModel: '', customModels: [ark], engineDefaultModels: { kimi: 'not-exist' } }, 'kimi')
    ).toBe(AGENTS.kimi.defaultModel)
  })
})

describe('引擎预置模型清单', () => {
  it('20 个预置引擎都配置了对应的主流模型与提供方说明', () => {
    expect(AGENT_KEYS).toHaveLength(20)
    for (const key of AGENT_KEYS) {
      const presets = presetModelsFor(key)
      expect(presets.length, key).toBeGreaterThan(0)
      expect(ENGINE_PRESET_INFO[key].provider, key).toBeTruthy()
      expect(ENGINE_PRESET_INFO[key].quotaNote, key).toContain('额度')
      expect(presets.some((p) => p.recommended && p.id === AGENTS[key].defaultModel), key).toBe(true)
      for (const preset of presets) {
        expect(preset.label.length, key).toBeGreaterThan(0)
        expect(preset.provider).toBeTruthy()
        expect(resolvePresetModel(key, preset.id)?.recommended).toBe(preset.recommended)
      }
    }
  })
})

describe('自定义大模型启用状态与所属引擎', () => {
  const qwenScoped: CustomModelConfig = { ...ark, id: 'cm_qwen', name: '通义千问', modelId: 'qwen-plus', agentKeys: ['deveco', 'qwen'] }
  const disabled = { ...ark, id: 'cm_off', name: '已停用模型', modelId: 'off-model', enabled: false }

  it('缺少 enabled 字段的旧配置视为启用，显式 false 视为停用', () => {
    expect(isCustomModelEnabled(ark)).toBe(true)
    expect(isCustomModelEnabled({ enabled: true })).toBe(true)
    expect(isCustomModelEnabled({ enabled: false })).toBe(false)
  })

  it('按所属引擎（可多选）筛选，并过滤停用模型', () => {
    const list: CustomModelConfig[] = [qwenScoped, disabled, ark]
    expect(customModelsForAgent(list, 'qwen').map((c) => c.id)).toEqual(['cm_qwen', 'cm_ark'])
    expect(customModelsForAgent(list, 'claude').map((c) => c.id)).toEqual(['cm_ark'])
    expect(customModelsForAgent(list, 'kimi').map((c) => c.id)).toEqual(['cm_ark'])
  })

  it('某引擎默认指向已停用或不再属于该引擎的模型时，回退到引擎推荐默认', () => {
    const settings = {
      newSessionModel: '',
      customModels: [qwenScoped, disabled],
      engineDefaultModels: { qwen: 'off-model', kimi: 'qwen-plus' }
    }
    expect(resolveNewSessionModel(settings, 'qwen')).toBe(AGENTS.qwen.defaultModel)
    expect(resolveNewSessionModel(settings, 'kimi')).toBe(AGENTS.kimi.defaultModel)
  })

  it('仍可显式将属于该引擎的已启用自定义模型设为默认', () => {
    const settings = { newSessionModel: '', customModels: [qwenScoped, disabled], engineDefaultModels: { qwen: 'qwen-plus' } }
    expect(resolveNewSessionModel(settings, 'qwen')).toBe('qwen-plus')
  })
})
