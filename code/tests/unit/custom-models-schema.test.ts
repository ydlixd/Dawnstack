import { describe, expect, it } from 'vitest'
import { MAX_CUSTOM_MODELS, customModelsPatchSchema } from '@main/ipc/custom-models-schema'

function models(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: `cm_${i}`,
    name: `model-${i}`,
    modelId: `model-${i}`,
    baseUrl: 'https://example.com/v1',
    apiKey: 'enc:test',
    agentKeys: [],
    protocol: 'openai'
  }))
}

describe('设置保存：自定义大模型数量校验', () => {
  it('允许一次保存超过 20 个自定义模型（如整组厂商预设）', () => {
    // 实际场景：APIDOCK 的 GPT / Claude 系列 17 个 + 火山方舟 DeepSeek 系列 4 个 + 原有接入点
    expect(models(22).length).toBeGreaterThan(20)
    expect(() => customModelsPatchSchema.parse(models(22))).not.toThrow()
  })

  it('上限提高到 100，超过上限仍会被拒绝', () => {
    expect(MAX_CUSTOM_MODELS).toBe(100)
    expect(customModelsPatchSchema.parse(models(MAX_CUSTOM_MODELS))).toHaveLength(MAX_CUSTOM_MODELS)
    expect(() => customModelsPatchSchema.parse(models(MAX_CUSTOM_MODELS + 1))).toThrow()
  })

  it('单条模型字段不合法时仍然拒绝', () => {
    const bad = models(1) as Array<Record<string, unknown>>
    bad[0].modelId = ''
    expect(() => customModelsPatchSchema.parse(bad)).toThrow()
  })

  it('支持 enabled 启停字段与多选 agentKeys', () => {
    const parsed = customModelsPatchSchema.parse([{ ...models(1)[0], enabled: false, agentKeys: ['codex', 'claude'] }])
    expect(parsed[0].enabled).toBe(false)
    expect(parsed[0].agentKeys).toEqual(['codex', 'claude'])
  })
})
