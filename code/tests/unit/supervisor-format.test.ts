import { describe, expect, it } from 'vitest'
import { formatSupervisorPlanMarkdown, tryFormatSupervisorJson } from '@shared/supervisor-format'

describe('主管拆解计划可读格式', () => {
  const plan = {
    summary: '拆解为分析与评审',
    tasks: [
      { id: 't1', name: '需求分析', agentKey: 'opencode' as const, mode: 'default', prompt: '分析需求', parallelGroup: '并行分析', timeoutSec: 120 },
      { id: 't2', name: '方案评审', agentKey: 'deveco' as const, mode: 'readonly', prompt: '评审方案' }
    ]
  }

  it('将计划对象转换为标准 Markdown 文档', () => {
    const md = formatSupervisorPlanMarkdown(plan)
    expect(md).toContain('## 主管拆解计划')
    expect(md).toContain('| 序号 | 子任务 | 执行智能体 | 运行模式 | 并行分组 |')
    expect(md).toContain('需求分析')
    expect(md).toContain('OpenCode')
    expect(md).toContain('并行分析')
    expect(md).toContain('#### 2. 方案评审')
    expect(md).toContain('最终汇总定稿')
  })

  it('渲染层自动识别历史原始 JSON 并转为可读 Markdown', () => {
    const raw = '```json\n' + JSON.stringify(plan) + '\n```'
    const md = tryFormatSupervisorJson(raw)
    expect(md).toBeTruthy()
    expect(md).toContain('主管拆解计划')
    expect(md).toContain('需求分析')
    expect(tryFormatSupervisorJson('普通文本 {"a":1}')).toBeNull()
    expect(tryFormatSupervisorJson('{"foo":"bar"}')).toBeNull()
  })
})
