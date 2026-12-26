import fs from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import type { KbDocument, KbImportPreview, KbImportPreviewItem, KbSearchResult } from '@shared/types'
import { AppError } from '@shared/errors'
import type { Db } from '../storage/db'
import { newId } from './notification.service'
import { VectorIndex } from './vector-search'

type Row = Record<string, unknown>

const MAX_FILE_SIZE = 2 * 1024 * 1024
/** 向量召回进入结果的最低余弦相似度 */
const VECTOR_MIN_SCORE = 0.1
/** 关键词零命中时，仅凭向量召回进入结果所需的更高相似度（抑制弱相关噪声） */
const VECTOR_ONLY_MIN_SCORE = 0.32
/** 融合权重：关键词归一化分 0.6 + 向量余弦相似度 0.4 */
const KEYWORD_WEIGHT = 0.6
const VECTOR_WEIGHT = 0.4
const TEXT_EXTENSIONS = new Set(['.md', '.markdown', '.txt', '.json', '.log', '.csv', '.yml', '.yaml', '.xml', '.html', '.java', '.ts', '.tsx', '.js', '.py', '.sql'])

export function normalizeTags(input: string[] | string | undefined | null): string[] {
  if (!input) return []
  const raw = Array.isArray(input) ? input.join(',') : String(input)
  const set = new Set<string>()
  for (const piece of raw.split(/[,，;；\s]+/)) {
    const t = piece.trim().slice(0, 20)
    if (t) set.add(t)
    if (set.size >= 10) break
  }
  return Array.from(set)
}

function parseTagsRaw(raw: unknown): string[] {
  return normalizeTags(String(raw ?? ''))
}

function rowToDoc(r: Row, withContent: boolean): KbDocument {
  const content = String(r.content ?? '')
  const doc: KbDocument = {
    id: String(r.id),
    title: String(r.title),
    filename: String(r.filename ?? ''),
    size: Number(r.size) || 0,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    preview: content.slice(0, 160),
    tags: parseTagsRaw(r.tags)
  }
  if (withContent) doc.content = content
  return doc
}

/** 解析导出使用的简单 YAML front matter（title / tags），返回正文 */
export function parseFrontMatter(text: string): { title?: string; tags?: string[]; body: string } {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n)?/)
  if (!m) return { body: text }
  const header = m[1]
  const body = text.slice(m[0].length).trim()
  const tm = header.match(/^title:\s*(.+)$/m)
  const gm = header.match(/^tags:\s*(.*)$/m)
  return {
    title: tm ? tm[1].trim() : undefined,
    tags: gm ? normalizeTags(gm[1]) : [],
    body
  }
}

