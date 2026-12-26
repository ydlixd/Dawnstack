import { createZip } from './docx-template'

export interface XlsxCellStyle {
  font?: string
  size?: number
  bold?: boolean
  /** RRGGBB 或 AARRGGBB */
  color?: string
  /** 单元格底色，RRGGBB 或 AARRGGBB */
  fill?: string
  halign?: 'left' | 'center' | 'right'
  valign?: 'top' | 'center'
  wrap?: boolean
  border?: boolean
}

export interface XlsxCell {
  value?: string | number | null
  style?: XlsxCellStyle
}

export type XlsxCellValue = string | number | null | undefined | XlsxCell

export interface XlsxSheet {
  name: string
  rows: XlsxCellValue[][]
  /** 1-based row numbers rendered as table header (white bold on blue) */
  headerRows?: number[]
  /** 1-based row numbers rendered as title / section heading */
  titleRows?: number[]
  colWidths?: number[]
  /** 整行样式（可被单元格样式覆盖） */
  rowStyles?: Record<number, XlsxCellStyle>
  /** 整行样式作用的列数（1 起，缺省为全部列）；用于比工作表列数窄的表格 */
  rowStyleCols?: Record<number, number>
  /** 单元格样式，键为 A1 形式的引用 */
  cellStyles?: Record<string, XlsxCellStyle>
  /** 合并区域，例如 A1:F1 */
  merges?: string[]
  /** 显式行高（磅） */
  rowHeights?: Record<number, number>
  /** 自动行高的最小高度（磅） */
  minRowHeights?: Record<number, number>
  /** 按换行内容估算行高（标准报告版式使用） */
  autoRowHeight?: boolean
  /** 冻结窗格左上角单元格，例如 A4 */
  freezePane?: string
  /** 自动筛选区域，例如 A3:I40 */
  autoFilter?: string
  showGridLines?: boolean
  defaultStyle?: XlsxCellStyle
}

export type XlsxTheme = 'default' | 'codesentry' | 'standard'

interface ResolvedStyle {
  font: string
  size: number
  bold: boolean
  color?: string
  fill?: string
  halign?: 'left' | 'center' | 'right'
  valign?: 'top' | 'center'
  wrap: boolean
  border: boolean
}

interface NormalizedCell {
  value?: string | number | null
  style?: XlsxCellStyle
}

interface MergeRange {
  r1: number
  c1: number
  r2: number
  c2: number
  ref: string
}

interface PreparedCell {
  value?: string | number | null
  style: ResolvedStyle
  styleKey: string
  write: boolean
}

interface PreparedSheet {
  name: string
  sheet: XlsxSheet
  maxCols: number
  widths: number[]
  rows: PreparedCell[][]
  heights: (number | undefined)[]
  merges: MergeRange[]
  showGridLines: boolean
  freezePane?: string
  autoFilter?: string
  baseStyleKey: string
}

