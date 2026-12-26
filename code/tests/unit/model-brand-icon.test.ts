import { describe, expect, it } from 'vitest'
import { MODEL_BRAND_LABELS, resolveModelBrand } from '@shared/model-brand'

const model = (name: string, modelId: string, baseUrl = 'https://api.example.com/v1') => ({ name, modelId, baseUrl })

describe('自定义模型官方标准图标映射', () => {
  it('按模型品牌识别 OpenAI / Claude / DeepSeek / Gemini / Qwen / Kimi / 豆包等标识', () => {
    expect(resolveModelBrand(model('gpt-6.3-astra', 'gpt-6.3-astra', 'https://apidock.ai/v1/chat/completions')).key).toBe('openai')
    expect(resolveModelBrand(model('claude-opus-5-5', 'claude-opus-5-5')).key).toBe('claude')
    expect(resolveModelBrand(model('deepseek-v4-1-flash-261214', 'deepseek-v4-1-flash-261214')).key).toBe('deepseek')
    expect(resolveModelBrand(model('Gemini 4 Carbon', 'gemini/gemini-4-carbon')).key).toBe('gemini')
    expect(resolveModelBrand(model('通义千问', 'qwen3.7-max')).key).toBe('qwen')
    expect(resolveModelBrand(model('kimi-k3', 'kimi-k3')).key).toBe('kimi')
    expect(resolveModelBrand(model('豆包大模型', 'doubao-seed-2-0-pro')).key).toBe('doubao')
    expect(resolveModelBrand(model('火山方舟 Ark', 'ep-20261216160224-fpd9g', 'https://ark.cn-beijing.volces.com/api/v3')).key).toBe('volcengine')
    expect(resolveModelBrand(model('GLM-5.4', 'glm-5.4')).key).toBe('zhipu')
  })

  it('未知品牌回退到通用模型图标（generic，不使用首字母）', () => {
    const brand = resolveModelBrand(model('我的私有模型', 'my-private-model', 'https://internal.example/v1'))
    expect(brand.key).toBe('generic')
    expect(brand.label).toBe('自定义大模型')
    expect(Object.keys(MODEL_BRAND_LABELS)).not.toContain('generic')
  })
})