/** 从文件名或 Markdown 一级标题推断文档标题 */
export function inferTitle(filename: string, content: string): string {
  const heading = content.match(/^\s*#\s+(.+?)\s*$/m)
  if (heading && heading[1].trim()) return heading[1].trim().slice(0, 80)
  const name = path.basename(filename || '未命名文档')
  const ext = path.extname(name)
  return (ext ? name.slice(0, -ext.length) : name).slice(0, 80) || '未命名文档'
}

function isCjk(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0
  return code >= 0x4e00 && code <= 0x9fff
}

/** 关键词拆分：空白分词；较长中文词补充二元组以支持部分匹配 */
export function extractTerms(query: string): string[] {
  const tokens = query
    .toLowerCase()
    .split(/[\s,，。；;、]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
  const set = new Set<string>()
  for (const t of tokens) {
    set.add(t)
    if (t.length > 2 && Array.from(t).some(isCjk)) {
      for (let i = 0; i < t.length - 1; i++) set.add(t.slice(i, i + 1) + t.slice(i + 1, i + 2))
    }
  }
  return Array.from(set)
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0
  let count = 0
  let idx = haystack.indexOf(needle)
  while (idx >= 0) {
    count += 1
    idx = haystack.indexOf(needle, idx + needle.length)
  }
  return count
}

function makeSnippet(content: string, terms: string[], radius = 60): string {
  const lower = content.toLowerCase()
  let pos = -1
  for (const t of terms) {
    const i = lower.indexOf(t)
    if (i >= 0 && (pos < 0 || i < pos)) pos = i
  }
  if (pos < 0) return content.slice(0, radius * 2).replace(/\s+/g, ' ')
  const start = Math.max(0, pos - radius)
  const end = Math.min(content.length, pos + radius * 2)
  const snippet = content.slice(start, end).replace(/\s+/g, ' ').trim()
  return (start > 0 ? '…' : '') + snippet + (end < content.length ? '…' : '')
}

/** 本地知识库服务：文档增删查与关键词检索（SQLite 持久化，支持文本类文件导入） */
export function contentHash(text: string): string {
  return createHash('sha256').update(text.trim(), 'utf8').digest('hex')
}

export class KnowledgeService {
  /** 向量检索索引（惰性构建：首次检索或数据变更后按需重建） */
  private readonly vectors = new VectorIndex()
  private vectorDirty = true

  constructor(private readonly db: Db) {
    this.backfillHashes()
  }

  /** 数据变更后标记向量索引失效，下次检索时重建 */
  private invalidateVectors(): void {
    this.vectorDirty = true
  }

  /** 按需重建向量索引：标题重复一次以对标题命中提权（TF 为次线性，不会压过正文） */
  private ensureVectorIndex(): void {
    if (!this.vectorDirty) return
    const rows = this.db.all<Row>('SELECT id, title, content, tags FROM kb_documents')
    this.vectors.build(
      rows.map((r) => {
        const title = String(r.title ?? '')
        const tags = parseTagsRaw(r.tags).join(' ')
        const content = String(r.content ?? '')
        return { id: String(r.id), text: `${title}\n${title}\n${tags}\n${content}` }
      })
    )
    this.vectorDirty = false
  }

  /** 为历史数据补齐内容哈希（V4 迁移新增 content_hash 列） */
  private backfillHashes(): void {
    const rows = this.db.all<Row>("SELECT id, content FROM kb_documents WHERE content_hash IS NULL OR content_hash = ''")
    for (const r of rows) {
      this.db.run('UPDATE kb_documents SET content_hash = ? WHERE id = ?', [contentHash(String(r.content ?? '')), String(r.id)])
    }
  }

  list(): KbDocument[] {
    return this.db
      .all<Row>('SELECT id, title, filename, content, size, created_at, updated_at, tags FROM kb_documents ORDER BY updated_at DESC')
      .map((r) => rowToDoc(r, false))
  }

  get(id: string): KbDocument {
    const r = this.db.get<Row>('SELECT * FROM kb_documents WHERE id = ?', [id])
    if (!r) throw new AppError('INVALID_INPUT', '知识库文档不存在')
    return rowToDoc(r, true)
  }

  addText(title: string, content: string, filename = '', tags: string[] | string = []): KbDocument {
    const text = (content || '').replace(/^﻿/, '').trim()
    const t = (title || '').trim() || inferTitle(filename || '未命名文档', text)
    if (!text) throw new AppError('INVALID_INPUT', '文档内容不能为空')
    if (text.length > MAX_FILE_SIZE) throw new AppError('INVALID_INPUT', '文档内容超过 2MB 限制')
    const now = Date.now()
    const tagList = normalizeTags(tags)
    const doc: KbDocument = {
      id: newId('kb'),
      title: t.slice(0, 80),
      filename: filename || '',
      content: text,
      size: Buffer.byteLength(text, 'utf8'),
      createdAt: now,
      updatedAt: now,
      tags: tagList
    }
    this.db.run(
      'INSERT INTO kb_documents (id, title, filename, content, size, created_at, updated_at, tags, content_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [doc.id, doc.title, doc.filename, text, doc.size ?? 0, now, now, tagList.join(','), contentHash(text)]
    )
    this.invalidateVectors()
    return doc
  }

  update(id: string, patch: { title?: string; content?: string; tags?: string[] | string }): KbDocument {
    const cur = this.get(id)
    const text = patch.content !== undefined ? patch.content.replace(/^﻿/, '').trim() : cur.content || ''
    if (!text) throw new AppError('INVALID_INPUT', '文档内容不能为空')
    if (text.length > MAX_FILE_SIZE) throw new AppError('INVALID_INPUT', '文档内容超过 2MB 限制')
    const title = patch.title !== undefined ? patch.title.trim() || inferTitle(cur.filename || '未命名文档', text) : cur.title
    const tags = patch.tags !== undefined ? normalizeTags(patch.tags) : cur.tags || []
    const now = Date.now()
    this.db.run(
      'UPDATE kb_documents SET title = ?, content = ?, size = ?, tags = ?, content_hash = ?, updated_at = ? WHERE id = ?',
      [title.slice(0, 80), text, Buffer.byteLength(text, 'utf8'), tags.join(','), contentHash(text), now, id]
    )
    this.invalidateVectors()
    return this.get(id)
  }

  importFile(filePath: string): KbDocument {
    if (!filePath || !fs.existsSync(filePath)) throw new AppError('INVALID_INPUT', '文件不存在')
    const stat = fs.statSync(filePath)
    if (stat.isDirectory()) throw new AppError('INVALID_INPUT', '请选择文件而不是目录')
    if (stat.size > MAX_FILE_SIZE) throw new AppError('INVALID_INPUT', '文件超过 2MB 限制，暂不支持导入')
    const ext = path.extname(filePath).toLowerCase()
    if (ext && !TEXT_EXTENSIONS.has(ext)) {
      throw new AppError('INVALID_INPUT', `暂不支持该文件类型（${ext}），请导入 Markdown / 文本 / 代码等文本文件`)
    }
    let content: string
    try {
      content = fs.readFileSync(filePath, 'utf8')
    } catch {
      throw new AppError('INVALID_INPUT', '文件读取失败，仅支持 UTF-8 文本文件')
    }
    const filename = path.basename(filePath)
    const fm = parseFrontMatter(content)
    const body = fm.body || content
    const title = fm.title || inferTitle(filename, body)
    // 导入去重：内容哈希相同则跳过，避免批量导入重复资料
    const hash = contentHash(body)
    const dup = this.db.get<Row>('SELECT id, title FROM kb_documents WHERE content_hash = ? LIMIT 1', [hash])
    if (dup) throw new AppError('INVALID_INPUT', `已存在相同内容的文档「${String(dup.title)}」`)
    return this.addText(title, body, filename, fm.tags || [])
  }

  /** 收集目录中的候选文件（最多 2 层、最多 100 个） */
  private listDirectoryFiles(dirPath: string): string[] {
    if (!dirPath || !fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) {
      throw new AppError('INVALID_INPUT', '目录不存在')
    }
    const files: string[] = []
    const walk = (dir: string, depth: number): void => {
      if (depth > 2 || files.length >= 100) return
      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const e of entries) {
        if (files.length >= 100) break
        if (e.name.startsWith('.')) continue
        const full = path.join(dir, e.name)
        if (e.isDirectory()) walk(full, depth + 1)
        else if (e.isFile()) files.push(full)
      }
    }
    walk(dirPath, 0)
    return files
  }

  /** 导入前预览：逐文件判定 新增 / 重复 / 不支持类型 / 超大 / 无效，供界面确认后再导入 */
  previewDirectory(dirPath: string): KbImportPreview {
    const files = this.listDirectoryFiles(dirPath)
    const items: KbImportPreviewItem[] = []
    for (const file of files) {
      const name = path.basename(file)
      const ext = path.extname(file).toLowerCase()
      let size = 0
      try {
        size = fs.statSync(file).size
      } catch {
        size = 0
      }
      if (ext && !TEXT_EXTENSIONS.has(ext)) {
        items.push({ name, title: '', tags: [], size, status: 'unsupported', reason: `暂不支持该文件类型（${ext}）` })
        continue
      }
      if (size > MAX_FILE_SIZE) {
        items.push({ name, title: '', tags: [], size, status: 'too_large', reason: '文件超过 2MB 限制' })
        continue
      }
      try {
        const raw = fs.readFileSync(file, 'utf8')
        const fm = parseFrontMatter(raw)
        const body = (fm.body || raw).replace(/^﻿/, '').trim()
        if (!body) {
          items.push({ name, title: fm.title || name, tags: fm.tags || [], size, status: 'invalid', reason: '文档内容为空' })
          continue
        }
        const title = fm.title || inferTitle(name, body)
        const dup = this.db.get<Row>('SELECT title FROM kb_documents WHERE content_hash = ? LIMIT 1', [contentHash(body)])
        if (dup) {
          items.push({ name, title, tags: fm.tags || [], size, status: 'duplicate', reason: `已存在相同内容的文档「${String(dup.title)}」`, existingTitle: String(dup.title) })
        } else {
          items.push({ name, title, tags: fm.tags || [], size, status: 'new' })
        }
      } catch {
        items.push({ name, title: name, tags: [], size, status: 'invalid', reason: '文件读取失败，仅支持 UTF-8 文本文件' })
      }
    }
    const newCount = items.filter((i) => i.status === 'new').length
    const duplicateCount = items.filter((i) => i.status === 'duplicate').length
    return {
      total: items.length,
      newCount,
      duplicateCount,
      skipCount: items.length - newCount - duplicateCount,
      items
    }
  }

  /** 批量导入目录中的文本文件（最多 2 层目录、最多 100 个文件；不支持的扩展名/超大文件/重复内容跳过并记录原因） */
  importDirectory(dirPath: string): { imported: number; skipped: { name: string; reason: string }[] } {
    const files = this.listDirectoryFiles(dirPath)
    let imported = 0
    const skipped: { name: string; reason: string }[] = []
    for (const file of files) {
      const name = path.basename(file)
      try {
        this.importFile(file)
        imported += 1
      } catch (e) {
        skipped.push({ name, reason: e instanceof Error ? e.message : String(e) })
      }
    }
    return { imported, skipped }
  }

  /** 导出全部知识库文档为 Markdown（带 YAML front matter 标题/标签/时间），返回导出目录与数量 */
  exportAll(targetDir: string): { dir: string; count: number } {
    if (!targetDir) throw new AppError('INVALID_INPUT', '导出目录不能为空')
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
    const outDir = path.join(targetDir, `dawnstack-kb-export-${stamp}`)
    fs.mkdirSync(outDir, { recursive: true })
    const docs = this.db.all<Row>('SELECT id, title, filename, content, tags, updated_at FROM kb_documents ORDER BY updated_at DESC')
    const used = new Set<string>()
    let count = 0
    for (const r of docs) {
      const doc = rowToDoc(r, true)
      let base = (doc.title || '未命名文档').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 60) || '文档'
      let name = `${base}.md`
      let n = 2
      while (used.has(name)) name = `${base}-${n++}.md`
      used.add(name)
      const tags = (doc.tags || []).join(', ')
      const md = `---\ntitle: ${doc.title}\ntags: ${tags}\nupdatedAt: ${new Date(doc.updatedAt).toISOString()}\n---\n\n${doc.content || ''}\n`
      fs.writeFileSync(path.join(outDir, name), md, 'utf8')
      count += 1
    }
    return { dir: outDir, count }
  }

  /** 导出合集：将全部知识库文档合并为单个 Markdown 文件（含目录、标签与分隔线） */
  exportMerged(targetDir: string): { file: string; count: number } {
    if (!targetDir) throw new AppError('INVALID_INPUT', '导出目录不能为空')
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
    fs.mkdirSync(targetDir, { recursive: true })
    const file = path.join(targetDir, `dawnstack-kb-all-${stamp}.md`)
    const docs = this.db
      .all<Row>('SELECT id, title, filename, content, tags, updated_at FROM kb_documents ORDER BY updated_at DESC')
      .map((r) => rowToDoc(r, true))
    const lines: string[] = []
    lines.push(`# Dawnstack 知识库合集（${docs.length} 篇）`)
    lines.push('')
    lines.push(`> 导出时间：${new Date().toLocaleString('zh-CN')}`)
    lines.push('')
    lines.push('## 目录')
    lines.push('')
    docs.forEach((d, i) => lines.push(`${i + 1}. ${d.title}${(d.tags || []).length ? '（' + (d.tags || []).map((t) => '#' + t).join(' ') + '）' : ''}`))
    lines.push('')
    for (const d of docs) {
      lines.push('---')
      lines.push('')
      lines.push(`## ${d.title}`)
      lines.push('')
      const meta = [`更新时间：${new Date(d.updatedAt).toISOString()}`]
      if ((d.tags || []).length) meta.push(`标签：${(d.tags || []).join(', ')}`)
      lines.push(`> ${meta.join('　|　')}`)
      lines.push('')
      lines.push(d.content || '')
      lines.push('')
    }
    fs.writeFileSync(file, lines.join('\n'), 'utf8')
    return { file, count: docs.length }
  }

  delete(id: string): void {
    this.get(id)
    this.db.run('DELETE FROM kb_documents WHERE id = ?', [id])
    this.invalidateVectors()
  }

  /**
   * 混合检索：关键词（标题 ×5 / 标签 ×3 / 正文 ×1）与向量余弦相似度融合。
   * 融合公式：score = 0.6 × 关键词归一化分 + 0.4 × 向量相似度，结果落在 [0, 1]。
   */
  search(query: string, limit = 10): KbSearchResult[] {
    const q = (query || '').trim()
    const terms = extractTerms(q)
    if (terms.length === 0) return []
    const maxLimit = Math.max(1, limit)

    const rows = this.db.all<Row>('SELECT id, title, filename, content, updated_at, tags FROM kb_documents')

    // 1) 关键词打分
    const keyword = new Map<string, number>()
    const infoById = new Map<string, { title: string; filename: string; content: string; tags: string[]; updatedAt: number }>()
    let maxKeyword = 0
    for (const r of rows) {
      const id = String(r.id)
      const title = String(r.title ?? '')
      const content = String(r.content ?? '')
      const tags = parseTagsRaw(r.tags)
      infoById.set(id, { title, filename: String(r.filename ?? ''), content, tags, updatedAt: Number(r.updated_at) })

      const titleLower = title.toLowerCase()
      const contentLower = content.toLowerCase()
      const tagsLower = tags.join(' ').toLowerCase()
      let score = 0
      for (const t of terms) {
        score += countOccurrences(titleLower, t) * 5
        score += countOccurrences(tagsLower, t) * 3
        score += countOccurrences(contentLower, t)
      }
      if (score > 0) {
        keyword.set(id, score)
        if (score > maxKeyword) maxKeyword = score
      }
    }

    // 2) 向量召回（语义近似）：词面无交集时仍可命中相关内容
    this.ensureVectorIndex()
    const vector = new Map<string, number>()
    for (const hit of this.vectors.search(q, { topK: maxLimit * 4, minScore: VECTOR_MIN_SCORE })) {
      vector.set(hit.id, hit.score)
    }

    // 3) 融合：关键词分按最大值归一化后与向量分加权求和
    const merged = new Map<string, number>()
    for (const [id, score] of keyword) {
      merged.set(id, KEYWORD_WEIGHT * (maxKeyword > 0 ? score / maxKeyword : 0))
    }
    for (const [id, score] of vector) {
      // 仅由向量召回的文档需要更高的相似度门槛，抑制弱相关噪声
      if (!keyword.has(id) && score < VECTOR_ONLY_MIN_SCORE) continue
      merged.set(id, (merged.get(id) ?? 0) + VECTOR_WEIGHT * score)
    }
    if (merged.size === 0) return []

    const results: KbSearchResult[] = []
    for (const [id, score] of merged) {
      const info = infoById.get(id)
      if (!info) continue
      results.push({
        id,
        title: info.title,
        filename: info.filename,
        tags: info.tags,
        score: Math.round(score * 10000) / 10000,
        snippet: makeSnippet(info.content, terms),
        updatedAt: info.updatedAt
      })
    }
    results.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1))
    return results.slice(0, maxLimit)
  }
}