function escapeXml(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function colName(n: number): string {
  let s = ''
  let x = n
  while (x >= 0) {
    s = String.fromCharCode(65 + (x % 26)) + s
    x = Math.floor(x / 26) - 1
  }
  return s
}

function colIndex(ref: string): number {
  let n = 0
  for (const ch of ref.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64)
  return n - 1
}

function sanitizeSheetName(name: string, used: Set<string>): string {
  let base = String(name || 'Sheet').replace(/[\\/:*?[\]\r\n\t]+/g, '_').trim().slice(0, 31) || 'Sheet'
  let out = base
  let n = 2
  while (used.has(out.toLowerCase())) {
    const suffix = `_${n++}`
    out = base.slice(0, 31 - suffix.length) + suffix
  }
  used.add(out.toLowerCase())
  return out
}

function textWidth(v: unknown): number {
  const s = String(v ?? '')
  let w = 0
  for (const ch of s) w += /[⺀-鿿＀-￯]/.test(ch) ? 2 : 1
  return w
}

function displayWidth(v: unknown): number {
  return Math.min(60, Math.max(8, textWidth(v) + 2))
}

function normalizeColor(value?: string): string | undefined {
  if (!value) return undefined
  const v = String(value).replace(/^#/, '').trim().toUpperCase()
  if (/^[0-9A-F]{6}$/.test(v)) return `FF${v}`
  if (/^[0-9A-F]{8}$/.test(v)) return v
  return undefined
}

function normalizeCell(v: XlsxCellValue): NormalizedCell {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const c = v as XlsxCell
    return { value: c.value, style: c.style }
  }
  return { value: v as string | number | null | undefined }
}

function baseStyle(theme: XlsxTheme): ResolvedStyle {
  if (theme === 'standard') {
    return { font: 'Calibri', size: 11, bold: false, wrap: false, border: false }
  }
  return { font: '微软雅黑', size: 10, bold: false, wrap: true, valign: 'top', border: true }
}

function applyStyle(base: ResolvedStyle, spec?: XlsxCellStyle): ResolvedStyle {
  if (!spec) return base
  return {
    font: spec.font ?? base.font,
    size: spec.size ?? base.size,
    bold: spec.bold ?? base.bold,
    color: spec.color !== undefined ? normalizeColor(spec.color) : base.color,
    fill: spec.fill !== undefined ? normalizeColor(spec.fill) : base.fill,
    halign: spec.halign ?? base.halign,
    valign: spec.valign ?? base.valign,
    wrap: spec.wrap ?? base.wrap,
    border: spec.border ?? base.border
  }
}

function styleKey(s: ResolvedStyle): string {
  return [s.font, s.size, s.bold ? 1 : 0, s.color || '', s.fill || '', s.halign || '', s.valign || '', s.wrap ? 1 : 0, s.border ? 1 : 0].join('|')
}

function rowKindStyle(theme: XlsxTheme, isTitle: boolean, isHeader: boolean): ResolvedStyle | undefined {
  if (isTitle) {
    if (theme === 'standard') {
      return { font: '微软雅黑', size: 16, bold: true, color: normalizeColor('1F4E79'), wrap: false, border: false, halign: 'center', valign: 'center' }
    }
    return {
      font: '微软雅黑',
      size: 14,
      bold: true,
      color: normalizeColor(theme === 'codesentry' ? '1F2937' : '1F4E79'),
      halign: 'left',
      valign: 'center',
      wrap: false,
      border: false
    }
  }
  if (isHeader) {
    if (theme === 'standard') {
      return {
        font: '微软雅黑',
        size: 10,
        bold: true,
        color: normalizeColor('FFFFFF'),
        fill: normalizeColor('2E75B6'),
        halign: 'center',
        valign: 'center',
        wrap: true,
        border: true
      }
    }
    return {
      font: '微软雅黑',
      size: 10,
      bold: true,
      color: normalizeColor(theme === 'codesentry' ? '1F2937' : 'FFFFFF'),
      fill: normalizeColor(theme === 'codesentry' ? 'EDF2FF' : '2C5282'),
      halign: 'center',
      valign: 'center',
      wrap: true,
      border: true
    }
  }
  return undefined
}

function parseMerge(ref: string): MergeRange | undefined {
  const m = /^\s*([A-Z]+)(\d+):([A-Z]+)(\d+)\s*$/i.exec(ref)
  if (!m) return undefined
  const c1 = colIndex(m[1])
  const r1 = Number(m[2])
  const c2 = colIndex(m[3])
  const r2 = Number(m[4])
  if (!Number.isFinite(r1) || !Number.isFinite(r2) || r1 < 1 || r2 < 1 || c1 < 0 || c2 < 0) return undefined
  return { r1: Math.min(r1, r2), c1: Math.min(c1, c2), r2: Math.max(r1, r2), c2: Math.max(c1, c2), ref: `${colName(Math.min(c1, c2))}${Math.min(r1, r2)}:${colName(Math.max(c1, c2))}${Math.max(r1, r2)}` }
}

function collectMerges(sheet: XlsxSheet): MergeRange[] {
  const out: MergeRange[] = []
  for (const ref of sheet.merges || []) {
    const m = parseMerge(ref)
    if (m) out.push(m)
  }
  return out
}

function findMergeAt(merges: MergeRange[], r: number, c: number): MergeRange | undefined {
  return merges.find((m) => r >= m.r1 && r <= m.r2 && c >= m.c1 && c <= m.c2)
}

function wrapFactor(size: number): number {
  // 以“显示宽度”（中文按 2 计）估算每行可容纳的宽度；数值偏保守，避免文字被行高截断
  if (size <= 9) return 0.6
  if (size <= 10) return 0.75
  if (size <= 11) return 0.7
  return 0.65
}

function lineCount(text: string, width: number, style: ResolvedStyle): number {
  const paragraphs = String(text).split(/\r?\n/)
  if (!style.wrap) {
    return Math.max(1, paragraphs.length)
  }
  const capacity = Math.max(4, width * wrapFactor(style.size))
  let n = 0
  for (const p of paragraphs) {
    const w = textWidth(p)
    n += Math.max(1, Math.ceil(w / capacity))
  }
  return Math.max(1, n)
}

function estimateRowHeight(rowCells: PreparedCell[], rowIndex: number, widths: number[], merges: MergeRange[], minHeight: number | undefined): number | undefined {
  let maxLines = 1
  let maxSize = 10
  let hasText = false
  for (let c = 0; c < rowCells.length; c++) {
    const cell = rowCells[c]
    if (!cell || cell.value === undefined || cell.value === null || cell.value === '') continue
    const merge = findMergeAt(merges, rowIndex, c)
    if (merge && !(merge.r1 === rowIndex && merge.c1 === c)) continue
    let width = widths[c] ?? 10
    if (merge && merge.r1 === rowIndex && merge.c1 === c) {
      width = 0
      for (let cc = merge.c1; cc <= merge.c2; cc++) width += widths[cc] ?? 10
    }
    hasText = true
    const lines = lineCount(String(cell.value), width, cell.style)
    if (lines > maxLines) maxLines = lines
    if (cell.style.size > maxSize) maxSize = cell.style.size
  }
  if (!hasText) return undefined
  const lineHeight = maxSize <= 9 ? 12.5 : maxSize <= 10 ? 14 : Math.max(14, maxSize * 1.5)
  let height = maxLines <= 1 ? Math.max(16, lineHeight + 2) : (maxLines + 1) * lineHeight
  if (minHeight && minHeight > height) height = minHeight
  height = Math.round(height * 2) / 2
  return Math.max(15, Math.min(409, height))
}

function prepareSheet(sheet: XlsxSheet, sheetName: string, theme: XlsxTheme, base: ResolvedStyle): PreparedSheet {
  const merges = collectMerges(sheet)
  const maxCols = Math.max(1, ...sheet.rows.map((r) => r.length), ...merges.map((m) => m.c2 + 1))
  const widths: number[] = Array.from({ length: maxCols }, (_, ci) => {
    if (sheet.colWidths?.[ci]) return sheet.colWidths[ci]
    let w = 8
    for (const row of sheet.rows) w = Math.max(w, displayWidth(row[ci]))
    return Math.min(60, Math.max(10, w))
  })
  const titleRows = new Set(sheet.titleRows || [])
  const headerRows = new Set(sheet.headerRows || [])
  const baseStyleKey = styleKey(applyStyle(base, sheet.defaultStyle))
  const rows: PreparedCell[][] = []
  const heights: (number | undefined)[] = []
  for (let ri = 0; ri < sheet.rows.length; ri++) {
    const r = ri + 1
    const row = sheet.rows[ri] || []
    const builtIn = rowKindStyle(theme, titleRows.has(r), headerRows.has(r))
    const rowStyle = sheet.rowStyles?.[r]
    const styleLimit = sheet.rowStyleCols?.[r] ?? maxCols
    const cells: PreparedCell[] = []
    for (let ci = 0; ci < maxCols; ci++) {
      const raw = row[ci]
      const norm = normalizeCell(raw)
      const ref = `${colName(ci)}${r}`
      let style = applyStyle(base, sheet.defaultStyle)
      if (ci < styleLimit) {
        style = applyStyle(style, builtIn)
        style = applyStyle(style, rowStyle)
      }
      style = applyStyle(style, sheet.cellStyles?.[ref])
      style = applyStyle(style, norm.style)
      const key = styleKey(style)
      const hasValue = norm.value !== undefined && norm.value !== null && norm.value !== ''
      cells.push({ value: norm.value, style, styleKey: key, write: hasValue || key !== baseStyleKey })
    }
    rows.push(cells)
    const explicit = sheet.rowHeights?.[r]
    const min = sheet.minRowHeights?.[r]
    if (explicit !== undefined) heights.push(Math.max(explicit, min || 0))
    else if (sheet.autoRowHeight) heights.push(estimateRowHeight(cells, r, widths, merges, min))
    else heights.push(min)
  }
  return {
    name: sheetName,
    sheet,
    maxCols,
    widths,
    rows,
    heights,
    merges,
    showGridLines: sheet.showGridLines === undefined ? theme !== 'standard' : sheet.showGridLines,
    freezePane: sheet.freezePane,
    autoFilter: sheet.autoFilter,
    baseStyleKey
  }
}

function buildSheetXml(prep: PreparedSheet, theme: XlsxTheme, styleRegistry: StyleRegistry): string {
  const maxRow = prepsRowCount(prep)
  const dimension = `A1:${colName(Math.max(0, prep.maxCols - 1))}${Math.max(1, maxRow)}`
  const cols = prep.widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')
  const rowsXml = prep.rows
    .map((cells, ri) => {
      const r = ri + 1
      const height = prep.heights[ri]
      const cellsXml = cells
        .map((cell, ci) => {
          if (!cell.write) return ''
          const ref = `${colName(ci)}${r}`
          const sid = styleRegistry.id(cell.style)
          const val = cell.value
          if (typeof val === 'number' && Number.isFinite(val)) {
            return `<c r="${ref}" s="${sid}"><v>${val}</v></c>`
          }
          if (val === undefined || val === null || val === '') {
            return `<c r="${ref}" s="${sid}"/>`
          }
          return `<c r="${ref}" s="${sid}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(String(val))}</t></is></c>`
        })
        .join('')
      if (!cellsXml && height === undefined) return ''
      const heightAttr = height !== undefined ? ` ht="${height}" customHeight="1"` : ''
      return `<row r="${r}"${heightAttr}>${cellsXml}</row>`
    })
    .join('')
  const grid = prep.showGridLines ? '' : ' showGridLines="0"'
  let paneXml = ''
  if (prep.freezePane) {
    const m = /^([A-Z]+)(\d+)$/i.exec(prep.freezePane)
    if (m) {
      const c = colIndex(m[1])
      const r = Number(m[2])
      const xSplit = c > 0 ? ` xSplit="${c}"` : ''
      const ySplit = r > 1 ? ` ySplit="${r - 1}"` : ''
      const activePane = c > 0 && r > 1 ? 'bottomRight' : c > 0 ? 'topRight' : 'bottomLeft'
      paneXml = `<pane${xSplit}${ySplit} topLeftCell="${escapeXml(prep.freezePane)}" activePane="${activePane}" state="frozen"/><selection pane="${activePane}" activeCell="${escapeXml(prep.freezePane)}" sqref="${escapeXml(prep.freezePane)}"/>`
    }
  }
  const selection = paneXml ? '' : '<selection activeCell="A1" sqref="A1"/>'
  const sheetViews = `<sheetViews><sheetView${grid} workbookViewId="0">${paneXml || selection}</sheetView></sheetViews>`
  const filterXml = prep.autoFilter ? `<autoFilter ref="${escapeXml(prep.autoFilter)}"/>` : ''
  const mergeXml = prep.merges.length ? `<mergeCells count="${prep.merges.length}">${prep.merges.map((m) => `<mergeCell ref="${m.ref}"/>`).join('')}</mergeCells>` : ''
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetPr><pageSetUpPr fitToPage="0"/></sheetPr><dimension ref="${dimension}"/>${sheetViews}<sheetFormatPr baseColWidth="8" defaultRowHeight="15"/><cols>${cols}</cols><sheetData>${rowsXml}</sheetData>${filterXml}${mergeXml}<pageMargins left="0.75" right="0.75" top="1" bottom="1" header="0.5" footer="0.5"/></worksheet>`
}

function prepsRowCount(prep: PreparedSheet): number {
  return prep.rows.length
}

class StyleRegistry {
  private readonly styles: ResolvedStyle[] = []
  private readonly idByKey = new Map<string, number>()

  constructor(base: ResolvedStyle) {
    this.styles.push(base)
    this.idByKey.set(styleKey(base), 0)
  }

  id(style: ResolvedStyle): number {
    const key = styleKey(style)
    const existing = this.idByKey.get(key)
    if (existing !== undefined) return existing
    const id = this.styles.length
    this.styles.push(style)
    this.idByKey.set(key, id)
    return id
  }

  buildXml(theme: XlsxTheme): string {
    const fontId = new Map<string, number>()
    const fonts: string[] = []
    const fontIndex = (font: string, size: number, bold: boolean, color?: string): number => {
      const key = `${font}|${size}|${bold ? 1 : 0}|${color || ''}`
      const existing = fontId.get(key)
      if (existing !== undefined) return existing
      const idx = fonts.length
      fontId.set(key, idx)
      fonts.push(`<font><name val="${escapeXml(font)}"/>${bold ? '<b/>' : ''}${color ? `<color rgb="${color}"/>` : ''}<sz val="${size}"/></font>`)
      return idx
    }
    // font 0 固定为 Calibri 11，保证未显式设置样式的单元格与 Excel 默认一致
    fontIndex('Calibri', 11, false)
    const fillId = new Map<string, number>()
    const fills = ['<fill><patternFill patternType="none"/></fill>', '<fill><patternFill patternType="gray125"/></fill>']
    const fillIndex = (fill?: string): number => {
      if (!fill) return 0
      const key = fill.toUpperCase()
      const existing = fillId.get(key)
      if (existing !== undefined) return existing
      const idx = fills.length
      fillId.set(key, idx)
      fills.push(`<fill><patternFill patternType="solid"><fgColor rgb="${key}"/><bgColor indexed="64"/></patternFill></fill>`)
      return idx
    }
    const borderColor = theme === 'standard' ? 'FFBFBFBF' : 'FF8A93A3'
    const borders = [
      '<border><left/><right/><top/><bottom/><diagonal/></border>',
      `<border><left style="thin"><color rgb="${borderColor}"/></left><right style="thin"><color rgb="${borderColor}"/></right><top style="thin"><color rgb="${borderColor}"/></top><bottom style="thin"><color rgb="${borderColor}"/></bottom><diagonal/></border>`
    ]
    const xfs: string[] = []
    for (const s of this.styles) {
      const f = fontIndex(s.font, s.size, s.bold, s.color)
      const fl = fillIndex(s.fill)
      const b = s.border ? 1 : 0
      const align: string[] = []
      if (s.halign) align.push(`horizontal="${s.halign}"`)
      if (s.valign) align.push(`vertical="${s.valign}"`)
      if (s.wrap) align.push('wrapText="1"')
      const alignXml = align.length ? `<alignment ${align.join(' ')}/>` : ''
      xfs.push(
        `<xf numFmtId="0" fontId="${f}" fillId="${fl}" borderId="${b}" xfId="0" applyFont="1" applyFill="1" applyBorder="1"${align.length ? ' applyAlignment="1"' : ''}>${alignXml}</xf>`
      )
    }
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="${fonts.length}">${fonts.join('')}</fonts><fills count="${fills.length}">${fills.join('')}</fills><borders count="${borders.length}">${borders.join('')}</borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="${xfs.length}">${xfs.join('')}</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`
  }
}

