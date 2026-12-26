import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  buildVulnReportArtifacts,
  buildVulnReportMarkdown,
  collectVulnIssues,
  extractWorkDirFromInput,
  hasVulnerabilityIssueTable,
  isVulnerabilityScanWorkflow,
  parseVulnIssuesFromMarkdown,
  scanDirMetrics
} from '@main/word/vuln-report'

const sampleMarkdown = `## 问题清单

| 编号 | 严重级别 | 漏洞类型(CWE) | 文件:行号 | 问题描述 | 触发路径/证据片段 | 修复建议 |
| --- | --- | --- | --- | --- | --- | --- |
| SAST-01 | 严重 | SQL 注入 (CWE-89) | src/main/java/Demo.java:42 | 用户输入直接拼接 SQL | id 参数进入 query 拼接 | 改为参数化查询 |
| SAST-02 | 中 | 路径遍历 (CWE-22) | src/main/java/FileDemo.java:18-20 | 文件名未校验可穿越目录 | filename=../../etc/passwd | 规范化路径并白名单校验 |

| 编号 | 级别 | 类别 | 问题标题 | 规范依据 | 问题描述与影响 | 证据位置（文件:行） | 整改建议 | 属性 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| SEC-02 | 高 | 安全合规 | 明文数据库凭据硬编码 | OWASP A07 | 数据库口令写在源码中，可被提取 | src/main/resources/app.properties:7 | 轮换口令并改用配置中心 | 存量 |
| FE-SEC-01 | 高 | 安全合规 | 前端令牌硬编码 | OWASP A02 | 前端源码包含长期令牌 | web/src/api.js:12-13 | 吊销令牌并改为后端下发 | 存量 |
`

function makeWorkDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-vuln-scan-'))
  fs.mkdirSync(path.join(dir, 'src', 'main', 'java'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'web', 'src'), { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'src', 'main', 'java', 'Demo.java'),
    ['public class Demo {', '  // line 2', '  String q = "select * from t where id=" + id;', '}'].join('\n'),
    'utf8'
  )
  fs.writeFileSync(path.join(dir, 'web', 'src', 'api.js'), 'const token = "secret-token-value-123456";\n', 'utf8')
  return dir
}

