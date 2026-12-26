import { describe, expect, it } from 'vitest'
import { buildAssistantDigest, parseMessageBlocks, plainSummaryText } from '@shared/message-digest'

const report = [
  '我会继续完成剩余工作。先确认这些文件的当前实际状态。',
  '现在读取关键文件，并补齐尚未接入的脚本。',
  '全仓静态检查通过，接下来补齐工程配置。',
  '## 一、本轮修复执行结果',
  '已完成凭据门禁与安全修复，共修改 **9 个文件**。',
  '- 已修复明文 API Key 入库问题',
  '- 补齐 `app:openPath` 白名单校验',
  '- 新增依赖扫描，尚未执行全量测试',
  '### 风险提示',
  '需要在合并前运行完整验证。',
  '## 二、验证命令',
  '```bash\nnpm run typecheck\nnpm test\nnpm run smoke\n```',
  '## 三、结论',
  '**本轮修复已落地，仍需完成验证后再发布。**',
  '- 实际修改 9 个文件，并新增一个门禁脚本',
  '- 已关闭两个遗留功能缺陷',
  '- 尚未运行 typecheck / test / smoke',
  '- 工作区变更尚未提交 git',
  '后续请按验证章节逐项确认。',
  '## 四、附录',
  '完整记录见工作目录。'
].join('\n\n')

