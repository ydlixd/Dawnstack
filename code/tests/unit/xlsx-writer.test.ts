import { describe, expect, it } from 'vitest'
import { buildXlsx } from '@main/word/xlsx-writer'

describe('Excel 报告生成器（代码走查标准版式）', () => {
  it('支持合并单元格、冻结窗格、自动筛选、表头/级别配色与自动行高', () => {
    const buf = buildXlsx(
      [
        {
          name: '标准版式',
          colWidths: [10, 20, 30],
          rows: [['标题'], [], ['编号', '级别', '说明'], ['RV-1', '高', '这是一段需要换行展示的较长问题描述，用于验证自动行高计算。'.repeat(2)]],
          titleRows: [1],
          headerRows: [3],
          merges: ['A1:C1'],
          rowStyles: {
            1: { font: '微软雅黑', size: 16, bold: true, color: '1F4E79', halign: 'center', valign: 'center' },
            3: { font: '微软雅黑', size: 10, bold: true, color: 'FFFFFF', fill: '2E75B6', halign: 'center', valign: 'center', wrap: true, border: true },
            4: { font: '微软雅黑', size: 9, wrap: true, border: true }
          },
          cellStyles: { B4: { fill: 'FFC7CE', bold: true } },
          rowHeights: { 1: 32 },
          autoRowHeight: true,
          freezePane: 'A4',
          autoFilter: 'A3:C4',
          showGridLines: false
        }
      ],
      { theme: 'standard' }
    )
    const text = buf.toString('utf8')
    expect(buf.subarray(0, 2).toString()).toBe('PK')
    expect(text).toContain('<mergeCell ref="A1:C1"/>')
    expect(text).toContain('showGridLines="0"')
    expect(text).toContain('state="frozen"')
    expect(text).toContain('<autoFilter ref="A3:C4"/>')
    expect(text).toContain('rgb="FF2E75B6"')
    expect(text).toContain('rgb="FFFFC7CE"')
    expect(text).toMatch(/<row r="4" ht="(\d+(?:\.\d+)?)"/)
    const m = /<row r="4" ht="(\d+(?:\.\d+)?)"/.exec(text)
    expect(Number(m?.[1] || 0)).toBeGreaterThan(30)
  })
})
