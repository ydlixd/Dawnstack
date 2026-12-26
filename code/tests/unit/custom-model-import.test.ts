import { describe, expect, it } from 'vitest'
import { parseImportEntries } from '@shared/custom-model-import'
import type { CustomModelConfig } from '@shared/types'

const existing: CustomModelConfig = {
  id: 'cm_existing',
  name: '已有模型',
  modelId: 'gpt-6.3-astra',
  baseUrl: 'https://apidock.ai/v1/chat/completions',
  apiKey: 'enc:secret',
  agentKeys: ['codex', 'claude'],
  createdAt: 1,
  enabled: true
}

describe('自定义模型批量导入解析', () => {
  it('支持 JSON 数组：补默认协议 / 启用状态 / 所属引擎，并标记与已有模型的重复项', () => {
    const text = JSON.stringify([
      { name: '新模型', modelId: 'new-model', baseUrl: 'https://api.example.com/v1/', agentKeys: ['codex', 'claude', 'codex'], inputPricePerM: 2, outputPricePerM: 8, apiKey: 'sk-new' },
      { name: '重复模型', modelId: 'gpt-6.3-astra', baseUrl: 'https://apidock.ai/v1/chat/completions/', enabled: false },
      { name: '同 ID 不同地址', modelId: 'gpt-6.3-astra', baseUrl: 'https://other.example.com/v1' }
    ])
    const { entries, error } = parseImportEntries(text, [existing])
    expect(error).toBeUndefined()
    expect(entries).toHaveLength(3)
    expect(entries[0].error).toBeUndefined()
    expect(entries[0].data).toMatchObject({
      name: '新模型',
      modelId: 'new-model',
      baseUrl: 'https://api.example.com/v1',
      protocol: 'openai',
      enabled: true,
      agentKeys: ['codex', 'claude'],
      apiKey: 'sk-new',
      inputPricePerM: 2,
      outputPricePerM: 8
    })
    expect(entries[0].duplicateOf).toBeUndefined()
    expect(entries[1].duplicateOf).toBe('已有模型')
    expect(entries[1].data?.enabled).toBe(false)
    expect(entries[2].duplicateOf).toBeUndefined()
  })

  it('支持包含 customModels / models 数组的对象，也接受空所属引擎表示全部引擎', () => {
    const custom = parseImportEntries(JSON.stringify({ customModels: [{ name: 'A', modelId: 'a', baseUrl: 'https://a.test/v1', agentKeys: [], enabled: false }] }), [])
    expect(custom.entries[0].data?.agentKeys).toEqual([])
    expect(custom.entries[0].data?.enabled).toBe(false)
    const models = parseImportEntries(JSON.stringify({ models: [{ name: 'B', modelId: 'b', baseUrl: 'http://localhost:11434', protocol: 'ollama' }] }), [])
    expect(models.entries[0].data?.protocol).toBe('ollama')
    expect(models.entries[0].data?.agentKeys).toEqual([])
  })

  it('逐条报告缺少字段、非法 URL、未知协议、未知引擎、非法价格与文件内重复', () => {
    const text = JSON.stringify([
      { name: '', modelId: 'a', baseUrl: 'https://a.test/v1' },
      { name: 'bad-url', modelId: 'b', baseUrl: 'ftp://example.com' },
      { name: 'bad-proto', modelId: 'c', baseUrl: 'https://c.test/v1', protocol: 'unknown' },
      { name: 'bad-agent', modelId: 'd', baseUrl: 'https://d.test/v1', agentKeys: ['codex', 'no-such-engine'] },
      { name: 'bad-price', modelId: 'e', baseUrl: 'https://e.test/v1', inputPricePerM: -1 },
      { name: 'ok', modelId: 'same', baseUrl: 'https://same.test/v1' },
      { name: 'dup', modelId: 'same', baseUrl: 'https://same.test/v1' }
    ])
    const { entries } = parseImportEntries(text, [])
    expect(entries).toHaveLength(7)
    expect(entries[0].error).toContain('缺少必填字段')
    expect(entries[1].error).toContain('http')
    expect(entries[2].error).toContain('协议')
    expect(entries[3].error).toContain('未知标识')
    expect(entries[4].error).toContain('输入单价')
    expect(entries[5].error).toBeUndefined()
    expect(entries[6].error).toContain('文件内重复')
  })

  it('无效的 JSON 或缺失模型数组时给出整体错误', () => {
    expect(parseImportEntries('', [])).toMatchObject({ entries: [] })
    expect(parseImportEntries('{bad json', []).error).toContain('JSON 解析失败')
    expect(parseImportEntries('{"foo":[]}', []).error).toContain('没有找到模型数组')
    expect(parseImportEntries('[]', []).error).toContain('没有可导入')
  })
})
