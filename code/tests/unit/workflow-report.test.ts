import { describe, expect, it } from 'vitest'
import type { WorkflowRun } from '@shared/types'
import { buildWorkflowReportArtifacts, buildWorkflowStepDocx, buildWorkflowStepXlsx, extractMarkdownTables } from '@main/word/workflow-report'

function sampleRun(): WorkflowRun {
  const now = Date.now()
  return {
    id: 'run_test_wf',
    workflowId: 'wf_test',
    workflowName: '方案评审（双 Agent）',
    input: '评审本地缓存方案',
    mode: 'steps',
    status: 'success',
    startedAt: now - 120000,
    finishedAt: now,
    steps: [
      {
        index: 0,
        stepId: 's1',
        name: '产出方案',
        agentKey: 'deveco',
        mode: 'default',
        role: 'worker',
        status: 'success',
        durationMs: 45000,
        totalTokens: 1200,
        prompt: '请产出缓存方案',
        output: '# 技术方案\n\n## 目标\n\n降低接口延迟。\n\n| 指标 | 目标 |\n| --- | --- |\n| P95 | 100ms |'
      },
      {
        index: 1,
        stepId: 's2',
        name: '评审方案',
        agentKey: 'opencode',
        mode: 'default',
        role: 'worker',
        status: 'success',
        durationMs: 52000,
        totalTokens: 1800,
        prompt: '请评审方案',
        output: '## 评审结论\n\n方案可行，建议补充压测与降级策略。'
      }
    ],
    artifacts: [
      { id: 'a1', name: '方案.md', kind: 'report', path: 'C:/tmp/方案.md', stepIndex: 0, stepName: '产出方案', size: 2048, createdAt: now, summary: '方案文档' }
    ]
  }
}

describe('内置工作流 Word / Excel 报告（CodeSentry 版式）', () => {
  it('提取 Markdown 表格用于 Excel 分表', () => {
    const tables = extractMarkdownTables('说明\n\n| 编号 | 级别 | 描述 |\n| --- | --- | --- |\n| A-1 | 高 | 示例 |\n')
    expect(tables).toHaveLength(1)
    expect(tables[0].headers).toEqual(['编号', '级别', '描述'])
    expect(tables[0].rows[0][0]).toBe('A-1')
  })

  it('生成最终 Word + Excel 执行报告', () => {
    const run = sampleRun()
    const art = buildWorkflowReportArtifacts(run)
    expect(art.title).toBe('方案评审（双 Agent）执行报告')
    expect(art.docx.subarray(0, 2).toString()).toBe('PK')
    expect(art.xlsx.subarray(0, 2).toString()).toBe('PK')
    expect(art.markdown).toContain('# 文档信息')
    expect(art.markdown).toContain('# 第 1 章  执行概述')
    expect(art.markdown).toContain('# 第 2 章  总体结论')
    expect(art.markdown).toContain('# 第 3 章  节点执行统计')
    expect(art.markdown).toContain('# 第 4 章  最终交付内容')
    expect(art.markdown).toContain('# 第 5 章  各节点执行结果')
    expect(art.markdown).toContain('# 第 6 章  交付物清单')
    expect(art.markdown).toContain('附录 B  数据来源与统计口径')
    const docxText = art.docx.toString('utf8')
    expect(docxText).toContain('工作流执行报告')
    expect(docxText).toContain('方案评审（双 Agent）执行报告')
    const xlsxText = art.xlsx.toString('utf8')
    expect(xlsxText).toContain('报告概览')
    expect(xlsxText).toContain('执行统计')
    expect(xlsxText).toContain('节点执行结果')
    expect(xlsxText).toContain('最终交付内容')
    expect(xlsxText).toContain('交付物清单')
    expect(xlsxText).toContain('附录')
  })

  it('步骤级 Word/Excel 支持输出 Markdown 表格分表', () => {
    const run = sampleRun()
    const st = run.steps[0]
    const docx = buildWorkflowStepDocx(run, st)
    expect(docx.filename).toMatch(/\.docx$/)
    expect(docx.content.subarray(0, 2).toString()).toBe('PK')
    expect(docx.content.toString('utf8')).toContain('节点执行报告')
    const xlsx = buildWorkflowStepXlsx(run, st)
    expect(xlsx.filename).toMatch(/\.xlsx$/)
    expect(xlsx.content.subarray(0, 2).toString()).toBe('PK')
    const text = xlsx.content.toString('utf8')
    expect(text).toContain('报告概览')
    expect(text).toContain('输出内容')
    expect(text).toContain('输出表格1')
    expect(text).toContain('节点提示词')
  })
})
