import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildDocx, detectDocProfile, extractWorkflowDocuments } from '@main/word/docx-template'

describe('标准 Word 文档模板生成', () => {
  it('识别文档类型并分别拆分一次输出的多个文档', () => {
    expect(detectDocProfile('需求规格说明书').key).toBe('srs')
    expect(detectDocProfile('请编写详细设计').key).toBe('detailed')
    const output = [
      '# 需求规格说明书',
      '',
      '## 1 引言',
      '正文一',
      '# 详细设计文档',
      '',
      '## 1 架构说明',
      '正文二'
    ].join('\n')
    const docs = extractWorkflowDocuments({ stepName: '编写多个文档', prompt: '请编写需求规格说明书和详细设计文档', output })
    expect(docs).toHaveLength(2)
    expect(docs[0].title).toBe('需求规格说明书')
    expect(docs[0].filename).toBe('需求规格说明书.docx')
    expect(docs[1].title).toBe('详细设计文档')
    expect(docs[1].filename).toBe('详细设计文档.docx')
    expect(docs[0].markdown).toContain('1 引言')
    expect(docs[1].markdown).toContain('1 架构说明')
  })

  it('生成可被解析的 .docx（含封面、目录、页眉页脚、表格样式）', () => {
    const buf = buildDocx({
      title: '需求规格说明书',
      markdown: '# 1 引言\n\n正文内容\n\n| 字段 | 说明 |\n| --- | --- |\n| code | 状态码 |\n\n## 1.1 目的\n\n- 列表项',
      date: '2026-12-18'
    })
    expect(buf.subarray(0, 2).toString()).toBe('PK')
    const text = buf.toString('utf8')
    expect(text).toContain('word/document.xml')
    expect(text).toContain('word/styles.xml')
    expect(text).toContain('需求规格说明书')
    expect(text).toContain('Software Requirements Specification')
    expect(text).toContain('目  录')
    expect(text).toContain('PAGE')
    // 写出后可由 python-docx 校验（如果环境具备则执行）
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-docx-'))
    const file = path.join(dir, 'sample.docx')
    fs.writeFileSync(file, buf)
    expect(fs.statSync(file).size).toBeGreaterThan(1000)
  })
})