describe('漏洞扫描报告规范化', () => {
  it('识别漏洞扫描工作流并从输入中提取已存在的代码目录', () => {
    expect(isVulnerabilityScanWorkflow('漏洞扫描')).toBe(true)
    expect(isVulnerabilityScanWorkflow('每日工作汇总')).toBe(false)
    // 自定义名称 + 任务描述（“扫描…漏洞”）也要识别为漏洞扫描工作流
    expect(isVulnerabilityScanWorkflow('星河税务管理系统代码扫描', '扫描指定路径下的所有源码工程漏洞（代码，安全，组件）')).toBe(true)
    expect(isVulnerabilityScanWorkflow('税务系统专项检查', '扫描指定路径下的所有源码工程漏洞')).toBe(true)
    expect(hasVulnerabilityIssueTable('| 编号 | 级别 | 类别 | 问题标题 | 规范依据 | 问题描述与影响 | 证据位置（文件:行） | 整改建议 | 属性 |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- |')).toBe(true)
    expect(hasVulnerabilityIssueTable('| 指标 | 数值 |\n| --- | --- |')).toBe(false)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-wd-'))
    expect(extractWorkDirFromInput(`扫描 ${dir} 的代码`)).toBe(path.resolve(dir))
    expect(extractWorkDirFromInput('扫描当前产品的所有代码')).toBeUndefined()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('解析 7 列/9 列漏洞表并统一级别、类别与归属', () => {
    const issues = parseVulnIssuesFromMarkdown(sampleMarkdown)
    expect(issues).toHaveLength(4)
    const sast = issues.find((x) => x.id === 'SAST-01')!
    expect(sast.severity).toBe('高')
    expect(sast.category).toBe('安全合规')
    expect(sast.side).toBe('backend')
    expect(sast.location).toContain('Demo.java:42')
    expect(issues.find((x) => x.id === 'FE-SEC-01')?.side).toBe('frontend')
    expect(issues.find((x) => x.id === 'SEC-02')?.attribute).toBe('存量')
  })

  it('从最终定稿与各节点输出汇总去重漏洞', () => {
    const issues = collectVulnIssues([
      { name: 'SAST', role: 'worker', status: 'success', output: sampleMarkdown },
      { name: '评审', role: 'reviewer', status: 'success', output: sampleMarkdown },
      { name: '最终汇总定稿', role: 'summary', status: 'success', output: sampleMarkdown }
    ])
    expect(issues).toHaveLength(4)
  })

  it('生成模板结构的 Word 报告与 Excel 漏洞清单', () => {
    const workDir = makeWorkDir()
    const issues = parseVulnIssuesFromMarkdown(sampleMarkdown)
    const metrics = scanDirMetrics(workDir)
    expect(metrics.javaFiles).toBeGreaterThan(0)
    expect(metrics.frontendFiles).toBeGreaterThan(0)
    const art = buildVulnReportArtifacts({
      runId: 'run_test',
      workflowName: '漏洞扫描',
      input: '扫描当前产品的所有代码',
      workDir,
      date: '2026-12-19',
      steps: [
        { name: 'SAST', role: 'worker', agentName: 'Claude Code', status: 'success', output: sampleMarkdown },
        { name: '最终汇总定稿', role: 'summary', agentName: 'WorkBuddy', status: 'success', output: sampleMarkdown }
      ]
    })
    expect(art.issues).toHaveLength(4)
    expect(art.backendIssues).toHaveLength(3)
    expect(art.frontendIssues).toHaveLength(1)
    expect(art.docx.subarray(0, 2).toString()).toBe('PK')
    expect(art.xlsx.subarray(0, 2).toString()).toBe('PK')
    const docxText = art.docx.toString('utf8')
    expect(docxText).toContain('第 4 章  后端问题清单')
    expect(docxText).toContain('第 5 章  前端问题清单')
    expect(docxText).toContain('证据位置（文件:行）')
    expect(docxText).toContain('明文数据库凭据硬编码')
    const xlsxText = art.xlsx.toString('utf8')
    expect(xlsxText).toContain('问题清单（后端）')
    expect(xlsxText).toContain('问题描述与影响')
    expect(xlsxText).toContain('整改建议与计划')
    // 按《星河银行税务系统代码走查报告》模板输出 8 个工作表，不再输出附录工作表
    expect(xlsxText).not.toContain('<sheet name="附录"')
    expect(xlsxText).toContain('<sheet name="安全问题专项"')
    expect(xlsxText).toContain('<sheet name="规范符合性评估"')
    expect(xlsxText).toContain('<sheet name="Git提交分析"')
    // 标题合并、隐藏网格线、冻结窗格、自动筛选、标准表头/级别配色
    expect(xlsxText).toContain('<mergeCell ref="A1:F1"/>')
    expect(xlsxText).toContain('<mergeCell ref="A1:I1"/>')
    expect(xlsxText).toContain('showGridLines="0"')
    expect(xlsxText).toContain('state="frozen"')
    expect(xlsxText).toContain('<autoFilter ref="A3:I')
    expect(xlsxText).toContain('rgb="FF2E75B6"')
    expect(xlsxText).toContain('rgb="FFFFC7CE"')
    expect(xlsxText).toContain('rgb="FFEDF3FA"')
    expect(art.markdown).toContain('| 编号 | 级别 | 问题标题 | 证据位置（文件:行） | 整改建议 | 属性 |')
    expect(art.markdown).toContain('共识别问题 4 项')
    fs.rmSync(workDir, { recursive: true, force: true })
  })

  it('无问题时可生成空清单报告并保留统计口径', () => {
    const workDir = makeWorkDir()
    const { markdown } = buildVulnReportMarkdown(
      {
        runId: 'r2',
        workflowName: '漏洞扫描',
        input: '扫描代码',
        workDir,
        date: '2026-12-19',
        steps: [{ name: 'SAST', role: 'worker', status: 'success', output: '本次扫描未发现漏洞。' }]
      },
      [],
      scanDirMetrics(workDir),
      null
    )
    expect(markdown).toContain('共识别问题 0 项')
    expect(markdown).toContain('本次扫描未发现该类问题')
    fs.rmSync(workDir, { recursive: true, force: true })
  })
})