describe('助手消息速览', () => {
  it('解析标题、段落与列表，保留顶层章节并忽略代码块内部', () => {
    const blocks = parseMessageBlocks(report)
    expect(blocks.some((block) => block.kind === 'heading' && block.text === '一、本轮修复执行结果')).toBe(true)
    expect(blocks.some((block) => block.kind === 'paragraph' && block.text.includes('npm run typecheck'))).toBe(false)
    expect(blocks.filter((block) => block.kind === 'heading')).toHaveLength(5)
  })

  it('短消息与普通问答保持原样，不显示速览', () => {
    expect(buildAssistantDigest('你好，有什么可以帮你？').mode).toBe('full')
    expect(buildAssistantDigest('**完成** — 已更新 3 个文件').mode).toBe('full')
    expect(buildAssistantDigest('').mode).toBe('full')
    const short = '## 小结果\n\n- 已完成'
    expect(buildAssistantDigest(short).mode).toBe('full')
  })

  it('报告型长消息展示结论摘要、最多 4 条要点和顶层目录，保留原文统计', () => {
    const digest = buildAssistantDigest(report)
    expect(digest.mode).toBe('done')
    expect(digest.brief).toBe('本轮修复已落地，仍需完成验证后再发布。')
    expect(digest.bullets).toEqual([
      '实际修改 9 个文件，并新增一个门禁脚本',
      '已关闭两个遗留功能缺陷',
      '尚未运行 typecheck / test / smoke',
      '工作区变更尚未提交 git'
    ])
    expect(digest.outline).toEqual(['一、本轮修复执行结果', '二、验证命令', '三、结论', '四、附录'])
    expect(digest.meta.chars).toBe(report.trim().length)
    expect(digest.meta.sections).toBe(4)
    expect(digest.meta.hiddenProgress).toBe(3)
    // 展示层只是摘要，原始内容保持不变并完整可用。
    expect(report).toContain('```bash')
    expect(report).toContain('后续请按验证章节逐项确认。')
    expect(digest.brief.length).toBeLessThan(report.length * 0.05)
  })

  it('没有「结论」章节时，用正文首段作摘要并提取要点，不让过程流水成为首屏主体', () => {
    const text = [
      '我先查证多个相关对象。',
      '现在读取文件。',
      '## 排查结果',
      '这不是你指的那个模型，而是两个不同的对象共用了一段名称。',
      '- 本地模型是配置中的自定义模型',
      '- 云端模型来自当前会话记录',
      '## 建议',
      '请补充更具体的标识后再确认。'
    ].join('\n\n')
    const digest = buildAssistantDigest(text)
    expect(digest.mode).toBe('done')
    expect(digest.brief).toBe('这不是你指的那个模型，而是两个不同的对象共用了一段名称。')
    expect(digest.bullets).toEqual(['本地模型是配置中的自定义模型', '云端模型来自当前会话记录'])
    expect(digest.outline).toEqual(['排查结果', '建议'])
    expect(digest.meta.hiddenProgress).toBe(2)
  })

  it('过程旁白型长消息没有标题时，取末段作摘要、末尾要点作列表', () => {
    const lines: string[] = []
    for (let i = 0; i < 12; i += 1) lines.push(`第 ${i + 1} 步：读取相关文件并核对当前状态，确认下一步的修改范围。`)
    lines.push('所有检查均已通过，现在可以开始提交。')
    lines.push('- 类型检查通过\n- 单元测试 10 项通过\n- 尚未提交 Git')
    const text = lines.join('\n\n')
    const digest = buildAssistantDigest(text)
    expect(digest.mode).toBe('done')
    expect(digest.brief).toBe('所有检查均已通过，现在可以开始提交。')
    expect(digest.bullets).toEqual(['类型检查通过', '单元测试 10 项通过', '尚未提交 Git'])
    expect(digest.outline).toEqual([])
    expect(digest.meta.hiddenProgress).toBe(12)
  })

  it('运行中的长过程只给最新一条进展，短内容维持普通流式正文', () => {
    const running = buildAssistantDigest(report, { running: true })
    expect(running.mode).toBe('running')
    expect(running.bullets).toEqual([])
    expect(running.outline).toEqual([])
    expect(running.brief.length).toBeGreaterThan(0)
    expect(running.brief.length).toBeLessThanOrEqual(141)
    expect(running.brief).not.toContain('实际修改 9 个文件')
    const longProgress = Array.from({ length: 12 }, (_, i) => `第 ${i + 1} 步，正在读取工程文件并梳理相关模块。`).join('\n\n') + '\n\n现在补齐剩余的校验逻辑。'
    expect(buildAssistantDigest(longProgress, { running: true }).brief).toBe('现在补齐剩余的校验逻辑。')
    expect(buildAssistantDigest('正在整理结果…', { running: true }).mode).toBe('full')
  })

  it('只有末尾自动追加的「修复补丁包」区块时，不把它当报告章节，只保留最新进展', () => {
    const chunks: string[] = []
    for (let i = 0; i < 20; i += 1) chunks.push(`第 ${i + 1} 步：正在核对相关文件的实际状态。`)
    chunks.push('核心实现与测试断言已彼此一致，已完成全部核实并准备收尾。')
    chunks.push('### 修复补丁包\n\n修复补丁包已生成：\n\n- 补丁目录：D:\\demo\\patch-20261222\n- 变更文件：code\\package.json（+1 / -0）')
    const digest = buildAssistantDigest(chunks.join('\n\n'))
    expect(digest.mode).toBe('done')
    expect(digest.brief).toBe('核心实现与测试断言已彼此一致，已完成全部核实并准备收尾。')
    expect(digest.bullets).toEqual([])
    expect(digest.outline).toEqual([])
    expect(digest.meta.sections).toBe(0)
    expect(digest.meta.hiddenProgress).toBe(20)
  })

  it('摘要文本清理 Markdown 标记、链接与过长句子', () => {
    expect(plainSummaryText('已完成 **修复**，见 [`报告`](https://example.com/report)')).toBe('已完成 修复，见 报告')
    expect(plainSummaryText('![示意图](a.png) 正常文本')).toBe('示意图 正常文本')
    const long = buildAssistantDigest('## 总结\n\n' + '这是一个很长的结论句子。'.repeat(30) + '\n\n' + Array.from({ length: 8 }, (_, i) => `- 说明 ${i + 1}`).join('\n'))
    expect(long.mode).toBe('done')
    expect(long.brief.length).toBeLessThanOrEqual(161)
    expect(long.brief.endsWith('…') || long.brief.endsWith('。')).toBe(true)
  })
})
