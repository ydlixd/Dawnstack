import { describe, expect, it } from 'vitest'
import {
  buildProcessEntries,
  parseToolDetail,
  reasoningSummary,
  summarizeToolArgs,
  toolDisplayName,
  toolNameFromStep
} from '@shared/execution-process'
import { CHINESE_RESPONSE_PROMPT, modePromptPrefix, modeSystemPrompt, RUN_MODES } from '@shared/modes'
import type { ProcessStep } from '@shared/types'

function step(partial: Partial<ProcessStep>): ProcessStep {
  return { id: 's', seq: 1, type: 'think', title: '深度思考', detail: '', durationMs: 0, ok: true, ...partial }
}

describe('会话执行过程展示模型（参照 DeepSeek Harness）', () => {
  it('连续思考分片合并成一个思考块，保留完整正文并累加时长', () => {
    const entries = buildProcessEntries([
      step({ id: 't1', detail: '第一段思考', durationMs: 1000 }),
      step({ id: 't2', detail: '第二段思考', durationMs: 2000 }),
      step({ id: 'tool1', type: 'tool', title: '工具调用 · search_code', detail: '参数：{"query":"auth"}', durationMs: 0 }),
      step({ id: 't3', detail: '工具后的思考', durationMs: 3000 })
    ])
    expect(entries.map((e) => e.kind)).toEqual(['reasoning', 'tool', 'reasoning'])
    expect(entries[0]).toMatchObject({ kind: 'reasoning', text: '第一段思考\n\n第二段思考', durationMs: 3000, count: 2 })
    expect(entries[1]).toMatchObject({
      kind: 'tool',
      name: 'search_code',
      title: '搜索代码',
      argsPretty: '{\n  "query": "auth"\n}',
      hasResult: false,
      ok: true
    })
  })

  it('工具步骤解析参数与结果，中文标题与单行摘要适合折叠展示', () => {
    const detail = '参数：{"query":"provenance","path":"src"}\n结果：找到 3 个文件\n第二行结果'
    expect(parseToolDetail(detail)).toEqual({
      argsRaw: '{"query":"provenance","path":"src"}',
      result: '找到 3 个文件\n第二行结果',
      hasResult: true
    })
    expect(toolNameFromStep({ title: '工具调用 · search_code' })).toBe('search_code')
    expect(toolDisplayName('search_code')).toBe('搜索代码')
    expect(toolDisplayName('WorkspaceRead')).toBe('读取工作区')
    expect(toolDisplayName('FileWrite')).toBe('写入文件')
    expect(toolDisplayName('custom_tool_xyz')).toBe('custom_tool_xyz')
    expect(summarizeToolArgs('search_code', '{"query":"provenance","path":"src"}')).toBe('provenance')
    expect(summarizeToolArgs('read_file', '{"file_path":"docs/README.md"}')).toBe('docs/README.md')
    expect(summarizeToolArgs('bash', '{"command":"npm test"}')).toBe('npm test')
    expect(summarizeToolArgs('custom', 'not-json\n  raw')).toBe('not-json raw')
    expect(summarizeToolArgs('GitLog', '{ repo:"dawnstack", since:"2026-12-14", format:"hash/time/subject/stat" }')).toBe('dawnstack')
    expect(summarizeToolArgs('FileWrite', '{ action: "edit", scope: "workspace" }')).toBe('edit')
    expect(summarizeToolArgs('WorkspaceRead', '{ path: "./src" }')).toBe('./src')
    expect(reasoningSummary('**标题**：\n\n这里是正文')).toBe('标题：')
  })

  it('工具出错时仍保留错误结果，未知工具不会丢失原始名称', () => {
    const entries = buildProcessEntries([
      step({
        id: 'tool1',
        type: 'tool',
        title: '工具调用 · custom_tool_xyz',
        detail: '参数：{"x":1}\n结果：权限不足',
        ok: false,
        durationMs: 50
      })
    ])
    expect(entries[0]).toMatchObject({
      kind: 'tool',
      name: 'custom_tool_xyz',
      title: 'custom_tool_xyz',
      hasResult: true,
      ok: false,
      result: '权限不足'
    })
  })
})

describe('默认中文语言约束', () => {
  it('四种模式都明确要求默认使用简体中文，且仍保留原模式能力约束', () => {
    expect(CHINESE_RESPONSE_PROMPT).toContain('简体中文')
    expect(CHINESE_RESPONSE_PROMPT).toContain('除非用户')
    for (const mode of RUN_MODES) {
      expect(modePromptPrefix(mode.key)).toContain(CHINESE_RESPONSE_PROMPT)
      expect(modePromptPrefix(mode.key)).toContain(mode.promptPrefix)
      expect(modeSystemPrompt(mode.key)).toContain(CHINESE_RESPONSE_PROMPT)
      expect(modeSystemPrompt(mode.key)).toContain(mode.systemPrompt)
    }
  })
})