/** 生成 .xlsx（多工作表、内联字符串，支持合并单元格、样式、行高、冻结窗格与自动筛选） */
export function buildXlsx(sheets: XlsxSheet[], opts?: { theme?: XlsxTheme }): Buffer {
  const theme = opts?.theme || 'default'
  const base = baseStyle(theme)
  const used = new Set<string>()
  const normalized = (sheets.length ? sheets : [{ name: 'Sheet1', rows: [] }]).map((s) => ({ sheet: s, name: sanitizeSheetName(s.name, used) }))
  const registry = new StyleRegistry(base)
  const prepared = normalized.map((item) => prepareSheet(item.sheet, item.name, theme, base))
  const sheetXmls = prepared.map((p) => buildSheetXml(p, theme, registry))
  const sheetOverrides = normalized
    .map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`)
    .join('')
  const workbookSheets = normalized
    .map((item, i) => `<sheet name="${escapeXml(item.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`)
    .join('')
  const workbookRels = normalized
    .map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`)
    .join('')
  const stylesRelId = normalized.length + 1
  const nowIso = new Date().toISOString()
  const files: { name: string; data: Buffer }[] = [
    {
      name: '[Content_Types].xml',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${sheetOverrides}<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>`,
        'utf8'
      )
    },
    {
      name: '_rels/.rels',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>`,
        'utf8'
      )
    },
    {
      name: 'xl/workbook.xml',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><bookViews><workbookView xWindow="0" yWindow="0" windowWidth="24000" windowHeight="12000"/></bookViews><sheets>${workbookSheets}</sheets></workbook>`,
        'utf8'
      )
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${workbookRels}<Relationship Id="rId${stylesRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
        'utf8'
      )
    },
    {
      name: 'xl/styles.xml',
      data: Buffer.from(registry.buildXml(theme), 'utf8')
    },
    ...sheetXmls.map((xml, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: Buffer.from(xml, 'utf8') })),
    {
      name: 'docProps/core.xml',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:creator>Dawnstack</dc:creator><cp:lastModifiedBy>Dawnstack</cp:lastModifiedBy><dcterms:created xsi:type="dcterms:W3CDTF">${nowIso}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${nowIso}</dcterms:modified></cp:coreProperties>`,
        'utf8'
      )
    },
    {
      name: 'docProps/app.xml',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Dawnstack Workflow</Application></Properties>`,
        'utf8'
      )
    }
  ]
  return createZip(files)
}
